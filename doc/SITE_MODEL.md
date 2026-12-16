# Veloce site model — the contract every layer must agree on

Veloce touches a URL in four places: the extension **content script**, the extension
**service worker**, the **Node coordinator** (`backend/`), and the **Rust coordinator**
(`desktop/`). Each re-derives the same facts about that URL. When their answers
disagree, downloads fail in ways that look random (see [`PIPELINE_AUDIT.md`](PIPELINE_AUDIT.md)
issues B1–B5, C4).

This file is the single description of that shared contract. Treat it as the spec;
the four implementations are supposed to match it.

---

## 1. Canonical cache key — `normalizeFormatUrl`

Every layer keys its format cache, fail cache and dedup on a *normalized* URL. A
prefetch started by the content script and a click handled by a coordinator only
share a cache entry if both produce the **same string**.

| Implementation | File / symbol |
|---|---|
| content script | `extension/static/content.js` → `normalizeBadgeKey` |
| service worker | `extension/static/background.js` → `normalizeFormatUrl` |
| Node coordinator | `backend/src/lib/server/extractor.ts` → `normalizeFormatUrl` (exported) |
| Rust coordinator | `desktop/src-tauri/src/formats.rs` → `normalize_url` |

### Rules (reference: the Node implementation, pinned by `backend/tests/normalizeParity.test.ts`)

1. Strip the URL fragment (`#…`) always.
2. **YouTube watch:** `youtu.be/ID`, `youtube.com/watch?v=ID&…`, `m.youtube.com/watch?v=ID`
   → `https://www.youtube.com/watch?v=ID`. All other query params (`list`, `index`,
   `start_radio`, …) are dropped.
3. **YouTube Shorts:** `youtube.com/shorts/ID?…` → `https://www.youtube.com/shorts/ID`.
   The `/shorts/` form is **kept**, not rewritten to `watch?v=`.
4. **Instagram:** drop the entire query string, drop the trailing slash, and map
   `/reels/` → `/reel/`. `…/p/ABC/?igsh=x` → `https://www.instagram.com/p/ABC`.
5. **TikTok and X:** TikTok video permalinks use `www.tiktok.com`. Twitter and X status permalinks use `x.com`. Tracking queries and view-specific suffixes are removed.
6. **Everything else (generic / direct CDN):** drop the fragment only. Query string
   and trailing slash are **preserved** (`…/v.mp4?token=abc#f` → `…/v.mp4?token=abc`).
7. A string that does not parse as a URL is returned unchanged.
8. `normalize(normalize(x)) === normalize(x)` for every input.

Desktop tests cover Shorts, tracking parameters on YouTube and Instagram, and
preservation of signed queries and trailing slashes on generic URLs.

---

## 2. Platform signature — `MediaSource`

Detected from the hostname. Drives which extractor path runs and which
platform-specific error text is shown. Never mix one platform's error with
another platform's URL.

| Signature | Hosts | List path | Download path |
|---|---|---|---|
| `youtube` | `youtube.com`, `youtu.be` | Active player’s signed muxed formats first, then yt-dlp with browser cookies and public Android/iOS clients. Uses `--js-runtimes node`. | The selected progressive URL goes to the range engine. A rejected CDN link is refreshed using the same itag. Split streams use yt-dlp + FFmpeg. |
| `instagram` | `instagram.com` | A public embed can supply the current post's MP4. Otherwise use yt-dlp `-J` + cookies for post, reel, story and carousel formats. | The MP4 goes to the range engine. Split streams use yt-dlp + FFmpeg. |
| `tiktok` | `tiktok.com` | generic yt-dlp race | direct/muxed |
| `twitter` | `twitter.com`, `x.com` | generic yt-dlp race | direct/muxed |
| `mediafire` | `mediafire.com`, `download*.mediafire.com` | The browser Download button supplies the CDN URL when available. The coordinators can also scrape the page. | Engine discovery checks fresh browser links. The coordinator refreshes other links at start and retries a rejected CDN URL once. |
| `omnisave` | MovieBox, MovieBoxHD, netfilm, videodownloader.site, aoneroom.com | Download Options lists site-provided qualities and captions. MovieBoxHD `/play/` pages also detect actual player media. | Pre-resolved file or manifest |
| `opendrive` | opendrive.com, od.lk | Browser player | Signed-in browser or range engine |
| `googledrive` | drive.google.com, drive.usercontent.google.com | Browser download control | Signed-in browser or range engine |
| `anikoto` | anikototv.bz | Episode badge appears when the player area enters view. Use site-provided qualities when available, then fall back to the player. | Range engine or manifest merge |
| `direct` | file extension in path on any host | single "Direct" row, no yt-dlp | range engine |
| `generic` | anything else | Media MIME probe, then yt-dlp | range engine / muxed |

Reference implementations: `backend/src/lib/server/formatSources.ts` `detectMediaSource`
and `desktop/src-tauri/src/formats.rs` `detect_source`.

Anikoto episode and season reviews list the available episodes while quality discovery runs. **Choose save folder** opens the system folder picker for that download. **Download** creates the required folders under `seasons/<season title>`.

---

## 3. Format kind — how the engine fetches a row

| Kind | Meaning | Download |
|---|---|---|
| `direct` | stable file URL (CDN, MediaFire, intercept) | `NEW_DOWNLOAD` with `directUrl` → range engine |
| `progressive` | single HTTP stream (`formats[].url`) | `directUrl` + `referer` |
| `manifest` | `.m3u8` / `.mpd` / `manifest.googlevideo` | **no `directUrl`** — coordinator re-extracts from the page URL |
| `adaptive` | video-only / audio-only pair | prefer merged; yt-dlp `-f bv*+ba` on download |

Extension rule (`content.js` `renderFormatButtons`): if `fmt.kind` is `manifest`
or the URL matches `.m3u8` / `.mpd`, omit `directUrl` so the coordinator re-extracts.

A signed CDN `progressive` URL from a warm cache can be **expired** by the time the
job runs. The coordinator re-extracts once from the page URL on an
expired-CDN-looking failure before surfacing the error in both coordinators.

---

## 4. Adding a new site

Because the contract lives in four places, a new platform touches all of them.
This is the cost B5 in the audit is about; until the coordinators are merged, the
checklist is:

1. **`backend/src/lib/server/formatSources.ts`** — add to the `MediaSource` union,
   extend `detectMediaSource`, add a `failReasonForSource` message.
2. **`backend/src/lib/server/extractor.ts`** — add a `listFormatsBySource` branch
   (yt-dlp race, HTML scrape, or "extension supplies formats").
3. **`desktop/src-tauri/src/formats.rs`** + **`ytdlp.rs`** — mirror 1 and 2.
4. **`extension/static/sites/<name>.js`** — `createXSite(ctx)` via
   `__veloceRegisterSite`; implement the handler methods `content.js` calls.
5. **`extension/static/manifest.json`** — list the new file in `content_scripts`
   **before** `content.js`.
6. **This file** — add the row to §2, and any normalization rule to §1.
7. **Tests** — `backend/tests/formatSources.test.ts`, and a normalize case in
   `backend/tests/normalizeParity.test.ts` if the URL shape is new.

### Target (not yet built)

One declarative descriptor per platform — `{ match, normalizeKey, listStrategy,
downloadStrategy, failReason }` — emitted as data that all three runtimes read,
so §1–§3 stop being hand-copied. Tracked as B3/B5 in the audit.

## 5. Browser dispatch

`extension/static/media-utils.js` provides browser URL normalization, route matching, naming, and open shadow DOM traversal. The registry initializes one handler for the current route. A route without a dedicated handler uses `sites/catchall.js`.

The catch-all reads the browser-selected source and declared alternatives. It uses bounded, recent fetch and XHR metadata when a single visible browser-only player has an unambiguous source. Encrypted players are excluded. Pre-resolved formats go directly into the picker. Unresolved URLs use the coordinator on badge click.
