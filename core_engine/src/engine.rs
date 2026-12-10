//! Download orchestration — workers, progress, resume persistence.

#[cfg(target_os = "linux")]
use crate::io_uring_writer::IoUringEngine;

use crate::adaptive::{AdaptiveController, FailureKind, ServerBackoff};
use crate::args::EngineArgs;
use crate::discover::{build_http_client, discover, discover_resume_quick, supports_ranges, DiscoveryBusy, DriveDownloadRejected};
use crate::download::{
    download_piece, failure_kind_from_error, format_bytes, is_range_ignored_error, PieceMetrics,
    IDLE_TIMEOUT, MAX_PIECE_RETRIES,
};
use crate::file_io::{available_space, SharedOutput};
use crate::piece::{adaptive_piece_size, piece_ranges};
use crate::profiles::ProfileStore;
use crate::probe::probe_optimal_threads;
use crate::rate_limit::RateLimiter;
use crate::resume::{
    ensure_sidecar_dir, resolve_done_path, resolve_state_path, validators_match, ResumeState,
};
use crossbeam_queue::SegQueue;
use indicatif::{MultiProgress, ProgressBar, ProgressDrawTarget, ProgressStyle};
use serde_json::json;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::Notify;
use tokio::time::{sleep, Duration};

const SAFETY_MARGIN: u64 = 32 * 1024 * 1024;
const RESUME_INTERVAL_MS: u64 = 2000;
/// Stagger first requests so CDN rate-limits don't trip; keep short so TTFB stays low.
const STAGGER_MS: u64 = 25;

async fn pause_signal() {
    #[cfg(unix)]
    if let Ok(mut signal) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
        signal.recv().await;
        return;
    }
    std::future::pending::<()>().await;
}

pub async fn run_download(args: EngineArgs) -> Result<(), Box<dyn std::error::Error>> {
    let args = args.normalize();
    crate::logutil::set_quiet(args.quiet);

    // SSRF guard on the initial URL (redirects also checked in the HTTP client).
    crate::safety::is_safe_download_url(&args.url).map_err(|e| e)?;

    let resolved_save = crate::safety::resolve_save_path(args.base_dir.as_deref(), &args.save_path)
        .map_err(|e| e)?;
    let mut args = args;
    args.save_path = resolved_save.to_string_lossy().to_string();

    // YouTube/DASH CDNs often embed `range=0-N` in the URL. Discovering against that
    // URL reports N+1 as total_size → engine "completes" a truncated slice.
    let normalized = crate::urlutil::normalize_download_url(&args.url);
    if normalized != args.url {
        crate::elog!(
            "   🔧 Stripped embedded range= from URL (was {}…)",
            args.url.chars().take(96).collect::<String>()
        );
        args.url = normalized;
    }

    let start_time = Instant::now();
    let path = Path::new(&args.save_path);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }

    crate::elog!("");
    crate::elog!("━━━ [1/5] Initializing ───────────────────────────── +0.00s");

    let profiles = ProfileStore::load(args.profiles_path.as_deref().map(Path::new));
    let host_profile = profiles.match_host(&args.url);
    let thread_ceiling = profiles.thread_ceiling(&args.url, args.threads) as usize;
    let url_host = url::Url::parse(&args.url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_string()))
        .unwrap_or_else(|| "?".into());
    crate::atune_log!(
        start_time.elapsed(),
        "INIT host={} cli_threads={} profile_threads={:?} profile_piece_mb={:?} effective_ceiling={} auto_tune={} no_auto_tune={} quiet={}",
        url_host,
        args.threads,
        host_profile.threads,
        host_profile.piece_mb,
        thread_ceiling,
        args.auto_tune,
        args.no_auto_tune,
        args.quiet
    );
    crate::elog!(
        "   📋 Thread ceiling: {} (cli={}, profile={:?})",
        thread_ceiling,
        args.threads,
        host_profile.threads
    );

    let client = Arc::new(build_http_client(
        thread_ceiling,
        args.referer.as_deref(),
        args.origin.as_deref(),
    )?);
    crate::elog!(
        "   🌐 HTTP client ready (pool: {}, referer: {})",
        thread_ceiling,
        args.referer.as_deref().unwrap_or("none")
    );
    let t_init = start_time.elapsed();

    crate::elog!("");
    crate::elog!(
        "━━━ [2/5] Discovering file ───────────────────────── +{}.{:02}s",
        t_init.as_secs(),
        t_init.subsec_millis() / 10
    );

    // Peek resume state before discovery — prefer a fast ranged probe over HEAD.
    let state_path_buf = resolve_state_path(path);
    let _ = ensure_sidecar_dir(path);
    let peeked_resume = if path.exists() && state_path_buf.exists() {
        ResumeState::load(&state_path_buf).filter(|s| s.total_size > 0 && s.piece_size > 0)
    } else {
        None
    };

    let discovery = if let Some(ref peeked) = peeked_resume {
        match discover_resume_quick(&client, &args.url, peeked.total_size).await {
            Ok(d) => d,
            Err(e) => {
                if e.downcast_ref::<DiscoveryBusy>().is_some()
                    || e.downcast_ref::<DriveDownloadRejected>().is_some()
                    || (url_host.ends_with(".mediafire.com")
                        && failure_kind_from_error(&e.to_string()) == FailureKind::Permanent)
                {
                    return Err(e.into());
                }
                crate::elog!("   ⚠️  Resume quick-probe failed ({e}); full discovery…");
                discover(&client, &args.url).await?
            }
        }
    } else {
        discover(&client, &args.url).await?
    };
    let total_size = discovery.total_size;
    if total_size == 0 {
        return Err("Discovered file size is zero".into());
    }
    if total_size > crate::safety::MAX_FILE_BYTES {
        return Err(format!(
            "File too large ({} bytes > {} byte limit)",
            total_size,
            crate::safety::MAX_FILE_BYTES
        )
        .into());
    }
    crate::elog!(
        "   ✅ Discovery complete: {} bytes ({:.1} MB)",
        total_size,
        total_size as f64 / 1_048_576.0
    );
    let t_discover = start_time.elapsed();

    // Resume / done markers live in `{parent}/.veloce/` (hidden), not beside the media file.
    let sidecar = resolve_done_path(path);
    if sidecar.exists() && !state_path_buf.exists() {
        // Integrity: sidecar alone is not enough — file must exist and match size.
        let complete = path.exists()
            && std::fs::metadata(path)
                .map(|m| m.len() == total_size)
                .unwrap_or(false);
        if complete {
            crate::elog!("   ✅ Already complete (sidecar + matching size).");
            println!(
                "{}",
                json!({
                    "type": "already_exists",
                    "downloaded": total_size,
                    "total": total_size,
                    "elapsed_secs": 0
                })
            );
            return Ok(());
        }
        if path.exists() {
            return Err("The saved file and current download have different sizes. The original file was kept.".into());
        }
        let _ = std::fs::remove_file(&sidecar);
    }

    let state_path = state_path_buf.as_path();

    let resume_state: Option<ResumeState> = peeked_resume.filter(|s| {
        s.total_size == total_size
            && s.piece_size > 0
            && crate::safety::validate_discovery_size(total_size, s.piece_size).is_ok()
            && s.completed.len() == total_size.div_ceil(s.piece_size) as usize
            && std::fs::metadata(path).is_ok_and(|meta| meta.len() == total_size)
            && validators_match(s, &discovery.etag, &discovery.last_modified)
    });

    eprintln!("");
    eprintln!("━━━ [3/5] Preparing download ──────────────────── +{}.{:02}s",
        t_discover.as_secs(), t_discover.subsec_millis() / 10
    );

    // Ranges are independent of worker count: 1 connection can still fetch
    // many small pieces sequentially (critical for MediaFire resume). Never
    // gate ranges_ok on thread_ceiling — that forced one giant piece when
    // the MediaFire profile set threads=1.
    let ranges_ok = match discovery.ranges_hint {
        Some(v) => v,
        None => supports_ranges(&client, &args.url).await,
    };
    if std::fs::metadata(path).is_ok_and(|meta| meta.len() > 0)
        && !resume_state.as_ref().is_some_and(|state| {
            ranges_ok || state.completed.iter().all(|done| *done)
        })
    {
        return Err("This link cannot safely resume the saved file. The original file and its checkpoint were kept.".into());
    }

    let piece_size: u64;
    let completed_init: Vec<bool>;
    let mut partial_init = Vec::new();
    let output: SharedOutput;

    if let Some(state) = resume_state.filter(|state| ranges_ok || state.completed.len() == 1) {
        piece_size = state.piece_size;
        completed_init = state.completed;
        if ranges_ok {
            partial_init = state.partial;
        }
        output = SharedOutput::open_existing(path)?;
        let done = completed_init.iter().filter(|c| **c).count();
        eprintln!("   🔄 Resume state found: {}/{} pieces already complete ({:.1}%)",
            done, completed_init.len(),
            (done as f64 / completed_init.len() as f64) * 100.0
        );
        eprintln!("   📐 Piece size: {} bytes ({:.1} MB)", piece_size, piece_size as f64 / 1_048_576.0);
    } else {
        eprintln!("   🆕 Fresh download — no resume state found");
        let _ = std::fs::remove_file(state_path);

        eprintln!(
            "   📐 Range requests: {}",
            if ranges_ok {
                if thread_ceiling <= 1 {
                    "supported ✓ (1 connection, multi-piece sequential)"
                } else {
                    "supported ✓"
                }
            } else {
                "NOT supported — single full-file stream"
            }
        );

        let profile_piece = profiles.piece_bytes(&args.url);
        piece_size = if !ranges_ok {
            crate::elog!("   📐 Piece size: {} B (entire file — no ranges)", total_size);
            total_size.max(1)
        } else if args.piece_size_bytes > 0 {
            crate::elog!("   📐 Piece size: {} B (from args)", args.piece_size_bytes);
            args.piece_size_bytes
        } else {
            let ps = adaptive_piece_size(total_size, profile_piece);
            crate::elog!("   📐 Piece size: {} B ({:.1} MB) (adaptive)", ps, ps as f64 / 1_048_576.0);
            ps
        };
        crate::safety::validate_discovery_size(total_size, piece_size).map_err(|e| e)?;

        if let Some(avail) = available_space(path) {
            eprintln!("   💾 Free space: {} MB", avail as f64 / 1_048_576.0);
            if avail < total_size.saturating_add(SAFETY_MARGIN) {
                println!(
                    "{}",
                    json!({
                        "type": "fatal",
                        "error": format!(
                            "Insufficient disk space: need {:.1} MB, only {:.1} MB free.",
                            total_size as f64 / 1048576.0,
                            avail as f64 / 1048576.0
                        )
                    })
                );
                std::process::exit(1);
            }
        }

        completed_init = vec![false; piece_ranges(total_size, piece_size).len()];
        if ranges_ok {
            crate::resume::save_bitmap_atomic(
                state_path, piece_size, total_size, &discovery.etag, &discovery.last_modified,
                &completed_init.iter().map(|_| AtomicBool::new(false)).collect::<Vec<_>>(), &[],
            )?;
        }
        output = SharedOutput::create_or_open(path, true)?;
        let t_alloc = Instant::now();
        eprintln!(
            "   💾 Reserving file size {} ({:.1} MB)…",
            total_size,
            total_size as f64 / 1_048_576.0
        );
        output.preallocate(total_size)?;
        eprintln!(
            "   💾 Size reserved in {:.2}s (sparse) — ready to download",
            t_alloc.elapsed().as_secs_f64()
        );
    }

    let pieces: Arc<Vec<(u64, u64)>> = Arc::new(piece_ranges(total_size, piece_size));
    let num_pieces = pieces.len();
    eprintln!("   🧩 Pieces:     {} total ({} bytes each)", num_pieces, piece_size);

    let effective_ceiling = std::cmp::min(thread_ceiling.max(1), pieces.len().max(1));
    // Defense in depth: MediaFire / signed CDNs must not run mid-download AIMD
    // even if the coordinator forgot --no-auto-tune.
    let host_blocks_auto_tune = url_host.contains("mediafire.com");
    let auto_tune = args.auto_tune && !args.no_auto_tune && !host_blocks_auto_tune;
    if host_blocks_auto_tune && (args.auto_tune && !args.no_auto_tune) {
        crate::atune_log!(
            start_time.elapsed(),
            "FORCE_NO_AUTO_TUNE host={} reason=mediafire_cdn_range_tokens",
            url_host
        );
    }
    crate::atune_log!(
        start_time.elapsed(),
        "PREPARE pieces={} piece_size={}B profile_ceiling={} piece_capped_ceiling={} auto_tune_enabled={}",
        num_pieces,
        piece_size,
        thread_ceiling,
        effective_ceiling,
        auto_tune
    );
    // Small files can finish before a bandwidth probe pays for itself.
    let initial_connections = if auto_tune && effective_ceiling > 1 && total_size > 32 * 1024 * 1024 {
        let tuned = probe_optimal_threads(
            &client,
            &args.url,
            effective_ceiling,
            piece_size,
            start_time,
        )
        .await;
        eprintln!("   📊 Auto-tune selected {tuned} connections (ceiling {effective_ceiling}).");
        crate::atune_log!(
            start_time.elapsed(),
            "PROBE_DONE probed_ceiling={} selected={} (below_ceiling={})",
            effective_ceiling,
            tuned,
            tuned < effective_ceiling
        );
        tuned
    } else {
        let reason = if !auto_tune { "disabled" } else if effective_ceiling == 1 { "single_worker" } else { "small_file" };
        crate::atune_log!(
            start_time.elapsed(),
            "PROBE_SKIP reason={} initial_connections={}",
            reason,
            effective_ceiling
        );
        effective_ceiling
    };

    let piece_metrics: Arc<SegQueue<PieceMetrics>> = Arc::new(SegQueue::new());
    let adaptive = Arc::new(AdaptiveController::new(effective_ceiling));
    adaptive.set_limit(initial_connections);
    let queue: Arc<SegQueue<usize>> = Arc::new(SegQueue::new());
    let notify = Arc::new(Notify::new());
    let slot_notify = Arc::new(Notify::new());
    let completed: Arc<Vec<AtomicBool>> = Arc::new(
        completed_init
            .iter()
            .map(|c| AtomicBool::new(*c))
            .collect(),
    );
    let attempts: Arc<Vec<AtomicU8>> = Arc::new((0..pieces.len()).map(|_| AtomicU8::new(0)).collect());

    let mut baseline_bytes = 0u64;
    let mut remaining_count = 0usize;
    for i in 0..pieces.len() {
        let (start, end) = pieces[i];
        if completed_init[i] {
            baseline_bytes += end - start + 1;
        } else {
            queue.push(i);
            remaining_count += 1;
        }
    }

    let completed_bytes = Arc::new(AtomicU64::new(baseline_bytes));
    let remaining = Arc::new(AtomicUsize::new(remaining_count));
    let completed_count = Arc::new(AtomicU64::new((pieces.len() - remaining_count) as u64));
    let had_failure = Arc::new(AtomicBool::new(false));
    let failed_count = Arc::new(AtomicU64::new(0));
    let retry_count = Arc::new(AtomicU64::new(0));
    let stall_count = Arc::new(AtomicU64::new(0));
    let busy_count = Arc::new(AtomicU64::new(0)); // 429/503
    let range_ignored_count = Arc::new(AtomicU64::new(0));
    /// After this many "ignored Range" failures, abort — CDN token is dead.
    const RANGE_IGNORED_ABORT_AFTER: u64 = 3;
    let abort_download = Arc::new(AtomicBool::new(false));
    let peak_speed_bps = Arc::new(AtomicU64::new(0));
    let worker_partial: Arc<Vec<AtomicU64>> =
        Arc::new((0..effective_ceiling).map(|_| AtomicU64::new(0)).collect());
    let mut prefixes = vec![0u64; pieces.len()];
    for (index, bytes) in partial_init {
        if let Some(&(start, end)) = pieces.get(index) {
            if !completed_init[index] && bytes < end - start + 1 {
                prefixes[index] = bytes;
            }
        }
    }
    let partial_bytes: u64 = prefixes.iter().sum();
    if partial_bytes > 0 {
        eprintln!("   🔄 Restored {} from partial ranges", format_bytes(partial_bytes));
    }
    let piece_written: Arc<Vec<AtomicU64>> = Arc::new(prefixes.iter().copied().map(AtomicU64::new).collect());
    let flushed: Arc<Vec<AtomicU64>> = Arc::new(prefixes.into_iter().map(AtomicU64::new).collect());
    let limiter = Arc::new(RateLimiter::new(args.max_rate));
    let server_backoff = Arc::new(ServerBackoff::default());
    let slow_reconnect = Arc::new(AtomicBool::new(
        ranges_ok && args.max_rate == 0
            && (url_host == "googlevideo.com" || url_host.ends_with(".googlevideo.com")),
    ));
    let output = Arc::new(output);

    println!(
        "{}",
        json!({
            "type": "info",
            "threads": initial_connections,
            "chunk_size_bytes": piece_size,
            "total_size_bytes": total_size,
            "pieces": pieces.len(),
            "auto_tune": auto_tune,
        })
    );

    let t_prep = start_time.elapsed();

    eprintln!("");
    eprintln!("━━━ [4/5] Downloading ──────────────────────────── +{}.{:02}s",
        t_prep.as_secs(), t_prep.subsec_millis() / 10
    );
    if !ranges_ok && thread_ceiling > 1 {
        eprintln!("   ⚠️  Single connection — no parallel download (server does not support range requests)");
    }
    eprintln!("   🚀 Starting {} worker(s) for {} piece(s)", effective_ceiling, num_pieces);
    eprintln!("   📊 Progress: ████████████████████████████████████ 0%");

    let mp = Arc::new(if args.quiet {
        MultiProgress::with_draw_target(ProgressDrawTarget::hidden())
    } else {
        MultiProgress::new()
    });
    let header_style = ProgressStyle::with_template(
        "{spinner:.cyan} [{elapsed_precise}] [{wide_bar:.cyan/blue}] {bytes}/{total_bytes} | {binary_bytes_per_sec} | ETA {eta} {msg}",
    )
    .unwrap()
    .progress_chars("█▇▆▅▄▃▂▁░");
    let conn_style = ProgressStyle::with_template(
        " C{prefix:>2} [{bar:16.green/black}] {percent:>3}% {bytes:>8}/{total_bytes} {msg}",
    )
    .unwrap()
    .progress_chars("█░░");

    let header_bar = mp.add(ProgressBar::new(total_size));
    header_bar.set_style(header_style);
    header_bar.set_position(baseline_bytes + partial_bytes);

    let conn_bars: Arc<Vec<ProgressBar>> = Arc::new(
        (0..effective_ceiling)
            .map(|w| {
                let b = mp.add(ProgressBar::new(piece_size));
                b.set_style(conn_style.clone());
                b.set_prefix(format!("{w}"));
                b
            })
            .collect(),
    );

    let read_buf = args.read_buffer_bytes.max(64 * 1024);
    let mut handles = vec![];

    for w in 0..effective_ceiling {
        let piece_metrics = Arc::clone(&piece_metrics);
        let client = Arc::clone(&client);
        let url = args.url.clone();
        let output = Arc::clone(&output);
        let queue = Arc::clone(&queue);
        let pieces = Arc::clone(&pieces);
        let completed = Arc::clone(&completed);
        let attempts = Arc::clone(&attempts);
        let remaining = Arc::clone(&remaining);
        let completed_bytes = Arc::clone(&completed_bytes);
        let completed_count = Arc::clone(&completed_count);
        let adaptive = Arc::clone(&adaptive);
        let had_failure = Arc::clone(&had_failure);
        let failed_count = Arc::clone(&failed_count);
        let retry_count = Arc::clone(&retry_count);
        let stall_count = Arc::clone(&stall_count);
        let busy_count = Arc::clone(&busy_count);
        let range_ignored_count = Arc::clone(&range_ignored_count);
        let abort_download = Arc::clone(&abort_download);
        let worker_partial = Arc::clone(&worker_partial);
        let piece_written = Arc::clone(&piece_written);
        let flushed = Arc::clone(&flushed);
        let conn_bars = Arc::clone(&conn_bars);
        let limiter = Arc::clone(&limiter);
        let server_backoff = Arc::clone(&server_backoff);
        let slow_reconnect = Arc::clone(&slow_reconnect);
        let notify = Arc::clone(&notify);
        let slot_notify = Arc::clone(&slot_notify);
        let stagger = !args.no_stagger;
        let download_start = start_time;

        handles.push(tokio::spawn(async move {
            if stagger {
                sleep(Duration::from_millis(STAGGER_MS * w as u64)).await;
            }

            // Each worker gets its own io_uring engine so writes
            // to disjoint file offsets are never serialised.
            // Created once per worker, reused for every piece.
            #[cfg(target_os = "linux")]
            let mut uring = IoUringEngine::try_new(&output.inner, 64)
                .ok()
                .flatten();

            loop {
                if abort_download.load(Ordering::Acquire) {
                    break;
                }
                let idx = match queue.pop() {
                    Some(i) => i,
                    None => {
                        if remaining.load(Ordering::Acquire) == 0
                            || abort_download.load(Ordering::Acquire)
                        {
                            break;
                        }
                        // Zero-wait blocking: notify_one() from re-pushed pieces
                        // wakes us immediately. 1s safety timeout prevents deadlock
                        // if remaining hits 0 between our check and the .notified() call.
                        tokio::select! {
                            _ = notify.notified() => {},
                            _ = sleep(Duration::from_millis(1000)) => {},
                        }
                        continue;
                    }
                };

                let wait_limit = adaptive.current_limit();
                let mut wait_ticks = 0u32;
                while !adaptive.try_acquire_slot() {
                    wait_ticks += 1;
                    if wait_ticks == 1 || wait_ticks % 20 == 0 {
                        crate::atune_log!(
                            download_start.elapsed(),
                            "SLOT_WAIT worker={} piece={} limit={} active={} ceiling={} waited_ms~{}",
                            w,
                            idx,
                            adaptive.current_limit(),
                            adaptive.active_slots(),
                            adaptive.ceiling(),
                            wait_ticks * 1000
                        );
                    }
                    tokio::select! {
                        _ = slot_notify.notified() => {},
                        _ = sleep(Duration::from_millis(1000)) => {},
                    }
                }
                if wait_ticks > 0 {
                    crate::atune_log!(
                        download_start.elapsed(),
                        "SLOT_GOT worker={} piece={} after_waits={} limit_was={} limit_now={} (below_ceiling={})",
                        w,
                        idx,
                        wait_ticks,
                        wait_limit,
                        adaptive.current_limit(),
                        adaptive.current_limit() < adaptive.ceiling()
                    );
                }

                let (start, end) = pieces[idx];
                let piece_len = end - start + 1;
                let bar = &conn_bars[w];
                bar.set_message(""); // clear timing from previous piece
                let already = if ranges_ok { flushed[idx].load(Ordering::Acquire) } else { 0 };
                let request_range = ranges_ok && (piece_len < total_size || already > 0);
                let attempt_n = attempts[idx].load(Ordering::Relaxed).saturating_add(1);
                let res = download_piece(
                    &client,
                    &url,
                    &output,
                    start,
                    end,
                    total_size,
                    request_range,
                    idx,
                    w,
                    already,
                    &piece_written[idx],
                    &flushed[idx],
                    &worker_partial[w],
                    bar,
                    IDLE_TIMEOUT,
                    &limiter,
                    &server_backoff,
                    &slow_reconnect,
                    read_buf,
                    Some(&piece_metrics),
                    attempt_n,
                    #[cfg(target_os = "linux")]
                    uring.as_mut(),
                )
                .await;

                adaptive.release_slot();
                slot_notify.notify_one();

                let written = piece_written[idx].load(Ordering::Relaxed);
                let full = res.is_ok() && written == piece_len;
                worker_partial[w].store(0, Ordering::Relaxed);

                if full {
                    completed[idx].store(true, Ordering::Relaxed);
                    flushed[idx].store(0, Ordering::Relaxed);
                    // Move bytes from in-piece progress into completed_bytes.
                    piece_written[idx].store(0, Ordering::Relaxed);
                    completed_bytes.fetch_add(piece_len, Ordering::Relaxed);
                    if remaining.fetch_sub(1, Ordering::Release) == 1 {
                        notify.notify_waiters();
                    }
                    completed_count.fetch_add(1, Ordering::Relaxed);
                    let recovered = if adaptive.current_limit() < initial_connections && server_backoff.can_increase() {
                        adaptive.on_success()
                    } else {
                        None
                    };
                    if let Some((old, new)) = recovered {
                        crate::atune_log!(
                            download_start.elapsed(),
                            "AIMD_UP reason=piece_ok worker={} piece={} limit {}→{} ceiling={} (recovered_toward_ceiling={})",
                            w,
                            idx,
                            old,
                            new,
                            adaptive.ceiling(),
                            new == adaptive.ceiling()
                        );
                    }
                } else {
                    let n = attempts[idx].fetch_add(1, Ordering::Relaxed) as usize + 1;
                    retry_count.fetch_add(1, Ordering::Relaxed);
                    let err_s = res.as_ref().err().map(|e| e.to_string()).unwrap_or_default();
                    if err_s.contains("stalled") {
                        stall_count.fetch_add(1, Ordering::Relaxed);
                    }
                    if err_s.contains("429") || err_s.contains("503") || err_s.contains("server busy") {
                        busy_count.fetch_add(1, Ordering::Relaxed);
                    }
                    let range_ignored = is_range_ignored_error(&err_s);
                    if range_ignored {
                        let n_ign = range_ignored_count.fetch_add(1, Ordering::SeqCst) + 1;
                        crate::atune_log!(
                            download_start.elapsed(),
                            "RANGE_IGNORED worker={} piece={} count={}/{} — CDN likely expired token / stopped ranges",
                            w,
                            idx,
                            n_ign,
                            RANGE_IGNORED_ABORT_AFTER
                        );
                        if n_ign >= RANGE_IGNORED_ABORT_AFTER
                            && !abort_download.swap(true, Ordering::SeqCst)
                        {
                            eprintln!(
                                "   ❌ Aborting: server ignored Range {}× (CDN token expired or ranges disabled). Cancel and retry so Veloce can refresh the download URL.",
                                n_ign
                            );
                            crate::atune_log!(
                                download_start.elapsed(),
                                "ABORT reason=range_ignored_storm count={}",
                                n_ign
                            );
                            // Drop queued work as failed so remaining can reach 0.
                            while queue.pop().is_some() {
                                failed_count.fetch_add(1, Ordering::Relaxed);
                                if remaining.fetch_sub(1, Ordering::Release) == 1 {
                                    notify.notify_waiters();
                                }
                            }
                            had_failure.store(true, Ordering::Relaxed);
                            notify.notify_waiters();
                        }
                    }
                    let kind = failure_kind_from_error(&err_s);
                    if kind == FailureKind::Permanent && !range_ignored {
                        abort_download.store(true, Ordering::Release);
                        notify.notify_waiters();
                    }

                    if let Err(e) = &res {
                        eprintln!("[C{w}] piece {idx} failed (attempt {n}/{MAX_PIECE_RETRIES}): {e}");
                    } else {
                        eprintln!("[C{w}] piece {idx} short read (attempt {n}/{MAX_PIECE_RETRIES})");
                    }

                    // Range-ignored: do not retry the same dead CDN URL 10×.
                    let give_up = n >= MAX_PIECE_RETRIES
                        || kind == FailureKind::Permanent
                        || abort_download.load(Ordering::Acquire);

                    if give_up {
                        if range_ignored && n < MAX_PIECE_RETRIES {
                            eprintln!(
                                "[C{w}] piece {idx} permanently failed (Range ignored — no retry)"
                            );
                        } else if n >= MAX_PIECE_RETRIES {
                            eprintln!("[C{w}] piece {idx} permanently failed");
                        }
                        had_failure.store(true, Ordering::Relaxed);
                        failed_count.fetch_add(1, Ordering::Relaxed);
                        if remaining.fetch_sub(1, Ordering::Release) == 1 {
                            notify.notify_waiters();
                        }
                        if let Some((old, new)) = adaptive.on_failure(FailureKind::Permanent) {
                            crate::atune_log!(
                                download_start.elapsed(),
                                "AIMD_DOWN reason=piece_permanent_fail worker={} piece={} err={} limit {}→{} ceiling={} BELOW_CEILING",
                                w,
                                idx,
                                err_s.chars().take(80).collect::<String>(),
                                old,
                                new,
                                adaptive.ceiling()
                            );
                        }
                        if abort_download.load(Ordering::Acquire) {
                            break;
                        }
                    } else {
                        if let Some((old, new)) = adaptive.on_failure(kind) {
                            crate::atune_log!(
                                download_start.elapsed(),
                                "AIMD_DOWN reason=piece_{:?}_fail worker={} piece={} attempt={}/{} err={} limit {}→{} ceiling={} BELOW_CEILING={}",
                                kind,
                                w,
                                idx,
                                n,
                                MAX_PIECE_RETRIES,
                                err_s.chars().take(120).collect::<String>(),
                                old,
                                new,
                                adaptive.ceiling(),
                                new < adaptive.ceiling()
                            );
                        }
                        sleep(Duration::from_millis(300 * n as u64)).await;
                        if abort_download.load(Ordering::Acquire) {
                            break;
                        }
                        queue.push(idx);
                        notify.notify_one();
                    }
                }
            }
        }));
    }

    let workers_finished = Arc::new(Notify::new());
    let reporter = {
        let workers_finished = Arc::clone(&workers_finished);
        let completed_bytes = Arc::clone(&completed_bytes);
        let piece_written = Arc::clone(&piece_written);
        let flushed = Arc::clone(&flushed);
        let remaining = Arc::clone(&remaining);
        let completed = Arc::clone(&completed);
        let completed_count = Arc::clone(&completed_count);
        let failed_count = Arc::clone(&failed_count);
        let peak_speed_bps = Arc::clone(&peak_speed_bps);
        let adaptive = Arc::clone(&adaptive);
        let server_backoff = Arc::clone(&server_backoff);
        let header_bar = header_bar.clone();
        let state_path = state_path.to_path_buf();
        let total_pieces = num_pieces;
        let etag = discovery.etag.clone();
        let last_modified = discovery.last_modified.clone();
        let mut last_persisted_done = completed_count.load(Ordering::Relaxed) as usize;
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_millis(500));
            let pause = pause_signal();
            tokio::pin!(pause);
            let mut last_bytes = baseline_bytes + partial_bytes;
            let mut last_tick = Instant::now();
            let mut last_save = Instant::now();
            let mut smoothed_speed: f64 = 0.0;
            // High-water: piece retries / partial resets must not drop displayed bytes
            // or invent fake 0 B/s / GiB/s spikes.
            let mut high_water = baseline_bytes + partial_bytes;
            let mut calibrate_ticks: u8 = 0;
            let mut stall_ticks: u8 = 0;

            let mut last_tune = Instant::now();
            let mut last_tune_speed: f64 = 0.0;
            let mut max_speed_reached: f64 = 0.0;
            let mut locked_optimum_speed: f64 = 0.0;
            let mut locked = false;
            let mut consecutive_drops: u8 = 0;
            let mut re_probe_ticks: u8 = 0;

            loop {
                tokio::select! {
                    _ = workers_finished.notified() => break,
                    _ = ticker.tick() => {}
                    _ = &mut pause => {
                        if let Err(error) = crate::resume::save_bitmap_atomic(
                            &state_path, piece_size, total_size, &etag, &last_modified, &completed,
                            if ranges_ok { &flushed } else { &[] },
                        ) {
                            eprintln!("Could not save the final resume checkpoint: {error}");
                        }
                        std::process::exit(2);
                    }
                }

                let mut current = completed_bytes.load(Ordering::Relaxed);
                for p in piece_written.iter() {
                    current += p.load(Ordering::Relaxed);
                }
                current = std::cmp::min(current, total_size);
                if current > high_water {
                    high_water = current;
                }

                let tick_secs = last_tick.elapsed().as_secs_f64().max(0.001);
                // Skip first ticks after resume so loading baseline ≠ GiB/s spike.
                if calibrate_ticks < 2 {
                    calibrate_ticks += 1;
                    last_bytes = high_water;
                    last_tick = Instant::now();
                    header_bar.set_position(high_water);
                    let done_count = completed_count.load(Ordering::Relaxed) as usize;
                    header_bar.set_message(format!("{}/{} pieces", done_count, total_pieces));
                    println!(
                        "{}",
                        json!({
                            "type": "progress",
                            "downloaded": high_water,
                            "total": total_size,
                            "speed_bps": 0,
                            "elapsed_secs": start_time.elapsed().as_secs_f64(),
                            "eta_secs": 0,
                            "connections": adaptive.current_limit(),
                            "threads": []
                        })
                    );
                    continue;
                }

                let delta = high_water.saturating_sub(last_bytes);
                let instant = delta as f64 / tick_secs;
                if delta == 0 {
                    // Hold last speed ~2s (4 × 500ms) before decaying — CDN idle
                    // gaps are common and must not report as 0 B/s instantly.
                    stall_ticks = stall_ticks.saturating_add(1);
                    if stall_ticks > 4 {
                        smoothed_speed *= 0.88;
                        if smoothed_speed < 1024.0 {
                            smoothed_speed = 0.0;
                        }
                    }
                } else {
                    stall_ticks = 0;
                    if smoothed_speed <= 0.0 {
                        smoothed_speed = instant;
                    } else {
                        smoothed_speed = smoothed_speed * 0.70 + instant * 0.30;
                    }
                }

                let speed_bps = smoothed_speed as u64;
                let prev_peak = peak_speed_bps.load(Ordering::Relaxed);
                if speed_bps > prev_peak {
                    peak_speed_bps.store(speed_bps, Ordering::Relaxed);
                }
                let elapsed = start_time.elapsed().as_secs_f64();
                let eta_secs = if speed_bps > 1024 {
                    (total_size.saturating_sub(high_water) as f64 / speed_bps as f64) as u64
                } else {
                    0
                };

                // Adaptive tuning every 2 seconds (was 5s — too slow to recover).
                // Also heartbeat when auto-tune is off but AIMD dropped us below ceiling.
                let tune_due = last_tune.elapsed().as_secs() >= 2;
                if tune_due && !server_backoff.can_increase() {
                    last_tune = Instant::now();
                } else if tune_due && !auto_tune {
                    let limit = adaptive.current_limit();
                    let ceiling = adaptive.ceiling();
                    if limit < ceiling {
                        crate::atune_log!(
                            start_time.elapsed(),
                            "HEARTBEAT auto_tune=off limit={}/{} active={} BELOW_CEILING — caused by AIMD piece failures (see AIMD_DOWN)",
                            limit,
                            ceiling,
                            adaptive.active_slots()
                        );
                    }
                    last_tune = Instant::now();
                } else if auto_tune && tune_due {
                    let limit = adaptive.current_limit();
                    let ceiling = adaptive.ceiling();
                    let active = adaptive.active_slots();
                    let below = limit < ceiling;
                    let speed_s = crate::logutil::fmt_speed(smoothed_speed);
                    let instant_s = crate::logutil::fmt_speed(instant);
                    let last_s = crate::logutil::fmt_speed(last_tune_speed);
                    let lock_s = crate::logutil::fmt_speed(locked_optimum_speed);

                    if smoothed_speed > max_speed_reached {
                        // Cap per-tick hist growth so one piece-completion burst
                        // cannot invent a 6 MB/s "historic max" on a slow link.
                        let new_max = if max_speed_reached < 1024.0 {
                            smoothed_speed
                        } else {
                            (max_speed_reached * 1.25).min(smoothed_speed)
                        };
                        if new_max > max_speed_reached + 1.0 {
                            crate::atune_log!(
                                start_time.elapsed(),
                                "HIST_MAX_UPDATE prev={} → new={} (instant={}) capped_from_raw={}",
                                crate::logutil::fmt_speed(max_speed_reached),
                                crate::logutil::fmt_speed(new_max),
                                instant_s,
                                speed_s
                            );
                        }
                        max_speed_reached = new_max;
                    }
                    let max_s = crate::logutil::fmt_speed(max_speed_reached);

                    let need_plus5 = last_tune_speed > 1024.0
                        && smoothed_speed > (last_tune_speed * 1.05);
                    let pct_vs_last = if last_tune_speed > 1.0 {
                        (smoothed_speed / last_tune_speed - 1.0) * 100.0
                    } else {
                        0.0
                    };

                    crate::atune_log!(
                        start_time.elapsed(),
                        "TICK limit={}/{} active={} locked={} below_ceiling={} speed={} instant={} last={} hist_max={} lock_opt={} drops={} reprobe_ticks={} delta_vs_last={:+.1}% need_+5%={}",
                        limit,
                        ceiling,
                        active,
                        locked,
                        below,
                        speed_s,
                        instant_s,
                        last_s,
                        max_s,
                        lock_s,
                        consecutive_drops,
                        re_probe_ticks,
                        pct_vs_last,
                        need_plus5
                    );

                    if !locked {
                        if need_plus5 {
                            if limit < ceiling {
                                if let Some((old, new)) = adaptive.set_limit(limit + 1) {
                                    slot_notify.notify_waiters();
                                    crate::atune_log!(
                                        start_time.elapsed(),
                                        "ACTION PROBE_UP {}→{} reason=speed_up_{:.1}%_vs_last ceiling={} speed={}",
                                        old,
                                        new,
                                        pct_vs_last,
                                        ceiling,
                                        speed_s
                                    );
                                    eprintln!(
                                        "   📈 Auto-tune: Speed increased to {:.1} MB/s. Probing {} -> {} connections.",
                                        smoothed_speed / 1_048_576.0,
                                        old,
                                        new
                                    );
                                }
                            } else {
                                crate::atune_log!(
                                    start_time.elapsed(),
                                    "ACTION HOLD_AT_CEILING limit={} reason=already_at_ceiling speed_up_ok",
                                    limit
                                );
                                locked = true;
                                locked_optimum_speed = smoothed_speed.max(last_tune_speed);
                                consecutive_drops = 0;
                                re_probe_ticks = 0;
                            }
                        } else {
                            // Flat or unknown speed: LOCK at current limit — do NOT
                            // cut connections. Old logic always did limit-1 on flat
                            // links and collapsed MediaFire 2→1 immediately.
                            let reason = if last_tune_speed <= 1024.0 {
                                "calibrating_or_near_zero_hold"
                            } else {
                                "flat_vs_last_hold_no_cut"
                            };
                            locked = true;
                            locked_optimum_speed = smoothed_speed.max(last_tune_speed);
                            consecutive_drops = 0;
                            re_probe_ticks = 0;
                            crate::atune_log!(
                                start_time.elapsed(),
                                "ACTION LOCK_HOLD limit={}/{} reason={} speed={} last={} (stay_at_ceiling={})",
                                limit,
                                ceiling,
                                reason,
                                speed_s,
                                last_s,
                                limit == ceiling
                            );
                            eprintln!(
                                "   🔒 Auto-tune: Locked optimal connections at {} (Speed: {:.1} MB/s).",
                                limit,
                                locked_optimum_speed / 1_048_576.0
                            );
                        }
                    } else {
                        let drop_threshold = locked_optimum_speed * 0.85;
                        let is_drop = smoothed_speed < drop_threshold && locked_optimum_speed > 1024.0;
                        if is_drop {
                            consecutive_drops += 1;
                            crate::atune_log!(
                                start_time.elapsed(),
                                "LOCKED_DROP_SIGNAL consecutive={}/2 speed={} < 85% of lock_opt={} ({})",
                                consecutive_drops,
                                speed_s,
                                lock_s,
                                crate::logutil::fmt_speed(drop_threshold)
                            );
                        } else {
                            consecutive_drops = 0;
                        }

                        if consecutive_drops >= 2 {
                            if limit > 1 {
                                if let Some((old, new)) = adaptive.set_limit(limit - 1) {
                                    locked_optimum_speed = smoothed_speed;
                                    consecutive_drops = 0;
                                    re_probe_ticks = 0;
                                    crate::atune_log!(
                                        start_time.elapsed(),
                                        "ACTION DEGRADE_DOWN {}→{} reason=two_consecutive_drops BELOW_CEILING speed={}",
                                        old,
                                        new,
                                        speed_s
                                    );
                                    eprintln!(
                                        "   📉 Auto-tune: Speed degraded to {:.1} MB/s. Reducing to {} connections.",
                                        smoothed_speed / 1_048_576.0,
                                        new
                                    );
                                }
                            } else {
                                locked_optimum_speed = smoothed_speed;
                                consecutive_drops = 0;
                                crate::atune_log!(
                                    start_time.elapsed(),
                                    "ACTION DEGRADE_STAY limit=1 reason=already_min_after_drops speed={}",
                                    speed_s
                                );
                            }
                        } else {
                            re_probe_ticks += 1;
                            // Do NOT chase historic max spikes (ghost 6 MB/s on a
                            // 5 Mbps link). Only unlock to try +1 when below ceiling
                            // and speed is healthy enough to measure a gain.
                            let can_reprobe = limit < ceiling && smoothed_speed > 50_000.0;
                            crate::atune_log!(
                                start_time.elapsed(),
                                "LOCKED_HOLD limit={}/{} reprobe={}/15 can_reprobe={} hist={} speed={}",
                                limit,
                                ceiling,
                                re_probe_ticks,
                                can_reprobe,
                                crate::logutil::fmt_speed(max_speed_reached),
                                speed_s
                            );
                            if re_probe_ticks >= 15 {
                                if can_reprobe {
                                    crate::atune_log!(
                                        start_time.elapsed(),
                                        "ACTION UNLOCK_REPROBE reason=below_ceiling_healthy_speed speed={} will_test_+5pct",
                                        speed_s
                                    );
                                    eprintln!(
                                        "   🔍 Auto-tune: Re-probing upward from {} toward ceiling {}...",
                                        limit, ceiling
                                    );
                                    if let Some((_, new)) = adaptive.set_limit(limit + 1) {
                                        slot_notify.notify_waiters();
                                        crate::atune_log!(
                                            start_time.elapsed(),
                                            "ACTION REPROBE_UP {}→{} ceiling={}",
                                            limit,
                                            new,
                                            ceiling
                                        );
                                        locked = false;
                                    }
                                } else {
                                    crate::atune_log!(
                                        start_time.elapsed(),
                                        "ACTION SKIP_REPROBE reason=at_ceiling_or_speed_too_low limit={}/{} speed={}",
                                        limit,
                                        ceiling,
                                        speed_s
                                    );
                                }
                                re_probe_ticks = 0;
                            }
                        }
                    }

                    if adaptive.current_limit() < ceiling {
                        crate::atune_log!(
                            start_time.elapsed(),
                            "STATE NOT_AT_CEILING limit={}/{} locked={} active={} — cause logged in ACTION/AIMD above",
                            adaptive.current_limit(),
                            ceiling,
                            locked,
                            adaptive.active_slots()
                        );
                    }

                    last_tune = Instant::now();
                    last_tune_speed = smoothed_speed;
                }

                last_bytes = high_water;
                last_tick = Instant::now();
                header_bar.set_position(high_water);

                let done_count = completed_count.load(Ordering::Relaxed) as usize;
                let fail = failed_count.load(Ordering::Relaxed);
                if fail > 0 {
                    header_bar.set_message(format!("{}/{} pieces, {} failed", done_count, total_pieces, fail));
                } else {
                    header_bar.set_message(format!("{}/{} pieces", done_count, total_pieces));
                }
                let should_save = last_save.elapsed() >= Duration::from_millis(RESUME_INTERVAL_MS)
                    || done_count != last_persisted_done;

                if should_save {
                    last_persisted_done = done_count;
                    last_save = Instant::now();
                    let _ = crate::resume::save_bitmap_atomic(
                        &state_path,
                        piece_size,
                        total_size,
                        &etag,
                        &last_modified,
                        &completed,
                        if ranges_ok { &flushed } else { &[] },
                    );
                }

                println!(
                    "{}",
                    json!({
                        "type": "progress",
                        "downloaded": high_water,
                        "total": total_size,
                        "speed_bps": speed_bps,
                        "elapsed_secs": elapsed,
                        "eta_secs": eta_secs,
                        "connections": adaptive.current_limit(),
                        "threads": []
                    })
                );

                if remaining.load(Ordering::Acquire) == 0 {
                    break;
                }
            }
        })
    };

    for handle in handles {
        let _ = handle.await;
    }
    workers_finished.notify_one();
    let _ = reporter.await;

    header_bar.finish_with_message("✅ Done!");

    let final_dl = completed_bytes.load(Ordering::SeqCst);
    let elapsed = start_time.elapsed().as_secs_f64();
    let t_download = start_time.elapsed() - t_prep;
    let session_bytes = final_dl.saturating_sub(baseline_bytes + partial_bytes);
    let download_secs = t_download.as_secs_f64().max(0.001);
    let session_mbps = (session_bytes as f64 / 1_048_576.0) / download_secs;
    // Wall average over full file size is misleading on resume — keep for compat only.
    let wall_mbps = (final_dl as f64 / 1_048_576.0) / elapsed.max(0.001);
    // Short transfers can finish between reporter ticks. The session average
    // is a lower bound for peak speed when a sample was unavailable.
    let peak_mbps = (peak_speed_bps.load(Ordering::Relaxed) as f64 / 1_048_576.0)
        .max(session_mbps);
    let retries = retry_count.load(Ordering::Relaxed);
    let stalls = stall_count.load(Ordering::Relaxed);
    let busy = busy_count.load(Ordering::Relaxed);
    let fails = failed_count.load(Ordering::Relaxed);

    // Collect and sort piece metrics for the summary table
    let mut sorted_metrics: Vec<PieceMetrics> = Vec::with_capacity(num_pieces);
    while let Some(m) = piece_metrics.pop() {
        sorted_metrics.push(m);
    }
    sorted_metrics.sort_by_key(|m| m.piece_idx);

    let host = url::Url::parse(&args.url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_string()))
        .unwrap_or_else(|| "unknown".into());

    eprintln!("");
    eprintln!("━━━ [5/5] Complete ─────────────────────────────── +{:.1}s", elapsed);

    // Diagnostic block — the useful signals for CDN / resume / throttle analysis.
    eprintln!("   ┌──── Session diagnostics ──────────────────────────────────────────────────────────┐");
    eprintln!(
        "   │ Host: {:<62} │",
        truncate_str(&host, 62)
    );
    eprintln!(
        "   │ Workers: {}  |  piece: {} MB  |  auto-tune: {:<5}  |  ranges: {:<5} │",
        effective_ceiling,
        piece_size / (1024 * 1024),
        if auto_tune { "on" } else { "off" },
        if ranges_ok { "yes" } else { "no" }
    );
    eprintln!(
        "   │ Resume baseline: {} ({:.1}%)  |  session transfer: {}  │",
        format_bytes(baseline_bytes),
        if total_size > 0 {
            baseline_bytes as f64 / total_size as f64 * 100.0
        } else {
            0.0
        },
        format_bytes(session_bytes)
    );
    eprintln!(
        "   │ Speed: session {:.2} MB/s  |  peak {:.2} MB/s  |  wall {:.2} MB/s (full file/time) │",
        session_mbps, peak_mbps, wall_mbps
    );
    eprintln!(
        "   │ Health: retries={}  stalls={}  busy(429/503)={}  permanent_fail={}  │",
        retries, stalls, busy, fails
    );

    if !sorted_metrics.is_empty() {
        let mut ttfbs: Vec<f64> = sorted_metrics.iter().map(|m| m.ttfb_secs).collect();
        let mut xfers: Vec<f64> = sorted_metrics.iter().map(|m| m.transfer_secs).collect();
        ttfbs.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        xfers.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let p = |v: &[f64], q: f64| -> f64 {
            if v.is_empty() {
                return 0.0;
            }
            let i = ((v.len() as f64 - 1.0) * q).round() as usize;
            v[i.min(v.len() - 1)]
        };
        let slow = sorted_metrics
            .iter()
            .filter(|m| m.transfer_secs >= 60.0 || m.ttfb_secs >= 10.0)
            .count();
        let resumed_pieces = sorted_metrics.iter().filter(|m| m.resumed_from > 0).count();
        let multi_attempt = sorted_metrics.iter().filter(|m| m.attempt > 1).count();
        eprintln!(
            "   │ TTFB p50/p95: {:.2}s / {:.2}s  |  Xfer p50/p95: {:.1}s / {:.1}s  │",
            p(&ttfbs, 0.50),
            p(&ttfbs, 0.95),
            p(&xfers, 0.50),
            p(&xfers, 0.95)
        );
        eprintln!(
            "   │ Pieces this session: {}  |  slow (TTFB≥10s or Xfer≥60s): {}  │",
            sorted_metrics.len(),
            slow
        );
        eprintln!(
            "   │ Piece-resume hits: {}  |  finished after retry: {}  │",
            resumed_pieces, multi_attempt
        );
    }
    eprintln!(
        "   │ Stages: init {:.2}s + discover {:.2}s + prep {:.2}s + download {:.1}s  │",
        t_init.as_secs_f64(),
        (t_discover - t_init).as_secs_f64(),
        (t_prep - t_discover).as_secs_f64(),
        download_secs
    );
    eprintln!("   └──────────────────────────────────────────────────────────────────────────────────┘");

    // Chunk table: full when small; otherwise only the slowest outliers.
    let show_all = sorted_metrics.len() <= 24;
    let table_rows: Vec<&PieceMetrics> = if show_all {
        sorted_metrics.iter().collect()
    } else {
        let mut slowest: Vec<&PieceMetrics> = sorted_metrics.iter().collect();
        slowest.sort_by(|a, b| {
            b.transfer_secs
                .partial_cmp(&a.transfer_secs)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        slowest.truncate(12);
        slowest.sort_by_key(|m| m.piece_idx);
        slowest
    };

    if !table_rows.is_empty() {
        eprintln!("   ┌──── Chunk detail {}──────────────────────────────────────────────────────────────────┐",
            if show_all { "" } else { "(slowest 12) " }
        );
        eprintln!("   │ {:>5} │ {:>18} │ {:>9} │ {:>8} │ {:>6} │ {:>6} │ {:>7} │ {:>3} │",
            "Chunk", "Range", "New bytes", "Resume+", "TTFB", "Xfer", "MB/s", "Try");
        eprintln!("   ├{:─>7}┼{:─>20}┼{:─>11}┼{:─>10}┼{:─>8}┼{:─>8}┼{:─>9}┼{:─>5}┤",
            "─", "─", "─", "─", "─", "─", "─", "─");

        let mut total_dl_bytes: u64 = 0;
        for m in &sorted_metrics {
            total_dl_bytes += m.bytes_downloaded;
        }
        for m in &table_rows {
            let range = format!(
                "{:.1}–{:.1} MB",
                m.start_byte as f64 / 1_048_576.0,
                m.end_byte as f64 / 1_048_576.0
            );
            eprintln!(
                "   │ {:>5} │ {:>18} │ {:>9} │ {:>8} │ {:>5.2}s │ {:>5.1}s │ {:>5.2} │ {:>3} │",
                m.piece_idx,
                range,
                format_bytes(m.bytes_downloaded),
                if m.resumed_from > 0 {
                    format_bytes(m.resumed_from)
                } else {
                    "—".into()
                },
                m.ttfb_secs,
                m.transfer_secs,
                m.speed_mbps(),
                m.attempt
            );
        }

        eprintln!("   ├{:─>7}┼{:─>20}┼{:─>11}┼{:─>10}┼{:─>8}┼{:─>8}┼{:─>9}┼{:─>5}┤",
            "─", "─", "─", "─", "─", "─", "─", "─");
        eprintln!(
            "   │ {:>5} │ {:>18} │ {:>9} │ {:>8} │ {:>6} │ {:>5.1}s │ {:>5.2} │ {:>3} │",
            "Σ",
            format!("session pieces"),
            format_bytes(total_dl_bytes),
            "—",
            "—",
            download_secs,
            session_mbps,
            "—"
        );
        if !show_all {
            eprintln!(
                "   │ … {} other pieces omitted (see diagnostics for p50/p95)                              │",
                sorted_metrics.len().saturating_sub(table_rows.len())
            );
        }
        eprintln!("   └──────────────────────────────────────────────────────────────────────────────────────┘");
    }

    eprintln!("   📦 File: {} / {}  |  session {}", format_bytes(final_dl), format_bytes(total_size), format_bytes(session_bytes));
    eprintln!("   ⚡ Session {:.2} MB/s (peak {:.2}) — use this, not wall {:.2} on resumes", session_mbps, peak_mbps, wall_mbps);

    println!(
        "{}",
        json!({
            "type": "progress",
            "downloaded": final_dl,
            "total": total_size,
            "speed_bps": 0,
            "elapsed_secs": elapsed,
            "eta_secs": 0,
            "threads": []
        })
    );

    if had_failure.load(Ordering::SeqCst) || final_dl < total_size {
        let _ = crate::resume::save_bitmap_atomic(
            state_path,
            piece_size,
            total_size,
            &discovery.etag,
            &discovery.last_modified,
            &completed,
            if ranges_ok { &flushed } else { &[] },
        );
        eprintln!(
            "✗ Incomplete: {}/{} bytes ({:.1}%) — state kept for resume.",
            final_dl,
            total_size,
            (final_dl as f64 / total_size as f64) * 100.0
        );
        std::process::exit(1);
    }

    let _ = ensure_sidecar_dir(path);
    std::fs::write(&sidecar, "done")?;
    let _ = std::fs::remove_file(state_path);

    println!(
        "{}",
        json!({
            "type": "done",
            "total": total_size,
            "elapsed_secs": elapsed,
            "avg_speed_mbps": session_mbps,
            "session_bytes": session_bytes,
            "baseline_bytes": baseline_bytes,
            "peak_speed_mbps": peak_mbps,
            "retries": retries,
            "stalls": stalls,
            "busy_responses": busy,
            "workers": effective_ceiling,
            "host": host,
        })
    );

    Ok(())
}

fn truncate_str(s: &str, max: usize) -> String {
    if s.len() <= max {
        s.to_string()
    } else {
        format!("{}…", &s[..max.saturating_sub(1)])
    }
}
