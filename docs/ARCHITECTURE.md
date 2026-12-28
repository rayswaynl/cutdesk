# Cutdesk v2 — Architecture

Cutdesk v2 is a lean, local-first TypeScript workspace built for fast review of AI-agent deliveries across 3D models, video, audio, images, config tuners, and web pages.

## Data Flow

```text
Browser (Vite + TS, lazy Three.js)  <── SSE (/api/events) ──  Hono Server (Node >= 22.5)
                                    ─── REST (/api/*) ──────>    │
AI Agent (Claude / Codex / Gemini)  <── Stdio MCP ──────────>    ├── node:sqlite (WAL index)
                                    ─── CLI (cutdesk add) ──>    ├── Media store (/media/*, Range 206)
                                                                 ├── Tuner (JSON/TOML/CSS/Luau, SHA-256)
                                                                 └── Static HTML Exporter
```

## Key Design Choices

1. **Zero native C++ addons:** Uses Node 22.5+ built-in `node:sqlite` (`DatabaseSync`) with `WAL` journaling and foreign keys enabled.
2. **Event-driven updates:** Every submit, annotation, decision, variant pick, page comment, and tuner save broadcasts an `SseEvent` over `/api/events`. A lightweight SQLite change watcher keeps cross-process CLI/MCP writes in sync without heavy client polling.
3. **Host & origin protection:** Validates `Host` headers against loopback / `--host` / `--allow-host` to block DNS rebinding, and rejects foreign or `null` `Origin` writes (`403`).
4. **Immutable approved versions:** Once a reviewer marks `(asset, stage, version)` as `approved`, that version row is locked. Subsequent uploads automatically increment the version number so history stays auditable.
5. **Conflict-safe Live Tuner:** `POST /api/tuner/apply` validates every field against `tuner.spec.json` and checks the caller's `expectedHash` against the current file SHA-256, returning `409 Conflict` on mismatch and writing atomically via temp file + rename.
6. **Path-traversal containment:** `/media/*` resolves every path against the configured data directory root and rejects `..`, null bytes, or escaping symlinks.
7. **Lazy-loaded 3D chunk:** Three.js (`three` + `GLTFLoader` + `OrbitControls`) splits into its own Rollup chunk loaded only when opening a 3D `.glb`/`.gltf` asset.
8. **Real-tab page reviews:** `/overlay/page-comments.js` embeds directly on live local web pages so reviewers inspect real layout, scrolling, and mobile breakpoints rather than a sandboxed iframe.
9. **Single design token sheet:** `src/web/tokens.css` defines dark (`default`) and light (`[data-theme="light"]`) tokens with zero `!important` overrides.
