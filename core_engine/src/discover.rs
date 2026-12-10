//! Size discovery, range probing, and connection warmup.

use anyhow::Context;
use reqwest::header::{
    ACCEPT_RANGES, CONTENT_LENGTH, CONTENT_RANGE, ETAG, LAST_MODIFIED, RANGE, RETRY_AFTER,
};
use reqwest::{Client, RequestBuilder, Response};
use std::time::Instant;
use tokio::time::Duration;

#[derive(Debug, Clone)]
pub struct Discovery {
    pub total_size: u64,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
    pub ranges_hint: Option<bool>,
    /// Warmed TCP+TLS connection reused for first worker when available.
    pub warmed_client: Client,
}

pub fn build_http_client(threads: usize, referer: Option<&str>, origin: Option<&str>) -> anyhow::Result<Client> {
    let mut client_builder = Client::builder()
        .user_agent("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36")
        .tcp_keepalive(Duration::from_secs(30))
        .tcp_nodelay(true)
        .no_gzip()
        .http2_keep_alive_interval(Some(Duration::from_secs(30)))
        .http2_keep_alive_timeout(Duration::from_secs(5))
        .pool_max_idle_per_host(threads.max(1))
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(120))
        // Block redirects into private/loopback/metadata — coordinator SSRF defense
        // is not enough once Location headers are followed inside the engine.
        .redirect(crate::safety::safe_redirect_policy());

    let mut default_headers = reqwest::header::HeaderMap::new();
    if let Some(r) = referer {
        if let Ok(val) = r.parse() {
            default_headers.insert(reqwest::header::REFERER, val);
        }
    }
    if let Some(o) = origin {
        if let Ok(val) = o.parse() {
            default_headers.insert(reqwest::header::ORIGIN, val);
        }
    }
    if !default_headers.is_empty() {
        client_builder = client_builder.default_headers(default_headers);
    }
    Ok(client_builder.build()?)
}

fn header_string(headers: &reqwest::header::HeaderMap, key: reqwest::header::HeaderName) -> Option<String> {
    headers.get(key).and_then(|v| v.to_str().ok()).map(|s| s.to_string())
}

fn parse_content_length(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    headers
        .get(CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|s| *s > 0)
}

fn parse_total_from_content_range(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    let v = headers.get(CONTENT_RANGE)?.to_str().ok()?;
    let total_part = v.rsplit('/').next()?.trim();
    if total_part == "*" {
        return None;
    }
    total_part.parse::<u64>().ok().filter(|s| *s > 0)
}

/// Probe whether the server honors HTTP range requests.
pub async fn supports_ranges(client: &Client, url: &str) -> bool {
    match client.get(url).header(RANGE, "bytes=0-0").send().await {
        Ok(res) => {
            if res.status().as_u16() == 206 {
                return true;
            }
            res.headers()
                .get(ACCEPT_RANGES)
                .and_then(|v| v.to_str().ok())
                .map(|v| v.eq_ignore_ascii_case("bytes"))
                .unwrap_or(false)
        }
        Err(_) => false,
    }
}

/// Fast path for resume: one ranged GET (often faster than HEAD on CDNs).
/// Returns Ok when size matches `expected_size`.
pub async fn discover_resume_quick(
    client: &Client,
    url: &str,
    expected_size: u64,
) -> anyhow::Result<Discovery> {
    let t0 = Instant::now();
    let res = send_with_backoff(client
        .get(url)
        .header(RANGE, "bytes=0-0"))
        .await
        .context("resume quick ranged GET failed")?;
    validate_download_response(url, &res)?;
    let status = res.status().as_u16();
    let etag = header_string(res.headers(), ETAG);
    let lm = header_string(res.headers(), LAST_MODIFIED);
    if status == 206 {
        if let Some(total) = parse_total_from_content_range(res.headers()) {
            if total == expected_size {
                eprintln!(
                    "   ✓ Resume quick-probe OK in {:.2}s ({} bytes)",
                    t0.elapsed().as_secs_f64(),
                    total
                );
                return Ok(Discovery {
                    total_size: total,
                    etag,
                    last_modified: lm,
                    ranges_hint: Some(true),
                    warmed_client: client.clone(),
                });
            }
            anyhow::bail!(
                "resume size mismatch: got {} expected {}",
                total,
                expected_size
            );
        }
    }
    if status == 200 && url::Url::parse(url).ok().and_then(|url| url.host_str().map(str::to_owned))
        .is_some_and(|host| host.ends_with(".mediafire.com"))
    {
        anyhow::bail!("server ignored Range (200 for resume probe)");
    }
    anyhow::bail!("resume quick-probe got HTTP {status}, need 206")
}

pub fn is_connection_failure(error: &(dyn std::error::Error + 'static)) -> bool {
    std::iter::successors(Some(error), |cause| cause.source()).any(|cause| {
        cause.downcast_ref::<reqwest::Error>()
            .is_some_and(|request| request.is_connect() || request.is_timeout())
    })
}

/// Discover size + validators. Retries transient connect/timeout failures.
pub async fn discover(client: &Client, url: &str) -> anyhow::Result<Discovery> {
    let mut last_err = None;
    for attempt in 1..=3u32 {
        match discover_once(client, url).await {
            Ok(d) => return Ok(d),
            Err(e) => {
                let msg = e.to_string();
                let retryable = is_connection_failure(e.as_ref())
                    || msg.contains("timed out")
                    || msg.contains("timeout")
                    || msg.contains("connection")
                    || msg.contains("Connect")
                    || msg.contains("reset")
                    || msg.contains("temporarily");
                eprintln!(
                    "   ⚠️  Discovery attempt {attempt}/3 failed: {msg}"
                );
                last_err = Some(e);
                if !retryable || attempt == 3 {
                    break;
                }
                tokio::time::sleep(Duration::from_secs(if attempt == 1 { 1 } else { 3 })).await;
            }
        }
    }
    Err(last_err.unwrap_or_else(|| anyhow::anyhow!("discovery failed")))
}

fn finalize_size(url: &str, header_size: u64) -> u64 {
    let size = crate::urlutil::resolve_discovered_size(url, header_size);
    if size > header_size {
        eprintln!(
            "   ⚠️  Header size {} B < URL clen {} B — using clen (embedded range slice?)",
            header_size, size
        );
    }
    size
}

async fn discover_once(client: &Client, url: &str) -> anyhow::Result<Discovery> {
    let _warmup_start = Instant::now();

    eprintln!(" 🔍 Discovering file metadata...");

    let head = match send_with_backoff(client.head(url)).await {
        Err(error) if error.downcast_ref::<DiscoveryBusy>().is_some() => return Err(error),
        other => other,
    };
    if let Ok(head) = head {
        if head.status().is_success() {
            validate_download_response(url, &head)?;
            if let Some(len) = parse_content_length(head.headers()) {
                let len = finalize_size(url, len);
                let etag = header_string(head.headers(), ETAG);
                let lm = header_string(head.headers(), LAST_MODIFIED);
                let ar = head
                    .headers()
                    .get(ACCEPT_RANGES)
                    .and_then(|v| v.to_str().ok())
                    .map(|v| v.eq_ignore_ascii_case("bytes"));
                eprintln!("   ✓ HEAD request succeeded");
                eprintln!("   📦 Size:       {} bytes ({:.1} MB)", len, len as f64 / 1_048_576.0);
                if let Some(ref e) = etag {
                    eprintln!("   🏷️  ETag:       {}", e);
                }
                if let Some(ref l) = lm {
                    eprintln!("   📅 Modified:   {}", l);
                }
                eprintln!("   📐 Ranges:     {}", ar.map(|v| if v { "supported" } else { "unsupported" }).unwrap_or("unknown"));
                return Ok(Discovery {
                    total_size: len,
                    etag,
                    last_modified: lm,
                    ranges_hint: ar,
                    warmed_client: client.clone(),
                });
            }
        }
    }

    eprintln!("   ⚠️  HEAD failed or no content-length — trying ranged GET");

    let res = send_with_backoff(client
        .get(url)
        .header(RANGE, "bytes=0-0"))
        .await
        .context("discovery GET failed")?;
    validate_download_response(url, &res)?;
    let status = res.status();
    let etag = header_string(res.headers(), ETAG);
    let lm = header_string(res.headers(), LAST_MODIFIED);

    eprintln!("   ℹ️  Ranged GET response: {} {}", status.as_u16(), status.canonical_reason().unwrap_or(""));

    if status.as_u16() == 206 {
        if let Some(total) = parse_total_from_content_range(res.headers()) {
            let total = finalize_size(url, total);
            eprintln!("   ✓ Server supports ranges (206 Partial Content)");
            eprintln!("   📦 Size:       {} bytes ({:.1} MB)", total, total as f64 / 1_048_576.0);
            if let Some(ref e) = etag {
                eprintln!("   🏷️  ETag:       {}", e);
            }
            if let Some(ref l) = lm {
                eprintln!("   📅 Modified:   {}", l);
            }
            return Ok(Discovery {
                total_size: total,
                etag,
                last_modified: lm,
                ranges_hint: Some(true),
                warmed_client: client.clone(),
            });
        }
        eprintln!("   ⚠️  206 response without Content-Range total — falling back to full GET");
    }

    // Some hosts (e.g. GitHub HTML) answer ranges with `bytes 0-0/*` — try a full GET.
    eprintln!("   📥 Performing full GET to determine file size...");
    let full = send_with_backoff(client.get(url)).await.context("discovery full GET failed")?;
    validate_download_response(url, &full)?;
    let full_status = full.status();
    let full_etag = header_string(full.headers(), ETAG).or_else(|| etag.clone());
    let full_lm = header_string(full.headers(), LAST_MODIFIED).or_else(|| lm.clone());

    eprintln!("   ℹ️  Full GET response: {} {}", full_status.as_u16(), full_status.canonical_reason().unwrap_or(""));

    if full_status.is_success() {
        if let Some(len) = parse_content_length(full.headers()) {
            let len = finalize_size(url, len);
            eprintln!("   ✓ File size determined from full GET");
            eprintln!("   📦 Size:       {} bytes ({:.1} MB)", len, len as f64 / 1_048_576.0);
            if let Some(ref e) = full_etag {
                eprintln!("   🏷️  ETag:       {}", e);
            }
            if let Some(ref l) = full_lm {
                eprintln!("   📅 Modified:   {}", l);
            }
            let ranges_ok = status.as_u16() == 206;
            eprintln!("   📐 Ranges:     {}", if ranges_ok { "supported (from earlier probe)" } else { "unsupported" });
            return Ok(Discovery {
                total_size: len,
                etag: full_etag,
                last_modified: full_lm,
                ranges_hint: Some(ranges_ok),
                warmed_client: client.clone(),
            });
        }
    }

    anyhow::bail!(
        "Could not discover file size (HTTP {})",
        full_status.as_u16()
    )
}

#[derive(Debug)]
pub(crate) struct DriveDownloadRejected;

impl std::fmt::Display for DriveDownloadRejected {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Google Drive did not return the file. Open the Drive file page and use its Download button in Chrome.")
    }
}

impl std::error::Error for DriveDownloadRejected {}

pub(crate) fn validate_download_response(url: &str, response: &Response) -> anyhow::Result<()> {
    let Ok(url) = url::Url::parse(url) else {
        return Ok(());
    };
    let host = url.host_str().unwrap_or_default();
    let is_mediafire_cdn = host.strip_prefix("download").and_then(|rest| rest.strip_suffix(".mediafire.com"))
        .is_some_and(|number| !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit()));
    let is_drive_file = matches!((host, url.path()),
        ("drive.usercontent.google.com", "/download") | ("drive.google.com", "/uc"));
    if !is_mediafire_cdn && !is_drive_file {
        return Ok(());
    }

    let mime = header_string(response.headers(), reqwest::header::CONTENT_TYPE).unwrap_or_default();
    let attachment = header_string(response.headers(), reqwest::header::CONTENT_DISPOSITION)
        .is_some_and(|value| value.to_ascii_lowercase().contains("attachment"));
    let status = response.status().as_u16();
    let html_page = mime.starts_with("text/html") && !attachment;
    if is_drive_file && (matches!(status, 401 | 403 | 410) || html_page
        || response.url().host_str() == Some("accounts.google.com"))
    {
        return Err(DriveDownloadRejected.into());
    }
    if is_mediafire_cdn && (matches!(status, 403 | 410)
        || response.url().path().contains("download_repair") || html_page)
    {
        anyhow::bail!("MediaFire CDN rejected the download (HTTP {status})");
    }
    Ok(())
}

pub fn retry_after(res: &reqwest::Response) -> Option<std::time::Duration> {
    let value = res.headers()
        .get(RETRY_AFTER)
        .and_then(|v| v.to_str().ok())?.trim();
    if let Ok(seconds) = value.parse::<u64>() {
        return Some(std::time::Duration::from_secs(seconds));
    }
    Some(httpdate::parse_http_date(value).ok()?
        .duration_since(std::time::SystemTime::now()).unwrap_or_default())
}

#[derive(Debug)]
pub struct DiscoveryBusy(u16, Duration);

impl std::fmt::Display for DiscoveryBusy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "HTTP {} while checking the download. Retry after {} seconds.", self.0, self.1.as_secs())
    }
}

impl std::error::Error for DiscoveryBusy {}

async fn send_with_backoff(request: RequestBuilder) -> anyhow::Result<Response> {
    let first = request.try_clone().context("could not prepare discovery request")?
        .send().await.map_err(reqwest::Error::without_url)?;
    if !matches!(first.status().as_u16(), 429 | 503) {
        return Ok(first);
    }
    let code = first.status().as_u16();
    let delay = retry_after(&first).unwrap_or(Duration::from_secs(2));
    drop(first);
    if delay > crate::adaptive::MAX_AUTO_BACKOFF {
        return Err(DiscoveryBusy(code, delay).into());
    }
    eprintln!("   ⏸ HTTP {code} during discovery; waiting {:.1}s", delay.as_secs_f64());
    tokio::time::sleep(delay).await;
    let retried = request.send().await.map_err(reqwest::Error::without_url)?;
    if matches!(retried.status().as_u16(), 429 | 503) {
        return Err(DiscoveryBusy(retried.status().as_u16(), retry_after(&retried).unwrap_or(delay)).into());
    }
    Ok(retried)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_content_range_total() {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(
            CONTENT_RANGE,
            reqwest::header::HeaderValue::from_static("bytes 0-0/12345"),
        );
        assert_eq!(parse_total_from_content_range(&headers), Some(12345));
    }

    #[test]
    fn drive_rejects_confirmation_pages_but_accepts_files() {
        use hyper::Response as HttpResponse;
        let drive = "https://drive.usercontent.google.com/download?id=fixture";
        let html = || Response::from(HttpResponse::builder().status(200)
            .header("content-type", "text/html; charset=utf-8").body("").unwrap());
        let error = validate_download_response(drive, &html()).unwrap_err();
        assert!(error.downcast_ref::<DriveDownloadRejected>().is_some());
        assert!(validate_download_response("https://example.com/page.html", &html()).is_ok());

        let video = Response::from(HttpResponse::builder().status(206)
            .header("content-type", "video/mp4").body("").unwrap());
        assert!(validate_download_response(drive, &video).is_ok());
    }

    #[test]
    fn parse_content_range_unknown_total() {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(
            CONTENT_RANGE,
            reqwest::header::HeaderValue::from_static("bytes 0-0/*"),
        );
        assert_eq!(parse_total_from_content_range(&headers), None);
    }
}
