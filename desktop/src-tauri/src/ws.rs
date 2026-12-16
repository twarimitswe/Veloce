use std::collections::HashMap;
use std::net::Ipv4Addr;
use std::path::Path;
use std::sync::{Arc, Mutex};

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        State as AxumState,
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use futures_util::{SinkExt, StreamExt};

use crate::config::Config;
use crate::download::{self, StartDownloadRequest};
use crate::playlist;
use crate::state::AppState;
use crate::util;
use crate::ws_outbox::Outbox;

fn anikoto_folder(base: &Path, series: &str, season: &str, named: bool) -> std::path::PathBuf {
    let root = base.join("seasons");
    if named { root.join(season) } else { root.join(series).join(season) }
}

/// Thread-safe registry of connected WebSocket clients.
pub struct WsClients {
    next_id: Mutex<u64>,
    clients: Mutex<HashMap<u64, Arc<Outbox>>>,
}

impl WsClients {
    pub fn new() -> Self {
        Self {
            next_id: Mutex::new(0),
            clients: Mutex::new(HashMap::new()),
        }
    }

    fn add(&self, tx: Arc<Outbox>) -> u64 {
        let mut next = self.next_id.lock().unwrap();
        let id = *next;
        *next += 1;
        self.clients.lock().unwrap().insert(id, tx);
        id
    }

    pub fn remove(&self, id: u64) {
        self.clients.lock().unwrap().remove(&id);
    }

    pub fn broadcast(&self, msg: &str) {
        let mut clients = self.clients.lock().unwrap();
        clients.retain(|_id, tx| tx.send(msg.to_string()));
    }

    pub fn broadcast_progress(
        &self,
        download_id: &str,
        downloaded: u64,
        total: u64,
        speed_bps: u64,
        eta_secs: u64,
    ) {
        let msg = serde_json::json!({
            "type": "PROGRESS",
            "downloadId": download_id,
            "downloaded": downloaded,
            "total": total,
            "speedBps": speed_bps,
            "etaSecs": eta_secs,
        })
        .to_string();
        self.clients.lock().unwrap().retain(|_, tx| tx.progress(download_id, msg.clone()));
    }

    pub fn broadcast_ack(
        &self,
        download_id: &str,
        file_name: &str,
        status: &str,
        queued_at: i64,
        source_url: &str,
        activity: Option<&str>,
        request_id: Option<&str>,
    ) {
        let msg = serde_json::json!({
            "type": "DOWNLOAD_ACK",
            "downloadId": download_id,
            "fileName": file_name,
            "status": status,
            "queuedAt": queued_at,
            "sourceUrl": source_url,
            "activity": activity,
            "requestId": request_id,
        })
        .to_string();
        self.broadcast(&msg);
    }

    pub fn broadcast_activity(&self, download_id: &str, activity: &str) {
        self.broadcast(&serde_json::json!({
            "type": "DOWNLOAD_ACTIVITY",
            "downloadId": download_id,
            "activity": activity,
        }).to_string());
    }

    pub fn broadcast_completed(&self, download_id: &str, status: &str, downloaded: u64, total: u64) {
        let msg = serde_json::json!({
            "type": "DOWNLOAD_COMPLETED",
            "downloadId": download_id,
            "status": status,
            "downloaded": downloaded,
            "total": total,
        })
        .to_string();
        self.broadcast(&msg);
    }

    pub fn broadcast_error(&self, download_id: &str, error: &str) {
        let msg = serde_json::json!({
            "type": "DOWNLOAD_ERROR",
            "downloadId": download_id,
            "error": error,
        })
        .to_string();
        self.broadcast(&msg);
    }

    pub fn broadcast_paused(&self, download_id: &str) {
        let msg = serde_json::json!({
            "type": "DOWNLOAD_PAUSED",
            "downloadId": download_id,
        })
        .to_string();
        self.broadcast(&msg);
    }

    pub fn broadcast_removed(&self, download_id: &str) {
        let msg = serde_json::json!({
            "type": "DOWNLOAD_REMOVED",
            "downloadId": download_id,
        })
        .to_string();
        self.broadcast(&msg);
    }

    // ── Playlist broadcasts (backend parity) ───────────────────────────────

    pub fn broadcast_playlist_queued(&self, playlist_id: &str, count: i64, total: i64, folder: &str, title: &str) {
        let msg = serde_json::json!({
            "type": "PLAYLIST_QUEUED",
            "playlistId": playlist_id,
            "count": count,
            "total": total,
            "folder": folder,
            "title": title,
        })
        .to_string();
        self.broadcast(&msg);
    }

    pub fn broadcast_playlist_removed(&self, playlist_id: &str) {
        let msg = serde_json::json!({
            "type": "PLAYLIST_REMOVED",
            "playlistId": playlist_id,
        })
        .to_string();
        self.broadcast(&msg);
    }
}

pub struct WsState {
    pub app: Arc<AppState>,
    pub clients: Arc<WsClients>,
}

pub async fn start_ws_server(app: Arc<AppState>, clients: Arc<WsClients>, port: u16) {
    // Startup reconciliation (backend parity)
    if let Ok(interrupted) = app.db.list_interrupted_downloads() {
        for row in interrupted {
            // Only auto-resume rows that made real progress. A row with no bytes,
            // no partial file and no resume sidecar is likely a job that fails
            // immediately (dead URL, missing engine, bad cookies); re-running it on
            // every startup just re-fails it. Surface it for a deliberate retry.
            let made_progress = row.downloaded_bytes.unwrap_or(0) > 0
                || crate::util::has_resume_state(Path::new(&row.save_path))
                || Path::new(&row.save_path).exists();
            if !made_progress {
                log::info!("Interrupted download {} had no progress — marking for manual retry", row.id);
                let _ = app.db.update_download_status(&row.id, "failed");
                app.ws_clients
                    .broadcast_error(&row.id, "Interrupted before any data downloaded — click Retry.");
                continue;
            }
            log::info!("Reconciling interrupted download on startup: {}", row.id);
            let _ = app.db.update_download_status(&row.id, "queued");

            let job = crate::scheduler::JobState {
                id: row.id.clone(),
                url: row.url.clone(),
                direct_url: row.direct_url.clone(),
                file_name: row.file_name.clone(),
                save_path: row.save_path.clone(),
                status: "queued".to_string(),
                downloaded: row.downloaded_bytes.unwrap_or(0) as u64,
                total: row.total_bytes.unwrap_or(0) as u64,
                speed_bps: 0,
                eta_secs: 0,
                is_playlist: false,
                error: None,
                threads: None,
                merge_via_ytdlp: false,
                failed_cdn_url: None,
                mediafire_browser_link: false,
            };
            app.scheduler.enqueue(job);
        }
        if app.scheduler.queue_depth() > 0 {
            crate::download::pump_scheduler(app.clone());
        }
    }

    let ws_state = Arc::new(WsState {
        app,
        clients: clients.clone(),
    });

    let router = Router::new()
        .route("/ws", get(ws_handler))
        .with_state(ws_state);

    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, port))
        .await
        .expect("Failed to bind Veloce on loopback; check for another coordinator");
    log::info!("WebSocket server listening on ws://127.0.0.1:{}/ws", port);

    axum::serve(listener, router)
        .await
        .expect("WebSocket server exited with error");
}

fn verify_origin(headers: &HeaderMap) -> bool {
    let config = Config::from_env();
    let origin = headers
        .get("origin")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");

    if origin.is_empty() {
        return true;
    }
    if origin.starts_with("chrome-extension://") || origin.starts_with("moz-extension://") {
        if config.allowed_extension_ids.is_empty() {
            return true;
        }
        let id = origin
            .trim_start_matches("chrome-extension://")
            .trim_start_matches("moz-extension://")
            .split('/')
            .next()
            .unwrap_or("");
        return config
            .allowed_extension_ids
            .iter()
            .any(|allowed| allowed == id);
    }
    if let Ok(parsed) = url::Url::parse(origin) {
        return parsed.host_str() == Some("localhost")
            || parsed.host_str() == Some("127.0.0.1");
    }
    false
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    headers: HeaderMap,
    AxumState(state): AxumState<Arc<WsState>>,
) -> Response {
    if !verify_origin(&headers) {
        log::warn!("Rejected WebSocket from disallowed origin");
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.on_upgrade(move |socket| handle_socket(socket, state))
        .into_response()
}

async fn handle_socket(socket: WebSocket, state: Arc<WsState>) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let outbox = Arc::new(Outbox::default());
    let client_id = state.clients.add(outbox.clone());
    send_initial_state(&state.app, &outbox);

    let write = async {
        loop {
            let message = outbox.recv().await;
            if ws_tx.send(Message::Text(message.into())).await.is_err() {
                break;
            }
        }
    };
    let read = async {
        while let Some(Ok(msg)) = ws_rx.next().await {
            if let Message::Text(text) = msg {
                handle_message(&text, &state, &outbox).await;
            }
        }
    };
    tokio::select! {
        _ = write => {},
        _ = read => {},
        _ = outbox.disconnected() => {},
    }
    state.clients.remove(client_id);
}

fn snapshot_status(status: &str) -> &str {
    // Extension popup only shows Retry for status === 'error'.
    match status {
        "failed" | "cancelled" => "error",
        other => other,
    }
}

fn send_initial_state(app: &AppState, tx: &Arc<Outbox>) {
    // Register the extension device so foreign-key constraints don't fail on download inserts.
    let _ = app.db.upsert_device("extension");
    let _ = app.db.upsert_device("desktop");

    let settings = app.get_ui_settings();
    let path = settings
        .get("baseDirectory")
        .and_then(|v| v.as_str())
        .unwrap_or_default();

    let _ = tx.send(
        serde_json::json!({
            "type": "DIRECTORY_SELECTED",
            "payload": { "path": path }
        })
        .to_string(),
    );
    let _ = tx.send(
        serde_json::json!({
            "type": "SETTINGS",
            "settings": {
                "maxConcurrentDownloads": settings.get("maxConcurrentDownloads"),
                "defaultThreads": settings.get("defaultThreads"),
                "maxRateBytes": settings.get("maxRateBytes"),
                "baseDirectory": path,
                "engineQuiet": settings.get("engineQuiet"),
                "playlistFormats": settings.get("playlistFormats"),
            }
        })
        .to_string(),
    );

    send_download_snapshot(app, tx);
}

fn send_download_snapshot(app: &AppState, tx: &Arc<Outbox>) {
    let mut snapshot: Vec<serde_json::Value> = Vec::new();
    if let Ok(downloads) = app.db.list_popup_downloads() {
        for d in downloads {
            snapshot.push(serde_json::json!({
                "downloadId": d.id,
                "fileName": d.file_name,
                "sourceUrl": crate::formats::download_source_page(&d.url, d.referer.as_deref(), d.source_page.as_deref()),
                "status": snapshot_status(&d.status),
                "queuedAt": d.queued_at.unwrap_or(0),
                "downloaded": d.downloaded_bytes.unwrap_or(0),
                "total": d.total_bytes.unwrap_or(0),
                "error": if d.status == "failed" || d.status == "error" {
                    serde_json::Value::String("Download failed — click Retry".into())
                } else {
                    serde_json::Value::Null
                },
            }));
        }
    }
    if let Ok(playlists) = app.db.list_popup_playlist_jobs() {
        for row in playlists {
            snapshot.push(serde_json::json!({
                "downloadId": row.id,
                "sourceUrl": row.playlist_url,
                "fileName": format!("{} ({}/{})", row.title, row.current_index, row.total_tracks),
                "status": snapshot_status(&row.status),
                "downloaded": row.downloaded_bytes.unwrap_or(0),
                "total": row.total_bytes.unwrap_or(0),
                "queuedAt": row.created_at * 1000,
				"playlistCurrent": row.current_index,
				"playlistTotal": row.total_tracks,
                "error": row.error,
                "isPlaylist": true,
            }));
        }
    }
    let _ = tx.send(serde_json::json!({
        "type": "DOWNLOAD_SNAPSHOT",
        "downloads": snapshot,
    }).to_string());
}



async fn handle_message(
    text: &str,
    state: &Arc<WsState>,
    tx: &Arc<Outbox>,
) {
    let data: serde_json::Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(_) => return,
    };

    let msg_type = data["type"].as_str().unwrap_or("");
    log::info!("[WS] Received message type: {}", msg_type);

    match msg_type {
        "PING" => {
            let _ = tx.send(serde_json::json!({"type": "PONG"}).to_string());
        }

        "GET_DOWNLOAD_SNAPSHOT" => send_download_snapshot(&state.app, tx),

        "GET_PLAYLIST_TRACKS" | "OPEN_PLAYLIST_TRACK" => {
            let id = data["downloadId"].as_str().unwrap_or("").to_string();
            let request_id = data["requestId"].as_str().map(str::to_owned);
            let index = data["index"].as_u64().and_then(|value| usize::try_from(value).ok());
            let get_tracks = msg_type == "GET_PLAYLIST_TRACKS";
            let app = state.app.clone();
            let tx = tx.clone();
            tokio::task::spawn_blocking(move || {
                let row = app.db.get_playlist_job(&id).ok().flatten();
                if get_tracks {
                    let tracks = row.as_ref().map(playlist::track_details);
                    let _ = tx.send(serde_json::json!({
                        "type": "PLAYLIST_TRACKS", "requestId": request_id, "tracks": tracks
                    }).to_string());
                } else {
                    let path = row.as_ref().zip(index).and_then(|(row, index)| playlist::track_file(row, index));
                    let result = path.ok_or_else(|| "The playable track file is no longer available.".to_string())
                        .and_then(|path| util::open_path(&path.to_string_lossy()));
                    if let Err(error) = result {
                        let _ = tx.send(serde_json::json!({ "type": "FILE_ACTION_ERROR", "error": error }).to_string());
                    }
                }
            });
        }

        "LIST_FORMATS" => {
            let url = data["payload"]["url"].as_str().unwrap_or("").to_string();
            let force = data["payload"]["force"].as_bool().unwrap_or(false);
            let request_id = data["requestId"].as_str().unwrap_or("").to_string();
            let app = state.app.clone();
            let tx = tx.clone();

            // Do not block the WebSocket read loop — prefetches and user clicks share one connection.
            tokio::spawn(async move {
                match download::list_formats_for_url(&app, &url, force).await {
                    Ok(formats) if formats.is_empty() => {
                        let _ = tx.send(
                            serde_json::json!({
                                "type": "FORMATS_ERROR",
                                "requestId": request_id,
                                "error": "No formats found for this URL.",
                            })
                            .to_string(),
                        );
                    }
                    Ok(formats) => {
                        let formats_json: Vec<serde_json::Value> = formats
                            .iter()
                            .map(|f| {
                                serde_json::json!({
                                    "id": f.id,
                                    "label": f.label,
                                    "url": f.url,
                                    "ext": f.ext,
                                    "filesize": f.filesize,
                                    "source": f.source,
                                    "kind": f.kind,
                                })
                            })
                            .collect();
                        let _ = tx.send(
                            serde_json::json!({
                                "type": "FORMATS_LIST",
                                "requestId": request_id,
                                "formats": formats_json,
                            })
                            .to_string(),
                        );
                    }
                    Err(e) => {
                        let _ = tx.send(
                            serde_json::json!({
                                "type": "FORMATS_ERROR",
                                "requestId": request_id,
                                "error": e,
                            })
                            .to_string(),
                        );
                    }
                }
            });
        }

        "PREPARE_ANIKOTO_FOLDERS" => {
            let payload = &data["payload"];
            let page = payload["pageUrl"].as_str().and_then(crate::formats::anikoto_episode_url);
            let series = payload["series"].as_str().filter(|name| crate::formats::is_season_folder_name(name));
            let seasons = payload["seasons"].as_array().and_then(|values| {
                values.iter().map(|value| value.as_str().filter(|name| crate::formats::is_season_folder_name(name)))
                    .collect::<Option<Vec<_>>>()
            });
            let open = payload["open"].as_bool() == Some(true);
            let named = payload["named"].as_bool() == Some(true);
            let error = if let (Some(_), Some(series), Some(seasons)) = (page, series, seasons.filter(|items| {
                !items.is_empty() && (!open || items.len() == 1)
            })) {
                let base = payload["baseDirectory"].as_str().filter(|value| !value.trim().is_empty())
                    .map(std::path::PathBuf::from).unwrap_or_else(|| state.app.get_runtime_settings().0);
                let mut error = None;
                for season in seasons {
                    let directory = anikoto_folder(&base, series, season, named);
                    if tokio::fs::create_dir_all(&directory).await.is_err() {
                        error = Some("Could not create the Anikoto season folders.");
                        break;
                    }
                    if open && util::open_path(&directory.to_string_lossy()).is_err() {
                        error = Some("Could not open the file explorer.");
                    }
                }
                error
            } else {
                Some("Invalid Anikoto season folder.")
            };
            let _ = tx.send(serde_json::json!({
                "type": "ANIKOTO_FOLDERS_READY", "requestId": data["requestId"], "error": error
            }).to_string());
        }

        "NEW_DOWNLOAD" => {
            let payload = &data["payload"];
            let raw_url = payload["url"].as_str().unwrap_or("");
            let direct_url = payload["directUrl"].as_str().map(|s| s.to_string());
            let file_name = payload["fileName"].as_str().unwrap_or("download_file");
            let referer = payload["referer"]
                .as_str()
                .or_else(|| payload["pageUrl"].as_str())
                .map(|s| s.to_string());
            let is_playlist = payload["playlist"].as_bool().unwrap_or(false);

            if raw_url.is_empty() {
                let _ = tx.send(
                    serde_json::json!({
                        "type": "DOWNLOAD_ERROR",
                        "downloadId": null,
                        "requestId": data["requestId"],
                        "error": "No URL provided"
                    })
                    .to_string(),
                );
                return;
            }

            let url = if is_playlist {
                raw_url.to_string()
            } else {
                let canonical = match (direct_url.as_deref(), referer.as_deref()) {
                    (Some(direct), Some(page)) if direct == raw_url => page,
                    _ => raw_url,
                };
                crate::formats::normalize_url(canonical)
            };

            if !crate::util::is_safe_download_url(&url) {
                log::error!("[WS] Blocked NEW_DOWNLOAD: unsafe download URL");
                let _ = tx.send(
                    serde_json::json!({
                        "type": "DOWNLOAD_ERROR",
                        "downloadId": null,
                        "requestId": data["requestId"],
                        "error": "Blocked: download URL points to a private or local network address"
                    })
                    .to_string(),
                );
                return;
            }

            if let Some(ref direct) = direct_url {
                if !crate::util::is_safe_download_url(direct) {
                    log::error!("[WS] Blocked NEW_DOWNLOAD: unsafe direct URL");
                    let _ = tx.send(
                        serde_json::json!({
                            "type": "DOWNLOAD_ERROR",
                            "downloadId": null,
                            "requestId": data["requestId"],
                            "error": "Blocked: direct URL points to a private or local network address"
                        })
                        .to_string(),
                    );
                    return;
                }
            }

            if is_playlist {
                // ── Playlist download (backend parity) ─────────────────────
                let app = state.app.clone();
                let pl_url = url.clone();
                let pl_file_name = file_name.to_string();
                let pl_referer = referer.clone();
                let pl_tx = tx.clone();
                let threads = payload["threads"].as_u64().unwrap_or(8) as u32;

                tokio::spawn(async move {
                    match playlist::queue_playlist_download(
                        &app, &pl_url,
                        Some(&pl_file_name),
                        pl_referer.as_deref(),
                        threads,
                    ).await {
                        Ok((playlist_id, total, title, folder)) => {
                            // Schedule the playlist, broadcast queued event.
                            playlist::schedule_playlist_job(app.clone(), playlist_id.clone());

                            // Tauri event for desktop frontend.
                            app.emit_playlist_queued(
                                &crate::state::PlaylistQueuedEvent {
                                    playlist_id: playlist_id.clone(),
                                    count: total,
                                    total,
                                    folder: folder.clone(),
                                    title: title.clone(),
                                },
                            );

                            // WebSocket broadcast for extension.
                            app.ws_clients.broadcast_playlist_queued(
                                &playlist_id, total, total, &folder, &title,
                            );
                            let _ = pl_tx.send(
                                serde_json::json!({
                                    "type": "PLAYLIST_QUEUED",
                                    "playlistId": playlist_id,
                                    "count": total,
                                    "total": total,
                                    "folder": folder,
                                    "title": title,
                                })
                                .to_string(),
                            );
                        }
                        Err(e) => {
                            let _ = pl_tx.send(
                                serde_json::json!({
                                    "type": "DOWNLOAD_ERROR",
                                    "downloadId": null,
                                    "error": e,
                                })
                                .to_string(),
                            );
                        }
                    }
                });
                return;
            }

            // ── Single download ───────────────────────────────────────────
            let mut download_id = uuid::Uuid::new_v4().to_string();
            let mut saved_path = None;
            let requested_name = util::sanitize_filename(file_name);
            let mediafire = crate::formats::detect_source(&url) == crate::formats::MediaSource::MediaFire;
            let source_page = payload["pageUrl"].as_str().and_then(crate::formats::anikoto_episode_url);
            let mut base_directory = payload["baseDirectory"]
                .as_str()
                .filter(|value| !value.trim().is_empty())
                .map(String::from);
            let mut legacy_season_directories = Vec::new();
            let season_directory = if let Some(folders) = payload.get("seasonFolders") {
                let parts = folders["series"].as_str().zip(folders["season"].as_str());
                let legacy_season = folders.get("legacySeason");
                let Some((series, season)) = parts.filter(|(series, season)| {
                    source_page.is_some() && crate::formats::is_season_folder_name(series)
                        && crate::formats::is_season_folder_name(season)
                        && legacy_season.is_none_or(|value| value.as_str().is_some_and(crate::formats::is_season_folder_name))
                }) else {
                    let _ = tx.send(serde_json::json!({
                        "type": "DOWNLOAD_ERROR", "downloadId": null, "requestId": data["requestId"],
                        "error": "Invalid Anikoto season folder."
                    }).to_string());
                    return;
                };
                let base = base_directory.take().map(std::path::PathBuf::from)
                    .unwrap_or_else(|| state.app.get_runtime_settings().0);
                let named = folders["named"].as_bool() == Some(true);
                if named {
                    legacy_season_directories.push(anikoto_folder(&base, series, season, false));
                    if let Some(legacy) = legacy_season.and_then(serde_json::Value::as_str) {
                        legacy_season_directories.push(anikoto_folder(&base, series, legacy, false));
                    }
                } else if season == "Season 01" {
                    legacy_season_directories.push(anikoto_folder(&base, series, series, false));
                }
                let directory = anikoto_folder(&base, series, season, named);
                base_directory = Some(directory.to_string_lossy().into_owned());
                Some(directory)
            } else {
                None
            };
            let variant = ((direct_url.is_some() && !mediafire) || source_page.is_some()).then_some(requested_name.as_str());
            let source_key = source_page.as_deref().unwrap_or(&url);

            // Deduplication & Resume (backend parity)
            let legacy_referer = referer.as_deref().filter(|referer| {
                source_page.is_some() && crate::formats::mega_play_origin(Some(referer)).is_some()
            });
            let existing = state.app.db.find_resumable_by_url(source_key, variant, legacy_referer, season_directory.as_deref()).ok().flatten()
                .or_else(|| legacy_season_directories.iter().find_map(|directory| {
                    state.app.db.find_resumable_by_url(source_key, variant, legacy_referer, Some(directory)).ok().flatten()
                }))
                .or_else(|| source_page.as_ref().and_then(|_| state.app.db.find_resumable_by_url(&url, variant, None, season_directory.as_deref()).ok().flatten())
                    .filter(|row| row.source_page.is_none()));
            if let Some(existing) = existing {
                let status = existing.status.as_str();
                if matches!(status, "queued" | "downloading") {
                    log::info!("NEW_DOWNLOAD deduplicated (status {}): {}", status, existing.id);
                    let _ = tx.send(
                        serde_json::json!({
                            "type": "DOWNLOAD_ACK",
                            "downloadId": existing.id,
                            "fileName": existing.file_name,
                            "status": status,
                            "queuedAt": existing.queued_at.unwrap_or(0),
                            "requestId": data["requestId"],
                            "alreadyActive": true,
                        })
                        .to_string(),
                    );
                    return;
                }
                log::info!("NEW_DOWNLOAD resuming existing download: {}", existing.id);
                if state.app.scheduler.is_active(&existing.id) {
                    return;
                }
                if season_directory.is_some() {
                    base_directory = std::path::Path::new(&existing.save_path)
                        .parent().map(|directory| directory.to_string_lossy().into_owned());
                }
                saved_path = Some(existing.save_path);
                download_id = existing.id;
            } else if !payload["confirmRepeat"].as_bool().unwrap_or(false) {
                let done = state.app.db.find_completed_on_disk_by_url(source_key, variant, season_directory.as_deref()).ok().flatten()
                    .or_else(|| legacy_season_directories.iter().find_map(|directory| {
                        state.app.db.find_completed_on_disk_by_url(source_key, variant, Some(directory)).ok().flatten()
                    }));
                if let Some(done) = done {
                    let _ = tx.send(serde_json::json!({
                        "type": "DOWNLOAD_CONFIRM_REQUIRED",
                        "requestId": data["requestId"],
                        "fileName": done.file_name,
                        "downloadId": done.id,
                    }).to_string());
                    return;
                }
            }

            let app_state = state.app.clone();
            let threads = payload["threads"].as_u64().map(|t| t as u32);
            let request_id = data["requestId"].as_str().map(str::to_owned);
            let resumed_id = saved_path.as_ref().map(|_| download_id.clone());
            let req = StartDownloadRequest {
                request_id: request_id.clone(),
                queued_at: Some(download::request_time(payload["queuedAt"].as_i64())),
                mediafire_browser_link: payload["mediafireBrowserLink"].as_bool().unwrap_or(false),
                url,
                source_page,
                direct_url,
                file_name: file_name.to_string(),
                referer,
                device_id: "extension".to_string(),
                download_id: Some(download_id.clone()),
                save_path: saved_path,
                base_directory,
                restrict_to_base: season_directory.is_some(),
                threads,
            };

            // Clone tx so the spawned task can send responses back to this client.
            let task_tx = tx.clone();

            tokio::spawn(async move {
                match download::enqueue_download_job(app_state, req).await {
                    Ok(id) => {
                        log::info!("NEW_DOWNLOAD enqueued: {}", id);
                    }
                    Err(e) => {
                        log::error!("NEW_DOWNLOAD failed: {}", e);
                        let _ = task_tx.send(
                            serde_json::json!({
                                "type": "DOWNLOAD_ERROR",
                                "downloadId": resumed_id,
                                "requestId": request_id,
                                "error": e,
                            })
                            .to_string(),
                        );
                    }
                }
            });
        }

        "SAVE_BLOB" => {
            // Spawn so large base64 decode + disk write cannot stall the WS read loop.
            let payload = data["payload"].clone();
            let app = state.app.clone();
            let task_tx = tx.clone();
            tokio::spawn(async move {
                let base64 = payload["base64"].as_str().unwrap_or("");
                let file_name = payload["fileName"].as_str().unwrap_or("download");
                let mime = payload["mime"].as_str();
                let source_url = payload["sourceUrl"]
                    .as_str()
                    .or_else(|| payload["pageUrl"].as_str())
                    .unwrap_or("blob:browser");
                // Keep the encoded payload out of history for older extensions.
                let source_url = if source_url.get(..5).is_some_and(|s| s.eq_ignore_ascii_case("data:")) {
                    "data:"
                } else {
                    source_url
                };

                match download::save_blob_download(&app, base64, file_name, mime, source_url, payload["queuedAt"].as_i64()).await {
                    Ok(id) => log::info!("SAVE_BLOB completed: {}", id),
                    Err(e) => {
                        let _ = task_tx.send(
                            serde_json::json!({
                                "type": "DOWNLOAD_ERROR",
                                "downloadId": null,
                                "error": e,
                            })
                            .to_string(),
                        );
                    }
                }
            });
        }

        "PAUSE_DOWNLOAD" => {
            // Check playlist jobs first (backend parity).
            if let Some(id) = data["downloadId"].as_str() {
                if playlist::is_playlist_running(id) {
                    playlist::pause_playlist_job(id);
                } else {
                    let _ = download::pause_download_job(&state.app, id).await;
                }
            }
        }

        "RESUME_DOWNLOAD" => {
            if let Some(id) = data["downloadId"].as_str() {
                // Check if it's a playlist job
                if let Ok(Some(_)) = state.app.db.get_playlist_job(id) {
                    let app = state.app.clone();
                    let id = id.to_string();
                    tokio::spawn(async move {
                        playlist::resume_playlist_job(app, &id);
                    });
                } else {
                    let app = state.app.clone();
                    let id = id.to_string();
                    let task_tx = tx.clone();
                    tokio::spawn(async move {
                        if let Err(e) = download::resume_download_job(app.clone(), &id).await {
                            log::error!("RESUME_DOWNLOAD failed: {}", e);
                            let _ = app.db.update_download_status(&id, "failed");
                            app.ws_clients.broadcast_error(&id, &e);
                            let _ = task_tx.send(
                                serde_json::json!({
                                    "type": "DOWNLOAD_ERROR",
                                    "downloadId": id,
                                    "error": e,
                                })
                                .to_string(),
                            );
                        }
                    });
                }
            }
        }

        "CANCEL_DOWNLOAD" => {
            // Check playlist jobs first (backend parity).
            if let Some(id) = data["downloadId"].as_str() {
                if playlist::is_playlist_running(id) {
                    playlist::cancel_playlist_job(&state.app, id);
                } else {
                    let _ = download::cancel_download_job(&state.app, id).await;
                }
            }
        }

        "REMOVE_DOWNLOAD" => {
            // Remove from history only (keeps any completed file on disk) — backend parity.
            if let Some(id) = data["downloadId"].as_str() {
                // Check playlist jobs first
                if let Ok(Some(_)) = state.app.db.get_playlist_job(id) {
                    if !playlist::is_playlist_running(id) {
                        let _ = state.app.db.delete_playlist_job(id);
                        state.app.ws_clients.broadcast_playlist_removed(id);
                    }
                } else {
                    let is_running = {
                        let engines = state.app.active_engines.lock().unwrap();
                        engines.contains_key(id)
                    };
                    if !is_running {
                        match state.app.db.remove_download_history(id) {
                            Ok(ids) => {
                                for removed_id in ids {
                                    state.app.remove_active(&removed_id).await;
                                    state.app.ws_clients.broadcast_removed(&removed_id);
                                }
                            }
                            Err(error) => log::error!("Could not remove download history for {id}: {error}"),
                        }
                    }
                }
            }
        }

        "GET_SETTINGS" => {
            // Return merged runtime settings (desktop + extension devices).
            let settings = state.app.get_ui_settings();
            let _ = tx.send(
                serde_json::json!({
                    "type": "SETTINGS",
                    "settings": {
                        "maxConcurrentDownloads": settings.get("maxConcurrentDownloads"),
                        "defaultThreads": settings.get("defaultThreads"),
                        "maxRateBytes": settings.get("maxRateBytes"),
                        "baseDirectory": settings.get("baseDirectory"),
                        "engineQuiet": settings.get("engineQuiet"),
                        "playlistFormats": settings.get("playlistFormats"),
                    }
                })
                .to_string(),
            );
        }

        "SET_SETTINGS" => {
            // Persist on both devices so Tauri UI + extension popup stay in sync.
            if let Some(payload) = data["payload"].as_object() {
                let patch = serde_json::Value::Object(payload.clone());
                if let Err(error) = state.app.apply_settings_patch(&patch) {
                    let _ = tx.send(serde_json::json!({
                        "type": "FILE_ACTION_ERROR", "error": format!("Could not save settings: {error}")
                    }).to_string());
                    return;
                }
                let merged = state.app.get_ui_settings();
                state.app.ws_clients.broadcast(
                    &serde_json::json!({
                        "type": "SETTINGS",
                        "settings": {
                            "maxConcurrentDownloads": merged.get("maxConcurrentDownloads"),
                            "defaultThreads": merged.get("defaultThreads"),
                            "maxRateBytes": merged.get("maxRateBytes"),
                            "baseDirectory": merged.get("baseDirectory"),
                            "engineQuiet": merged.get("engineQuiet"),
                            "playlistFormats": merged.get("playlistFormats"),
                        }
                    })
                    .to_string(),
                );
            }
        }

        "REQUEST_DIRECTORY_PICKER" => {
            let request_id = data["requestId"].as_str().map(str::to_owned);
            let temporary = data["payload"]["temporary"] == true && request_id.is_some();
            let app = Arc::clone(&state.app);
            let tx = tx.clone();
            tokio::spawn(async move {
                let result = tokio::task::spawn_blocking(util::pick_directory_result)
                    .await
                    .unwrap_or(Err(()));
                if temporary {
                    let error = result.is_err().then_some("Could not open a native folder picker.");
                    let _ = tx.send(serde_json::json!({
                        "type": "DIRECTORY_PICKER_RESULT",
                        "requestId": request_id,
                        "path": result.ok().flatten(),
                        "error": error,
                    }).to_string());
                } else {
                    match result {
                        Ok(Some(path)) => {
                            let message = match app.apply_settings_patch(&serde_json::json!({
                                "baseDirectory": &path,
                                "base_dir": &path,
                            })) {
                                Ok(()) => serde_json::json!({
                                    "type": "DIRECTORY_SELECTED", "payload": { "path": path }
                                }),
                                Err(error) => serde_json::json!({
                                    "type": "FILE_ACTION_ERROR", "error": format!("Could not save directory: {error}")
                                }),
                            };
                            let _ = tx.send(message.to_string());
                        }
                        Ok(None) => {}
                        Err(()) => {
                            let _ = tx.send(serde_json::json!({
                                "type": "DIRECTORY_PICKER_UNAVAILABLE",
                                "error": "Could not open a native folder picker."
                            }).to_string());
                        }
                    }
                }
            });
        }

        "OPEN_FILE" | "REVEAL_FILE" => {
            let is_reveal = msg_type == "REVEAL_FILE";
            if let Some(id) = data["downloadId"].as_str() {
                let path = state.app.db.get_download(id).ok().flatten().map(|row| row.save_path)
                    .or_else(|| state.app.db.get_playlist_job(id).ok().flatten().map(|row| row.save_dir));
                let result = match path.filter(|path| Path::new(path).exists()) {
                    Some(path) if is_reveal => util::reveal_in_folder(&path),
                    Some(path) => util::open_path(&path),
                    None => Err("File no longer exists at its saved location.".into()),
                };
                if let Err(error) = result {
                    let _ = tx.send(serde_json::json!({ "type": "FILE_ACTION_ERROR", "error": error }).to_string());
                }
            }
        }

        _ => {
            log::debug!("Unhandled WebSocket message type: {}", msg_type);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_ws_clients_add_remove() {
        let clients = WsClients::new();
        let tx = Arc::new(Outbox::default());
        let id = clients.add(tx);
        assert!(clients.clients.lock().unwrap().contains_key(&id));
        clients.remove(id);
        assert!(!clients.clients.lock().unwrap().contains_key(&id));
    }

    #[tokio::test]
    async fn test_broadcast_progress() {
        let clients = WsClients::new();
        let tx = Arc::new(Outbox::default());
        clients.add(tx.clone());
        clients.broadcast_progress("id-1", 500, 1000, 2_500_000, 30);
        let msg = tx.recv().await;
        assert!(msg.contains("PROGRESS"));
        assert!(msg.contains("id-1"));
    }

    #[test]
    fn test_verify_extension_origin() {
        let mut headers = HeaderMap::new();
        headers
            .insert(
                "origin",
                "chrome-extension://abcdefghijklmnop".parse().unwrap(),
            );
        assert!(verify_origin(&headers));
    }

    #[test]
    fn test_reject_random_origin() {
        let mut headers = HeaderMap::new();
        headers
            .insert("origin", "https://evil.example".parse().unwrap());
        assert!(!verify_origin(&headers));
    }

    #[test]
    fn signed_generic_url_keeps_its_query() {
        assert_eq!(
            crate::formats::normalize_url("https://example.com/file?token=a&si=z#hash"),
            "https://example.com/file?token=a&si=z"
        );
    }
}
