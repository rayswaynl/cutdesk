# Cutdesk

**A lean, local-first review workspace for AI-agent deliveries — across 3D models, video, audio, images, live config tuners, and real web pages.**

Built for solo founders, game/3D teams, and agent-assisted engineering loops who are tired of reviewing visual work through walls of chat text.

![Cutdesk v2 reviewing the Halberd Gunship hero GLB](./docs/assets/hero-halberd.png)

- **Fast local setup:** clone, `npm install && npm run build && npm start` (loads the bundled **Field Studio** demo with `--demo`)
- **Live updates:** Hono HTTP + Server-Sent Events (SSE) + SQLite WAL index (lightweight 200 ms server change check syncs CLI & MCP writes instantly)
- **Native MCP server:** Connect Claude, Codex, Gemini, or any MCP client straight to `cutdesk mcp`
- **Immutable approvals:** Once you approve a version, it locks cleanly; every new revision increments `v001 → v002`
- **Zero cloud lock-in, zero secrets, MIT licensed**

> **New here?** Read **[GETTING_STARTED.md](./GETTING_STARTED.md)** for step-by-step setup, recommended workflows, tuner setup, MCP integration snippets, supported formats, and team best practices — or click **Get started** right inside the Cutdesk top bar.

---

## Showcase

| 3D `v1` vs `v2` Wipe Compare | Physical Livery Variant Picker |
|---|---|
| ![Halberd 3D Wipe](./docs/assets/halberd-wipe.png) | ![Gunship Liveries](./docs/assets/liveries.png) |

| Live Config Tuner & Presets | Mobile Review (`390 × 844`, `0 px` overflow) |
|---|---|
| ![Live Tuner](./docs/assets/tuner.png) | ![Mobile 3D Review](./docs/assets/mobile.png) |

The bundled **Field Studio** demo includes 7 clean, MIT-licensed procedural assets so you can test every tab immediately:
1. **Halberd Gunship** — `92,836`-tri hero `.glb` (`2.94 MB`) vs `10,918`-tri coarse LOD (`398 KB`) with crewed transparent glass canopy and 4 world-space review pins
2. **Halberd Turntable** — 72-frame 360° studio turntable `.mp4` (`960×540`, `18 fps`, `4 s`) with frame-pinned notes
3. **Halberd Hero Render** — `1280×720` `v1` vs `v2` studio render wipe & pixel heatmap
4. **Gunship Liveries** — 3-variant picker (`Tactical Olive`, `Naval Slate`, `Desert Sand`)
5. **Lock Chime** — stereo before/after `.wav` pair (noisy raw take vs clean mastered chime)
6. **Live Parameters** — interactive config tuner with 4 one-click presets & atomic writeback
7. **Relay 06 Radio** — secondary `31,712`-tri beveled PBR field radio `.glb` (`11` embedded procedural textures)

---

## Review Modes

| Mode | What you can do |
|------|-----------------|
| **3D GLB Inspector** | Orbit/pan/zoom, `RoomEnvironment` PBR reflections, wireframe, vertex normals, clay/matte, UV checker, bounding box readout, 2-point measure, 3D raycast pins, `v1`/`v2` wipe compare |
| **Video Frame-Pin** | Frame-step (`←`/`→`), variable speed, exact timecode pins, clickable timeline markers, spatial click-on-frame notes |
| **Audio A/B Review** | Dual-buffer waveform canvas, instant glitch-free A/B switch keeping playhead position, loop region, RMS/peak dBFS meter |
| **Image Pin/Draw & Diff** | Click-to-pin & box markup, draggable `v1`/`v2` wipe slider, pixel-delta heatmap overlay |
| **Live Config Tuner** | Sliders backed by real `JSON`, `TOML`, `CSS`, or `Luau` files inside your project data dir with live preview, presets, SHA-256 conflict protection (`409`), and atomic writeback |
| **3-Variant Chooser** | Put 3 distinct options side-by-side with 1-line rationales; pick a winner, pick & revise, or reject all |
| **Real-Tab Page Comments** | Load `http://127.0.0.1:4780/overlay/page-comments.js` on any local web page to pin feedback directly to real DOM selectors — never trapped in an iframe |
| **Static Share Export** | Export any asset review as a self-contained HTML summary card (metadata, annotations, and decisions; media stays local) |

---

## Quick Start (60 seconds)

Requires **Node.js `>= 22.5`** (uses built-in `node:sqlite` — no C++ compilers or `node-gyp`).

```bash
git clone https://github.com/rayswaynl/cutdesk.git
cd cutdesk
npm install
npm run build
npm start
```

Open `http://127.0.0.1:4780` in your browser. `npm start` passes `--demo` to seed the bundled **Field Studio** workspace.

### Run on a clean project workspace

Without `--demo`, Cutdesk starts completely clean (zero demo assets) under a neutral `default` project:

```bash
# Start a clean workspace in ./.cutdesk
node bin/cutdesk.js serve --data ./.cutdesk

# Submit a delivery from disk (supports --kind, repeatable --variant / --rationale, --author)
node bin/cutdesk.js add ./dist/crate_v2.glb --asset supply-crate --stage model --kind model --note "Tightened bevels"

# Submit 3 concept variants at once
node bin/cutdesk.js add ./a.png ./b.png ./c.png --asset hero --stage concept \
  --variant "Option A" --rationale "High contrast" \
  --variant "Option B" --rationale "Cool technical" \
  --variant "Option C" --rationale "Compact silhouette"

# List all reviewer notes (open and resolved) as JSON
node bin/cutdesk.js notes --asset supply-crate --json

# Block until the human records a decision
node bin/cutdesk.js wait --asset supply-crate --timeout 300

# Export a self-contained HTML review summary card (metadata + notes)
node bin/cutdesk.js export supply-crate --out ./supply-crate-review.html

# Run environment diagnostics
node bin/cutdesk.js doctor
```

---

## Native MCP Integration

Point any MCP-compatible coding agent at `cutdesk mcp` (stdio JSON-RPC 2.0):

```json
{
  "mcpServers": {
    "cutdesk": {
      "command": "node",
      "args": ["/path/to/cutdesk/bin/cutdesk.js", "mcp", "--data", "/path/to/project/.cutdesk"]
    }
  }
}
```

Available MCP tools:
- `cutdesk_list_assets` — list assets, statuses, and open-note counts
- `cutdesk_submit` — publish a new immutable version from local files (supports per-file `variantLabel` & `rationale`, plus `kind`)
- `cutdesk_get_notes` — read spatial/timecode annotations (open and resolved) and verdicts
- `cutdesk_wait_verdict` — wait until a reviewer approves, requests changes, or rejects
- `cutdesk_tuner_read` — read live config parameters and current SHA-256 hash
- `cutdesk_tuner_write` — apply validated parameter changes atomically

---

## Verification

```bash
npm run typecheck
npm run build
npm run smoke
node scripts/check-hygiene.mjs
```

---

## License

[MIT](./LICENSE) © Cutdesk Contributors. All bundled demo fixtures in `fixtures/` are procedural/synthetic and released under the same MIT license.
