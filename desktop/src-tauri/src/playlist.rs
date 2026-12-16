use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use once_cell::sync::Lazy;
use uuid::Uuid;

use crate::config::Config;
use crate::db;
use crate::engine::EngineProcess;
use crate::state::{AppState, PlaylistProgressEvent, PlaylistQueuedEvent, PlaylistFinishedEvent, PlaylistRemovedEvent};
use crate::util;
use crate::ytdlp;

/// User-configurable playlist format settings (mirrors backend PlaylistFormatSettings).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct PlaylistFormatSettings {
    pub media_type: String, // "audio" or "video"
    pub video_quality: String, // "1080", "720", "480", "360", "best"
    pub audio_missing_fallback: String, // "video" or "skip"
}

impl Default for PlaylistFormatSettings {
    fn default() -> Self {
        Self {
            media_type: "audio".to_string(),
            video_quality: "720".to_string(),
            audio_missing_fallback: "video".to_string(),
        }
    }
}

impl PlaylistFormatSettings {
    /// Parse from device settings JSON (`playlistFormats` camelCase) or job row.
    pub fn from_json(value: &serde_json::Value) -> Self {
        let o = value
            .get("playlistFormats")
            .cloned()
            .unwrap_or_else(|| value.clone());
        let media_type = o
            .get("mediaType")
            .or_else(|| o.get("media_type"))
            .and_then(|v| v.as_str())
            .unwrap_or("audio");
        let video_quality = o
            .get("videoQuality")
            .or_else(|| o.get("video_quality"))
            .and_then(|v| v.as_str())
            .unwrap_or("720");
        let audio_missing_fallback = o
            .get("audioMissingFallback")
            .or_else(|| o.get("audio_missing_fallback"))
            .and_then(|v| v.as_str())
            .unwrap_or("video");
        Self {
            media_type: if media_type == "video" {
                "video".into()
            } else {
                "audio".into()
            },
            video_quality: match video_quality {
                "1080" | "720" | "480" | "360" | "best" => video_quality.to_string(),
                _ => "720".into(),
            },
            audio_missing_fallback: if audio_missing_fallback == "skip" {
                "skip".into()
            } else {
                "video".into()
            },
        }
    }

    /// Ordered yt-dlp `-f` selectors (backend `formatAttemptsForTrack` parity).
    pub fn format_attempts(&self) -> Vec<String> {
        const DIRECT: &str = "[protocol^=http][protocol!*=dash]";
        let video = match self.video_quality.as_str() {
            "best" => "best[vcodec!=none][acodec!=none]/b".to_string(),
            "1080" => "best[height<=1080][vcodec!=none][acodec!=none]/best[height<=720][vcodec!=none][acodec!=none]/best[height<=480][vcodec!=none][acodec!=none]/best[height<=360][vcodec!=none][acodec!=none]/b".to_string(),
            "480" => "best[height<=480][vcodec!=none][acodec!=none]/best[height<=360][vcodec!=none][acodec!=none]/b".to_string(),
            "360" => "best[height<=360][vcodec!=none][acodec!=none]/b".to_string(),
            _ => "best[height<=720][vcodec!=none][acodec!=none]/best[height<=480][vcodec!=none][acodec!=none]/best[height<=360][vcodec!=none][acodec!=none]/b".to_string(),
        };
        let video = video.split('/').filter(|format| *format != "b")
            .map(|format| format!("{format}{DIRECT}")).collect::<Vec<_>>().join("/");
        if self.media_type == "video" {
            return vec![video];
        }
        let mut attempts = vec![format!("ba[ext=m4a]{DIRECT}/ba{DIRECT}")];
        if self.audio_missing_fallback == "video" {
            attempts.push(video);
        }
        attempts
    }
}

fn track_stem(entry: &ytdlp::PlaylistEntry, index: usize) -> String {
    let number = entry.index.unwrap_or(index + 1);
    let title = entry.title.clone().unwrap_or_else(|| format!("Track {}", index + 1));
    util::sanitize_filename(&format!("{number:02} - {title}"))
}

fn is_playable_track(path: &Path) -> bool {
    let ext = path.extension().and_then(|ext| ext.to_str()).unwrap_or("").to_ascii_lowercase();
    if !matches!(ext.as_str(), "m4a" | "mp4" | "m4v" | "mov" | "webm" | "mkv" | "ogg" | "opus" | "flac" | "wav" | "ts" | "mp3" | "aac") {
        return false;
    }
    if util::has_resume_state(path) && !util::is_marked_complete(path) {
        return false;
    }
    let mut head = [0u8; 192];
    let Ok(len) = std::fs::File::open(path).and_then(|mut file| file.read(&mut head)) else { return false; };
    if len < 8 {
        return false;
    }
    match ext.as_str() {
        "m4a" | "mp4" | "m4v" | "mov" => matches!(&head[4..8], b"ftyp" | b"moov" | b"mdat" | b"wide"),
        "webm" | "mkv" => head.starts_with(b"\x1a\x45\xdf\xa3"),
        "ogg" | "opus" => head.starts_with(b"OggS"),
        "flac" => head.starts_with(b"fLaC") || head.starts_with(b"ID3"),
        "wav" => head.starts_with(b"RIFF") && &head[8..12] == b"WAVE",
        "ts" => head[0] == 0x47 && head[188] == 0x47,
        _ => head.starts_with(b"ID3") || (head[0] == 0xff && head[1] & 0xe0 == 0xe0),
    }
}

fn files_by_stem(save_dir: &str) -> HashMap<String, Vec<PathBuf>> {
    let mut files = HashMap::<String, Vec<PathBuf>>::new();
    if let Ok(directory) = std::fs::read_dir(save_dir) {
        for entry in directory.flatten() {
            if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
                continue;
            }
            let path = entry.path();
            if matches!(path.extension().and_then(|ext| ext.to_str()), Some("veloce_done" | "veloce_state" | "part" | "ytdl")) {
                continue;
            }
            if let Some(stem) = path.file_stem().and_then(|stem| stem.to_str()) {
                files.entry(stem.to_string()).or_default().push(path);
            }
        }
    }
    files
}

fn has_saved_track(files: &HashMap<String, Vec<PathBuf>>, stem: &str) -> bool {
    files.get(stem).is_some_and(|paths| paths.iter().any(|path| is_playable_track(path)))
}

pub fn track_details(row: &db::PlaylistJobRow) -> Vec<serde_json::Value> {
    let entries: Vec<ytdlp::PlaylistEntry> = serde_json::from_str(&row.entries).unwrap_or_default();
    let failed: Vec<usize> = row.failed_indices.as_deref().and_then(|raw| serde_json::from_str(raw).ok()).unwrap_or_default();
    let files = files_by_stem(&row.save_dir);
    entries.iter().enumerate().map(|(index, entry)| {
        let title = entry.title.clone().unwrap_or_else(|| format!("Track {}", index + 1));
        let complete = files.get(&track_stem(entry, index)).is_some_and(|paths| paths.iter().any(|p| is_playable_track(p)));
        let status = if complete {
            "completed"
        } else if index as i64 == row.current_index && matches!(row.status.as_str(), "downloading" | "paused") {
            row.status.as_str()
        } else if failed.contains(&index) || (index as i64) < row.current_index || row.status == "completed" {
            "failed"
        } else {
            "queued"
        };
        serde_json::json!({ "index": index, "title": title, "status": status })
    }).collect()
}

pub fn track_file(row: &db::PlaylistJobRow, index: usize) -> Option<PathBuf> {
    let entries: Vec<ytdlp::PlaylistEntry> = serde_json::from_str(&row.entries).ok()?;
    files_by_stem(&row.save_dir).remove(&track_stem(entries.get(index)?, index))?
        .into_iter().find(|path| is_playable_track(path))
}

fn media_extension(media_url: &str, audio: bool) -> String {
    if let Ok(url) = url::Url::parse(media_url) {
        if let Some((_, mime)) = url.query_pairs().find(|(name, _)| name == "mime") {
            match mime.as_ref() {
                "audio/mp4" => return ".m4a".into(),
                "audio/webm" | "video/webm" => return ".webm".into(),
                "video/mp4" => return ".mp4".into(),
                _ => {}
            }
        }
        if let Some(ext) = Path::new(url.path()).extension().and_then(|ext| ext.to_str()).filter(|ext| ext.len() <= 4) {
            return format!(".{ext}");
        }
    }
    if audio { ".m4a".into() } else { ".mp4".into() }
}

fn publish_track(staged: &Path, final_path: &Path) -> std::io::Result<bool> {
    if !is_playable_track(staged) {
        util::remove_resume_sidecars(staged);
        return Ok(false);
    }
    if !is_playable_track(final_path) {
        if final_path.is_file() {
            let invalid = staged.with_file_name(format!("invalid-{}", Uuid::new_v4()));
            std::fs::rename(final_path, invalid)?;
            util::remove_resume_sidecars(final_path);
        }
        std::fs::rename(staged, final_path)?;
    }
    util::remove_resume_sidecars(staged);
    Ok(true)
}

#[cfg(test)]
mod track_tests {
    use super::*;

    #[test]
    fn track_is_published_only_when_it_contains_media() {
        let dir = tempfile::tempdir().unwrap();
        let staged = dir.path().join("staged.m4a");
        let final_path = dir.path().join("01 - Audio.m4a");
        std::fs::write(&staged, b"#EXTM3U\n#EXT-X-VERSION:3").unwrap();
        assert!(!publish_track(&staged, &final_path).unwrap());
        assert!(!final_path.exists());

        std::fs::write(&staged, b"\0\0\0\x0cftypM4A ").unwrap();
        assert!(publish_track(&staged, &final_path).unwrap());
        assert!(is_playable_track(&final_path));
    }

    #[test]
    fn reused_track_index_revalidates_files_before_skipping_tracks() {
        let dir = tempfile::tempdir().unwrap();
        let track = dir.path().join("01 - Audio.m4a");
        std::fs::write(&track, b"\0\0\0\x0cftypM4A ").unwrap();
        let files = files_by_stem(dir.path().to_str().unwrap());
        assert!(has_saved_track(&files, "01 - Audio"));
        std::fs::remove_file(track).unwrap();
        assert!(!has_saved_track(&files, "01 - Audio"));
    }

    #[test]
    fn slow_track_keeps_a_prefetched_url_with_time_left_on_its_signature() {
        let mut track = PreparedTrack {
            url: format!("https://rr1.googlevideo.com/play?expire={}", now_secs() + 3600),
            extension: ".m4a".into(),
            resolved_at: Instant::now() - Duration::from_secs(135),
        };
        assert!(track.is_fresh());
        track.url = format!("https://rr1.googlevideo.com/play?expire={}", now_secs() + 20);
        assert!(!track.is_fresh());
    }
}

/// Runtime settings for a running playlist job.
#[derive(Debug, Clone)]
pub struct PlaylistRuntime {
    pub base_directory: String,
    pub default_threads: u32,
    pub max_rate_bytes: u64,
    pub engine_quiet: bool,
}

/// Maximum number of retry passes for failed playlist tracks.
const MAX_RETRIES: u32 = 3;

struct PreparedTrack {
    url: String,
    extension: String,
    resolved_at: Instant,
}

impl PreparedTrack {
    fn is_fresh(&self) -> bool {
        let age = self.resolved_at.elapsed();
        if let Ok(url) = url::Url::parse(&self.url) {
            let google_cdn = url.host_str().is_some_and(|host| host == "googlevideo.com" || host.ends_with(".googlevideo.com"));
            if google_cdn {
                if let Some(expire) = url.query_pairs().find(|(key, _)| key == "expire")
                    .and_then(|(_, value)| value.parse::<i64>().ok()).filter(|&value| value > 0)
                {
                    return age <= Duration::from_secs(600) && expire > now_secs() + 30;
                }
            }
        }
        age <= Duration::from_secs(90)
    }
}

struct TrackLookahead {
    formats: Arc<Vec<String>>,
    cancel: Arc<AtomicBool>,
    pending: HashMap<i64, tokio::task::JoinHandle<Option<PreparedTrack>>>,
}

impl TrackLookahead {
    fn start(&self, url: String) -> tokio::task::JoinHandle<Option<PreparedTrack>> {
        let formats = self.formats.clone();
        let cancel = self.cancel.clone();
        tokio::task::spawn_blocking(move || {
            let page_url = if url.starts_with("http") { url } else { format!("https://www.youtube.com/watch?v={url}") };
            if !util::is_safe_download_url(&page_url) {
                return None;
            }
            for format in formats.iter() {
                if cancel.load(Ordering::Relaxed) {
                    return None;
                }
                let Ok(url) = ytdlp::extract_url_with_format_cancel(&page_url, format, Some(&cancel), true) else { continue; };
                if !crate::formats::is_manifest_format_url(&url) && util::is_safe_download_url(&url) {
                    let extension = media_extension(&url, format.starts_with("ba"));
                    return Some(PreparedTrack { url, extension, resolved_at: Instant::now() });
                }
            }
            None
        })
    }

    async fn resolve(&mut self, index: i64, url: &str, next_urls: Vec<(i64, String)>) -> (Option<PreparedTrack>, bool) {
        self.pending.retain(|&position, pending| {
            if position >= index { true } else { pending.abort(); false }
        });
        let pending = self.pending.remove(&index);
        let prefetched = pending.is_some();
        let current = pending.unwrap_or_else(|| self.start(url.to_string()));
        for (position, next) in next_urls {
            if !self.pending.contains_key(&position) {
                let prepared = self.start(next);
                self.pending.insert(position, prepared);
            }
        }
        let result = current.await.ok().flatten();
        if prefetched && !result.as_ref().is_some_and(PreparedTrack::is_fresh) {
            return (self.start(url.to_string()).await.ok().flatten(), false);
        }
        (result, prefetched)
    }
}

/// Running playlist state (not serialized — in-memory only).
struct RunningPlaylist {
    intent: String, // "normal", "paused", "cancelled"
    cancel_flag: Arc<AtomicBool>,
}

/// In-memory registry of running playlist jobs.
static RUNNING_PLAYLISTS: Lazy<Mutex<HashMap<String, RunningPlaylist>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_secs() as i64
}

/// Queue a playlist download from a URL.
pub async fn queue_playlist_download(
    app: &AppState,
    playlist_url: &str,
    file_name: Option<&str>,
    referer: Option<&str>,
    threads: u32,
) -> Result<(String, i64, String, String), String> {
    // Check for existing active playlist with same URL (any device).
    for device in ["desktop", "extension"] {
        if let Some(existing_id) = app
            .db
            .has_active_playlist_for_url(device, playlist_url)
            .map_err(|e| format!("DB error: {}", e))?
        {
            let row = app
                .db
                .get_playlist_job(&existing_id)
                .map_err(|e| format!("DB error: {}", e))?
                .ok_or("Playlist job not found")?;
            return Ok((existing_id, row.total_tracks, row.title, row.save_dir));
        }
    }

    // Resolve playlist entries via yt-dlp.
    let entries = ytdlp::list_playlist_entries(playlist_url)
        .map_err(|e| format!("Failed to resolve playlist: {}", e))?;

    if entries.is_empty() {
        return Err("No playlist entries found (or not a playlist).".to_string());
    }

    if entries.len() > 100 {
        log::warn!("Large playlist ({} tracks) — sequential download may take a while.", entries.len());
    }

    // Determine playlist title.
    let title = file_name
        .and_then(|n| if n.is_empty() { None } else { Some(n) })
        .unwrap_or("Playlist")
        .to_string();

    // Create save directory: base/playlists/<title>/
    let playlist_dir_name = util::sanitize_filename(&title);
    let (base_dir, _, _) = app.get_runtime_settings();
    let save_dir = base_dir.join("playlists").join(&playlist_dir_name);
    std::fs::create_dir_all(&save_dir)
        .map_err(|e| format!("Failed to create playlist directory: {}", e))?;

    let id = Uuid::new_v4().to_string();
    let entries_json = serde_json::to_string(&entries).unwrap_or_default();

    let format_settings = PlaylistFormatSettings::from_json(&app.get_ui_settings());

    let row = db::PlaylistJobRow {
        id: id.clone(),
        device_id: "desktop".to_string(),
        playlist_url: playlist_url.to_string(),
        title: title.clone(),
        save_dir: save_dir.to_string_lossy().to_string(),
        status: "queued".to_string(),
        current_index: 0,
        total_tracks: entries.len() as i64,
        completed_tracks: 0,
        failed_tracks: 0,
        entries: entries_json,
        settings: Some(serde_json::to_string(&format_settings).unwrap_or_default()),
        referer: referer.map(|s| s.to_string()),
        threads: threads as i64,
        current_track_title: None,
        error: None,
        failed_indices: None,
        downloaded_bytes: Some(0),
        total_bytes: Some(0),
        created_at: now_secs(),
    };

    app.db
        .insert_playlist_job(&row)
        .map_err(|e| format!("DB error: {}", e))?;

    Ok((id, entries.len() as i64, title, save_dir.to_string_lossy().to_string()))
}

/// Schedule a queued playlist job to run.
pub fn schedule_playlist_job(state: Arc<AppState>, playlist_id: String) {
    let mut running = RUNNING_PLAYLISTS.lock().unwrap();
    if running.contains_key(&playlist_id) {
        return;
    }
    running.insert(
        playlist_id.clone(),
        RunningPlaylist {
            intent: "normal".to_string(),
            cancel_flag: Arc::new(AtomicBool::new(false)),
        },
    );
    drop(running);

    let handle = state.runtime_handle.clone();
    std::thread::spawn(move || {
        handle.block_on(async move {
            run_playlist_job(state, &playlist_id).await;
        });
    });
}

/// Execute a playlist job — process tracks sequentially, with retry logic for failures.
async fn run_playlist_job(state: Arc<AppState>, playlist_id: &str) {
    let row = match state.db.get_playlist_job(playlist_id).ok().flatten() {
        Some(r) => r,
        None => {
            RUNNING_PLAYLISTS.lock().unwrap().remove(playlist_id);
            return;
        }
    };

    let entries: Vec<ytdlp::PlaylistEntry> =
        serde_json::from_str(&row.entries).unwrap_or_default();
    if entries.is_empty() {
        let _ = state.db.delete_playlist_job(playlist_id);
        RUNNING_PLAYLISTS.lock().unwrap().remove(playlist_id);
        return;
    }

    // Mark as downloading.
    let _ = state.db.update_playlist_job(
        playlist_id,
        &serde_json::json!({"status": "downloading"}),
    );
    broadcast_playlist_update(state.as_ref(), playlist_id, "downloading", 0, 0, "", "");

    let config = Config::from_env();
    let save_dir = row.save_dir.clone();
    let referer = row.referer.clone();
    let format_settings = row.settings.as_deref()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
        .map(|v| PlaylistFormatSettings::from_json(&v)).unwrap_or_default();
    let cancel = RUNNING_PLAYLISTS.lock().unwrap().get(playlist_id).map(|run| run.cancel_flag.clone());
    let Some(cancel) = cancel else { return; };
    let mut lookahead = TrackLookahead {
        formats: Arc::new(format_settings.format_attempts()), cancel, pending: HashMap::new(),
    };

    let mut index = row.current_index;
    let mut completed = 0;
    let mut failed_indices: Vec<i64> = row
        .failed_indices
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();
    let files = files_by_stem(&save_dir);
    for (pos, entry) in entries.iter().enumerate().take(index.max(0) as usize) {
        let candidates = files.get(&track_stem(entry, pos));
        if candidates.is_some_and(|paths| paths.iter().any(|p| is_playable_track(p))) {
            completed += 1;
        } else if candidates.is_some() || !failed_indices.contains(&(pos as i64)) {
            index = pos as i64;
            failed_indices.retain(|&j| j < index || entries.get(j as usize)
                .is_none_or(|entry| !files.contains_key(&track_stem(entry, j as usize))));
            break;
        }
    }
    let mut failed = failed_indices.len() as i64;
    let _ = state.db.update_playlist_job(playlist_id, &serde_json::json!({
        "current_index": index, "completed_tracks": completed, "failed_tracks": failed,
        "failed_indices": serde_json::to_string(&failed_indices).unwrap_or_default(),
    }));

    // ── Phase 1: Initial pass over all entries ──────────────────────────
    while index < entries.len() as i64 {
        if check_pause_cancel(&state, playlist_id, index, completed, failed, entries.len() as i64).await {
            return;
        }

        // Skip already-failed indices (from a resumed partial run).
        if failed_indices.contains(&index) {
            index += 1;
            let _ = state.db.update_playlist_job(
                playlist_id,
                &serde_json::json!({"current_index": index}),
            );
            continue;
        }

        let upcoming: Vec<i64> = [index + 1, index + 2].into_iter()
            .filter(|position| !failed_indices.contains(position)).collect();
        let (ok, new_index, new_completed, new_failed) = process_single_track(
            &state, playlist_id, index, &entries, &save_dir, &referer, &config,
            completed, failed, &mut lookahead, &upcoming, &files,
        )
        .await;

        if check_pause_cancel(&state, playlist_id, index, completed, failed, entries.len() as i64).await {
            return;
        }

        if ok {
            completed = new_completed;
        } else {
            failed_indices.push(index);
            failed = new_failed;
        }
        index = new_index;

        let _ = state.db.update_playlist_job(
            playlist_id,
            &serde_json::json!({
                "current_index": index,
                "completed_tracks": completed,
                "failed_tracks": failed,
                "failed_indices": serde_json::to_string(&failed_indices).unwrap_or_default(),
            }),
        );
    }

    // ── Phase 2: Retry failed tracks ───────────────────────────────────
    let mut retry_pass = 0u32;
    while !failed_indices.is_empty() && retry_pass < MAX_RETRIES {
        retry_pass += 1;
        log::info!(
            "Playlist {} retry pass {}/{} for {} failed tracks",
            playlist_id, retry_pass, MAX_RETRIES, failed_indices.len()
        );

        // Take a snapshot of indices to retry this pass.
        let to_retry: Vec<i64> = failed_indices.clone();
        let mut still_failed: Vec<i64> = Vec::new();

        for &idx in &to_retry {
            if check_pause_cancel(&state, playlist_id, idx, completed, failed, entries.len() as i64).await {
                return;
            }

            let (ok, _new_index, new_completed, new_failed) = process_single_track(
                &state, playlist_id, idx, &entries, &save_dir, &referer, &config,
                completed, failed, &mut lookahead, &[], &files,
            )
            .await;

            if check_pause_cancel(&state, playlist_id, idx, completed, failed, entries.len() as i64).await {
                return;
            }

            if ok {
                completed = new_completed;
                log::info!("Retry succeeded for track index {} (pass {})", idx, retry_pass);
            } else {
                still_failed.push(idx);
                failed = new_failed;
                log::warn!(
                    "Retry {}/{} failed for track index {}",
                    retry_pass, MAX_RETRIES, idx
                );
            }
        }

        failed_indices = still_failed;

        let _ = state.db.update_playlist_job(
            playlist_id,
            &serde_json::json!({
                "completed_tracks": completed,
                "failed_tracks": failed,
                "failed_indices": serde_json::to_string(&failed_indices).unwrap_or_default(),
            }),
        );
    }

    if !failed_indices.is_empty() {
        log::warn!(
            "Playlist {} completed with {} permanently failed tracks after {} retries",
            playlist_id, failed_indices.len(), MAX_RETRIES
        );
    }

    // ── Finalize ────────────────────────────────────────────────────────
    playlist_finalize(
        &state, playlist_id, entries.len() as i64,
        completed, failed, &row.title, &row.save_dir,
    ).await;
}

/// Check pause/cancel and return true if the job should stop.
async fn check_pause_cancel(
    state: &Arc<AppState>,
    playlist_id: &str,
    current_index: i64,
    completed: i64,
    failed: i64,
    total: i64,
) -> bool {
    let running = RUNNING_PLAYLISTS.lock().unwrap();
    if let Some(rp) = running.get(playlist_id) {
        if rp.intent == "cancelled" {
            drop(running);
            let _ = state.db.delete_playlist_job(playlist_id);
            state.ws_clients.broadcast_removed(playlist_id);
            RUNNING_PLAYLISTS.lock().unwrap().remove(playlist_id);
            return true;
        }
        if rp.intent == "paused" {
            drop(running);
            let _ = state.db.update_playlist_job(
                playlist_id,
                &serde_json::json!({
                    "status": "paused",
                    "current_index": current_index,
                    "completed_tracks": completed,
                    "failed_tracks": failed,
                }),
            );
            broadcast_playlist_update(
                state.as_ref(), playlist_id, "paused", current_index, total, "", "",
            );
            RUNNING_PLAYLISTS.lock().unwrap().remove(playlist_id);
            return true;
        }
    } else {
        return true;
    }
    false
}

/// Process a single track: extract media URL, download, return result.
async fn process_single_track(
    state: &Arc<AppState>,
    playlist_id: &str,
    index: i64,
    entries: &[ytdlp::PlaylistEntry],
    save_dir: &str,
    referer: &Option<String>,
    config: &Config,
    completed: i64,
    failed: i64,
    lookahead: &mut TrackLookahead,
    upcoming: &[i64],
    saved_files: &HashMap<String, Vec<PathBuf>>,
) -> (bool, i64, i64, i64) {
    let entry_idx = index as usize;
    if entry_idx >= entries.len() {
        return (false, index + 1, completed, failed);
    }
    let entry = &entries[entry_idx];
    let track_title = entry
        .title
        .clone()
        .unwrap_or_else(|| format!("Track {}", index + 1));
    let stem = track_stem(entry, entry_idx);
    if has_saved_track(saved_files, &stem) {
        return (true, index + 1, completed + 1, failed);
    }

    let _ = state.db.update_playlist_job(
        playlist_id,
        &serde_json::json!({
            "current_index": index,
            "current_track_title": track_title,
        }),
    );
    broadcast_playlist_update(
        state.as_ref(), playlist_id, "downloading", index, entries.len() as i64,
        &stem, &track_title,
    );

    let lookup_started = Instant::now();
    let next_urls = upcoming.iter().filter_map(|&position| {
        let next = entries.get(position as usize)?;
        let stem = track_stem(next, position as usize);
        let saved = has_saved_track(saved_files, &stem);
        (!saved).then(|| (position, next.url.clone()))
    }).collect();
    let (prepared, prefetched) = lookahead.resolve(index, &entry.url, next_urls).await;
    let lookup_ms = lookup_started.elapsed().as_millis();
    let Some(PreparedTrack { url: media_url, extension: ext, .. }) = prepared else {
        if !lookahead.cancel.load(Ordering::Relaxed) {
            log::warn!("Failed to extract URL for playlist track {}", index + 1);
        }
        return (false, index + 1, completed, failed + 1);
    };
    if lookahead.cancel.load(Ordering::Relaxed) {
        return (false, index + 1, completed, failed);
    }

    let file_name = format!("{}{}", stem, ext);
    let save_path = Path::new(save_dir).join(&file_name);
    if is_playable_track(&save_path) {
        return (true, index + 1, completed + 1, failed);
    }
    let staging_dir = Path::new(save_dir).join(".veloce").join(playlist_id);
    if let Err(error) = std::fs::create_dir_all(&staging_dir) {
        log::error!("Could not prepare playlist track: {error}");
        return (false, index + 1, completed, failed + 1);
    }
    let staged_path = staging_dir.join(&file_name);

    log::info!("Playlist {playlist_id}: track {} engine start, lookup_wait_ms={lookup_ms} lookahead={prefetched}", index + 1);
    let save_path_str = staged_path.to_string_lossy().to_string();

    let (track_completed, track_error) = download_track(
        state,
        &format!("{}-t{}", playlist_id, index),
        &media_url,
        &save_path_str,
        config.default_threads,
        config.max_rate_bytes,
        config.engine_quiet,
        config.engine_read_buffer_bytes,
        config.engine_auto_tune,
        referer.as_deref(),
    )
    .await;

    if track_completed && publish_track(&staged_path, &save_path).unwrap_or_else(|error| {
        log::error!("Could not publish playlist track: {error}");
        false
    }) {
        (true, index + 1, completed + 1, failed)
    } else {
        if let Some(err) = track_error {
            log::error!("Track {} failed: {}", track_title, err);
        }
        (false, index + 1, completed, failed + 1)
    }
}

/// Finalize a playlist job — update status, emit events, keep DB row for retry.
async fn playlist_finalize(
    state: &Arc<AppState>,
    playlist_id: &str,
    total_tracks: i64,
    completed: i64,
    failed: i64,
    title: &str,
    save_dir: &str,
) {
    // Grab the final failed_indices from the DB before we lose them.
    let failed_indices: Vec<i64> = state
        .db
        .get_playlist_job(playlist_id)
        .ok()
        .flatten()
        .and_then(|r| {
            r.failed_indices
                .as_deref()
                .and_then(|s| serde_json::from_str(s).ok())
        })
        .unwrap_or_default();

    let _ = state.db.update_playlist_job(
        playlist_id,
        &serde_json::json!({
            "status": "completed",
            "completed_tracks": completed,
            "failed_tracks": failed,
        }),
    );

    state.emit_playlist_finished(&PlaylistFinishedEvent {
        playlist_id: playlist_id.to_string(),
        title: title.to_string(),
        save_dir: save_dir.to_string(),
        completed,
        failed,
        total: total_tracks,
        failed_indices: failed_indices.clone(),
    });

    state.ws_clients.broadcast(
        &serde_json::json!({
            "type": "PLAYLIST_FINISHED",
            "playlistId": playlist_id,
            "title": title,
            "saveDir": save_dir,
            "completed": completed,
            "failed": failed,
            "total": total_tracks,
        })
        .to_string(),
    );

    RUNNING_PLAYLISTS.lock().unwrap().remove(playlist_id);
    // Keep the DB row so the user can retry failed tracks.
}

/// Retry failed tracks from a completed playlist — creates a new playlist job.
pub async fn retry_failed_playlist(
    state: Arc<AppState>,
    playlist_id: &str,
) -> Result<(String, i64, String, String), String> {
    let row = state
        .db
        .get_playlist_job(playlist_id)
        .map_err(|e| format!("DB error: {}", e))?
        .ok_or_else(|| "Playlist job not found".to_string())?;

    if row.failed_tracks == 0 {
        return Err("No failed tracks to retry".to_string());
    }

    let failed_indices: Vec<i64> = row
        .failed_indices
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();

    if failed_indices.is_empty() {
        return Err("No failed track indices found".to_string());
    }

    let all_entries: Vec<ytdlp::PlaylistEntry> =
        serde_json::from_str(&row.entries).unwrap_or_default();

    // Filter to only the failed entries, clearing indices for sequential numbering.
    let retry_entries: Vec<ytdlp::PlaylistEntry> = failed_indices
        .iter()
        .filter_map(|&idx| {
            let i = idx as usize;
            if i < all_entries.len() {
                let mut entry = all_entries[i].clone();
                entry.index = None; // Sequential from 1 in the retry
                Some(entry)
            } else {
                None
            }
        })
        .collect();

    if retry_entries.is_empty() {
        return Err("Failed to resolve entries for retry".to_string());
    }

    let retry_title = format!("{} - Retry", row.title);
    let playlist_dir_name = util::sanitize_filename(&retry_title);
    let (base_dir, _, _) = state.get_runtime_settings();
    let save_dir = base_dir.join("playlists").join(&playlist_dir_name);
    std::fs::create_dir_all(&save_dir)
        .map_err(|e| format!("Failed to create retry directory: {}", e))?;

    let id = Uuid::new_v4().to_string();
    let entries_json = serde_json::to_string(&retry_entries).unwrap_or_default();

    let new_row = db::PlaylistJobRow {
        id: id.clone(),
        device_id: "desktop".to_string(),
        playlist_url: row.playlist_url.clone(),
        title: retry_title.clone(),
        save_dir: save_dir.to_string_lossy().to_string(),
        status: "queued".to_string(),
        current_index: 0,
        total_tracks: retry_entries.len() as i64,
        completed_tracks: 0,
        failed_tracks: 0,
        entries: entries_json,
        settings: row.settings.clone(),
        referer: row.referer.clone(),
        threads: row.threads,
        current_track_title: None,
        error: None,
        failed_indices: None,
        downloaded_bytes: Some(0),
        total_bytes: Some(0),
        created_at: now_secs(),
    };

    state.db.insert_playlist_job(&new_row).map_err(|e| format!("DB error: {}", e))?;

    // Emit playlist-queued Tauri event so the frontend shows the retry immediately.
    state.emit_playlist_queued(&PlaylistQueuedEvent {
        playlist_id: id.clone(),
        count: 0,
        total: retry_entries.len() as i64,
        folder: save_dir.to_string_lossy().to_string(),
        title: retry_title.clone(),
    });

    schedule_playlist_job(state, id.clone());

    Ok((id, retry_entries.len() as i64, retry_title, save_dir.to_string_lossy().to_string()))
}

/// Download a single track by spawning the engine process.
async fn download_track(
    state: &Arc<AppState>,
    track_key: &str,
    url: &str,
    save_path: &str,
    threads: u32,
    max_rate: u64,
    quiet: bool,
    read_buffer: u32,
    auto_tune: bool,
    referer: Option<&str>,
) -> (bool, Option<String>) {
    let on_progress = {
        let state = state.clone();
        let key = track_key.to_string();
        move |prog: crate::engine::EngineProgress| {
            let pct = match (prog.downloaded, prog.total) {
                (Some(d), Some(t)) if t > 0 => (d as f64 / t as f64) * 100.0,
                _ => 0.0,
            };
            state.emit_progress(
                &key,
                prog.downloaded.unwrap_or(0),
                prog.total.unwrap_or(0),
                prog.speed_bps.unwrap_or(0),
                prog.eta_secs.unwrap_or(0),
                pct,
            );
        }
    };

    let last_err = std::sync::Arc::new(std::sync::Mutex::new(None::<String>));
    let base_dir = std::path::Path::new(save_path)
        .parent()
        .map(|p| p.to_string_lossy().into_owned());
    match EngineProcess::spawn(
        track_key.to_string(),
        url,
        save_path,
        threads.clamp(1, 64),
        max_rate,
        quiet,
        read_buffer,
        auto_tune,
        referer,
        base_dir.as_deref(),
        on_progress,
        Some(last_err.clone()),
    ) {
        Ok((engine, _reader)) => {
            let code = engine.blocking_wait();
            if code == Some(0) {
                (true, None)
            } else {
                let detail = last_err
                    .lock()
                    .unwrap()
                    .clone()
                    .unwrap_or_else(|| format!("Engine exited with code {}", code.unwrap_or(-1)));
                (false, Some(detail))
            }
        }
        Err(e) => (false, Some(e)),
    }
}

/// Pause a running playlist job.
pub fn pause_playlist_job(playlist_id: &str) {
    let mut running = RUNNING_PLAYLISTS.lock().unwrap();
    if let Some(rp) = running.get_mut(playlist_id) {
        rp.intent = "paused".to_string();
        rp.cancel_flag.store(true, Ordering::SeqCst);
    }
}

/// Cancel a running playlist job.
pub fn cancel_playlist_job(app: &AppState, playlist_id: &str) {
    {
        let mut running = RUNNING_PLAYLISTS.lock().unwrap();
        if let Some(rp) = running.get_mut(playlist_id) {
            rp.intent = "cancelled".to_string();
            rp.cancel_flag.store(true, Ordering::SeqCst);
        }
    }
    // Tauri event.
    app.emit_playlist_removed(&PlaylistRemovedEvent {
        playlist_id: playlist_id.to_string(),
    });
    // WebSocket broadcast.
    app.ws_clients.broadcast_playlist_removed(playlist_id);
    let _ = app.db.delete_playlist_job(playlist_id);
    RUNNING_PLAYLISTS.lock().unwrap().remove(playlist_id);
}

/// Dismiss a completed playlist — deletes the DB row and removes from UI.
pub fn dismiss_playlist_job(app: &AppState, playlist_id: &str) {
    app.emit_playlist_removed(&PlaylistRemovedEvent {
        playlist_id: playlist_id.to_string(),
    });
    app.ws_clients.broadcast_playlist_removed(playlist_id);
    let _ = app.db.delete_playlist_job(playlist_id);
    RUNNING_PLAYLISTS.lock().unwrap().remove(playlist_id);
}

/// Resume a paused playlist job.
pub fn resume_playlist_job(state: Arc<AppState>, playlist_id: &str) {
    let row = match state.db.get_playlist_job(playlist_id).ok().flatten() {
        Some(r) => r,
        None => return,
    };
    if row.status != "paused" && row.status != "queued" {
        return;
    }
    let _ = state
        .db
        .update_playlist_job(playlist_id, &serde_json::json!({"status": "queued"}));
    schedule_playlist_job(state, playlist_id.to_string());
}

/// Check if a playlist job is currently running.
pub fn is_playlist_running(playlist_id: &str) -> bool {
    RUNNING_PLAYLISTS.lock().unwrap().contains_key(playlist_id)
}

/// Broadcast a playlist update event (WebSocket + Tauri event).
fn broadcast_playlist_update(
    state: &AppState,
    playlist_id: &str,
    status: &str,
    current: i64,
    total: i64,
    stem: &str,
    track_title: &str,
) {
    let row = match state.db.get_playlist_job(playlist_id).ok().flatten() {
        Some(r) => r,
        None => return,
    };

    let file_name = format!("{} ({}/{})", row.title, current + 1, total);
    let tauri_event = PlaylistProgressEvent {
        playlist_id: playlist_id.to_string(),
        file_name: file_name.clone(),
        status: status.to_string(),
        current: current + 1,
        total,
        completed: row.completed_tracks,
        failed: row.failed_tracks,
        track_title: if stem.is_empty() {
            row.current_track_title.clone()
        } else {
            Some(track_title.to_string())
        },
        save_dir: row.save_dir.clone(),
        downloaded: row.downloaded_bytes.unwrap_or(0),
        total_bytes: row.total_bytes.unwrap_or(0),
        error: row.error.clone(),
    };

    // Emit Tauri event for the desktop frontend.
    state.emit_playlist_update(&tauri_event);

    // Broadcast via WebSocket for the extension.
    state.ws_clients.broadcast(
        &serde_json::json!({
            "type": "PLAYLIST_UPDATE",
            "playlistId": playlist_id,
            "fileName": file_name,
            "status": status,
            "current": current + 1,
            "total": total,
            "completed": row.completed_tracks,
            "failed": row.failed_tracks,
            "trackTitle": tauri_event.track_title,
            "saveDir": row.save_dir,
            "downloaded": row.downloaded_bytes.unwrap_or(0),
            "totalBytes": row.total_bytes.unwrap_or(0),
            "error": row.error,
            "isPlaylist": true,
        })
        .to_string(),
    );
}
