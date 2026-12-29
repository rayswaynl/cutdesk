# Getting Started & Recommended Workflows

This guide takes you from a first run to a review routine with your AI agent. It also shows how to put sliders on your own config file, which file formats work, and what to watch out for in a team.

---

## 1. Recommended Setup

### Prerequisites
- **Node.js 22.5 or newer** (Cutdesk uses its built-in SQLite module, so there is nothing to compile)
- A modern desktop or mobile browser. 3D models need WebGL, the browser's 3D graphics support.
- Optional `ffmpeg` and `ffprobe` for loudness, true peak and frame rate measurements

### Fastest local demo
```bash
npm install
npm run build
npm start
```
Open `http://127.0.0.1:4780` and select **Matrix**. The **Relay 06 Studio** demo shows two cuts of the same radio turntable. Scrub them together, then open **Turntable clip** in the workspace to pin a note to a frame. Both clips are silent. To check loudness, add a video with an audio track.

### Clean workspace for your own project
One command sets up a workspace and adds review instructions for your agent to `AGENTS.md`:

```bash
node bin/cutdesk.js init --agents-md
```

Then start the server. Leave out `--demo` to keep the workspace empty:

```bash
node bin/cutdesk.js serve --data ./.cutdesk --port 4780
```

Add `.cutdesk/` to your project's `.gitignore`. Keep large review files out of Git unless you already use its large file storage, and commit only the final files you accepted plus your config files.

---

## 2. Setting Up Your Own Live Tuner

The Tuner puts sliders on a config file. That file has to be **inside** your Cutdesk project data directory (`<data>/<projectId>/`):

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

> **Conflict protection:** before saving, Cutdesk checks whether the file changed on disk while you were moving sliders. If it did, nothing is overwritten and you choose between **Reload, keep my edits** and **Reload, drop my edits**. Links and paths that lead outside `<data>/<projectId>/` are refused.

---

## 3. A Review Routine in 4 Steps

Chat feedback leaves an agent guessing what you meant. These steps give it something exact to work from:

### Step 1 · Ask for 3 distinct variants early
Don't polish the first guess. While the direction is still open, such as the shape, colors, layout or tone, have the agent submit **3 clearly different options** with a one-line reason each. Then you can:
- Pick a winner (`Approve`)
- Pick one direction with a targeted tweak (`Pick & Revise`)
- Reject all three, with one clear sentence about what was missing

### Step 2 · Point directly on the artifact
Replace vague text like *"the dial looks slightly off"* with a note on the exact spot:
- **3D models:** Click the surface to place a pin, and check the size with **Measure**. When comparing, choose **Split** to see both versions side by side from the same angle, or **Wipe** to slide between them.
- **Video:** Step frame by frame (`←` / `→`) and click the picture to pin a note to that frame. **Split** and **Wipe** keep both versions on one timeline, and the frame readout shows whether they are on the same frame.
- **Audio:** Loop the part you doubt and press `A` / `B` to switch versions without losing your place. The waveform marks spikes and silences on a video frame grid, and the **A−B** view shows where the two takes differ.
- **Images:** Use the wipe slider and the heatmap to spot changes you didn't ask for
- **Web pages:** Open your page in a browser tab with `http://127.0.0.1:4780/overlay/page-comments.js` loaded. The script brings its own styles.

### Step 3 · Tune numbers with sliders instead of guessing words
When you catch yourself saying *"slightly brighter"* or *"a bit faster"*, add those numbers to `tuner.spec.json`. Drag the sliders until the live preview looks right, then click **Apply to disk**.

### Step 4 · Lock approved versions
An approved version can't be changed anymore. If you approved `v002` and the agent submits another fix, Cutdesk saves it as `v003`.

### Keep the script and prompt with each version
A model or render often comes from a script, and the script is where the next fix happens. Submit them together:

```bash
node bin/cutdesk.js add ./dist/crate.glb --asset supply-crate --stage model \
  --source ./build_crate.py --prompt "Weathered supply crate with metal corners"
```

Run this from your project folder, because `--source` only accepts text files inside the current folder. Repeat `--source` if more than one script was involved. In the review drawer, open **Details** to read the prompt and see the attached scripts. **Show diff** marks the lines that were added or removed since the previous version, which helps you find the edit behind a visual change.

Cutdesk saves scripts and prompts as readable text. Don't attach files that contain passwords or keys.

### Go back to an earlier version
Select the version you want in the browser, open **Details** and copy its restore command. Run it from the project folder you submitted from. Add `--dry-run` first if you want to see what would change:

```bash
node bin/cutdesk.js restore supply-crate --stage model --version v001 --dry-run
```

Without `--dry-run`, Cutdesk puts the attached scripts back. What happens next depends on your files:

- **A script on disk differs from that version:** Cutdesk stops and names the file, and nothing is overwritten. Add `--force` to continue. It then saves the current file in `.cutdesk/backups/` before replacing it.
- **You also want the model, image or sound:** add `--out-media ./dist/crate.glb` with the place to write it. Without that option only the scripts are restored.

The versions in your review history stay as they are.

### Why repeated files don't fill your disk
Cutdesk recognizes a file by its contents, even when it has a new name (the file type has to be the same). If you submit ten versions and one texture never changes, that texture is stored once and all ten versions use it. The drawer marks such a file as **deduped**. This happens by itself; there is nothing to turn on.

---

## 4. AI & MCP Integration Tips

MCP is the protocol coding agents use to call outside tools. Add Cutdesk to your agent's MCP configuration:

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

> **Tip:** If you start Cutdesk through your own wrapper script, don't print logs to `stdout`. The agent expects only MCP messages there.

Instructions you can give your agent:
1. *"Submit 3 distinct concept variants to Cutdesk (`cutdesk_submit` with per-file `variantLabel` and `rationale`) and wait for my verdict (`cutdesk_wait_verdict`)."*
2. *"Read every unresolved annotation (`cutdesk_get_notes`). Keep every pin marked `keep` unchanged."*
3. *"Submit fixes as a new version; never overwrite approved work."*
4. *"Expose any tunable numbers in a `tuner.spec.json` file instead of hardcoding guesses."*
5. *"When a script made the file, include it in `sources` and add the `prompt` when you call `cutdesk_submit`."*

---

## 5. Supported Formats

| Category | Formats | Notes |
|----------|---------|-------|
| **3D Models** | `.glb`, `.gltf` | Orbit, surface views, size readout, measuring, pins, Split and Wipe compare |
| **Video** | `.mp4`, `.webm`, `.mov` | Plays what your browser can play. Frame steps, speed control, notes on frames, Split and Wipe compare |
| **Audio** | `.wav`, `.mp3`, `.ogg`, `.flac`, `.m4a` | Zoomable waveform, A/B switch, A−B difference view, loop region, peak and average loudness |
| **Images** | `.png`, `.jpg`, `.jpeg`, `.webp`, `.svg` | Pins and boxes, wipe slider, heatmap of changed pixels |
| **Config Tuner** | `.json`, `.toml`, `.css` (vars), `.luau` | Sliders and presets. Saving stops if the file changed on disk in the meantime |
| **Live Web Pages** | Any local HTTP HTML page | Add `<script src="http://127.0.0.1:4780/overlay/page-comments.js" defer></script>` (try `/fixtures/demo-page.html`) |

---

## 6. Best Practices for Teams

1. **One writer per version:** Give agents that work at the same time separate assets or stages. If two of them edit the same config file, the later save is stopped with a conflict.
2. **Use `cutdesk export` for pull requests:** Attach the exported HTML file to a pull request or issue. It contains the details, notes and verdicts; the media files stay on your machine.
3. **Bind safely:** By default only your own computer can reach Cutdesk (`127.0.0.1`), and it refuses requests that arrive under an unknown host name. Use `--host` or `--allow-host <hostname>` only on a private network you trust.
4. **Stay clean before publishing:** Run a secret scanner such as `gitleaks` and `node scripts/check-hygiene.mjs` before you make a repository public. List words that must not appear in it in `CUTDESK_HYGIENE_BLOCKLIST`.
5. **Keep plugins outside core:** Let heavy tools, such as Blender renders, speech-to-text or machine learning models, call `cutdesk add` from your own scripts.

---

## 7. Keyboard Shortcuts

Press `?` inside Cutdesk to see the full list:
- `Space`: play or pause video and audio
- `←` / `→`: step a video back or forward by one frame
- `A` / `B`: switch between version A and B
- `1` / `2` / `3`: focus variant 1, 2 or 3
- `W`: show or hide the 3D wireframe
- `R`: reset the 3D camera or zoom
- `Esc`: close open panels

---

## 8. Troubleshooting

- **Node version error (`node:sqlite` not found):** Upgrade to Node.js `>= 22.5`.
- **Video scrubbing feels stuck:** Open the video through Cutdesk, not as a `file://` address. Jumping through a video only works when Cutdesk serves it.
- **The Tuner reports a conflict (`409`):** The config file changed on disk after you opened it. Choose **Reload, keep my edits** or **Reload, drop my edits**, then apply again.
- **"3D preview needs WebGL":** Your browser has 3D graphics turned off or doesn't support them. Turn on hardware acceleration or try another browser. You can still read the notes and give a verdict.
