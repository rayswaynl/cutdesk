# Getting Started & Recommended Workflows

This guide covers how to set up Cutdesk cleanly, which workflows save the most time with AI agents, how to wire up your own Live Tuner, which file formats are supported, and the guardrails we recommend for solo builders and small teams.

---

## 1. Recommended Setup

### Prerequisites
- **Node.js 22.5 or newer** (Cutdesk uses Node's built-in `node:sqlite` module — zero native compilation required)
- Any modern desktop or mobile browser (WebGL recommended for 3D `.glb` inspection)
- Optional: `ffmpeg` if you want to regenerate the synthetic demo video clip

### Fastest local demo
```bash
npm install
npm run build
npm start
```
Then open `http://127.0.0.1:4780`. `npm start` passes `--demo` so the bundled **Field Studio** showcase (`Halberd Gunship`, `Relay 06 Radio`, turntable clip, hero render wipe, 3 liveries, before/after audio, and Live Tuner) loads immediately.

### Clean workspace for your own project
Run without `--demo` to start an empty workspace (no demo fixtures added):

```bash
node bin/cutdesk.js serve --data ./.cutdesk --port 4780
```

Add `.cutdesk/` to your project's `.gitignore`, keep large binary review artifacts out of Git unless you already use Git LFS, and commit only accepted final outputs and your config files.

---

## 2. Setting Up Your Own Live Tuner

The Tuner reads and writes a config file stored **inside** your Cutdesk project data directory (`<data>/<projectId>/`):

1. Place your target config file at `<data>/<projectId>/<fileName>` (for example `.cutdesk/my-app/config.json`).
2. Place `tuner.spec.json` next to it at `<data>/<projectId>/tuner.spec.json`:
   ```json
   {
     "fileName": "config.json",
     "format": "json",
     "fields": [
       {
         "id": "speed",
         "group": "Gameplay",
         "label": "Move speed",
         "path": "player.speed",
         "type": "number",
         "min": 1,
         "max": 20,
         "step": 0.5,
         "unit": "m/s",
         "defaultValue": 6
       }
     ]
   }
   ```
3. Register the asset with `--kind tuner`:
   ```bash
   node bin/cutdesk.js add .cutdesk/my-app/config.json \
     --project my-app --asset tuning --stage in_engine --kind tuner
   ```

> **Conflict safety:** Cutdesk rejects symlinks and path traversal outside `<data>/<projectId>/`. When a file changes on disk while you're editing sliders, **Apply to disk** returns `409 Conflict` and opens the conflict panel with **Reload, keep my edits** and **Reload, drop my edits**.

---

## 3. What We Recommend (The 4-Step Agent Loop)

After hundreds of agent-built 3D, video, audio, and UI rounds, this loop consistently outperforms open-ended chat feedback:

### Step 1 · Ask for 3 distinct variants early
Never burn time perfecting one guess. When direction is open (silhouette, palette, hero layout, tone), submit **3 clearly different options** with a 1-line rationale each:
- Pick a winner (`Approve`)
- Pick one direction with a targeted tweak (`Pick & Revise`)
- Reject all three with one clear sentence so the agent knows what missed

### Step 2 · Point directly on the artifact
Replace vague text like *"the dial looks slightly off"* with exact anchored notes:
- **3D `.glb`:** Click directly on the mesh surface to record world-space `(x, y, z)` coordinates, toggle **Wireframe** or **Normals**, and verify scale with **Measure**
- **Video `.mp4` / `.webm`:** Step frame-by-frame (`←` / `→`) and drop a pin at the exact timecode + frame coordinate
- **Audio `.wav` / `.mp3` / `.ogg`:** Loop the suspect region and press `A` / `B` to switch versions without losing your playback position
- **Images `.png` / `.webp`:** Use the **wipe diff slider** and **pixel heatmap** to catch unintended regressions before approving
- **Web pages:** Open the real page in a browser tab with `http://127.0.0.1:4780/overlay/page-comments.js` loaded (it injects its own styles; no separate stylesheet tag is required)

### Step 3 · Tune numbers with sliders instead of guessing words
Whenever you catch yourself saying *"slightly brighter"* or *"a bit faster"*, wire those 3–10 numbers into `tuner.spec.json`. Drag sliders until it feels right, watch the live preview respond, and click **Apply to disk**.

### Step 4 · Lock approved versions
Approving a version marks it **immutable**. If an agent submits a follow-up fix, Cutdesk automatically creates `v003` instead of overwriting `v002`.

---

## 4. AI & MCP Integration Tips

Add Cutdesk to your MCP client configuration:

```json
{
  "mcpServers": {
    "cutdesk": {
      "command": "node",
      "args": ["/absolute/path/to/cutdesk/bin/cutdesk.js", "mcp", "--data", "/absolute/path/to/project/.cutdesk"]
    }
  }
}
```

> **Tip:** Never print debug logs to `stdout` in custom wrapper scripts — stdio MCP reserves `stdout` strictly for JSON-RPC messages.

Recommended agent prompt pattern:
1. *"Submit 3 distinct concept variants to Cutdesk (`cutdesk_submit` with per-file `variantLabel` and `rationale`) and wait for my verdict (`cutdesk_wait_verdict`)."*
2. *"Read every unresolved annotation (`cutdesk_get_notes`). Keep every pin marked `keep` unchanged."*
3. *"Submit fixes as a new version; never overwrite approved work."*
4. *"Expose any tunable numbers in a `tuner.spec.json` file instead of hardcoding guesses."*

---

## 5. Supported Formats

| Category | Formats | Notes |
|----------|---------|-------|
| **3D Models** | `.glb`, `.gltf` | Interactive Three.js orbit, wireframe, normals, clay, UV checker, bounds, 2-pt measure, 3D pins |
| **Video** | `.mp4`, `.webm`, `.mov` | Browser-native decode with HTTP `Range` (206) seeking, frame-step, speed control, timecode pins |
| **Audio** | `.wav`, `.mp3`, `.ogg`, `.flac`, `.m4a` | Web Audio API waveform canvas, instant A/B switch, loop region, RMS/peak dBFS meter |
| **Images** | `.png`, `.jpg`, `.jpeg`, `.webp`, `.svg` | Spatial pin/box annotations, v1/v2 wipe compare slider, pixel-diff heatmap |
| **Config Tuner** | `.json`, `.toml`, `.css` (vars), `.luau` | Atomic writeback, SHA-256 conflict protection (`409` on stale hash) |
| **Live Web Pages** | Any local HTTP HTML page | Add `<script src="http://127.0.0.1:4780/overlay/page-comments.js" defer></script>` (try `/fixtures/demo-page.html`) |

---

## 6. Best Practices for Teams

1. **One writer per version:** Run parallel agents on separate assets or stages; SHA-256 guards catch simultaneous tuner edits.
2. **Use `cutdesk export` for pull requests:** Attach the generated single-file HTML summary card (contains metadata, notes, and verdicts; media files stay local) to a PR or issue.
3. **Bind safely:** Cutdesk binds to `127.0.0.1` by default and validates the `Host` header against DNS rebinding. Only pass `--host` or `--allow-host <hostname>` on trusted private networks.
4. **Stay clean before publishing:** Run a secret/path scanner (such as `gitleaks`) and `node scripts/check-hygiene.mjs` before sharing repos publicly. Pass private terms via `CUTDESK_HYGIENE_BLOCKLIST`.
5. **Keep plugins outside core:** Heavy optional tools (headless Blender renders, speech-to-text, ML segmentation) should call `cutdesk add` from your own scripts rather than bloating the review server.

---

## 7. Keyboard Shortcuts

Press `?` inside Cutdesk anytime to view the full shortcut list:
- `Space` — Play / pause video or audio
- `←` / `→` — Step video backward / forward by one frame
- `A` / `B` — Toggle between version A and version B (audio / image compare)
- `1` / `2` / `3` — Focus variant 1, 2, or 3
- `W` — Toggle 3D wireframe
- `R` — Reset 3D camera or zoom
- `Esc` — Close open drawers and modals

---

## 8. Troubleshooting

- **Node version error (`node:sqlite` not found):** Upgrade to Node.js `>= 22.5`.
- **Video scrubbing feels stuck:** Make sure you access media via Cutdesk's `/media/*` route (HTTP `206 Partial Content`), not a raw `file://` URL.
- **Tuner returns `409 Conflict`:** The config file changed on disk since you opened the tab. Use **Reload, keep my edits** or **Reload, drop my edits** in the conflict panel before applying again.
- **3D viewport shows fallback message:** Headless browsers or machines without WebGL fall back cleanly to metadata readout and annotation list; try hardware acceleration or a desktop browser.
