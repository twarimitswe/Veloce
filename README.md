# Veloce

Veloce is a local download manager with a Chromium extension, a Node web dashboard or Tauri desktop app, and a Rust download engine.

## Setup on Linux

1. Run `./scripts/linux/setup.sh` as your user with Node.js 20.19+ or 22.12+. It builds the engine, coordinator, and extension. On systemd systems it also installs the `veloce` command and starts the Node coordinator.
2. Open `chrome://extensions`, enable **Developer mode**, and load `extension/build` with **Load unpacked**.
3. Click a Veloce badge in the active tab and choose a format. The popup shows progress and saved files. For Firefox-family browsers, load the Gecko build. [Browser setup](extension/README.md#build-and-install)

Use `veloce status` to check the coordinator and `veloce logs` to see its log. On systems without systemd, run `pnpm start` from `backend/` after setup. The desktop app is an alternative coordinator and uses the same port and database. [Desktop setup](desktop/README.md)

On Kali with zsh, add `export PATH="$HOME/.local/bin:$PATH"` to `~/.zshrc` if the shell cannot find `veloce`.

On Linux with systemd, `veloce reset` confirms before clearing local download history, coordinator settings, and Veloce's log files. It then restarts the coordinator. Downloaded files and partial files stay on disk. Earlier journal entries share systemd storage. Use **Settings → Reset browser data** to clear the extension's own preferences.

## Run with Docker

Use Docker Engine on Linux or Docker Desktop in Linux-container mode on Windows and macOS. Compose uses the x86-64 image, which Docker Desktop can run through emulation on Arm hosts. In the directory containing `compose.yaml`, create a `downloads` folder and run:

```sh
docker compose pull
docker compose up -d
docker compose cp veloce:/opt/veloce/extension/build ./veloce-extension
```

Load `veloce-extension` as an unpacked extension. Open the dashboard at `http://127.0.0.1:14921` and find saved files in `downloads/`. Docker stores history in the `veloce-data` volume. Stop any native coordinator before starting Docker.

Use the native app for browser cookies and host file actions such as **Show in folder**. The container includes Node, the Rust engine, yt-dlp, and FFmpeg. [Native downloads](https://github.com/twarimitswe/Veloce/releases)

## Current features

- **Capture.** Active-tab badges and format selection for YouTube, Instagram, TikTok, X, MediaFire, supported MovieBox and OmniSave pages, and direct links. The popup's **Intercept** switch controls browser capture. [Site guide](doc/SITE_MODEL.md)
- **Download queue.** New jobs appear first by request time. Completed items stay in history until removed. **Done** or **Folder** reveals the saved file. The popup searches filenames and playlist names, and a small green check marks completed downloads.
- **Playlists.** Expand **Show tracks** to search titles, see each track's status, and open completed tracks. The coordinator validates playable files and prepares the next track while the current one downloads.
- **Resume and speed.** The engine saves written ranges, including partial ranges, and resumes from disk checkpoints. MediaFire refreshes expired links. Adaptive connections and server backoff respond to throughput and HTTP 429 or 503 responses. The live rate can vary with the host, connection, and file.
- **Background usage.** The installed coordinator runs without development watchers. The extension uses a shared WebSocket and suspends capture scans in hidden tabs. Linux disk writes submit in batches without continuous I/O polling.

## Configuration and development

The default download folder is `~/Downloads/Veloce`. Set the folder, active job limit, connections, speed cap, and playlist format in the popup. [Coordinator settings](backend/.env.example)

| Component | Guide |
| --- | --- |
| Node coordinator and web dashboard | [Backend](backend/README.md) |
| Chromium extension and popup | [Extension](extension/README.md) |
| Tauri app and Rust coordinator | [Desktop](desktop/README.md) |
| Rust engine and CLI | [Engine](core_engine/README.md) |

See the [contributor guide](doc/CONTRIBUTING.md) for tests and the [agent guide](AGENTS.md) for site signatures, coordinator parity, and download routing.
