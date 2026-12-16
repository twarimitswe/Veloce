//! Per-piece download with shared positioned writes and buffered reads.

use crate::adaptive::{FailureKind, ServerBackoff};
use crate::discover::retry_after;
use crate::file_io::SharedOutput;
use crate::rate_limit::RateLimiter;
use anyhow::Context;
use futures::StreamExt;
use indicatif::ProgressBar;
use reqwest::header::RANGE;
use reqwest::Client;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::time;

#[cfg(target_os = "linux")]
use crate::io_uring_writer::IoUringEngine;

/// Per-piece metrics collected at download completion.
#[derive(Clone, Debug)]
pub struct PieceMetrics {
    pub piece_idx: usize,
    pub worker: usize,
    pub start_byte: u64,
    pub end_byte: u64,
    /// New bytes transferred in this (final successful) attempt.
    pub bytes_downloaded: u64,
    /// Bytes already on disk when this attempt started (piece-level resume).
    pub resumed_from: u64,
    pub attempt: u8,
    pub duration_secs: f64,
    /// Time from request start to first body byte (includes any DNS, TCP, TLS, and server processing).
    pub ttfb_secs: f64,
    /// Time from first body byte to last body byte (actual data transfer).
    pub transfer_secs: f64,
}

impl PieceMetrics {
    pub fn size(&self) -> u64 {
        self.end_byte - self.start_byte + 1
    }
    /// Transfer speed based on actual data transfer time (excluding TTFB overhead).
    pub fn speed_mbps(&self) -> f64 {
        let t = if self.transfer_secs > 0.001 {
            self.transfer_secs
        } else {
            self.duration_secs.max(0.001)
        };
        self.bytes_downloaded as f64 / 1_048_576.0 / t
    }
}

#[derive(Default)]
pub struct PieceSummary {
    pub count: usize,
    pub slow: usize,
    pub resumed: usize,
    pub retried: usize,
    pub bytes: u64,
    pub ttfb_secs: f64,
    pub transfer_secs: f64,
    pub rows: Vec<PieceMetrics>,
}

impl PieceSummary {
    fn record(&mut self, piece: PieceMetrics) {
        self.count += 1;
        self.slow += usize::from(piece.transfer_secs >= 60.0 || piece.ttfb_secs >= 10.0);
        self.resumed += usize::from(piece.resumed_from > 0);
        self.retried += usize::from(piece.attempt > 1);
        self.bytes += piece.bytes_downloaded;
        self.ttfb_secs += piece.ttfb_secs;
        self.transfer_secs += piece.transfer_secs;

        if self.count <= 24 {
            self.rows.push(piece);
            return;
        }
        if self.count == 25 {
            self.rows.sort_unstable_by(|a, b| b.transfer_secs.total_cmp(&a.transfer_secs));
            self.rows.truncate(12);
        }
        if let Some(slowest_cutoff) = self.rows.iter_mut()
            .min_by(|a, b| a.transfer_secs.total_cmp(&b.transfer_secs))
            .filter(|row| row.transfer_secs < piece.transfer_secs)
        {
            *slowest_cutoff = piece;
        }
    }
}

pub const IDLE_TIMEOUT: Duration = Duration::from_secs(12);
pub const MAX_PIECE_RETRIES: usize = 10;

pub fn failure_kind_from_status(code: u16) -> FailureKind {
    match code {
        403 | 416 => FailureKind::Permanent,
        _ => FailureKind::Transient,
    }
}

/// CDN returned 200 for a Range sub-request — token expired / ranges disabled.
/// Retrying the same URL is almost always useless (MediaFire, signed CDNs).
pub fn is_range_ignored_error(err: &str) -> bool {
    err.contains("ignored Range") || err.contains("200 for sub-range")
}

pub fn failure_kind_from_error(err: &str) -> FailureKind {
    if err.contains("403") || err.contains("410") || err.contains("416")
        || err.contains("MediaFire CDN rejected") || err.contains("Google Drive did not return the file")
        || is_range_ignored_error(err)
        || err.contains("mismatched Content-Range")
        || err.contains("server requested extended Retry-After")
    {
        FailureKind::Permanent
    } else {
        FailureKind::Transient
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn download_piece(
    client: &Client,
    url: &str,
    output: &SharedOutput,
    start: u64,
    end: u64,
    total_size: u64,
    request_range: bool,
    piece_idx: usize,
    worker_id: usize,
    already_done: u64,
    // Bytes already flushed for this piece (survives stall retries).
    piece_written: &AtomicU64,
    flushed: &AtomicU64,
    worker_partial: &AtomicU64,
    bar: &ProgressBar,
    idle_timeout: Duration,
    limiter: &RateLimiter,
    server_backoff: &ServerBackoff,
    slow_reconnect: &AtomicBool,
    read_buffer_bytes: usize,
    metrics: Option<&Mutex<PieceSummary>>,
    attempt: u8,
    #[cfg(target_os = "linux")] mut uring: Option<&mut IoUringEngine>,
) -> anyhow::Result<()> {
    let piece_len = end - start + 1;
    let already_done = already_done.min(piece_len);
    worker_partial.store(already_done, Ordering::Relaxed);
    piece_written.store(already_done, Ordering::Relaxed);
    bar.set_length(piece_len);
    bar.set_position(already_done);

    if already_done >= piece_len {
        return Ok(());
    }

    let range_start = start + already_done;
    let range_str = format!("bytes={}-{}", range_start, end);
    if already_done > 0 {
        crate::elog!(
            "   🧩 Piece [{:.1} MB - {:.1} MB] resume +{:.1} MB ({:.1} MB left)",
            start as f64 / 1_048_576.0,
            end as f64 / 1_048_576.0,
            already_done as f64 / 1_048_576.0,
            (piece_len - already_done) as f64 / 1_048_576.0
        );
    } else {
        crate::elog!("   🧩 Piece [{:.1} MB - {:.1} MB] ({:.1} MB)",
            start as f64 / 1_048_576.0,
            end as f64 / 1_048_576.0,
            piece_len as f64 / 1_048_576.0
        );
    }

    server_backoff.wait().await?;
    let t_req = Instant::now();
    let mut request = client.get(url);
    if request_range {
        request = request.header(RANGE, &range_str);
    }
    let res = request.send().await.map_err(reqwest::Error::without_url)?;
    crate::discover::validate_download_response(url, &res)?;

    let status = res.status();
    let code = status.as_u16();

    if code == 416 {
        anyhow::bail!("range not satisfiable (416)");
    }

    if code == 429 || code == 503 {
        let delay = retry_after(&res).unwrap_or_else(|| {
            Duration::from_secs(2u64 << attempt.saturating_sub(1).min(4))
        });
        if !server_backoff.defer(delay) {
            anyhow::bail!("server requested extended Retry-After ({code}, {}s)", delay.as_secs());
        }
        anyhow::bail!("server busy ({code}); shared retry delay {}s", delay.as_secs_f64());
    }

    if request_range && code == 200 {
        anyhow::bail!("server ignored Range (200 for sub-range)");
    }

    if !status.is_success() {
        anyhow::bail!("bad status {status}");
    }
    if request_range && !matches_requested_range(res.headers(), range_start, end, total_size) {
        anyhow::bail!("server returned a mismatched Content-Range");
    }

    let mut stream = res.bytes_stream();
    let mut t_first_byte: Option<Instant> = None;
    let mut file_offset = range_start;
    let mut buf: Vec<u8> = Vec::with_capacity(read_buffer_bytes);
    let mut piece_done: u64 = already_done;
    let next_milestone = piece_len / 4; // log at 25%, 50%, 75%
    let mut next_milestone_at = ((already_done / next_milestone.max(1)) + 1) * next_milestone.max(1);
    let mut milestone_printed = false;

    let mut total_net_wait = Duration::default();
    let mut total_limit_wait = Duration::default();
    let mut total_disk_wait = Duration::default();
    let mut stream_error = None;
    let mut low_rate_window = None;
    let mut last_commit = Instant::now();

    loop {
        let t_net = Instant::now();
        match time::timeout(idle_timeout, stream.next()).await {
            Err(_) => {
                stream_error = Some(anyhow::anyhow!("stalled: no data for {:?}", idle_timeout));
                break;
            }
            Ok(None) => break,
            Ok(Some(Err(e))) => {
                stream_error = Some(e.without_url().into());
                break;
            }
            Ok(Some(Ok(bytes))) => {
                total_net_wait += t_net.elapsed();
                let _ = t_first_byte.get_or_insert_with(Instant::now);
                let remaining = piece_len.saturating_sub(piece_done);
                if remaining == 0 {
                    break;
                }
                // Cap to piece end so over-long responses cannot corrupt neighbours.
                let take = (bytes.len() as u64).min(remaining) as usize;
                let chunk = &bytes[..take];
                let n = take as u64;
                
                let t_limit = Instant::now();
                limiter.acquire(n).await;
                total_limit_wait += t_limit.elapsed();
                
                buf.extend_from_slice(chunk);

                let checkpoint_due = last_commit.elapsed() >= Duration::from_secs(1);
                if buf.len() >= read_buffer_bytes || checkpoint_due {
                    let wrote = buf.len() as u64;
                    let t_disk = Instant::now();
                    let mut committed = flush_piece_buf(
                        output,
                        file_offset,
                        &mut buf,
                        read_buffer_bytes,
                        #[cfg(target_os = "linux")]
                        &mut uring,
                    )
                    .inspect_err(|_| piece_written.store(already_done, Ordering::Relaxed))?;
                    #[cfg(target_os = "linux")]
                    if checkpoint_due && !committed {
                        if let Some(engine) = uring.as_mut() {
                            engine.flush().inspect_err(|_| piece_written.store(already_done, Ordering::Relaxed))?;
                            committed = true;
                        }
                    }
                    total_disk_wait += t_disk.elapsed();
                    file_offset += wrote;
                    if committed {
                        flushed.store(file_offset - start, Ordering::Release);
                        last_commit = Instant::now();
                    }
                }

                piece_done += n;
                worker_partial.store(piece_done, Ordering::Relaxed);
                piece_written.store(piece_done, Ordering::Relaxed);
                bar.set_position(piece_done);

                if slow_reconnect.load(Ordering::Relaxed) && piece_len - piece_done >= 256 * 1024 {
                    let (started, initial_bytes) = *low_rate_window.get_or_insert((Instant::now(), piece_done));
                    let elapsed = started.elapsed();
                    if elapsed >= Duration::from_secs(12) {
                        let moved = piece_done - initial_bytes;
                        let rate = moved as f64 / elapsed.as_secs_f64();
                        low_rate_window = Some((Instant::now(), piece_done));
                        if moved >= 64 * 1024 && rate <= 64.0 * 1024.0
                            && slow_reconnect.swap(false, Ordering::AcqRel)
                        {
                            stream_error = Some(anyhow::anyhow!(
                                "sustained low throughput ({:.0} KiB/s); reconnecting once from the saved offset",
                                rate / 1024.0
                            ));
                            break;
                        }
                    }
                }

                while piece_done >= next_milestone_at && next_milestone > 0 {
                    let pct = (piece_done as f64 / piece_len as f64) * 100.0;
                    if !crate::logutil::is_quiet() {
                        crate::elog!(
                            "   📦 Piece {} progress: {:.0}% ({:.1} MB / {:.1} MB) | net_wait: {:?}, limit_wait: {:?}, disk_wait: {:?}",
                            piece_idx, pct,
                            piece_done as f64 / 1_048_576.0,
                            piece_len as f64 / 1_048_576.0,
                            total_net_wait, total_limit_wait, total_disk_wait
                        );
                    }
                    milestone_printed = true;
                    next_milestone_at += next_milestone;
                }

                if piece_done >= piece_len {
                    break;
                }
            }
        }
    }

    // Clear the in-place progress line so the "✅ Piece complete" lands cleanly.
    if milestone_printed && !crate::logutil::is_quiet() {
        eprintln!();
    }

    if !buf.is_empty() {
        flush_piece_buf(
            output,
            file_offset,
            &mut buf,
            read_buffer_bytes,
            #[cfg(target_os = "linux")]
            &mut uring,
        )
        .inspect_err(|_| piece_written.store(already_done, Ordering::Relaxed))?;
    }

    // Flush any remaining batched writes to ensure all data is visible
    // to the kernel page cache before we report the piece as complete.
    #[cfg(target_os = "linux")]
    if let Some(engine) = uring.as_mut() {
        engine.flush().inspect_err(|_| piece_written.store(already_done, Ordering::Relaxed))?;
    }
    flushed.store(piece_done, Ordering::Release);
    if let Some(error) = stream_error {
        return Err(error);
    }

    let t_done = Instant::now();
    let duration_secs = (t_done - t_req).as_secs_f64();
    let ttfb_secs = t_first_byte
        .map(|t| (t - t_req).as_secs_f64())
        .unwrap_or(duration_secs);
    let transfer_secs = duration_secs - ttfb_secs;

    let bytes_dl = piece_done.saturating_sub(already_done);
    let xfer_speed = bytes_dl as f64 / 1_048_576.0 / transfer_secs.max(0.001);
    crate::elog!(
        "   ✅ Piece [{:.1} MB - {:.1} MB] complete ({}) — TTFB {:5.2}s — Xfer {:5.2}s — {:5.1} MB/s",
        start as f64 / 1_048_576.0,
        end as f64 / 1_048_576.0,
        format_bytes(piece_len),
        ttfb_secs,
        transfer_secs,
        xfer_speed
    );

    if let Some(summary) = metrics {
        bar.set_message(format!("#{piece_idx} T{ttfb_secs:.2}s+X{transfer_secs:.2}s"));
        summary.lock().unwrap().record(PieceMetrics {
            piece_idx,
            worker: worker_id,
            start_byte: start,
            end_byte: end,
            bytes_downloaded: bytes_dl,
            resumed_from: already_done,
            attempt,
            duration_secs,
            ttfb_secs,
            transfer_secs,
        });
    }

    Ok(())
}

fn matches_requested_range(headers: &reqwest::header::HeaderMap, start: u64, end: u64, total: u64) -> bool {
    headers.get(reqwest::header::CONTENT_RANGE)
        .and_then(|header| header.to_str().ok())
        .and_then(|value| value.strip_prefix("bytes "))
        .and_then(|value| value.split_once('/'))
        .filter(|(_, size)| *size == "*" || size.parse::<u64>().ok() == Some(total))
        .and_then(|(range, _)| range.split_once('-'))
        .and_then(|(first, last)| Some((first.parse::<u64>().ok()?, last.parse::<u64>().ok()?)))
        .is_some_and(|(first, last)| first == start && last >= first && last <= end)
}

fn flush_piece_buf(
    output: &SharedOutput,
    file_offset: u64,
    buf: &mut Vec<u8>,
    read_buffer_bytes: usize,
    #[cfg(target_os = "linux")] uring: &mut Option<&mut IoUringEngine>,
) -> anyhow::Result<bool> {
    #[cfg(target_os = "linux")]
    if let Some(engine) = uring.as_deref_mut() {
        let owned = std::mem::replace(buf, Vec::with_capacity(read_buffer_bytes));
        engine
            .write_at_owned(file_offset, owned)
            .context("disk write")?;
        return Ok(engine.pending_count() == 0);
    }
    let _ = read_buffer_bytes;
    output.write_at(file_offset, buf).context("disk write")?;
    buf.clear();
    Ok(true)
}

pub fn format_bytes(bytes: u64) -> String {
    if bytes >= 1_048_576 {
        format!("{:.1} MB", bytes as f64 / 1_048_576.0)
    } else if bytes >= 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else {
        format!("{} B", bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn piece_summary_bounds_rows_and_accounts_for_unsampled_pieces() {
        let mut summary = PieceSummary::default();
        for i in 0..100 {
            summary.record(PieceMetrics {
                piece_idx: i,
                worker: 0,
                start_byte: 0,
                end_byte: 10,
                bytes_downloaded: 10,
                resumed_from: u64::from(i == 0),
                attempt: if i == 0 { 2 } else { 1 },
                duration_secs: i as f64 + 1.0,
                ttfb_secs: 1.0,
                transfer_secs: i as f64,
            });
            assert_eq!(summary.rows.len(), if i < 24 { i + 1 } else { 12 });
        }
        assert!(summary.rows.iter().all(|row| row.piece_idx >= 88));
        assert_eq!((summary.count, summary.resumed, summary.retried, summary.slow), (100, 1, 1, 40));
        assert_eq!(summary.bytes, 1000);
    }

    #[test]
    fn status_failure_classification() {
        assert_eq!(failure_kind_from_status(403), FailureKind::Permanent);
        assert_eq!(failure_kind_from_status(503), FailureKind::Transient);
    }

    #[test]
    fn range_ignored_is_permanent() {
        assert!(is_range_ignored_error(
            "server ignored Range (200 for sub-range)"
        ));
        assert_eq!(
            failure_kind_from_error("server ignored Range (200 for sub-range)"),
            FailureKind::Permanent
        );
    }
}
