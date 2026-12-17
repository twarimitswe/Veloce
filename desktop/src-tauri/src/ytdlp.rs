use once_cell::sync::Lazy;
use serde_json;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub use crate::formats::MediaFormat;

/// Match extension prefetch limit — avoids Chrome cookie DB lock contention.
static YTDLP_SLOTS: Lazy<Mutex<usize>> = Lazy::new(|| Mutex::new(0));
const YTDLP_MAX_CONCURRENT: usize = 2;
const YTDLP_MAX_STDOUT_BYTES: u64 = 24 * 1024 * 1024;
const YTDLP_MAX_STDERR_BYTES: u64 = 256 * 1024;
const STREAM_PROGRESS_TEMPLATE: &str = "download:veloce-progress\t%(progress.downloaded_bytes)s\t%(progress.total_bytes)s\t%(progress.total_bytes_estimate)s\t%(progress.speed)s\t%(progress.eta)s";

pub struct StreamProgress {
    pub downloaded: u64,
    pub total: u64,
    pub speed_bps: u64,
    pub eta_secs: u64,
}

fn parse_stream_progress(line: &str) -> Option<StreamProgress> {
    let mut fields = line.strip_prefix("veloce-progress\t")?.trim_end().split('\t');
    let mut next = || fields.next().and_then(|value| value.parse::<f64>().ok())
        .filter(|value| value.is_finite()).unwrap_or(0.0) as u64;
    let downloaded = next();
    let total = next();
    let estimated = next();
    (downloaded > 0).then(|| StreamProgress {
        downloaded,
        total: downloaded.max(if total > 0 { total } else { estimated }),
        speed_bps: next(),
        eta_secs: next(),
    })
}

#[derive(Clone)]
pub struct YtAttempt {
    pub cookie_args: Vec<String>,
    pub extra_args: Vec<String>,
    pub timeout_secs: u64,
    pub label: String,
    /// Instagram carousels need playlist expansion; YouTube listings stay single-video.
    pub allow_playlist: bool,
}

fn ytdlp_missing_err() -> String {
    static WARNED: std::sync::Once = std::sync::Once::new();
    let path = crate::util::find_ytdlp(env!("CARGO_MANIFEST_DIR"));
    WARNED.call_once(|| {
        log::error!(
            "yt-dlp not found (looked for {:?}). Install yt-dlp or place it at backend/bin/yt-dlp",
            path
        );
    });
    format!(
        "yt-dlp not found — install it or copy to backend/bin/yt-dlp (expected {:?})",
        path
    )
}

fn ensure_ytdlp() -> Result<PathBuf, String> {
    crate::util::ytdlp_binary().ok_or_else(ytdlp_missing_err)
}

fn with_ytdlp_slot<F, R>(cancel: Option<&AtomicBool>, f: F) -> Result<R, String>
where
    F: FnOnce() -> Result<R, String>,
{
    loop {
        if cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
            return Err("yt-dlp cancelled".into());
        }
        {
            let mut slots = YTDLP_SLOTS.lock().unwrap();
            if *slots < YTDLP_MAX_CONCURRENT {
                *slots += 1;
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    let result = f();
    *YTDLP_SLOTS.lock().unwrap() -= 1;
    result
}

/// Shared yt-dlp args applied for all invocations — mirrors backend `ytdlpSharedArgs()`.
fn ytdlp_shared_args() -> Vec<&'static str> {
    vec!["--js-runtimes", "node"]
}

fn cookie_db_exists(browser: &str) -> bool {
    let home = match dirs::home_dir() {
        Some(h) => h,
        None => return browser == "firefox",
    };
    let path = match browser {
        "chrome" => home.join(".config/google-chrome/Default/Cookies"),
        "chromium" => home.join(".config/chromium/Default/Cookies"),
        "brave" => home.join(".config/BraveSoftware/Brave-Browser/Default/Cookies"),
        "firefox" => return true,
        _ => return false,
    };
    path.is_file()
}

fn available_cookie_browsers() -> Vec<&'static str> {
    let mut out = Vec::new();
    for browser in ["chrome", "chromium", "firefox", "brave"] {
        if cookie_db_exists(browser) {
            out.push(browser);
        }
    }
    if out.is_empty() {
        out.push("chrome");
    }
    out
}

fn build_args(url: &str, attempt: &YtAttempt) -> Vec<String> {
    let mut args = vec![
        "--no-warnings".into(),
        "--no-progress".into(),
    ];
    // Instagram carousels arrive as yt-dlp playlists — omit --no-playlist so entries expand.
    if !attempt.allow_playlist {
        args.push("--no-playlist".into());
    }
    args.extend([
        "--socket-timeout".into(),
        "15".into(),
        "--retries".into(),
        "1".into(),
        "-J".into(),
    ]);
    args.extend(
        ytdlp_shared_args()
            .into_iter()
            .map(String::from),
    );
    args.extend(attempt.cookie_args.clone());
    args.extend(attempt.extra_args.clone());
    args.push("--".into());
    args.push(url.to_string());
    args
}

fn parse_stderr_error(stderr: &str, code: i32) -> String {
    let mut last = String::new();
    for line in stderr.lines() {
        let t = line.trim();
        if t.starts_with("ERROR:") {
            last = t.trim_start_matches("ERROR:").trim().to_string();
        } else if t.contains("Requested format is not available")
            || t.contains("Sign in to confirm")
            || t.contains("Video unavailable")
        {
            last = t.to_string();
        }
    }
    if last.is_empty() {
        format!("yt-dlp exited with code {code}")
    } else {
        last
    }
}

fn read_process_output(reader: impl Read, limit: u64) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    reader.take(limit + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > limit {
        return Err("yt-dlp output exceeded the size limit".into());
    }
    Ok(bytes)
}

fn collect_process_output(
    mut child: std::process::Child,
    timeout: Duration,
    cancel: Option<&AtomicBool>,
    stream_progress: Option<&(dyn Fn(StreamProgress) + Sync)>,
    adaptive_stream: bool,
) -> Result<String, String> {
    let stdout = child.stdout.take().expect("yt-dlp stdout is piped");
    let stderr = child.stderr.take().expect("yt-dlp stderr is piped");
    let activity = Mutex::new(Instant::now());

    // Read both pipes while the child runs. Large format JSON can fill a pipe
    // before the child is able to exit.
    std::thread::scope(|scope| {
        let activity_ref = &activity;
        let output = scope.spawn(move || {
            let Some(callback) = stream_progress else {
                return read_process_output(stdout, YTDLP_MAX_STDOUT_BYTES);
            };
            let mut last_downloaded = None;
            for line in BufReader::new(stdout).lines() {
                let line = line.map_err(|error| error.to_string())?;
                if adaptive_stream {
                    crate::stream_workers::record_message(&line);
                }
                let Some(progress) = parse_stream_progress(&line) else { continue; };
                if progress.downloaded < last_downloaded.unwrap_or(0) { continue; }
                let delta = progress.downloaded - last_downloaded.unwrap_or(progress.downloaded);
                if last_downloaded.is_none() || delta > 0 {
                    *activity_ref.lock().unwrap() = Instant::now();
                }
                if adaptive_stream {
                    crate::stream_workers::record_bytes(delta);
                }
                last_downloaded = Some(progress.downloaded);
                callback(progress);
            }
            Ok(Vec::new())
        });
        let errors = scope.spawn(move || {
            if !adaptive_stream {
                return read_process_output(stderr, YTDLP_MAX_STDERR_BYTES);
            }
            let mut reader = BufReader::new(stderr.take(YTDLP_MAX_STDERR_BYTES + 1));
            let mut bytes = Vec::new();
            let mut start = 0;
            while reader.read_until(b'\n', &mut bytes).map_err(|error| error.to_string())? > 0 {
                crate::stream_workers::record_message(&String::from_utf8_lossy(&bytes[start..]));
                start = bytes.len();
            }
            if bytes.len() as u64 > YTDLP_MAX_STDERR_BYTES {
                return Err("yt-dlp output exceeded the size limit".into());
            }
            Ok(bytes)
        });
        let start = Instant::now();
        let result = loop {
            if cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
                break Err("yt-dlp cancelled".to_string());
            }
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status),
                Ok(None) if stream_progress.map_or_else(|| start.elapsed(), |_| activity.lock().unwrap().elapsed()) < timeout => {
                    std::thread::sleep(Duration::from_millis(25));
                }
                Ok(None) if stream_progress.is_some() => {
                    break Err(format!("The stream received no new data for {} seconds. Retry to continue from saved segments.", timeout.as_secs()));
                }
                Ok(None) => break Err("yt-dlp timed out".to_string()),
                Err(e) => break Err(format!("yt-dlp wait failed: {e}")),
            }
        };
        if result.is_err() {
            let _ = child.kill();
            let _ = child.wait();
        }
        let status = result?;
        let stdout = output.join().map_err(|_| "Could not read yt-dlp output")??;
        let stderr = errors.join().map_err(|_| "Could not read yt-dlp errors")??;
        let stdout = String::from_utf8_lossy(&stdout);
        if status.success() && (stream_progress.is_some() || !stdout.trim().is_empty()) {
            return Ok(stdout.into_owned());
        }
        Err(parse_stderr_error(&String::from_utf8_lossy(&stderr), status.code().unwrap_or(-1)))
    })
}

fn execute_ytdlp(
    args: &[String],
    timeout_secs: u64,
    cancel: Option<&AtomicBool>,
) -> Result<String, String> {
    with_ytdlp_slot(cancel, || execute_ytdlp_with_progress(args, timeout_secs, cancel, None, false))
}

fn execute_ytdlp_with_progress(
    args: &[String],
    timeout_secs: u64,
    cancel: Option<&AtomicBool>,
    stream_progress: Option<&(dyn Fn(StreamProgress) + Sync)>,
    adaptive_stream: bool,
) -> Result<String, String> {
    if cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
        return Err("yt-dlp cancelled".into());
    }

    let child = Command::new(ensure_ytdlp()?)
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to spawn yt-dlp: {e}"))?;

    collect_process_output(child, Duration::from_secs(timeout_secs), cancel, stream_progress, adaptive_stream)
}

fn try_attempt(url: &str, attempt: &YtAttempt, cancel: Option<&AtomicBool>) -> Result<Vec<MediaFormat>, String> {
    if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
        return Err("yt-dlp cancelled".to_string());
    }
    let args = build_args(url, attempt);
    let output = execute_ytdlp(&args, attempt.timeout_secs, cancel)?;
    parse_formats(&output, url)
}

fn youtube_attempts(force: bool) -> Vec<YtAttempt> {
    let timeout = if force { 28 } else { 18 };
    let mut out = Vec::new();

    for browser in available_cookie_browsers() {
        out.push(YtAttempt {
            cookie_args: vec![
                "--cookies-from-browser".into(),
                browser.to_string(),
            ],
            extra_args: vec![],
            timeout_secs: timeout,
            label: format!("youtube/{browser}"),
            allow_playlist: false,
        });
    }

    let no_cookies = YtAttempt {
        cookie_args: vec![],
        extra_args: vec![],
        timeout_secs: if force { 24 } else { 14 },
        label: "youtube/no-cookies".into(),
        allow_playlist: false,
    };
    out.insert(1.min(out.len()), no_cookies);

    let client_attempts = ["android", "ios"].into_iter().map(|client| YtAttempt {
            cookie_args: vec![],
            extra_args: vec![
                "--extractor-args".into(),
                format!("youtube:player_client={client}"),
            ],
            timeout_secs: if force { 24 } else { 14 },
            label: format!("youtube/public/{client}"),
            allow_playlist: false,
    });
    // Both public clients must fit inside the bounded fallback race.
    let offset = 3.min(out.len());
    out.splice(offset..offset, client_attempts);

    out
}

fn generic_attempts(force: bool) -> Vec<YtAttempt> {
    let timeout = if force { 24 } else { 20 };
    vec![
        YtAttempt {
            cookie_args: vec!["--cookies-from-browser".into(), "chrome".into()],
            extra_args: vec![],
            timeout_secs: timeout,
            label: "generic/chrome".into(),
            allow_playlist: false,
        },
        YtAttempt {
            cookie_args: vec!["--cookies-from-browser".into(), "chromium".into()],
            extra_args: vec![],
            timeout_secs: timeout,
            label: "generic/chromium".into(),
            allow_playlist: false,
        },
        YtAttempt {
            cookie_args: vec![],
            extra_args: vec![],
            timeout_secs: 12,
            label: "generic/no-cookies".into(),
            allow_playlist: false,
        },
    ]
}

/// Run specific attempts against a URL and return the first successful result.
/// Used by download.rs for Instagram URL variants (backend parity).
pub fn run_attempts(url: &str, attempts: &[YtAttempt], force: bool) -> Result<Vec<MediaFormat>, String> {
    if attempts.is_empty() {
        return Err("No yt-dlp attempts configured".to_string());
    }
    for attempt in attempts {
        match try_attempt(url, attempt, None) {
            Ok(formats) if !formats.is_empty() => return Ok(formats),
            Ok(_) => {}
            Err(_) => {
                if force {
                    // In force mode, continue to next attempt
                    continue;
                }
                // In non-force mode, return first non-empty result
            }
        }
    }
    // All attempts exhausted
    Err("No formats found".to_string())
}

/// Race yt-dlp attempts: try the primary once, then race up to 4 fallbacks in parallel.
///
/// `force` used to walk attempts **sequentially** (worst case ~28s × N). That made badge
/// clicks slower than background prefetch. Now force only affects attempt lists/timeouts
/// (via `youtube_attempts` / `generic_attempts`); the race strategy is always parallel.
fn race_formats(url: &str, attempts: Vec<YtAttempt>, _force: bool) -> (Vec<MediaFormat>, String) {
    let jobs: Vec<(String, YtAttempt)> = attempts
        .into_iter()
        .map(|a| (url.to_string(), a))
        .collect();
    race_url_attempts(jobs)
}

/// Primary attempt, then parallel fallbacks (each job may use a different page URL —
/// used by Instagram /p/ vs /reel/ variants).
fn race_url_attempts(jobs: Vec<(String, YtAttempt)>) -> (Vec<MediaFormat>, String) {
    if jobs.is_empty() {
        return (vec![], String::new());
    }

    let mut last_err = String::new();
    let (primary_url, primary) = &jobs[0];

    match try_attempt(primary_url, primary, None) {
        Ok(formats) if !formats.is_empty() => return (formats, String::new()),
        Ok(_) => {}
        Err(e) => last_err = e,
    }

    let fallbacks: Vec<(String, YtAttempt)> = jobs.into_iter().skip(1).take(4).collect();
    if fallbacks.is_empty() {
        return (vec![], last_err);
    }

    let resolved = Arc::new(AtomicBool::new(false));
    let result: Arc<Mutex<Option<Vec<MediaFormat>>>> = Arc::new(Mutex::new(None));
    let err_out: Arc<Mutex<String>> = Arc::new(Mutex::new(last_err));

    std::thread::scope(|scope| {
        for (url, attempt) in fallbacks {
            let resolved = Arc::clone(&resolved);
            let result = Arc::clone(&result);
            let err_out = Arc::clone(&err_out);
            scope.spawn(move || {
                if resolved.load(Ordering::Relaxed) {
                    return;
                }
                match try_attempt(&url, &attempt, Some(&resolved)) {
                    Ok(formats) if !formats.is_empty() => {
                        *result.lock().unwrap() = Some(formats);
                        resolved.store(true, Ordering::Relaxed);
                    }
                    Ok(_) => {}
                    Err(e) => {
                        if e != "yt-dlp cancelled" {
                            log::debug!("yt-dlp {} failed: {}", attempt.label, e);
                            let mut err = err_out.lock().unwrap();
                            if err.is_empty() || crate::formats::is_dns_failure(&e) {
                                *err = e;
                            }
                        }
                    }
                }
            });
        }
    });

    let formats = result.lock().unwrap().clone().unwrap_or_default();
    let err = err_out.lock().unwrap().clone();
    (formats, err)
}

/// Instagram: try /p/ + /reel/ variants across cookie browsers with a parallel race
/// (same strategy as YouTube). `allow_playlist` expands carousel entries.
pub fn list_instagram_formats(url: &str, force: bool) -> Result<Vec<MediaFormat>, String> {
    let variants = crate::formats::instagram_url_variants(url);
    let browsers: &[&str] = if force {
        &["chrome", "chromium", "brave", "firefox"]
    } else {
        &["chrome", "chromium"]
    };
    let timeout_secs = if force { 24 } else { 14 };

    let mut jobs: Vec<(String, YtAttempt)> = Vec::new();
    for variant in &variants {
        for browser in browsers {
            jobs.push((
                variant.clone(),
                YtAttempt {
                    cookie_args: vec!["--cookies-from-browser".into(), (*browser).into()],
                    extra_args: vec![],
                    timeout_secs,
                    label: format!("instagram/{browser}"),
                    allow_playlist: true,
                },
            ));
        }
    }

    let (formats, err) = race_url_attempts(jobs);
    if formats.is_empty() {
        return Err(if err.is_empty() {
            "Instagram returned no formats. Log in to Instagram in Chrome, reload the page, and retry."
                .to_string()
        } else {
            err
        });
    }
    // Menu: merged Best + audio-only (hide silent video rows) — backend parity.
    Ok(finalize_instagram_picker(formats))
}

/// Instagram picker: Best (yt-dlp merge) + audio-only rows only.
pub fn finalize_instagram_picker(formats: Vec<MediaFormat>) -> Vec<MediaFormat> {
    let mut audio: Vec<MediaFormat> = formats
        .iter()
        .filter(|f| f.label.to_lowercase().contains("audio only"))
        .cloned()
        .collect();
    audio.sort_by(|a, b| b.filesize.unwrap_or(0).cmp(&a.filesize.unwrap_or(0)));

    let has_video = formats.iter().any(|f| {
        let l = f.label.to_lowercase();
        l.contains("video only")
            || is_instagram_silent_dash_url(&f.url)
            || (!l.contains("audio only") && !f.url.is_empty())
    });

    let mut out = Vec::new();
    if has_video || !audio.is_empty() {
        let title_stem = formats
            .iter()
            .find_map(|f| {
                let stem = f.label.split(" — ").next().unwrap_or("").trim();
                if stem.is_empty() {
                    None
                } else {
                    Some(stem.to_string())
                }
            })
            .unwrap_or_else(|| "video".to_string());
        out.push(MediaFormat {
            id: "best".to_string(),
            label: format!("{title_stem} — Best"),
            url: String::new(),
            ext: ".mp4".to_string(),
            filesize: None,
            file_name: None,
            source: Some("instagram".to_string()),
            kind: Some("adaptive".to_string()),
        });
    }
    for mut a in audio.into_iter().take(8) {
        a.source = Some("instagram".to_string());
        if a.kind.is_none() {
            a.kind = Some("progressive".to_string());
        }
        out.push(a);
    }
    out.truncate(24);
    out
}

/// Hide silent video-only / audio-only streams; add a "Best" row (YouTube + Instagram).
///
/// Best used to ship with an empty `url`, which forced a second yt-dlp (`-f b -g`)
/// on download. We seed Best with the top progressive muxed URL from the same
/// `-J` pass so the extension can pass `directUrl` and skip that second extract.
/// When only DASH split A/V exists, offer adaptive Best (empty url) for yt-dlp+ffmpeg merge.
/// Never falls back to video-only — those downloads have no sound.
pub fn finalize_youtube_picker(formats: Vec<MediaFormat>, page_url: &str) -> Vec<MediaFormat> {
    use std::collections::{BTreeMap, HashSet};

    let title = formats.first().map(|f| f.label.split(" — ").next().unwrap_or("video"))
        .unwrap_or("video").to_owned();
    let height = |f: &MediaFormat| parse_height(f.label.rsplit(" — ").next().unwrap_or(""));
    let mut video_sizes = BTreeMap::<u32, u64>::new();
    let mut audio_size = 0;
    let mut combined_heights = HashSet::new();
    let mut visuals = Vec::new();
    let mut audio = BTreeMap::<String, MediaFormat>::new();
    let mut has_audio = false;
    let mut has_video = false;
    for mut format in formats {
        format.source = Some("youtube".into());
        let label = format.label.to_lowercase();
        if label.contains("audio only") {
            has_audio = true;
            audio_size = audio_size.max(format.filesize.unwrap_or(0));
            if format.kind.as_deref() != Some("manifest") && !format.url.is_empty()
                && audio.get(&format.ext).is_none_or(|f| f.filesize <= format.filesize)
            {
                audio.insert(format.ext.clone(), format);
            }
        } else if label.contains("video only") || is_instagram_silent_dash_url(&format.url) {
            has_video = true;
            let size = video_sizes.entry(height(&format)).or_default();
            *size = (*size).max(format.filesize.unwrap_or(0));
        } else if is_combined_av_label(&format.label) {
            combined_heights.insert(height(&format));
            visuals.push(format);
        }
    }
    let adaptive = |id, label, url| MediaFormat {
        id, label, url, ext: ".mp4".into(), filesize: None, file_name: None,
        source: Some("youtube".into()), kind: Some("adaptive".into()),
    };
    if has_audio && !page_url.is_empty() {
        visuals.extend(video_sizes.into_iter()
            .filter(|(height, _)| *height > 0 && !combined_heights.contains(height))
            .map(|(height, size)| MediaFormat {
                filesize: (size > 0 && audio_size > 0).then(|| size.saturating_add(audio_size)),
                ..adaptive(
                    format!("height-{height}"),
                    format!("{title} — {height}p MP4"),
                    format!("{page_url}#veloce-height={height}"),
                )
            }));
    }
    visuals.sort_by_key(|format| std::cmp::Reverse((height(format), format.filesize)));
    let best_label = format!("{title} — Best");
    let best = if let Some(top) = visuals.first() {
        Some(MediaFormat { id: "best".into(), label: best_label, ..top.clone() })
    } else if has_video && has_audio {
        Some(adaptive("best".into(), best_label, String::new()))
    } else {
        None
    };
    best.into_iter().chain(visuals).chain(audio.into_values()).collect()
}

fn is_combined_av_label(label: &str) -> bool {
    let l = label.to_lowercase();
    if l.contains("video only") || l.contains("audio only") {
        return false;
    }
    // Explicit muxed rows, or unlabeled progressive (Instagram single-URL / top-level url).
    true
}

/// YouTube picker wrapper — same combined A/V logic as Instagram.
fn parse_height(label: &str) -> u32 {
    static HEIGHT: Lazy<regex::Regex> = Lazy::new(|| {
        regex::Regex::new(r"\b\d{2,4}x(\d{2,4})\b|\b(\d{2,4})p\b").expect("resolution pattern")
    });
    HEIGHT.captures(label)
        .and_then(|m| m.get(1).or_else(|| m.get(2)))
        .and_then(|m| m.as_str().parse().ok())
        .unwrap_or(0)
}

/// List available formats for a media URL using yt-dlp -J.
pub fn list_formats(url: &str, force: bool) -> Result<Vec<MediaFormat>, String> {
    let source = crate::formats::detect_source(url);
    let is_youtube = source == crate::formats::MediaSource::YouTube;
    let attempts = if is_youtube {
        youtube_attempts(force)
    } else {
        generic_attempts(force)
    };

    let (formats, err) = race_formats(url, attempts, force);

    if formats.is_empty() {
        if !err.is_empty() {
            log::warn!("yt-dlp all attempts failed for {}: {}", url, err);
        }
        return Err(crate::formats::fail_reason_for_source(source, Some(&err)));
    }

    Ok(if is_youtube && !formats.is_empty() {
        finalize_youtube_picker(formats, url)
    } else {
        formats
    })
}

/// Extract the best direct media URL using yt-dlp -f b -g.
pub fn extract_best_url(url: &str) -> Result<String, String> {
    extract_url_with_format(url, "b")
}

/// Extract a direct media URL with an explicit yt-dlp `-f` selector (playlist format ladder).
pub fn extract_url_with_format(url: &str, format: &str) -> Result<String, String> {
    extract_url_with_format_cancel(url, format, None, false)
}

pub fn extract_url_with_format_cancel(
    url: &str,
    format: &str,
    cancel: Option<&AtomicBool>,
    public_youtube_first: bool,
) -> Result<String, String> {
    let mut cookie_strategies: [&[&str]; 4] = [
        &["--cookies-from-browser", "chrome"],
        &["--cookies-from-browser", "chromium"],
        &["--cookies-from-browser", "firefox"],
        &[],
    ];
    if public_youtube_first && crate::formats::detect_source(url) == crate::formats::MediaSource::YouTube {
        cookie_strategies.rotate_right(1);
    }

    let format = if format.trim().is_empty() { "b" } else { format };

    for cookies in &cookie_strategies {
        if cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
            return Err("yt-dlp cancelled".into());
        }
        let mut args: Vec<String> = vec![
            "--no-warnings".into(),
            "--no-progress".into(),
            "--no-playlist".into(),
            "--socket-timeout".into(),
            "15".into(),
            "--retries".into(),
            "1".into(),
            "-f".into(),
            format.to_string(),
            "-g".into(),
        ];
        args.extend(
            ytdlp_shared_args()
                .into_iter()
                .map(String::from),
        );
        for c in *cookies {
            args.push((*c).into());
        }
        args.push("--".into());
        args.push(url.to_string());

        match execute_ytdlp(&args, 30, cancel) {
            Ok(output) => {
                let url = output.lines().next().unwrap_or("").trim().to_string();
                if !url.is_empty() && url.starts_with("http") {
                    return Ok(url);
                }
            }
            Err(e) => {
                log::debug!("yt-dlp extract_url_with_format({format}) failed: {}", e);
            }
        }
    }

    Err("Could not extract media URL".to_string())
}

fn ffmpeg_path() -> Option<PathBuf> {
    let binary = if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" };
    let dev = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../backend/bin").join(binary);
    let sibling = std::env::current_exe().ok().map(|exe| exe.with_file_name(binary));
    [sibling, Some(dev), Some(PathBuf::from(binary))]
        .into_iter()
        .flatten()
        .find(|candidate| {
            Command::new(candidate)
                .arg("-version")
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|status| status.success())
        })
}

pub fn ffmpeg_available() -> bool {
    ffmpeg_path().is_some()
}

/// Download HLS/DASH or merge split media with yt-dlp into `save_path`.
pub fn download_merged_to_file(
    page_url: &str,
    save_path: &str,
    manifest: bool,
    referer: Option<&str>,
    on_start: &dyn Fn() -> Result<(), String>,
    stream_progress: Option<&(dyn Fn(StreamProgress) + Sync)>,
    cancel: &AtomicBool,
) -> Result<(), String> {
    let ffmpeg = ffmpeg_path()
        .ok_or("FFmpeg is required to assemble this stream. Install FFmpeg and retry.")?;
    let _bin = ensure_ytdlp()?;
    let save_path = Path::new(save_path);

    let public_stream = manifest && crate::formats::mega_play_origin(referer).is_some();
    let cookie_strategies: &[&[&str]] = if public_stream { &[&[]] } else { &[
        &["--cookies-from-browser", "firefox"],
        &["--cookies-from-browser", "chrome"],
        &["--cookies-from-browser", "chromium"],
        &[],
    ] };

    let selection = crate::formats::youtube_height_selection(page_url).or_else(|| {
        crate::formats::anikoto_hls_selection(page_url).filter(|_| public_stream)
    });
    let (page_url, format) = match selection {
        Some((url, height)) => (url, format!("b[height={height}][vcodec!=none][acodec!=none]/bv[height={height}]+ba")),
        None if manifest => (page_url, "bv*+ba/best[vcodec!=none][acodec!=none]/best".into()),
        None => (page_url, "bv*+ba/best[vcodec!=none][acodec!=none]".into()),
    };
    let public_hls = public_stream
        && url::Url::parse(page_url)
            .is_ok_and(|url| url.path().to_ascii_lowercase().ends_with(".m3u8"));
    let download = || {
        let staged = crate::stream_files::prepare(save_path).map_err(|error| error.to_string())?;
        if cancel.load(Ordering::SeqCst) {
            return Err("cancelled".into());
        }
        on_start()?;
        let mut last_err = String::new();
        let public_first = crate::formats::detect_source(page_url) == crate::formats::MediaSource::YouTube;
        let mut strategies = cookie_strategies.to_vec();
        if public_first {
            strategies.rotate_right(1);
        }
        for cookies in strategies {
            let mut args: Vec<String> = ytdlp_shared_args()
                .into_iter()
                .map(String::from)
                .collect();
            for c in cookies {
                args.push((*c).into());
            }
            if ffmpeg.is_absolute() {
                args.extend(["--ffmpeg-location".into(), ffmpeg.to_string_lossy().into_owned()]);
            }
            if let Some(referer) = referer {
                args.extend(["--referer".into(), referer.into()]);
            }
            if stream_progress.is_some() {
                args.extend(["--progress", "--newline", "--progress-delta", "1", "--progress-template", STREAM_PROGRESS_TEMPLATE].map(String::from));
            } else {
                args.push("--no-progress".into());
            }
            if public_hls {
                args.extend([
                    "--concurrent-fragments", "1", "--fragment-retries", "4",
                    "--abort-on-unavailable-fragments",
                    "--retry-sleep", "http:exp=1:16", "--retry-sleep", "fragment:exp=1:16",
                ].map(String::from));
            } else {
                args.push("--no-warnings".into());
            }
            args.extend([
                "-f".into(),
                format.clone(),
                "--merge-output-format".into(),
                "mp4".into(),
                // Match backend: keep PTS + end on shorter stream (IG DASH ~ms skew).
                "--postprocessor-args".into(),
                "Merger+ffmpeg_o:-copyts -shortest -c:a aac".into(),
                "--fixup".into(),
                "force".into(),
                "--no-playlist".into(),
                "--socket-timeout".into(),
                "20".into(),
                "--retries".into(),
                "2".into(),
                "-o".into(),
                staged.to_string_lossy().replace('%', "%%"),
                "--".into(),
                page_url.to_string(),
            ]);

            match execute_ytdlp_with_progress(&args, 180, Some(cancel), stream_progress, public_hls) {
                Ok(_) => {
                    if std::fs::metadata(&staged).is_ok_and(|meta| meta.is_file() && meta.len() > 0) {
                        if cancel.load(Ordering::SeqCst) {
                            return Err("cancelled".into());
                        }
                        return crate::stream_files::publish(&staged, save_path)
                            .map_err(|error| error.to_string());
                    }
                    last_err = "yt-dlp merge produced an empty file".into();
                }
                Err(e) => {
                    if cancel.load(Ordering::SeqCst) {
                        return Err("cancelled".into());
                    }
                    last_err = e;
                }
            }
        }

        Err(if last_err.is_empty() {
            "Could not merge video+audio with yt-dlp. Stay logged in (Firefox recommended), install ffmpeg, and retry.".into()
        } else {
            last_err
        })
    };
    let result = if public_hls {
        let _worker = crate::stream_workers::acquire(cancel)?;
        download()
    } else {
        with_ytdlp_slot(Some(cancel), download)
    };
    if result.is_err() && cancel.load(Ordering::SeqCst) {
        return Err("cancelled".into());
    }
    result
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[allow(dead_code)]
pub struct PlaylistEntry {
    pub url: String,
    pub title: Option<String>,
    pub index: Option<usize>,
}

#[allow(dead_code)]
pub fn list_playlist_entries(url: &str) -> Result<Vec<PlaylistEntry>, String> {
    let cookie_strategies: [&[&str]; 2] = [
        &["--cookies-from-browser", "chrome"],
        &[],
    ];

    for cookies in &cookie_strategies {
        let mut args: Vec<String> = vec![
            "--flat-playlist".into(),
            "--no-warnings".into(),
            "--no-progress".into(),
            "--socket-timeout".into(),
            "12".into(),
            "--retries".into(),
            "1".into(),
            "-J".into(),
        ];
        for c in *cookies {
            args.push((*c).into());
        }
        args.push("--".into());
        args.push(url.to_string());

        if let Ok(output) = execute_ytdlp(&args, 90, None) {
            return parse_playlist(&output);
        }
    }

    Ok(vec![])
}

fn parse_formats(output: &str, _original_url: &str) -> Result<Vec<MediaFormat>, String> {
    let info: serde_json::Value = serde_json::from_str(output)
        .map_err(|e| format!("Failed to parse yt-dlp JSON: {e}"))?;

    // Instagram carousels (and similar) arrive as playlists — expand each entry
    // into labeled format rows so the menu can offer every slide.
    if info["_type"] == "playlist" {
        if let Some(entries) = info["entries"].as_array() {
            let base_title = get_smart_title(&info);
            let total = entries.len();
            let mut merged = Vec::new();
            for (i, entry) in entries.iter().enumerate() {
                let suffix = if total > 1 {
                    format!(" [{}/{}]", i + 1, total)
                } else {
                    String::new()
                };
                let mut slide = entry.clone();
                let slide_title = get_smart_title(&slide);
                let titled = if slide_title != "video" && slide_title != "post" {
                    format!("{slide_title}{suffix}")
                } else {
                    format!("{base_title}{suffix}")
                };
                slide["title"] = serde_json::Value::String(titled);
                if let Ok(part) = parse_formats_single(&slide) {
                    merged.extend(part);
                }
            }
            if !merged.is_empty() {
                merged.truncate(40);
                return Ok(merged);
            }
        }
    }

    parse_formats_single(&info)
}

/// Prefer caption / uploader over Instagram's generic "Video by …" / "Reel" titles.
fn get_smart_title(info: &serde_json::Value) -> String {
    let uploader = info["uploader"]
        .as_str()
        .or_else(|| info["creator"].as_str())
        .or_else(|| info["channel"].as_str())
        .or_else(|| info["uploader_id"].as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    let mut t = info["title"].as_str().unwrap_or("").trim().to_string();
    let lower = t.to_lowercase();
    let by_user = ["video by ", "photo by ", "reel by "]
        .iter()
        .find_map(|prefix| {
            if !lower.starts_with(prefix) {
                return None;
            }
            let rest = t[prefix.len()..].trim().to_string();
            if rest.is_empty() {
                None
            } else {
                Some(rest)
            }
        });
    let generic = t.is_empty()
        || lower == "post"
        || lower == "reel"
        || lower == "instagram"
        || by_user.is_some();

    if generic {
        let desc = info["description"].as_str().unwrap_or("").trim();
        if !desc.is_empty() {
            let first = desc.lines().next().unwrap_or(desc).chars().take(80).collect::<String>();
            let first = first.trim().to_string();
            t = if !uploader.is_empty() && !first.to_lowercase().contains(&uploader.to_lowercase()) {
                format!("{uploader} - {first}")
            } else {
                first
            };
        } else if let Some(user) = by_user {
            t = user;
        } else if !uploader.is_empty() {
            t = uploader.clone();
        } else {
            t.clear();
        }
    }

    let raw = if t.is_empty() {
        if uploader.is_empty() {
            "video".to_string()
        } else {
            uploader
        }
    } else {
        t
    };

    raw.chars()
        .map(|c| if "\\/:*?\"<>|".contains(c) { '_' } else { c })
        .take(120)
        .collect()
}

fn parse_formats_single(info: &serde_json::Value) -> Result<Vec<MediaFormat>, String> {
    let safe_title = get_smart_title(info);

    let mut formats: Vec<MediaFormat> = Vec::new();
    let mut seen_urls = std::collections::HashSet::new();

    // Keep all streams (Jul 3–14 Instagram path). YouTube muxed picker filters later.
    if let Some(direct) = info["url"].as_str() {
        let ext = info["ext"].as_str().unwrap_or("mp4");
        seen_urls.insert(direct.to_string());
        let av = av_from_codecs(info.get("vcodec"), info.get("acodec"), direct)
            .unwrap_or(AvKind::Both);
        let filesize = info["filesize"]
            .as_u64()
            .or_else(|| info["filesize_approx"].as_u64());
        let size_str = filesize
            .map(|s| format!(" · {}", crate::util::format_bytes(s)))
            .unwrap_or_default();
        let quality = info["height"].as_u64().map(|height| format!("{height}p ")).unwrap_or_default();
        let label = match av {
            AvKind::Both => format!("{safe_title} — {quality}{ext}{size_str}"),
            AvKind::Video => format!("{safe_title} — {quality}video only {ext}{size_str}"),
            AvKind::Audio => format!("{safe_title} — audio only {ext}{size_str}"),
        };
        formats.push(MediaFormat {
            id: "0".to_string(),
            label,
            url: direct.to_string(),
            ext: format!(".{}", ext.trim_start_matches('.')),
            filesize,
            file_name: None,
            source: None,
            kind: Some("progressive".to_string()),
        });
        if info["formats"].as_array().map_or(true, |a| a.is_empty()) {
            return Ok(formats);
        }
    }

    if let Some(raw) = info["formats"].as_array() {
        for f in raw {
            if !f["url"].is_string() {
                continue;
            }
            let format_url = f["url"].as_str().unwrap();
            if seen_urls.contains(format_url) {
                continue;
            }
            let format_id = f["format_id"].as_str().unwrap_or("");
            if f["ext"] == "mhtml" || f["format_note"] == "storyboard" || format_id.starts_with("sb")
            {
                continue;
            }
            let Some(av) = av_from_codecs(f.get("vcodec"), f.get("acodec"), format_url) else {
                continue;
            };
            let height_label = f["height"].as_u64().map(|height| format!("{height}p"));
            let resolution = height_label.as_deref().or_else(|| f["resolution"].as_str()).unwrap_or("");
            let filesize = f["filesize"]
                .as_u64()
                .or_else(|| f["filesize_approx"].as_u64());
            let ext = f["ext"].as_str().unwrap_or("mp4");
            let size_str = filesize
                .map(|s| format!(" · {}", crate::util::format_bytes(s)))
                .unwrap_or_default();

            let mut parts: Vec<&str> = Vec::new();
            if !resolution.is_empty() && resolution != "audio only" {
                parts.push(resolution);
            }
            match av {
                AvKind::Both => {}
                AvKind::Video => parts.push("video only"),
                AvKind::Audio => parts.push("audio only"),
            }
            parts.push(ext);
            let body = parts.join(" ");
            let label = if size_str.is_empty() {
                format!("{safe_title} — {body}")
            } else {
                format!("{safe_title} — {body}{size_str}")
            };

            let kind = if f["protocol"]
                .as_str()
                .map(|p| p.contains("m3u8") || p.contains("dash"))
                .unwrap_or(false)
            {
                "manifest"
            } else {
                "progressive"
            };

            seen_urls.insert(format_url.to_string());
            formats.push(MediaFormat {
                id: format_id.to_string(),
                label: label.trim().to_string(),
                url: format_url.to_string(),
                ext: format!(".{}", ext.trim_start_matches('.')),
                filesize,
                file_name: None,
                source: None,
                kind: Some(kind.to_string()),
            });
        }
    }

    formats.sort_by(|a, b| b.filesize.unwrap_or(0).cmp(&a.filesize.unwrap_or(0)));
    Ok(formats)
}

#[derive(Clone, Copy)]
enum AvKind {
    Both,
    Video,
    Audio,
}

/// Instagram CDN: `efg` embeds vencode_tag with `dash_…` for silent video-only DASH.
pub fn is_instagram_silent_dash_url(url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(url) else {
        return false;
    };
    let host = parsed.host_str().unwrap_or("").to_lowercase();
    if !(host.contains("instagram.") || host.contains("fbcdn.net") || host.contains("cdninstagram"))
    {
        return false;
    }
    if parsed.path().to_lowercase().contains(".m4a") {
        return false;
    }
    let Some(efg) = parsed
        .query_pairs()
        .find(|(k, _)| k == "efg")
        .map(|(_, v)| v.into_owned())
    else {
        return false;
    };
    use base64::Engine as _;
    let padded = {
        let pad = (4 - (efg.len() % 4)) % 4;
        format!("{efg}{}", "=".repeat(pad))
    };
    let std = padded.replace('-', "+").replace('_', "/");
    base64::engine::general_purpose::STANDARD
        .decode(std.as_bytes())
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .and_then(|metadata| metadata["vencode_tag"].as_str().map(str::to_ascii_lowercase))
        .map(|tag| !tag.starts_with("xpv_progressive.") && !tag.starts_with("xpv_progressive_")
            && tag != "xpv_progressive" && tag.contains("dash_"))
        .unwrap_or(false)
}

fn av_from_codecs(
    vcodec: Option<&serde_json::Value>,
    acodec: Option<&serde_json::Value>,
    url: &str,
) -> Option<AvKind> {
    let has_video = vcodec.and_then(|v| v.as_str()).map(|c| c != "none").unwrap_or(false);
    let has_audio = acodec.and_then(|v| v.as_str()).map(|c| c != "none").unwrap_or(false);
    if has_video || has_audio {
        if has_video && has_audio && is_instagram_silent_dash_url(url) {
            return Some(AvKind::Video);
        }
        return Some(if has_video && has_audio {
            AvKind::Both
        } else if has_video {
            AvKind::Video
        } else {
            AvKind::Audio
        });
    }
    if is_instagram_silent_dash_url(url) {
        return Some(AvKind::Video);
    }
    None
}

#[allow(dead_code)]
fn parse_playlist(output: &str) -> Result<Vec<PlaylistEntry>, String> {
    let info: serde_json::Value = serde_json::from_str(output)
        .map_err(|e| format!("Failed to parse playlist JSON: {e}"))?;

    if info["_type"] != "playlist" {
        return Err("Not a playlist".to_string());
    }

    let entries = info["entries"].as_array().ok_or("No entries in playlist")?;
    let mut out = Vec::new();

    for (i, entry) in entries.iter().enumerate() {
        let entry_url: Option<String> = entry["url"]
            .as_str()
            .map(|s| s.to_string())
            .or_else(|| entry["webpage_url"].as_str().map(|s| s.to_string()))
            .or_else(|| {
                entry["id"].as_str().map(|id| {
                    format!("https://www.youtube.com/watch?v={id}")
                })
            });

        if let Some(url) = entry_url {
            if url.starts_with("http") {
                out.push(PlaylistEntry {
                    url,
                    title: entry["title"].as_str().map(|s| s.to_string()),
                    index: Some(
                        entry["playlist_index"]
                            .as_u64()
                            .map(|i| i as usize)
                            .unwrap_or(i + 1),
                    ),
                });
            }
        }
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    const YOUTUBE_MULTI: &str = include_str!("../tests/fixtures/youtube_multi_format.json");
    const INSTAGRAM_DIRECT: &str = include_str!("../tests/fixtures/instagram_direct.json");
    const YOUTUBE_PLAYLIST: &str = include_str!("../tests/fixtures/youtube_playlist.json");

    #[test]
    fn parse_youtube_formats_filters_storyboard_and_keeps_streams() {
        let formats = parse_formats(YOUTUBE_MULTI, "https://www.youtube.com/watch?v=abc").unwrap();
        let ids: Vec<_> = formats.iter().map(|f| f.id.as_str()).collect();
        assert!(!ids.contains(&"sb0"));
        // Parse keeps split streams; YouTube picker (finalize) drops them.
        assert!(ids.contains(&"18"));
        let picked = finalize_youtube_picker(formats, "https://www.youtube.com/watch?v=abcdefghijk");
        assert!(!picked.iter().any(|f| f.label.contains("video only")));
        assert!(picked.iter().any(|f| f.label.contains("audio only")));
        assert!(picked.iter().any(|f| f.id == "18" || f.id == "best"));
    }

    #[test]
    fn instagram_progressive_embed_is_not_silent_dash() {
        use base64::Engine as _;
        let tag = br#"{"vencode_tag":"xpv_progressive.INSTAGRAM.CLIPS.C3.718.dash_baseline_1_v1"}"#;
        let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(tag);
        let url = format!("https://instagram.example.fna.fbcdn.net/video.mp4?efg={encoded}");
        assert!(!is_instagram_silent_dash_url(&url));
    }

    #[test]
    fn parse_youtube_marks_dash_as_manifest() {
        let json = r#"{
            "title": "Clip",
            "formats": [{
                "format_id": "96",
                "url": "https://example.com/dash.mpd",
                "ext": "mp4",
                "protocol": "http_dash_segments",
                "vcodec": "avc1",
                "acodec": "mp4a",
                "resolution": "1920x1080"
            }]
        }"#;
        let formats = parse_formats(json, "https://youtube.com/watch?v=x").unwrap();
        assert_eq!(formats[0].kind.as_deref(), Some("manifest"));
    }

    #[test]
    fn parse_instagram_prefers_caption_title_and_keeps_progressive() {
        let formats =
            parse_formats(INSTAGRAM_DIRECT, "https://www.instagram.com/reel/AbCd/").unwrap();
        // Jul 3–14 path: keep all rows (including split); progressive muxed still present.
        assert!(!formats.is_empty());
        let progressive = formats.iter().find(|f| f.id == "progressive" || f.url.contains("combined.mp4"));
        assert!(progressive.is_some(), "expected progressive/combined row");
        let progressive = progressive.unwrap();
        assert!(progressive.label.contains("cool_creator") || progressive.label.contains("Sunset"));
    }

    #[test]
    fn finalize_instagram_picker_best_and_audio_only() {
        let formats =
            parse_formats(INSTAGRAM_DIRECT, "https://www.instagram.com/reel/AbCd/").unwrap();
        let out = finalize_instagram_picker(formats);
        assert_eq!(out[0].id, "best");
        assert_eq!(out[0].kind.as_deref(), Some("adaptive"));
        assert!(!out.iter().any(|f| f.label.to_lowercase().contains("video only")));
        // Audio row kept when present in fixture
        assert!(
            out.len() == 1 || out.iter().any(|f| f.label.to_lowercase().contains("audio only"))
        );
    }

    #[test]
    fn finalize_offers_adaptive_best_for_youtube_split_av() {
        let formats = vec![
            MediaFormat {
                id: "dash-v".into(),
                label: "Throwback — video only mp4".into(),
                url: "https://cdn.example/v.mp4".into(),
                ext: ".mp4".into(),
                filesize: None,
            file_name: None,
                source: None,
                kind: Some("progressive".into()),
            },
            MediaFormat {
                id: "dash-a".into(),
                label: "Throwback — audio only m4a".into(),
                url: "https://cdn.example/a.m4a".into(),
                ext: ".m4a".into(),
                filesize: None,
            file_name: None,
                source: None,
                kind: Some("progressive".into()),
            },
        ];
        let out = finalize_youtube_picker(formats, "https://www.youtube.com/watch?v=abcdefghijk");
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].id, "best");
        assert_eq!(out[0].label, "Throwback — Best");
        assert_eq!(out[0].kind.as_deref(), Some("adaptive"));
        assert!(out[0].url.is_empty());
    }

    #[test]
    fn parse_formats_rejects_invalid_json() {
        assert!(parse_formats("{not json", "https://example.com").is_err());
    }

    #[test]
    fn finalize_youtube_picker_adds_best_and_hides_video_only() {
        let raw = vec![
            MediaFormat {
                id: "137".into(),
                label: "Song — 1920x1080 video only webm · 200 MB".into(),
                url: "https://v.example/v".into(),
                ext: ".webm".into(),
                filesize: Some(200_000_000),
            file_name: None,
                source: None,
                kind: Some("progressive".into()),
            },
            MediaFormat {
                id: "18".into(),
                label: "Song — 640x360 video+audio mp4 · 11 MB".into(),
                url: "https://v.example/p".into(),
                ext: ".mp4".into(),
                filesize: Some(11_000_000),
            file_name: None,
                source: None,
                kind: Some("progressive".into()),
            },
            MediaFormat {
                id: "140".into(),
                label: "Song — audio only m4a".into(),
                url: "https://v.example/a".into(),
                ext: ".m4a".into(),
                filesize: None,
            file_name: None,
                source: None,
                kind: Some("progressive".into()),
            },
        ];
        let out = finalize_youtube_picker(raw, "https://www.youtube.com/watch?v=abcdefghijk");
        assert_eq!(out[0].id, "best");
        assert_eq!(out[0].label, "Song — Best");
        assert!(out[0].url.ends_with("#veloce-height=1080"));
        assert!(out.iter().any(|f| f.id == "height-1080"));
        assert!(out.iter().any(|f| f.id == "18"));
        assert!(!out.iter().any(|f| f.id == "137"));
        assert!(out.iter().any(|f| f.id == "140"));
        assert_eq!(out[0].source.as_deref(), Some("youtube"));
    }

    #[test]
    fn parse_height_from_resolution_and_p_label() {
        assert_eq!(parse_height("1920x1080 video+audio"), 1080);
        assert_eq!(parse_height("720p mp4"), 720);
        assert_eq!(parse_height("audio only"), 0);
    }

    #[test]
    fn parse_stderr_error_prefers_youtube_messages() {
        let stderr = "WARNING: foo\nERROR: [youtube] abc: Sign in to confirm you're not a bot";
        assert!(parse_stderr_error(stderr, 1).contains("Sign in"));
    }

    #[test]
    fn parses_stream_progress_with_an_estimated_total() {
        let progress = parse_stream_progress("veloce-progress\t1024\tNA\t4096\t512.7\t6").unwrap();
        assert_eq!(progress.downloaded, 1024);
        assert_eq!(progress.total, 4096);
        assert_eq!(progress.speed_bps, 512);
        assert_eq!(progress.eta_secs, 6);
        assert!(parse_stream_progress("[download] unrelated line").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn drains_both_pipes_before_waiting_for_ytdlp_exit() {
        let child = Command::new("sh")
            .args(["-c", "head -c 131072 /dev/zero >&2; head -c 131072 /dev/zero"])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let output = collect_process_output(child, Duration::from_secs(5), None, None, false).unwrap();
        assert_eq!(output.len(), 131_072);
    }

    #[test]
    fn force_attempts_keep_longer_timeouts_than_prefetch() {
        // force still means "harder / longer tries" — only the race strategy was unified.
        let forced = youtube_attempts(true);
        let soft = youtube_attempts(false);
        assert!(forced.len() >= soft.len());
        assert!(forced[0].timeout_secs >= soft[0].timeout_secs);
        assert!(forced[0].timeout_secs >= 24);
    }

    #[test]
    fn ytdlp_shared_args_includes_node_runtime() {
        let args = ytdlp_shared_args();
        assert_eq!(args, vec!["--js-runtimes", "node"]);
    }

    #[test]
    fn build_args_includes_no_playlist_and_js_runtime() {
        let attempt = YtAttempt {
            cookie_args: vec!["--cookies-from-browser".into(), "chrome".into()],
            extra_args: vec![],
            timeout_secs: 18,
            label: "test".into(),
            allow_playlist: false,
        };
        let args = build_args("https://www.youtube.com/watch?v=x", &attempt);
        assert!(args.contains(&"--no-playlist".to_string()));
        assert!(args.contains(&"--js-runtimes".to_string()));
        assert!(args.contains(&"node".to_string()));
        assert!(args.contains(&"https://www.youtube.com/watch?v=x".to_string()));

        // Non-YouTube URLs also get --js-runtimes node (backend parity).
        let args_non_yt = build_args("https://www.instagram.com/reel/x", &attempt);
        assert!(args_non_yt.contains(&"--js-runtimes".to_string()));
        assert!(args_non_yt.contains(&"node".to_string()));
    }

    #[test]
    fn build_args_omits_no_playlist_when_carousel_allowed() {
        let attempt = YtAttempt {
            cookie_args: vec!["--cookies-from-browser".into(), "chrome".into()],
            extra_args: vec![],
            timeout_secs: 14,
            label: "instagram/chrome".into(),
            allow_playlist: true,
        };
        let args = build_args("https://www.instagram.com/p/abc/", &attempt);
        assert!(!args.contains(&"--no-playlist".to_string()));
    }

    #[test]
    fn parse_formats_expands_instagram_carousel_playlist() {
        const CAROUSEL: &str = include_str!("../tests/fixtures/instagram_carousel.json");
        let formats = parse_formats(CAROUSEL, "https://www.instagram.com/p/abc/").unwrap();
        assert_eq!(formats.len(), 2);
        // Slash in slide marks is sanitized (same as filename-safe stem) → [1_2].
        assert!(formats.iter().any(|f| f.label.contains("[1_2]")));
        assert!(formats.iter().any(|f| f.label.contains("[2_2]")));
        assert!(formats.iter().any(|f| f.url.contains("slide1")));
        assert!(formats.iter().any(|f| f.url.contains("slide2")));
    }

    #[test]
    fn youtube_attempts_include_cookie_browsers_and_player_clients() {
        let attempts = youtube_attempts(false);
        assert!(attempts.len() >= 5);
        assert!(attempts.iter().any(|a| a.label.starts_with("youtube/chrome")));
        assert!(attempts.iter().any(|a| a.label == "youtube/no-cookies"));
        for client in ["android", "ios"] {
            assert!(attempts.iter().take(5).any(|attempt| {
                attempt.cookie_args.is_empty()
                    && attempt.label == format!("youtube/public/{client}")
            }));
        }
    }

    #[test]
    fn parse_playlist_entries() {
        let entries = parse_playlist(YOUTUBE_PLAYLIST).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].url, "https://www.youtube.com/watch?v=abc111");
        assert_eq!(entries[1].title.as_deref(), Some("Second Track"));
    }

    #[test]
    fn parse_playlist_rejects_non_playlist() {
        assert!(parse_playlist(r#"{"_type":"video","title":"solo"}"#).is_err());
    }

    #[test]
    fn list_formats_applies_youtube_picker_to_fixture_json() {
        let parsed = parse_formats(YOUTUBE_MULTI, "https://www.youtube.com/watch?v=abc").unwrap();
        let picked = finalize_youtube_picker(parsed, "https://www.youtube.com/watch?v=abcdefghijk");
        assert!(!picked.is_empty());
        assert_eq!(picked[0].id, "best");
    }
}
