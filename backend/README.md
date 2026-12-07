# Veloce Node coordinator

The coordinator serves the web dashboard at `http://127.0.0.1:14921` and the extension WebSocket at `/ws`. It manages the SQLite queue and launches yt-dlp and the Rust engine as needed.

## Run

Run the [Linux setup](../README.md#setup-on-linux) for the engine, yt-dlp, extension, and systemd service. The service starts the built app directly with Node.

To build and run it manually from `backend/`:

```bash
pnpm install
pnpm build
pnpm start
```

Copy `.env.example` to `.env` to override defaults. The Node and desktop coordinators share `~/.local/share/Veloce/veloce.db` by default. Run one coordinator at a time.

## Develop

Use `pnpm dev` for dashboard hot reload. Restart it after changes to `src/lib/server/`. Run `pnpm test` and `pnpm check` before submitting changes. [Contributor guide](../doc/CONTRIBUTING.md)

| Path | Role |
| --- | --- |
| `start.mjs` | Starts the built dashboard and WebSocket server |
| `src/lib/server/ws.ts` | Queue, WebSocket protocol, and engine jobs |
| `src/lib/server/extractor.ts` | Platform extraction and MediaFire link resolution |
| `src/lib/server/playlistRunner.ts` | Playlist handoff, resume, and file validation |
