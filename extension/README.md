# Veloce browser extension

Chromium Manifest V3 extension for page capture and download management. It uses the local Node or Tauri coordinator for format lookup, queue state, and downloads.

## Build and install

From `extension/`, run `pnpm install` and `pnpm build`. The release ZIP contains that same build.

Unzip the release if applicable. Enable **Developer mode** at `chrome://extensions`, choose **Load unpacked**, and select the folder containing `manifest.json`. For a source build, this is `extension/build`. Keep a coordinator running so the extension can download. [Linux setup](../README.md#setup-on-linux) · [Desktop setup](../desktop/README.md#run-from-source)

## Use the popup

- Search by filename or playlist name. Results update as you type.
- Expand **Show tracks** to search track titles, check progress, or open a completed track.
- A small green check marks completed files and tracks. Click **Done** or **Folder** on a completed download to reveal it.
- **Source page** reopens the original page. Select the same file to retry the saved job. The popup shows resume and retry status and asks before saving another copy of a completed file.
- **Remove** clears the history entry. **Intercept** toggles page capture.

The offscreen document holds the shared WebSocket. Page capture and prefetch work on the foreground tab. Hidden tabs suspend their capture scans.

| Path | Role |
| --- | --- |
| `src/routes/+page.svelte` | Popup UI and search |
| `static/background.js`, `static/offscreen.js` | Coordinator messaging |
| `static/content.js`, `static/sites/` | Badges, format picker, and site handlers |
| `static/inject-intercept.js` | In-page hooks for API-driven sites |
