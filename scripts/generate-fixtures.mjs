#!/usr/bin/env node
/**
 * Generate 100% synthetic MIT demo fixtures for Cutdesk v2:
 * - relay_06_v1.glb / relay_06_v2.glb (multi-material glTF 2.0 binary models)
 * - relay_chime_v1.wav / relay_chime_v2.wav (stereo 44.1 kHz 16-bit PCM chimes)
 * - demo_clip_v1.mp4 / demo_clip_v2.mp4 (4 s 1280x720 H.264 clips via ffmpeg)
 * - render_v1.png / render_v2.png + 3 colorway variant PNGs (via headless Chrome/Edge)
 *
 * Zero personal paths, zero proprietary assets. Safe to run on any machine.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(__dirname, '..', 'fixtures');
fs.mkdirSync(OUT_DIR, { recursive: true });

/* -------------------------------------------------------------------------- */
/* 1. Minimal pure-Node glTF 2.0 Binary (.glb) builder from Three.js meshes   */
/* -------------------------------------------------------------------------- */

function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
const rgbLin = (rgb) => rgb.map((v) => Number(srgbToLinear(v).toFixed(5)));

function buildGlbFromMeshes(meshes) {
  const bufferChunks = [];
  let byteOffset = 0;

  const bufferViews = [];
  const accessors = [];
  const materials = [];
  const gltfMeshes = [];
  const nodes = [];

  function pushBytes(typedArray, target) {
    const raw = Buffer.from(typedArray.buffer, typedArray.byteOffset, typedArray.byteLength);
    const pad = (4 - (raw.length % 4)) % 4;
    const padded = pad ? Buffer.concat([raw, Buffer.alloc(pad)]) : raw;
    const viewIndex = bufferViews.length;
    bufferViews.push({
      buffer: 0,
      byteOffset,
      byteLength: raw.length,
      ...(target ? { target } : {}),
    });
    bufferChunks.push(padded);
    byteOffset += padded.length;
    return viewIndex;
  }

  for (const item of meshes) {
    const { name, geometry, color, metallic = 0.2, roughness = 0.5, emissive = [0, 0, 0], position = [0, 0, 0], rotation = [0, 0, 0] } = item;
    const g = geometry.index ? geometry : geometry.clone();
    const pos = g.getAttribute('position');
    const nrm = g.getAttribute('normal');
    const uv = g.getAttribute('uv');
    const idx = g.getIndex();

    const posArr = new Float32Array(pos.array);
    const nrmArr = new Float32Array(nrm.array);
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < pos.count; i++) {
      const x = posArr[i * 3];
      const y = posArr[i * 3 + 1];
      const z = posArr[i * 3 + 2];
      if (x < min[0]) min[0] = x;
      if (y < min[1]) min[1] = y;
      if (z < min[2]) min[2] = z;
      if (x > max[0]) max[0] = x;
      if (y > max[1]) max[1] = y;
      if (z > max[2]) max[2] = z;
    }

    const posView = pushBytes(posArr, 34962);
    const posAcc = accessors.length;
    accessors.push({ bufferView: posView, componentType: 5126, count: pos.count, type: 'VEC3', min, max });

    const nrmView = pushBytes(nrmArr, 34962);
    const nrmAcc = accessors.length;
    accessors.push({ bufferView: nrmView, componentType: 5126, count: nrm.count, type: 'VEC3' });

    const attrs = { POSITION: posAcc, NORMAL: nrmAcc };
    if (uv) {
      const uvArr = new Float32Array(uv.array);
      const uvView = pushBytes(uvArr, 34962);
      const uvAcc = accessors.length;
      accessors.push({ bufferView: uvView, componentType: 5126, count: uv.count, type: 'VEC2' });
      attrs.TEXCOORD_0 = uvAcc;
    }

    let idxAcc;
    if (idx) {
      const needsU32 = pos.count > 65535;
      const idxArr = needsU32 ? new Uint32Array(idx.array) : new Uint16Array(idx.array);
      const idxView = pushBytes(idxArr, 34963);
      idxAcc = accessors.length;
      accessors.push({
        bufferView: idxView,
        componentType: needsU32 ? 5125 : 5123,
        count: idxArr.length,
        type: 'SCALAR',
      });
    }

    const matIdx = materials.length;
    const mat = {
      name: `${name}_mat`,
      pbrMetallicRoughness: {
        baseColorFactor: [...rgbLin(color), 1.0],
        metallicFactor: metallic,
        roughnessFactor: roughness,
      },
    };
    if (emissive[0] > 0 || emissive[1] > 0 || emissive[2] > 0) {
      mat.emissiveFactor = rgbLin(emissive);
    }
    materials.push(mat);

    const meshIdx = gltfMeshes.length;
    gltfMeshes.push({
      name,
      primitives: [{ attributes: attrs, ...(idxAcc !== undefined ? { indices: idxAcc } : {}), material: matIdx }],
    });

    const node = { name, mesh: meshIdx, translation: position };
    if (rotation[0] || rotation[1] || rotation[2]) {
      const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(rotation[0], rotation[1], rotation[2]));
      node.rotation = [q.x, q.y, q.z, q.w];
    }
    nodes.push(node);
    geometry.dispose();
  }

  const binBuf = Buffer.concat(bufferChunks);
  const gltf = {
    asset: { version: '2.0', generator: 'cutdesk-synthetic-fixtures' },
    scene: 0,
    scenes: [{ name: 'Relay06', nodes: nodes.map((_, i) => i) }],
    nodes,
    meshes: gltfMeshes,
    materials,
    accessors,
    bufferViews,
    buffers: [{ byteLength: binBuf.length }],
  };

  let jsonBuf = Buffer.from(JSON.stringify(gltf), 'utf8');
  const jsonPad = (4 - (jsonBuf.length % 4)) % 4;
  if (jsonPad) jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)]);

  const totalLength = 12 + 8 + jsonBuf.length + 8 + binBuf.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0); // "glTF"
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLength, 8);

  const jsonHdr = Buffer.alloc(8);
  jsonHdr.writeUInt32LE(jsonBuf.length, 0);
  jsonHdr.writeUInt32LE(0x4e4f534a, 4); // "JSON"

  const binHdr = Buffer.alloc(8);
  binHdr.writeUInt32LE(binBuf.length, 0);
  binHdr.writeUInt32LE(0x004e4942, 4); // "BIN\0"

  return Buffer.concat([header, jsonHdr, jsonBuf, binHdr, binBuf]);
}

function buildRelayRadio(version) {
  const isV2 = version === 2;
  const orange = [0.98, 0.34, 0.06];
  const shellDark = [0.10, 0.13, 0.17];
  const slate = [0.19, 0.24, 0.30];
  const grille = [0.07, 0.09, 0.12];
  const metal = [0.76, 0.80, 0.84];
  const lime = [0.72, 0.95, 0.30];
  const lcdBg = [0.08, 0.18, 0.15];

  const parts = [
    // Main enclosure shell (1.85 x 1.06 x 0.62 m-scale * 1 for neat viewer bounds)
    { name: 'Chassis', geometry: new THREE.BoxGeometry(1.85, 1.06, 0.58), color: orange, metallic: 0.08, roughness: isV2 ? 0.36 : 0.52, position: [0, 0.53, 0] },
    // Dark seam band wrapping the middle
    { name: 'CenterSeam', geometry: new THREE.BoxGeometry(1.87, 1.08, 0.05), color: shellDark, metallic: 0.3, roughness: 0.48, position: [0, 0.53, 0] },
    // Rubberized base feet
    { name: 'FootLeft', geometry: new THREE.BoxGeometry(0.32, 0.05, 0.44), color: grille, metallic: 0.05, roughness: 0.9, position: [-0.66, 0.025, 0] },
    { name: 'FootRight', geometry: new THREE.BoxGeometry(0.32, 0.05, 0.44), color: grille, metallic: 0.05, roughness: 0.9, position: [0.66, 0.025, 0] },
    // Recessed front bezel panels
    { name: 'SpeakerBezel', geometry: new THREE.BoxGeometry(0.88, 0.88, 0.07), color: slate, metallic: 0.35, roughness: 0.42, position: [-0.38, 0.53, 0.29] },
    { name: 'SpeakerMesh', geometry: new THREE.CylinderGeometry(0.34, 0.34, 0.05, 32), color: grille, metallic: 0.78, roughness: 0.34, position: [-0.38, 0.53, 0.32], rotation: [Math.PI / 2, 0, 0] },
    { name: 'SpeakerRing', geometry: new THREE.TorusGeometry(0.35, 0.026, 12, 36), color: isV2 ? metal : slate, metallic: 0.82, roughness: 0.26, position: [-0.38, 0.53, 0.34] },
    { name: 'SpeakerCap', geometry: new THREE.CylinderGeometry(0.11, 0.14, 0.04, 24), color: shellDark, metallic: 0.5, roughness: 0.4, position: [-0.38, 0.53, 0.345], rotation: [Math.PI / 2, 0, 0] },
    // Control panel plate
    { name: 'ControlPlate', geometry: new THREE.BoxGeometry(0.72, 0.88, 0.07), color: shellDark, metallic: 0.38, roughness: 0.38, position: [0.49, 0.53, 0.29] },
    // Recessed FM display window
    { name: 'DisplayFrame', geometry: new THREE.BoxGeometry(0.60, 0.28, 0.05), color: slate, metallic: 0.5, roughness: 0.3, position: [0.49, 0.75, 0.325] },
    { name: 'DisplayGlass', geometry: new THREE.BoxGeometry(0.54, 0.22, 0.03), color: lcdBg, metallic: 0.15, roughness: 0.12, emissive: isV2 ? [0.18, 0.36, 0.10] : [0.09, 0.18, 0.06], position: [0.49, 0.75, 0.34] },
    // LED signal bar strips inside display
    { name: 'SignalBar', geometry: new THREE.BoxGeometry(0.34, 0.035, 0.015), color: lime, metallic: 0.0, roughness: 0.3, emissive: isV2 ? [0.55, 0.82, 0.18] : [0.30, 0.48, 0.10], position: [0.46, 0.72, 0.358] },
    // Volume knob (left)
    { name: 'VolumeKnob', geometry: new THREE.CylinderGeometry(0.105, 0.115, 0.11, 28), color: shellDark, metallic: 0.45, roughness: 0.32, position: [0.31, 0.36, 0.36], rotation: [Math.PI / 2, 0, 0] },
    { name: 'VolumeCap', geometry: new THREE.CylinderGeometry(0.082, 0.082, 0.02, 24), color: metal, metallic: 0.85, roughness: 0.22, position: [0.31, 0.36, 0.415], rotation: [Math.PI / 2, 0, 0] },
    // Primary Tuning Dial (right) — v2 upgrades contrast ring to lime accent!
    { name: 'TuningDialBase', geometry: new THREE.CylinderGeometry(0.155, 0.165, 0.12, 32), color: isV2 ? lime : slate, metallic: isV2 ? 0.22 : 0.42, roughness: isV2 ? 0.28 : 0.45, emissive: isV2 ? [0.22, 0.35, 0.04] : [0, 0, 0], position: [0.64, 0.36, 0.365], rotation: [Math.PI / 2, 0, 0] },
    { name: 'TuningDialCap', geometry: new THREE.CylinderGeometry(0.112, 0.112, 0.03, 28), color: isV2 ? [0.10, 0.16, 0.06] : shellDark, metallic: 0.35, roughness: 0.3, position: [0.64, 0.36, 0.428], rotation: [Math.PI / 2, 0, 0] },
    { name: 'TuningMarker', geometry: new THREE.BoxGeometry(0.024, 0.085, 0.022), color: lime, metallic: 0.0, roughness: 0.25, emissive: [0.68, 0.92, 0.25], position: [0.64, 0.41, 0.442] },
    // Top power button + antenna + vent slats
    { name: 'PowerButton', geometry: new THREE.BoxGeometry(0.18, 0.07, 0.22), color: orange, metallic: 0.1, roughness: 0.35, position: [0.70, 1.09, 0.05] },
    { name: 'AntennaBase', geometry: new THREE.CylinderGeometry(0.055, 0.07, 0.09, 20), color: shellDark, metallic: 0.6, roughness: 0.32, position: [-0.66, 1.10, -0.06] },
    { name: 'AntennaMast', geometry: new THREE.CylinderGeometry(0.018, 0.026, isV2 ? 0.68 : 0.44, 16), color: metal, metallic: 0.92, roughness: 0.18, position: [-0.66, isV2 ? 1.48 : 1.36, -0.06] },
    { name: 'AntennaTip', geometry: new THREE.SphereGeometry(0.034, 16, 12), color: isV2 ? lime : orange, metallic: 0.25, roughness: 0.3, position: [-0.66, isV2 ? 1.82 : 1.58, -0.06] },
    // Top vent slats
    ...Array.from({ length: 7 }, (_, i) => ({
      name: `VentSlat_${i + 1}`,
      geometry: new THREE.BoxGeometry(0.06, 0.04, 0.30),
      color: grille,
      metallic: 0.4,
      roughness: 0.55,
      position: [-0.28 + i * 0.11, 1.08, -0.04],
    })),
    // Carry handle trim on back
    { name: 'RearPanel', geometry: new THREE.BoxGeometry(1.50, 0.72, 0.04), color: slate, metallic: 0.28, roughness: 0.5, position: [0, 0.53, -0.30] },
  ];

  const glb = buildGlbFromMeshes(parts);
  const outPath = path.join(OUT_DIR, `relay_06_v${version}.glb`);
  fs.writeFileSync(outPath, glb);
  console.log(`GLB: ${path.basename(outPath)} (${(glb.length / 1024).toFixed(1)} KB)`);
}

/* -------------------------------------------------------------------------- */
/* 2. Stereo 44.1 kHz 16-bit PCM WAV chimes                                   */
/* -------------------------------------------------------------------------- */

function writeWav(filePath, durationSec, genSample) {
  const sr = 44100;
  const channels = 2;
  const numSamples = Math.floor(sr * durationSec);
  const dataSize = numSamples * channels * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  let off = 44;
  for (let i = 0; i < numSamples; i++) {
    const t = i / sr;
    const [l, r] = genSample(t);
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(l * 24000))), off);
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(r * 24000))), off + 2);
    off += 4;
  }
  fs.writeFileSync(filePath, buf);
  console.log(`WAV: ${path.basename(filePath)} (${(buf.length / 1024).toFixed(1)} KB)`);
}

function buildWavs() {
  // v1: warm mellow C-major analog triad
  writeWav(path.join(OUT_DIR, 'relay_chime_v1.wav'), 3.0, (t) => {
    const env = Math.min(1, t / 0.03) * Math.exp(-t * 1.45);
    const s =
      0.45 * Math.sin(2 * Math.PI * 523.25 * t) +
      0.30 * Math.sin(2 * Math.PI * 659.25 * t) +
      0.22 * Math.sin(2 * Math.PI * 783.99 * t);
    const pan = 0.5 + 0.15 * Math.sin(2 * Math.PI * 0.8 * t);
    return [s * env * (1 - pan * 0.35), s * env * (0.65 + pan * 0.35)];
  });

  // v2: crisp two-stage FM lock chime with subtle detent click
  writeWav(path.join(OUT_DIR, 'relay_chime_v2.wav'), 3.0, (t) => {
    const click = t < 0.018 ? Math.sin(2 * Math.PI * 2400 * t) * Math.exp(-t * 240) * 0.55 : 0;
    const e1 = t >= 0.08 ? Math.min(1, (t - 0.08) / 0.012) * Math.exp(-(t - 0.08) * 2.8) : 0;
    const e2 = t >= 0.30 ? Math.min(1, (t - 0.30) / 0.012) * Math.exp(-(t - 0.30) * 1.55) : 0;
    const n1 = Math.sin(2 * Math.PI * 587.33 * (t - 0.08) + 0.4 * Math.sin(2 * Math.PI * 1174.66 * (t - 0.08))) * e1 * 0.48;
    const n2 = (
      0.38 * Math.sin(2 * Math.PI * 880.0 * (t - 0.30)) +
      0.26 * Math.sin(2 * Math.PI * 1174.66 * (t - 0.30)) +
      0.16 * Math.sin(2 * Math.PI * 1760.0 * (t - 0.30))
    ) * e2;
    const shimmer = t >= 0.30 ? Math.sin(2 * Math.PI * 5.2 * t) * 0.08 : 0;
    const l = click + n1 + n2 * (1 + shimmer);
    const r = click + n1 * 0.92 + n2 * (1 - shimmer);
    return [l, r];
  });
}

/* -------------------------------------------------------------------------- */
/* 3. Crisp isometric studio PNGs via headless Chrome/Edge                    */
/* -------------------------------------------------------------------------- */

function findBrowser() {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function radioSvg({ palette, label, sub, angle = 28, highlightDial = false, tallerAntenna = false }) {
  const [high, mid, low, deep] = palette;
  const r = (angle * Math.PI) / 180;
  const c = Math.cos(r);
  const s = Math.sin(r);
  const p = 0.36;
  const t = 0.93;
  const x = (u, z) => 430 + (u - 185) * c + (z - 62) * s;
  const y = (u, v, z) => 270 + (u - 185) * s * p - (z - 62) * c * p + (v - 106) * t;
  const front = (z, inner) => `<g transform="matrix(${c} ${s * p} 0 ${t} ${x(0, z)} ${y(0, 0, z)})">${inner}</g>`;
  const top = (h, inner) => `<g transform="matrix(${c} ${s * p} ${-s} ${c * p} ${x(0, 124)} ${y(0, h, 124)})">${inner}</g>`;
  const seq = (n, fn) => Array.from({ length: n }, (_, i) => fn(i)).join('');

  const dialRing = highlightDial
    ? `<circle cx="318" cy="142" r="31" fill="#B7F34D" opacity="0.24"/><circle cx="318" cy="142" r="24" fill="#B7F34D" stroke="#eaffb0" stroke-width="2"/><circle cx="318" cy="142" r="15" fill="#18260c"/><rect x="315" y="122" width="6" height="14" rx="2" fill="#B7F34D"/>`
    : `<circle cx="318" cy="142" r="24" fill="#2b3644" stroke="#64748b" stroke-width="2"/><circle cx="318" cy="142" r="15" fill="#121821"/><rect x="315" y="124" width="6" height="12" rx="2" fill="#94a3b8"/>`;

  const antennaH = tallerAntenna ? 120 : 62;
  const antenna = `<rect x="${x(32, 62) - 5}" y="${y(32, -antennaH, 62)}" width="10" height="${antennaH + 6}" rx="4" fill="#cbd5e1"/><circle cx="${x(32, 62)}" cy="${y(32, -antennaH, 62)}" r="8" fill="${highlightDial ? '#B7F34D' : high}"/>`;

  return `<!doctype html><html><head><meta charset="utf-8"><style>
    *{box-sizing:border-box}body{margin:0;width:1280px;height:720px;overflow:hidden;
    background:radial-gradient(ellipse at 52% 45%,#283948 0%,#121a24 58%,#0b0f14 100%);
    font-family:system-ui,-apple-system,sans-serif;color:#f2f5f8;display:flex;align-items:center;justify-content:center}
    .grid{position:absolute;inset:0;background-image:radial-gradient(#94a3b82b 1.2px,transparent 1.2px);background-size:28px 28px;mask-image:linear-gradient(#000,transparent 82%)}
    .hud-tl{position:absolute;top:28px;left:34px;font:600 18px ui-monospace,Consolas,monospace;color:#dce6f1;display:flex;gap:12px;align-items:center}
    .chip{background:#1d2836;border:1px solid #2f3e52;padding:4px 10px;border-radius:6px;font-size:14px;color:#b7f34d}
    .hud-bl{position:absolute;bottom:28px;left:34px;font:500 16px system-ui;color:#9ba8b8}
    .hud-br{position:absolute;bottom:28px;right:34px;font:600 15px ui-monospace,Consolas,monospace;color:#9ba8b8}
    svg{width:920px;height:520px;position:relative;z-index:2;filter:drop-shadow(0 38px 42px #00000088)}
  </style></head><body>
    <div class="grid"></div>
    <div class="hud-tl"><span>${label}</span><span class="chip">${sub}</span></div>
    <svg viewBox="0 0 860 520">
      <defs>
        <linearGradient id="shell" x2="80%" y2="100%"><stop offset="0%" stop-color="${high}"/><stop offset="8%" stop-color="${mid}"/><stop offset="76%" stop-color="${mid}"/><stop offset="100%" stop-color="${low}"/></linearGradient>
        <linearGradient id="edge" x2="0%" y2="100%"><stop offset="0%" stop-color="${high}"/><stop offset="14%" stop-color="${low}"/><stop offset="82%" stop-color="${deep}"/><stop offset="100%" stop-color="${low}"/></linearGradient>
        <linearGradient id="metal" x2="80%" y2="100%"><stop offset="0%" stop-color="#f8fafc"/><stop offset="45%" stop-color="#94a3b8"/><stop offset="100%" stop-color="#475569"/></linearGradient>
        <linearGradient id="face" x2="100%" y2="100%"><stop offset="0%" stop-color="#334155"/><stop offset="100%" stop-color="#0f172a"/></linearGradient>
      </defs>
      <ellipse cx="445" cy="402" rx="225" ry="34" fill="#00000066"/>
      ${antenna}
      ${seq(62, (i) => {
        const z = 124 - i * 2;
        return front(z, `<rect x="0" y="0" width="370" height="212" rx="22" fill="${z > 114 || z < 8 || Math.abs(z - 64) < 3 ? '#1e293b' : 'url(#edge)'}"/>`);
      })}
      ${top(-1, `<rect x="78" y="20" width="210" height="80" rx="10" fill="#111827"/>${seq(14, (i) => `<rect x="${92 + i * 13.4}" y="30" width="7" height="58" rx="3" fill="#070a0f"/>`)}<rect x="304" y="24" width="44" height="72" rx="8" fill="#1e293b"/><rect x="311" y="31" width="30" height="36" rx="4" fill="${high}"/>`)}
      ${front(-1, `
        <rect x="0" y="0" width="370" height="212" rx="22" fill="#111827"/>
        <rect x="6" y="6" width="358" height="200" rx="17" fill="url(#shell)" stroke="${high}" stroke-width="1.6"/>
        <rect x="20" y="18" width="174" height="176" rx="14" fill="url(#face)" stroke="#0f172a" stroke-width="2"/>
        <circle cx="107" cy="106" r="74" fill="#0b1016" stroke="${highlightDial ? '#94a3b8' : '#334155'}" stroke-width="3"/>
        <circle cx="107" cy="106" r="56" fill="#111827"/>
        ${seq(13, (i) => seq(13, (j) => {
          const dx = (i - 6) * 9.5;
          const dy = (j - 6) * 9.5;
          return dx * dx + dy * dy < 3800 ? `<circle cx="${107 + dx}" cy="${106 + dy}" r="2.6" fill="#05070a" stroke="#334155" stroke-width="0.6"/>` : '';
        }))}
        <rect x="210" y="18" width="142" height="176" rx="14" fill="url(#face)" stroke="#0f172a" stroke-width="2"/>
        <text x="223" y="38" fill="#f8fafc" font-family="Consolas,monospace" font-size="13" font-weight="700" letter-spacing="1.5">RELAY</text>
        <text x="310" y="38" fill="#cbd5e1" font-family="Consolas,monospace" font-size="10">R-06</text>
        <rect x="221" y="46" width="120" height="50" rx="6" fill="#091114" stroke="#475569"/>
        <rect x="225" y="50" width="112" height="42" rx="4" fill="#152b22"/>
        <text x="231" y="65" fill="#B7F34D" font-family="Consolas,monospace" font-size="9" font-weight="700">FM</text>
        <text x="247" y="79" fill="#d9ff88" font-family="Consolas,monospace" font-size="20" font-weight="700">102.4</text>
        <text x="310" y="78" fill="#b7f34d" font-family="Consolas,monospace" font-size="8">MHz</text>
        ${seq(24, (i) => `<rect x="${231 + i * 4.2}" y="84" width="2" height="${i % 4 === 0 ? 6 : 3}" fill="${i < 17 ? '#B7F34D' : '#3f5a38'}"/>`)}
        <circle cx="250" cy="142" r="19" fill="#1e293b" stroke="#64748b" stroke-width="1.5"/>
        <circle cx="250" cy="142" r="12" fill="url(#metal)"/>
        ${dialRing}
        <text x="227" y="182" fill="#cbd5e1" font-family="Consolas,monospace" font-size="8.5" letter-spacing="0.8">VOLUME</text>
        <text x="304" y="182" fill="#cbd5e1" font-family="Consolas,monospace" font-size="8.5" letter-spacing="0.8">TUNE</text>
      `)}
    </svg>
    <div class="hud-bl">Synthetic MIT demo fixture · Cutdesk v2</div>
    <div class="hud-br">1280 × 720 · Studio Render</div>
  </body></html>`;
}

function renderPngs() {
  const browser = findBrowser();
  if (!browser) {
    console.log('WARN: No Chrome/Edge found for SVG->PNG renders; skipping PNGs');
    return;
  }
  const shots = [
    { name: 'render_v1.png', palette: ['#ffb753', '#ff7028', '#ce3d0c', '#971f08'], label: 'RELAY 06 · HERO RENDER', sub: 'v001 · Baseline', angle: 28, highlightDial: false, tallerAntenna: false },
    { name: 'render_v2.png', palette: ['#ffb753', '#ff7028', '#ce3d0c', '#971f08'], label: 'RELAY 06 · HERO RENDER', sub: 'v002 · Bright Dial + Mast', angle: 28, highlightDial: true, tallerAntenna: true },
    { name: 'variant_orange.png', palette: ['#ffb753', '#ff7028', '#ce3d0c', '#971f08'], label: 'VARIANT A · SAFETY ORANGE', sub: 'High visibility', angle: 31, highlightDial: true, tallerAntenna: true },
    { name: 'variant_sky.png', palette: ['#cff5ff', '#59b8ec', '#266d93', '#134864'], label: 'VARIANT B · SIGNAL SKY', sub: 'Cool technical', angle: 31, highlightDial: true, tallerAntenna: true },
    { name: 'variant_lime.png', palette: ['#f5ffab', '#c1ef55', '#79a625', '#435a1a'], label: 'VARIANT C · FIELD LIME', sub: 'Brand signature', angle: 31, highlightDial: true, tallerAntenna: true },
  ];
  const tmpHtml = path.join(OUT_DIR, '_tmp_shot.html');
  try {
    for (const s of shots) {
      fs.writeFileSync(tmpHtml, radioSvg(s), 'utf8');
      const outPath = path.join(OUT_DIR, s.name);
      execFileSync(
        browser,
        ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--window-size=1280,720', `--screenshot=${outPath}`, `file:///${tmpHtml.replace(/\\/g, '/')}`],
        { stdio: 'pipe', timeout: 30000 }
      );
      const sz = fs.statSync(outPath).size;
      console.log(`PNG: ${s.name} (${(sz / 1024).toFixed(1)} KB)`);
    }
  } finally {
    if (fs.existsSync(tmpHtml)) fs.unlinkSync(tmpHtml);
  }
}

/* -------------------------------------------------------------------------- */
/* 4. Real 4 s 1280x720 H.264 MP4 turntable clips via ffmpeg                  */
/* -------------------------------------------------------------------------- */

function buildVideos() {
  const clips = [
    { name: 'demo_clip_v1.mp4', accent: '0xf59e0b', label: 'v001 BASELINE' },
    { name: 'demo_clip_v2.mp4', accent: '0xb7f34d', label: 'v002 LIME DIAL PASS' },
  ];
  const baseV1 = path.join(OUT_DIR, 'render_v1.png');
  const baseV2 = path.join(OUT_DIR, 'render_v2.png');

  for (const clip of clips) {
    const outPath = path.join(OUT_DIR, clip.name);
    const srcImg = clip.name.includes('v2') && fs.existsSync(baseV2) ? baseV2 : baseV1;
    try {
      if (fs.existsSync(srcImg)) {
        // Gentle zoom + smooth animated progress bar via overlay (works cleanly in all ffmpeg versions)
        execFileSync(
          'ffmpeg',
          [
            '-y', '-loop', '1', '-i', srcImg,
            '-f', 'lavfi', '-i', `color=c=${clip.accent}:s=1280x10:r=24:d=4`,
            '-f', 'lavfi', '-i', 'sine=frequency=523.25:duration=4',
            '-filter_complex',
            `[0:v]scale=1280:720,zoompan=z='1.0+0.035*sin(in/18)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=96:s=1280x720:fps=24[bg];[bg][1:v]overlay=x='-1280+1280*(t/4)':y=710:shortest=1[v]`,
            '-map', '[v]', '-map', '2:a',
            '-t', '4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
            '-af', 'volume=0.03,afade=t=out:st=3.2:d=0.8', '-c:a', 'aac', '-shortest',
            outPath,
          ],
          { stdio: 'pipe', timeout: 30000 }
        );
      } else {
        execFileSync(
          'ffmpeg',
          [
            '-y', '-f', 'lavfi', '-i', 'color=c=#0b0f14:s=1280x720:r=24:d=4',
            '-vf', `drawbox=x=0:y=708:w='1280*(t/4)':h=12:color=${clip.accent}:t=fill`,
            '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
            outPath,
          ],
          { stdio: 'pipe', timeout: 30000 }
        );
      }
      const sz = fs.statSync(outPath).size;
      console.log(`MP4: ${clip.name} (${(sz / 1024).toFixed(1)} KB)`);
    } catch (err) {
      console.warn(`WARN: ffmpeg failed for ${clip.name}:`, err.message);
    }
  }
}

buildRelayRadio(1);
buildRelayRadio(2);
execFileSync(process.execPath, [path.join(__dirname, 'generate-audio.mjs')], { stdio: 'inherit' });
renderPngs();
buildVideos();
console.log('Done generating synthetic Cutdesk v2 fixtures.');
