# Veloce browser extension

Manifest V3 extension for page capture and download management. It uses the local Node or Tauri coordinator.

## Build and install

From `extension/`, run `pnpm install` and `pnpm build`. The release ZIP contains that same build.

- **Chromium, Chrome, Brave.** Open the browser’s Extensions page, enable **Developer mode**, and load `extension/build` or the unzipped release.
- **Firefox, Zen, Floorp.** Open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select `extension/build-firefox/manifest.json`. A temporary install lasts until browser restart.

Keep a coordinator running. [Linux setup](../README.md#setup-on-linux) · [Desktop setup](../desktop/README.md#run-from-source)

## Use the popup

- Search by filename or playlist name. Results update as you type.
- Expand **Show tracks** to search track titles, check progress, or open a completed track.
- A small green check marks completed files and tracks. Click **Done** or **Folder** on a completed download to reveal it.
- **Source page** reopens the original page. Select the same file to retry the saved job. The popup shows resume and retry status and asks before saving another copy of a completed file.
- Supported links open a centered review with the filename, size when available, and destination. Choose **Continue download** for Veloce or **No, use browser** for the original browser download. Downloads that already started in the browser stay there.
- **Remove** clears the history entry. **Intercept** toggles page capture. On Google Drive’s file viewer and confirmation page, click the Veloce badge or Drive’s Download button to review the file. Choose the Veloce engine, the signed-in browser download, or Close. Some files require the signed-in browser. OpenDrive uses the same download review.
- **Settings → Reset browser data** clears the extension’s preferences and reloads it.
- Veloce recognizes direct HTTP media from the selected player source. A declared media type can identify an extensionless URL. HLS and DASH use page extraction and yt-dlp/FFmpeg. Players that signal encrypted media stay in the browser.
- On Anikoto, the episode badge appears before playback. Click it to load the available player formats or choose another server. **Source page** reopens the episode so you can select a fresh link for the same quality. Older jobs without a saved episode open Anikoto Home.
- **Download all episodes** queues the episodes Anikoto lists for the current season. **Download linked seasons** also follows seasons identified by the watch-order panel. The browser prepares one episode at a time, using the video quality in **Playlist downloads**, and sends each file to the normal queue under `playlists/<series>/<season>/`. **Stop preparing episodes** leaves the jobs already sent in the queue.

The Chromium offscreen document or the Gecko background page holds the coordinator WebSocket. Hidden tabs suspend capture scans.

| Path | Role |
| --- | --- |
| `src/routes/+page.svelte` | Popup UI and search |
| `static/background.js`, `static/offscreen.js` | Coordinator messaging |
| `static/content.js`, `static/sites/` | Badges, format picker, and site handlers |
| `static/inject-intercept.js` | In-page hooks for API-driven sites |
