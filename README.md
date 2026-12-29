# Cutdesk

Compare video cuts in sync, pin notes to exact frames and check loudness on your own machine. Cutdesk also lets you review 3D models, images, audio and web pages with your team or coding agent.

![Two cuts of the Relay 06 radio turntable playing side by side in Cutdesk](./docs/assets/radio-matrix.png)

- **Try it locally.** Run `npm install && npm run build && npm start` and open the bundled **Relay 06 Studio** demo.
- **Live updates:** new versions and notes appear in the browser by themselves, also when they come from the command line or an agent. A local SQLite index keeps track of everything.
- **Works with your agent:** connect Claude, Codex, Gemini or any other MCP client to `cutdesk mcp`
- **Approved means locked:** an approved version can't be overwritten. The next revision becomes a new version (`v001 → v002`).
- **See what produced a file:** attach the script and the prompt when you submit. The review drawer shows which script lines changed since the previous version.
- **Go back safely:** `cutdesk restore` brings back the scripts of an earlier version. It stops if you changed them since, and with `--force` it makes a backup before overwriting.
- **Yours to keep:** no cloud account, no keys to set up, MIT licensed

> **New here?** [GETTING_STARTED.md](./GETTING_STARTED.md) walks you through setup, a review routine that works well with agents, and connecting your own config file. You can also click **Get started** in the Cutdesk top bar.

---

## Try a product video review

Open **Matrix** in the demo to compare two cuts of a rotating radio. Drag the playhead to see the same moment in both. Select a cut and press **1** to approve it, **2** to request changes or **3** to reject it.

Back in the workspace, choose **Turntable clip** to pin a note to a frame. You can also inspect the 3D model, compare two stills, pick a finish, listen to the lock chime or adjust the live settings. Both turntable clips are silent. Add a video with sound to see its loudness and true peak.

| Inspect the 3D model | Choose a finish |
|---|---|
| ![Radio model and pinned notes](./docs/assets/radio.png) | ![Three radio finishes](./docs/assets/colorways.png) |

| Tune a preset | Review on a phone |
|---|---|
| ![Live controls and preview](./docs/assets/tuner.png) | ![Mobile radio review](./docs/assets/mobile.png) |

---

## Review Modes

| Mode | What you can do |
|------|-----------------|
| **3D models** | Orbit and zoom, pin notes to the surface, measure between two points, and check wireframe, normals, clay and UV views. Compare two versions with **Split \| Wipe**: side by side or behind a slider, always from the same camera angle. |
| **Video** | Step frame by frame (`←`/`→`), change speed, and pin notes to a spot in an exact frame. Compare two versions with **Split \| Wipe**; both follow the same timeline, and a readout shows whether they are on the same frame. |
| **Audio** | Switch between A and B without losing your place, loop a region, and see peak and average loudness. Zoom into the waveform on a video frame grid, jump to marked spikes and silences, or open the **A−B** view to see where two takes differ. |
| **Images** | Pin a point or draw a box, drag a wipe slider between versions, or show changed pixels as a heatmap. |
| **Live config tuner** | Move sliders that read and write a real JSON, TOML, CSS or Luau file, with a live preview and presets. If the file changed on disk in the meantime, Cutdesk warns you instead of overwriting it. |
| **Pick one of three** | See three options side by side, each with a one-line reason. Pick one, pick one with changes, or reject all three. |
| **Web page comments** | Load `http://127.0.0.1:4780/overlay/page-comments.js` on a local web page and pin notes to page elements in its own browser tab. |
| **Share a summary** | Export a review as a single HTML file with its details, notes and decisions. The media itself stays on your machine. |

---

## Quick Start

You need **Node.js 22.5 or newer**. Its built-in SQLite module is used, so there is nothing to compile.

```bash
git clone https://github.com/rayswaynl/cutdesk.git
cd cutdesk
npm install
npm run build
npm start
```

Open `http://127.0.0.1:4780` in your browser. `npm start` passes `--demo`, which loads the **Relay 06 Studio** workspace.

### Run on a clean project workspace

Without `--demo`, Cutdesk starts empty, in a project called `default`:

```bash
# Set up a workspace and add review instructions for your agent to AGENTS.md
node bin/cutdesk.js init --agents-md

# Start a clean workspace in ./.cutdesk
node bin/cutdesk.js serve --data ./.cutdesk

# Submit a delivery from disk (supports --kind, repeatable --variant / --rationale, --author)
node bin/cutdesk.js add ./dist/crate_v2.glb --asset supply-crate --stage model --kind model --note "Tightened bevels"

# Submit a delivery together with the script and prompt that made it
node bin/cutdesk.js add ./dist/crate_v3.glb --asset supply-crate --stage model \
  --source ./build_crate.py --prompt "Weathered supply crate with metal corners"

# Preview a restore, then bring back the script and the model
node bin/cutdesk.js restore supply-crate --stage model --version v001 --dry-run
node bin/cutdesk.js restore supply-crate --stage model --version v001 --out-media ./dist/crate_v1.glb

# Submit 3 concept variants at once
node bin/cutdesk.js add ./a.png ./b.png ./c.png --asset hero --stage concept \
  --variant "Option A" --rationale "High contrast" \
  --variant "Option B" --rationale "Cool technical" \
  --variant "Option C" --rationale "Compact silhouette"

# Pin a frame on the latest take. Frame numbers start at zero.
node bin/cutdesk.js pin trailer --frame 42 --note "Check the cut"

# List all reviewer notes (open and resolved) as JSON
node bin/cutdesk.js notes --asset supply-crate --json

# Block until the human records a decision
node bin/cutdesk.js wait --asset supply-crate --timeout 300

# Export a self-contained HTML review summary card (metadata + notes)
node bin/cutdesk.js export supply-crate --out ./supply-crate-review.html

# Run environment diagnostics
node bin/cutdesk.js doctor
```

### Trace and restore a version

New in Cutdesk v2.2:

- **Scripts and prompts stay with the media.** Add `--source` for each script and `--prompt` for the instruction. Cutdesk saves a copy with that version, so you can still read it after the original has changed. Open **Details** and click **Show diff** to compare the scripts with the previous version.
- **Identical files are stored once.** Cutdesk recognizes a file by its contents instead of its name. If a new version contains a file that is already in the workspace, it reuses the stored copy and marks the file as **deduped** in the review drawer.
- **Going back doesn't cost you your edits.** Every version shows its own restore command with a copy button. If a script on disk differs from that version, `cutdesk restore` stops and names the file. Add `--force` to save a backup in `.cutdesk/backups/` first and then put the older script back. Media is only written when you say where, with `--out-media`.

Attached scripts and prompts are saved as readable text, so leave out files that contain passwords or keys.

---

## Check a cut against the beat

Open a video and choose **Import stems** for a 30 fps envelope JSON. For a `bank.json` index, choose **Bank folder** and select the directory containing the index and its referenced curves. Pick a track, then choose downbeats or a single stem. Click the colored lane or use **[** and **]** to jump between markers. The video scrubber snaps within 100 ms. Hold **Alt** to scrub freely. Press **P** to pin the current frame.

Cutdesk reads kick, snare and bass curves from the JSON root, `envelopes`, `stems` or `lanes`. It prefers `onset_samples` with `sample_rate` or `onsets` in frames, and estimates attacks otherwise. Downbeats use `bar_frames`, the beat grid or a steady BPM starting at frame zero. Use authored bar markers for pickup notes or tempo changes. A beat lands on the nearest available video frame.

For the **Ambience / music** meter, choose two aligned audio files with their mix gains already applied, or include linear `music_rms` and `ambience_rms` arrays at 30 fps. The meter compares the last 400 ms at the playhead. The target is −22 dB or quieter relative to music. Above −18 dB the meter warns that ambience is too loud. Missing levels and silent music have no rating. The reference files stay in the browser and do not change playback.

Choose **Safe zones** to preview a centered 4:5, 9:16 or 16:9 crop. The dashed line marks a 5% inset on each side. **Seam A/B** shows the last and first frames of the selected cut. **Play seam** plays the last two seconds through the first two, or half the clip on each side for clips shorter than four seconds. Use **A/B Compare** to check two versions together.

## Review a batch of videos

Give each episode a separate asset ID. Open **Matrix** in the project header to see the first video from each asset's latest version at its current stage. Choose a stage to compare only takes submitted there. Variant rounds stay in the regular reviewer.

```bash
cutdesk add opening.mp4 --asset opening --stage final
cutdesk add credits.mp4 --asset credits --stage final
cutdesk matrix --stage final
cutdesk matrix --stage final --out matrix.html
```

Play or scrub up to nine clips together. Shorter clips hold their last frame. **Choose clips** changes the selection. Larger batches split across pages. **Solo audio** follows the selected clip. Click a clip or use the arrow keys, add an optional note, then press **1** to approve, **2** to request changes or **3** to reject. The next unreviewed clip becomes active. In the live workspace, approving locks the reviewed version.

If you already have a `media-gate-v1` report, pass `--gate receipt.json` when adding a single video. Cutdesk checks the path and timestamps and attaches the reported result to the imported bytes. It does not rerun the gate. Without a report, the card says **Unchecked**. A file check or verdict never marks a clip as heard.

Open the exported HTML in a browser and keep its `matrix.html.media` folder beside it. **Save verdicts** downloads JSON. Offline choices stay in the browser until you save them and do not update the workspace.

## Native MCP Integration

MCP is the protocol coding agents use to call outside tools. Point your agent at `cutdesk mcp`, which talks over standard input and output:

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

### Frame pins and loudness

Shift-click the video timeline or a waveform to pin a frame. On touch, scrub to the moment and tap **Pin frame**. Press **P** to pin the playhead. Click a numbered marker or its note to jump back. Audio pins remember the selected frame grid. A drag on the waveform still selects a loop.

Install FFmpeg and ffprobe on your PATH for integrated loudness (LUFS), true peak (dBTP) and video frame rates. Cutdesk measures the first audio stream on the first review and caches the result by file hash. A dash means the measurement is below the gate or undefined. Silent videos show **No audio track**. If analysis is unavailable, you can still review the file. Video uses a constant frame grid based on the average source rate, with a 24 fps fallback. Variable-rate footage can differ from that grid.

Available MCP tools

- `cutdesk_matrix` lists the clips, measurements, file checks, verdicts and local wall URL for a project and optional stage. Set `out` to a new relative HTML path under the MCP working directory to export a copy.
- `cutdesk_diff` compares the source files attached to two versions.
- `cutdesk_stats` reports storage use and savings across the workspace.
- `cutdesk_list_assets`: list assets, their status and how many notes are open
- `cutdesk_submit`: publish a new version from local files, with an optional `kind`, `sources` and `prompt`, and a `variantLabel` and `rationale` per file (`cutdesk_add` does the same)
- `cutdesk_restore`: bring back the scripts of an earlier version, with `dryRun` to preview and `outMedia` to write the media too
- `cutdesk_pin` adds a note at a zero-based `frame` with `assetId` and `text`. Supply `fileName` for multiple tracks and `fps` for an audio grid other than 24.
- `cutdesk_get_notes` returns the frame, time, verdict and per-file loudness measurements.
- `cutdesk_wait_verdict`: wait until a reviewer approves, asks for changes or rejects
- `cutdesk_tuner_read`: read the current config values and the fingerprint of the file, which is used for conflict checks
- `cutdesk_tuner_write`: check new values and save them in one step

---

## Check your build

```bash
npm run typecheck
npm run build
npm run smoke
node scripts/check-hygiene.mjs
```

---

## License

[MIT](./LICENSE) © Cutdesk Contributors. The demo files in `fixtures/` were all generated for this project and use the same MIT license.
