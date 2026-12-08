# Veloce Desktop

Tauri app with a Rust coordinator. The Chromium extension connects to the desktop app on port 14921. Node and desktop share the same port and `~/.local/share/Veloce/veloce.db`. Run one coordinator at a time.

## Install

GitHub Releases provides installers for Linux, Windows, and macOS. The installers include the Rust engine and yt-dlp. Install Node.js for YouTube extraction and FFmpeg for merging separate audio and video streams. [Releases](https://github.com/twarimitswe/Veloce/releases)

The Windows installer can be blocked by SmartScreen or Smart App Control. macOS may block the app until it has a Developer ID signature and notarization. [Windows signing guidance](https://learn.microsoft.com/windows/apps/package-and-deploy/smartscreen-reputation) · [Apple Gatekeeper guidance](https://support.apple.com/en-us/102445)

## Run from source

Install the Tauri prerequisites for your OS, Node.js, pnpm, yt-dlp, and FFmpeg. From the repository root, run the following. [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)

```sh
cargo build --release --locked --manifest-path core_engine/Cargo.toml
pnpm --dir desktop install
pnpm --dir desktop start
```

Build and load the browser extension separately. [Extension setup](../extension/README.md#build-and-install)

## Run on Linux

After [Linux setup](../README.md#setup-on-linux), install the Tauri system dependencies for your distribution and run `pnpm install` in `desktop/`. Then switch coordinators using the installed launcher:

```bash
veloce stop
veloce start --desktop
```

Use `veloce logs --desktop` for the app log. Run `pnpm start` from `desktop/` to build the frontend and launch the app without systemd. [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)

## Develop

- `pnpm dev` runs the frontend with hot reload through Tauri.
- `pnpm tauri build` builds a local bundle. The release workflow packages platform-specific engine and yt-dlp binaries beside the app.
- `src-tauri/src/download.rs` handles downloads and resume. `src-tauri/src/playlist.rs` handles playlist tracks. `src-tauri/src/ws.rs` implements the extension protocol.

Set `VELOCE_DB_PATH` in the desktop process environment to use a different database.
