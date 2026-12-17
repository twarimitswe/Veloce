use rusqlite::{Connection, OptionalExtension, params};
use std::path::Path;
use std::sync::Mutex;

/// Wraps the SQLite connection behind a Mutex for thread-safe access.
pub struct Database {
    conn: Mutex<Connection>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct DownloadRow {
    pub id: String,
    pub device_id: String,
    pub url: String,
    pub direct_url: Option<String>,
    pub source_page: Option<String>,
    pub referer: Option<String>,
    pub file_name: String,
    pub save_path: String,
    pub status: String,
    pub total_bytes: Option<i64>,
    pub downloaded_bytes: Option<i64>,
    pub queued_at: Option<i64>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[allow(dead_code)]
pub struct DeviceRow {
    pub id: String,
    pub created_at: i64,
    pub last_active: i64,
    pub settings: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[allow(dead_code)]
pub struct PlaylistJobRow {
    pub id: String,
    pub device_id: String,
    pub playlist_url: String,
    pub title: String,
    pub save_dir: String,
    pub status: String,
    pub current_index: i64,
    pub total_tracks: i64,
    pub completed_tracks: i64,
    pub failed_tracks: i64,
    pub entries: String,
    pub settings: Option<String>,
    pub referer: Option<String>,
    pub threads: i64,
    pub current_track_title: Option<String>,
    pub error: Option<String>,
    pub failed_indices: Option<String>,
    pub downloaded_bytes: Option<i64>,
    pub total_bytes: Option<i64>,
    pub created_at: i64,
}

impl Database {
    pub fn open(db_path: &Path) -> Result<Self, rusqlite::Error> {
        let conn = Connection::open(db_path)?;
        let db = Self {
            conn: Mutex::new(conn),
        };
        db.migrate()?;
        Ok(db)
    }

    /// In-memory database for unit/integration tests.
    pub fn open_in_memory() -> Result<Self, rusqlite::Error> {
        let conn = Connection::open_in_memory()?;
        let db = Self {
            conn: Mutex::new(conn),
        };
        db.migrate()?;
        Ok(db)
    }

    /// Create tables if they don't exist, and add columns introduced after first release.
    fn migrate(&self) -> Result<(), rusqlite::Error> {
        let conn = self.conn.lock().unwrap();

        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS devices (
                id TEXT PRIMARY KEY,
                created_at INTEGER NOT NULL,
                last_active INTEGER NOT NULL,
                settings TEXT
            );

            CREATE TABLE IF NOT EXISTS downloads (
                id TEXT PRIMARY KEY,
                device_id TEXT NOT NULL REFERENCES devices(id),
                url TEXT NOT NULL,
                direct_url TEXT,
                source_page TEXT,
                referer TEXT,
                file_name TEXT NOT NULL,
                save_path TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'queued',
                total_bytes INTEGER,
                downloaded_bytes INTEGER DEFAULT 0,
                queued_at INTEGER
            );

            CREATE INDEX IF NOT EXISTS downloads_save_path_idx ON downloads(save_path);

            CREATE TABLE IF NOT EXISTS chunks (
                id TEXT PRIMARY KEY,
                download_id TEXT NOT NULL REFERENCES downloads(id),
                chunk_index INTEGER NOT NULL,
                start_byte INTEGER NOT NULL,
                end_byte INTEGER NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending'
            );

            CREATE TABLE IF NOT EXISTS playlist_jobs (
                id TEXT PRIMARY KEY,
                device_id TEXT NOT NULL REFERENCES devices(id),
                playlist_url TEXT NOT NULL,
                title TEXT NOT NULL,
                save_dir TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'queued',
                current_index INTEGER NOT NULL DEFAULT 0,
                total_tracks INTEGER NOT NULL,
                completed_tracks INTEGER NOT NULL DEFAULT 0,
                failed_tracks INTEGER NOT NULL DEFAULT 0,
                entries TEXT NOT NULL,
                settings TEXT,
                referer TEXT,
                threads INTEGER NOT NULL DEFAULT 8,
                current_track_title TEXT,
                error TEXT,
                failed_indices TEXT,
                downloaded_bytes INTEGER DEFAULT 0,
                total_bytes INTEGER DEFAULT 0,
                created_at INTEGER NOT NULL
            );"
        )?;

        // Attempt column additions (may already exist — ignore errors).
        for sql in &[
            "ALTER TABLE downloads ADD COLUMN direct_url TEXT",
            "ALTER TABLE downloads ADD COLUMN source_page TEXT",
            "ALTER TABLE downloads ADD COLUMN referer TEXT",
            "ALTER TABLE downloads ADD COLUMN queued_at INTEGER",
            "ALTER TABLE playlist_jobs ADD COLUMN failed_indices TEXT",
        ] {
            let _ = conn.execute(sql, []);
        }

        Ok(())
    }

    // ── Devices (wired in P2: settings / device tracking) ────────────────

    #[allow(dead_code)]
    pub fn upsert_device(&self, id: &str) -> Result<(), rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO devices (id, created_at, last_active, settings)
             VALUES (?1, ?2, ?3, '{}')
             ON CONFLICT(id) DO UPDATE SET last_active = ?3",
            params![id, chrono::Utc::now().timestamp(), chrono::Utc::now().timestamp()],
        )?;
        Ok(())
    }

    pub fn get_device_settings(&self, id: &str) -> Result<Option<String>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT settings FROM devices WHERE id = ?1")?;
        let mut rows = stmt.query(params![id])?;
        match rows.next()? {
            Some(row) => Ok(row.get::<_, Option<String>>(0)?),
            None => Ok(None),
        }
    }

    pub(crate) fn merge_device_settings(
        &self,
        merge: impl Fn(Option<String>) -> String,
    ) -> Result<(), rusqlite::Error> {
        let mut conn = self.conn.lock().unwrap();
        let transaction = conn.transaction()?;
        let now = chrono::Utc::now().timestamp();
        for device in ["desktop", "extension"] {
            let previous = transaction
                .query_row("SELECT settings FROM devices WHERE id = ?1", [device], |row| row.get(0))
                .optional()?
                .flatten();
            transaction.execute(
                "INSERT INTO devices (id, created_at, last_active, settings) VALUES (?1, ?2, ?2, ?3)
                 ON CONFLICT(id) DO UPDATE SET last_active = excluded.last_active, settings = excluded.settings",
                params![device, now, merge(previous)],
            )?;
        }
        transaction.commit()
    }

    // ── Downloads ─────────────────────────────────────────────────────────

    pub fn insert_download(&self, row: &DownloadRow) -> Result<(), rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO downloads (id, device_id, url, direct_url, referer, file_name, save_path, status, total_bytes, downloaded_bytes, queued_at, source_page)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                row.id, row.device_id, row.url, row.direct_url, row.referer,
                row.file_name, row.save_path, row.status, row.total_bytes, row.downloaded_bytes, row.queued_at, row.source_page
            ],
        )?;
        Ok(())
    }

    pub fn update_download_status(&self, id: &str, status: &str) -> Result<(), rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE downloads SET status = ?1 WHERE id = ?2",
            params![status, id],
        )?;
        Ok(())
    }

    pub(crate) fn start_queued_download(&self, id: &str) -> Result<bool, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE downloads SET status = 'downloading' WHERE id = ?1 AND status = 'queued'",
            params![id],
        )
        .map(|changed| changed != 0)
    }

    pub fn update_download_url(&self, id: &str, direct_url: &str) -> Result<(), rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        conn.execute("UPDATE downloads SET direct_url = NULLIF(?1, '') WHERE id = ?2", params![direct_url, id])?;
        Ok(())
    }

    pub fn refresh_stream_source(&self, id: &str, url: &str, referer: Option<&str>, source_page: &str) -> Result<(), rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE downloads SET url = ?2, referer = COALESCE(?3, referer), source_page = ?4, status = 'queued' WHERE id = ?1",
            params![id, url, referer, source_page],
        )?;
        Ok(())
    }

    pub fn update_download_progress(&self, id: &str, downloaded: i64, total: i64) -> Result<(), rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE downloads SET downloaded_bytes = ?1, total_bytes = ?2 WHERE id = ?3",
            params![downloaded, total, id],
        )?;
        Ok(())
    }

    pub fn get_download(&self, id: &str) -> Result<Option<DownloadRow>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, device_id, url, direct_url, referer, file_name, save_path, status, total_bytes, downloaded_bytes, queued_at, source_page
             FROM downloads WHERE id = ?1"
        )?;
        let mut rows = stmt.query(params![id])?;
        match rows.next()? {
            Some(row) => Ok(Some(DownloadRow {
                id: row.get(0)?,
                device_id: row.get(1)?,
                url: row.get(2)?,
                direct_url: row.get(3)?,
                referer: row.get(4)?,
                file_name: row.get(5)?,
                save_path: row.get(6)?,
                status: row.get(7)?,
                total_bytes: row.get(8)?,
                downloaded_bytes: row.get(9)?,
                queued_at: row.get(10)?,
                source_page: row.get(11)?,
            })),
            None => Ok(None),
        }
    }

    pub fn list_popup_downloads(&self) -> Result<Vec<DownloadRow>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut paths = std::collections::HashSet::new();
        let mut downloads = Self::read_download_list(&conn, "status != 'cancelled'", [])?;
        downloads.retain(|row| {
            row.status != "completed" || row.save_path.is_empty() || paths.insert(row.save_path.clone())
        });
        Ok(downloads)
    }

    pub fn list_recent_downloads(&self, device_id: &str, limit: i64) -> Result<Vec<DownloadRow>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        Self::read_download_list(&conn,
            "device_id = ?1 AND (status IN ('queued', 'downloading', 'paused') OR rowid IN (
                SELECT rowid FROM downloads WHERE device_id = ?1
                ORDER BY COALESCE(queued_at, 0) DESC, rowid DESC LIMIT ?2
            ))",
            params![device_id, limit])
    }

    fn read_download_list(
        conn: &Connection,
        filter: &str,
        params: impl rusqlite::Params,
    ) -> Result<Vec<DownloadRow>, rusqlite::Error> {
        let mut stmt = conn.prepare(&format!(
            "SELECT id, device_id, url, direct_url, referer, file_name, save_path, status, total_bytes, downloaded_bytes, queued_at, source_page
             FROM downloads WHERE {filter}
             ORDER BY COALESCE(queued_at, 0) DESC, rowid DESC"
        ))?;
        let rows = stmt.query_map(params, |row| {
            Ok(DownloadRow {
                id: row.get(0)?,
                device_id: row.get(1)?,
                url: row.get(2)?,
                direct_url: row.get(3)?,
                referer: row.get(4)?,
                file_name: row.get(5)?,
                save_path: row.get(6)?,
                status: row.get(7)?,
                total_bytes: row.get(8)?,
                downloaded_bytes: row.get(9)?,
                queued_at: row.get(10)?,
                source_page: row.get(11)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    #[allow(dead_code)]
    pub fn list_interrupted_downloads(&self) -> Result<Vec<DownloadRow>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, device_id, url, direct_url, referer, file_name, save_path, status, total_bytes, downloaded_bytes, queued_at, source_page
             FROM downloads WHERE status IN ('downloading', 'queued')"
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(DownloadRow {
                id: row.get(0)?,
                device_id: row.get(1)?,
                url: row.get(2)?,
                direct_url: row.get(3)?,
                referer: row.get(4)?,
                file_name: row.get(5)?,
                save_path: row.get(6)?,
                status: row.get(7)?,
                total_bytes: row.get(8)?,
                downloaded_bytes: row.get(9)?,
                queued_at: row.get(10)?,
                source_page: row.get(11)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    #[allow(dead_code)]
    pub fn delete_download(&self, id: &str) -> Result<(), rusqlite::Error> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM chunks WHERE download_id = ?1", params![id])?;
        tx.execute("DELETE FROM downloads WHERE id = ?1", params![id])?;
        tx.commit()
    }

    pub fn remove_download_history(&self, id: &str) -> Result<Vec<String>, rusqlite::Error> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let ids = {
            let mut stmt = tx.prepare(
                "SELECT candidate.id FROM downloads AS target JOIN downloads AS candidate
                 ON candidate.id = target.id OR (target.status = 'completed' AND candidate.status = 'completed'
                    AND target.save_path != '' AND candidate.save_path = target.save_path)
                 WHERE target.id = ?1 AND target.status NOT IN ('queued', 'downloading', 'paused')"
            )?;
            let rows = stmt.query_map([id], |row| row.get::<_, String>(0))?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        for id in &ids {
            tx.execute("DELETE FROM chunks WHERE download_id = ?1", [id])?;
            tx.execute("DELETE FROM downloads WHERE id = ?1", [id])?;
        }
        tx.commit()?;
        Ok(ids)
    }

    pub fn claimed_save_paths(&self) -> Result<std::collections::HashSet<String>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT save_path FROM downloads")?;
        let paths = stmt.query_map([], |row| row.get(0))?.collect();
        paths
    }

    #[allow(dead_code)]
    pub fn has_download_with_url(&self, url: &str) -> Result<bool, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT COUNT(*) FROM downloads WHERE url = ?1 AND status IN ('queued', 'downloading', 'completed')")?;
        let count: i64 = stmt.query_row(params![url], |row| row.get(0))?;
        Ok(count > 0)
    }

    pub fn find_resumable_by_url(&self, url: &str, file_name: Option<&str>, legacy_referer: Option<&str>, directory: Option<&Path>) -> Result<Option<DownloadRow>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, device_id, url, direct_url, referer, file_name, save_path, status, total_bytes, downloaded_bytes, queued_at, source_page
             FROM downloads
             WHERE (url = ?1 OR source_page = ?1 OR (source_page IS NULL AND referer = ?3))
               AND (?2 IS NULL OR file_name = ?2)
               AND status IN ('paused', 'failed', 'error', 'queued', 'downloading')
             ORDER BY (status IN ('queued', 'downloading')) DESC, COALESCE(downloaded_bytes, 0) DESC, rowid DESC
             LIMIT CASE WHEN ?4 THEN -1 ELSE 8 END",
        )?;
        let mut rows = stmt.query(params![url, file_name, legacy_referer, directory.is_some()])?;
        while let Some(row) = rows.next()? {
            let r = DownloadRow {
                id: row.get(0)?,
                device_id: row.get(1)?,
                url: row.get(2)?,
                direct_url: row.get(3)?,
                referer: row.get(4)?,
                file_name: row.get(5)?,
                save_path: row.get(6)?,
                status: row.get(7)?,
                total_bytes: row.get(8)?,
                downloaded_bytes: row.get(9)?,
                queued_at: row.get(10)?,
                source_page: row.get(11)?,
            };
            let path = std::path::Path::new(&r.save_path);
            if directory.is_some_and(|folder| path.parent() != Some(folder)) { continue; }
            crate::util::migrate_legacy_sidecars(path);
            if matches!(r.status.as_str(), "queued" | "downloading" | "paused" | "error" | "failed") {
                return Ok(Some(r));
            }
        }
        Ok(None)
    }

    pub fn find_completed_on_disk_by_url(&self, url: &str, file_name: Option<&str>, directory: Option<&Path>) -> Result<Option<DownloadRow>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, device_id, url, direct_url, referer, file_name, save_path, status, total_bytes, downloaded_bytes, queued_at, source_page
             FROM downloads
             WHERE (url = ?1 OR source_page = ?1) AND (?2 IS NULL OR file_name = ?2) AND status = 'completed'
             ORDER BY rowid DESC
             LIMIT CASE WHEN ?3 THEN -1 ELSE 8 END",
        )?;
        let mut rows = stmt.query(params![url, file_name, directory.is_some()])?;
        while let Some(row) = rows.next()? {
            let r = DownloadRow {
                id: row.get(0)?,
                device_id: row.get(1)?,
                url: row.get(2)?,
                direct_url: row.get(3)?,
                referer: row.get(4)?,
                file_name: row.get(5)?,
                save_path: row.get(6)?,
                status: row.get(7)?,
                total_bytes: row.get(8)?,
                downloaded_bytes: row.get(9)?,
                queued_at: row.get(10)?,
                source_page: row.get(11)?,
            };
            let path = std::path::Path::new(&r.save_path);
            if directory.is_some_and(|folder| path.parent() != Some(folder)) { continue; }
            crate::util::migrate_legacy_sidecars(path);
            if path.is_file() && !crate::util::has_resume_state(path) {
                return Ok(Some(r));
            }
        }
        Ok(None)
    }

    // ── Playlist Jobs ─────────────────────────────────────────────────────

    pub fn insert_playlist_job(&self, row: &PlaylistJobRow) -> Result<(), rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO playlist_jobs (id, device_id, playlist_url, title, save_dir, status, current_index, total_tracks, completed_tracks, failed_tracks, entries, settings, referer, threads, current_track_title, error, failed_indices, downloaded_bytes, total_bytes, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)",
            params![
                row.id, row.device_id, row.playlist_url, row.title, row.save_dir,
                row.status, row.current_index, row.total_tracks, row.completed_tracks,
                row.failed_tracks, row.entries, row.settings, row.referer, row.threads,
                row.current_track_title, row.error, row.failed_indices,
                row.downloaded_bytes, row.total_bytes, row.created_at
            ],
        )?;
        Ok(())
    }

    pub fn update_playlist_job(&self, id: &str, patch: &serde_json::Value) -> Result<(), rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut sets = Vec::new();
        let mut params_vec: Vec<Box<dyn rusqlite::types::ToSql>> = Vec::new();

        if let Some(obj) = patch.as_object() {
            for (key, value) in obj {
                match key.as_str() {
                    "status" | "current_track_title" | "error" | "failed_indices" => {
                        if let Some(s) = value.as_str() {
                            sets.push(format!("{} = ?{}", key, sets.len() + 1));
                            params_vec.push(Box::new(s.to_string()));
                        } else {
                            sets.push(format!("{} = NULL", key));
                        }
                    }
                    "current_index" | "completed_tracks" | "failed_tracks" | "downloaded_bytes" | "total_bytes" => {
                        if let Some(n) = value.as_i64() {
                            sets.push(format!("{} = ?{}", key, sets.len() + 1));
                            params_vec.push(Box::new(n));
                        }
                    }
                    _ => {}
                }
            }
        }

        if sets.is_empty() {
            return Ok(());
        }

        let sql = format!(
            "UPDATE playlist_jobs SET {} WHERE id = ?{}",
            sets.join(", "),
            sets.len() + 1
        );
        params_vec.push(Box::new(id.to_string()));

        let params_refs: Vec<&dyn rusqlite::types::ToSql> = params_vec.iter().map(|p| p.as_ref()).collect();
        conn.execute(&sql, params_refs.as_slice())?;
        Ok(())
    }

    pub fn get_playlist_job(&self, id: &str) -> Result<Option<PlaylistJobRow>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, device_id, playlist_url, title, save_dir, status, current_index, total_tracks, completed_tracks, failed_tracks, entries, settings, referer, threads, current_track_title, error, failed_indices, downloaded_bytes, total_bytes, created_at
             FROM playlist_jobs WHERE id = ?1"
        )?;
        let mut rows = stmt.query(params![id])?;
        match rows.next()? {
            Some(row) => Ok(Some(playlist_row_from_stmt(row)?)),
            None => Ok(None),
        }
    }

    pub fn list_popup_playlist_jobs(&self) -> Result<Vec<PlaylistJobRow>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, device_id, playlist_url, title, save_dir, status, current_index, total_tracks, completed_tracks, failed_tracks, entries, settings, referer, threads, current_track_title, error, failed_indices, downloaded_bytes, total_bytes, created_at
             FROM playlist_jobs WHERE status != 'cancelled'
             ORDER BY created_at DESC"
        )?;
        let rows = stmt.query_map([], |row| playlist_row_from_stmt(row))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Active + recently finished playlist jobs (any device) for desktop UI hydration.
    pub fn list_playlist_jobs_for_ui(&self, limit: i64) -> Result<Vec<PlaylistJobRow>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, device_id, playlist_url, title, save_dir, status, current_index, total_tracks, completed_tracks, failed_tracks, entries, settings, referer, threads, current_track_title, error, failed_indices, downloaded_bytes, total_bytes, created_at
             FROM playlist_jobs
             WHERE status NOT IN ('cancelled')
             ORDER BY created_at DESC LIMIT ?1"
        )?;
        let rows = stmt.query_map(params![limit], |row| playlist_row_from_stmt(row))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn delete_playlist_job(&self, id: &str) -> Result<(), rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM playlist_jobs WHERE id = ?1", params![id])?;
        Ok(())
    }

    pub fn has_active_playlist_for_url(&self, device_id: &str, playlist_url: &str) -> Result<Option<String>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id FROM playlist_jobs WHERE device_id = ?1 AND playlist_url = ?2 AND status IN ('queued', 'downloading', 'paused') LIMIT 1"
        )?;
        let mut rows = stmt.query(params![device_id, playlist_url])?;
        match rows.next()? {
            Some(row) => Ok(Some(row.get(0)?)),
            None => Ok(None),
        }
    }
}

fn playlist_row_from_stmt(row: &rusqlite::Row) -> rusqlite::Result<PlaylistJobRow> {
    Ok(PlaylistJobRow {
        id: row.get(0)?,
        device_id: row.get(1)?,
        playlist_url: row.get(2)?,
        title: row.get(3)?,
        save_dir: row.get(4)?,
        status: row.get(5)?,
        current_index: row.get(6)?,
        total_tracks: row.get(7)?,
        completed_tracks: row.get(8)?,
        failed_tracks: row.get(9)?,
        entries: row.get(10)?,
        settings: row.get(11)?,
        referer: row.get(12)?,
        threads: row.get(13)?,
        current_track_title: row.get(14)?,
        error: row.get(15)?,
        failed_indices: row.get(16)?,
        downloaded_bytes: row.get(17)?,
        total_bytes: row.get(18)?,
        created_at: row.get(19)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn acquiring_a_worker_does_not_restart_a_paused_download() {
        let db = Database::open_in_memory().unwrap();
        db.upsert_device("extension").unwrap();
        db.conn.lock().unwrap().execute_batch(
            "INSERT INTO downloads (id, device_id, url, file_name, save_path, status)
             VALUES ('job', 'extension', 'https://example.com/clip.m3u8', 'clip.mp4', '/files/clip.mp4', 'queued');"
        ).unwrap();
        assert!(db.start_queued_download("job").unwrap());
        assert_eq!(db.get_download("job").unwrap().unwrap().status, "downloading");
        db.update_download_status("job", "paused").unwrap();
        assert!(!db.start_queued_download("job").unwrap());
        assert_eq!(db.get_download("job").unwrap().unwrap().status, "paused");
    }

    #[test]
    fn settings_update_rolls_back_both_devices_on_failure() {
        let db = Database::open_in_memory().unwrap();
        db.merge_device_settings(|_| r#"{"defaultThreads":8}"#.into()).unwrap();
        db.conn.lock().unwrap().execute_batch(
            "CREATE TRIGGER reject_extension_settings BEFORE UPDATE ON devices
             WHEN NEW.id = 'extension' BEGIN SELECT RAISE(ABORT, 'test failure'); END;"
        ).unwrap();
        assert!(db.merge_device_settings(|_| r#"{"defaultThreads":12}"#.into()).is_err());
        for device in ["desktop", "extension"] {
            assert_eq!(db.get_device_settings(device).unwrap().as_deref(), Some(r#"{"defaultThreads":8}"#));
        }
    }

    #[test]
    fn completed_history_keeps_independent_paths_and_removes_legacy_aliases() {
        let db = Database::open_in_memory().unwrap();
        db.upsert_device("extension").unwrap();
        db.upsert_device("legacy").unwrap();
        for (id, path, status, queued_at) in [
            ("old", "/files/old.zip", "completed", 1),
            ("alias", "/files/copy.zip", "completed", 2),
            ("copy", "/files/copy.zip", "completed", 3),
            ("active", "/files/active.zip", "downloading", 4),
        ] {
            db.insert_download(&DownloadRow {
                id: id.into(),
                device_id: if id == "active" || id == "copy" { "extension" } else { "legacy" }.into(),
                url: "https://example.com/file.zip".into(),
                direct_url: None,
                source_page: None,
                referer: None,
                file_name: "file.zip".into(),
                save_path: path.into(),
                status: status.into(),
                total_bytes: None,
                downloaded_bytes: None,
                queued_at: Some(queued_at),
            }).unwrap();
        }

        let history = || db.list_popup_downloads().unwrap()
            .into_iter().map(|row| row.id).collect::<Vec<_>>();
        assert_eq!(history(), ["active", "copy", "old"]);
        assert!(db.remove_download_history("active").unwrap().is_empty());
        assert_eq!(db.remove_download_history("copy").unwrap().len(), 2);
        assert_eq!(history(), ["active", "old"]);
    }
}
