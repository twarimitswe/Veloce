# Veloce `core_engine`

High-performance multi-connection HTTP range downloader used by both the **desktop** (Tauri) and **Node backend** coordinators.

## Architecture

```
CLI args → safety checks (URL / threads / base-dir)
        → discover size (HEAD / Range GET)
        → optional auto-tune (sequential, early-exit)
        → N workers fetch Range pieces
        → positioned writes (io_uring on Linux)
        → JSON progress on stdout
```

## Security (engine-side)

| Guard | Behavior |
|-------|----------|
| **Redirect SSRF** | Custom redirect policy blocks private/loopback/link-local/metadata IPs and non-http(s) schemes; max 5 hops |
| **Initial URL** | Same host rules as coordinator `isSafeDownloadUrl` |
| **Local override** | `VELOCE_ALLOW_LOCAL_URLS=1` for integration tests only |
| **Threads** | Clamped to **1..=64** (CLI + spawn sites) |
| **File size** | Reject discoveries > 512 GiB or > 1M pieces |
| **Piece overrun** | Stream writes stop at piece end (no neighbour corruption) |
| **`--base-dir`** | `save_path` must resolve under this root (path traversal guard) |
| **Sidecar** | Hidden `{parent}/.veloce/{name}.done` (legacy `{save}.veloce_done` migrated); only complete if file size matches |
| **Resume validators** | Soft: size + piece bitmap win; ETag/LM rotation alone does not wipe resume (tokenized CDNs) |

Coordinators must still re-validate **post-extract** URLs (yt-dlp / MediaFire) before spawn — desktop and backend do this.

## Performance

| Feature | Notes |
|---------|--------|
| Multi-range workers | Host profiles cap threads and set piece size. MediaFire uses one connection and 32 MiB pieces to reduce the wait between requests. Existing partial downloads resume with their saved piece size. |
| Resume checkpoints | Save completed ranges and the written prefix of an unfinished range. The next request starts after the saved prefix when the server supports ranges. |
| Server backoff | HTTP 429 and 503 stop new range requests for the download until `Retry-After` passes. Connection growth waits for the recovery window. |
| Slow Google CDN streams | Sustained low throughput may trigger one reconnect from the saved offset when the user has no speed cap and the server supports ranges. |
| Auto-tune Memory | Tracks historic max speed and aggressively re-probes instead of permanent decay on throttling |
| Sequential probe | Skips files up to 32 MiB. For larger files, the initial result sets the starting connection count within the configured ceiling. |
| `--quiet` | Suppresses diagnostic `eprintln`; JSON progress stays on stdout |
| `--origin` | Set from referer by desktop + backend (CDN parity) |
| Linux io_uring | Batched positioned writes submit on demand so the kernel sleeps between batches. |

## CLI (selected)

```
core_engine \
  --id <id> \
  --url <https://...> \
  --save-path </path/file.mp4> \
  --threads 8 \
  [--base-dir </downloads>] \
  [--referer <page>] \
  [--origin <origin>] \
  [--quiet] \
  [--no-auto-tune]
```

## Build

```bash
cd core_engine && cargo build --release
```

Binary: `core_engine/target/release/core_engine`

## Tests

```bash
cd core_engine && cargo test
```
