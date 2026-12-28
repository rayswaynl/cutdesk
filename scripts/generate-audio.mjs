#!/usr/bin/env node
/**
 * Synthesises the before/after audio pair of the demo (4.0 s, stereo, 44.1 kHz, 16-bit PCM):
 * - relay_chime_v1.wav: rough take. Mains hum, hiss, dull top end, clipped attack, image leaning left.
 * - relay_chime_v2.wav: mastered take. Detent click, FM chord with shimmer, ping-pong tail, silent floor.
 *
 * Both takes play the same notes at the same moments, so an A/B switch only changes the quality.
 * The noise is seeded: every run writes identical files.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const RATE = 44100;
const LENGTH = RATE * 4;
const TAU = Math.PI * 2;

/** Lock chime D5, F#5, A5, D6: a quick upward roll right after the detent click. */
const NOTES = [
  { hz: 587.33, at: 0.1, gain: 0.34, pan: -0.32 },
  { hz: 739.99, at: 0.165, gain: 0.28, pan: 0.3 },
  { hz: 880.0, at: 0.23, gain: 0.27, pan: -0.16 },
  { hz: 1174.66, at: 0.295, gain: 0.3, pan: 0.18 },
];

const fromDb = (db) => 10 ** (db / 20);
const toDb = (value) => (value > 0 ? 20 * Math.log10(value) : -Infinity);
const mix = (length, at) => Float64Array.from({ length }, (_, i) => at(i / RATE, i));

/** Seeded white noise in -1..1 (mulberry32). */
function noise(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return (((x ^ (x >>> 14)) >>> 0) / 2147483648) - 1;
  };
}

/** Second-order filter with Butterworth response unless `q` says otherwise. */
function biquad(signal, type, hz, q = Math.SQRT1_2) {
  const w = (TAU * hz) / RATE;
  const cos = Math.cos(w);
  const alpha = Math.sin(w) / (2 * q);
  const edge = type === 'low' ? 1 - cos : 1 + cos;
  const [b0, b1, b2] = type === 'band' ? [alpha, 0, -alpha] : [edge / 2, type === 'low' ? edge : -edge, edge / 2];
  const a0 = 1 + alpha;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  return signal.map((x) => {
    const y = (b0 * x + b1 * x1 + b2 * x2 + 2 * cos * y1 - (1 - alpha) * y2) / a0;
    [x2, x1, y2, y1] = [x1, x, y1, y];
    return y;
  });
}

const strike = (t, attack, decay) => (t < 0 ? 0 : (1 - Math.exp(-t / attack)) * Math.exp(-t / decay));

function roughTake() {
  const hiss = noise(6);
  const chord = mix(LENGTH, (time) => {
    let sum = 0;
    for (const { hz, at, gain } of NOTES) {
      const t = time - at;
      if (t < 0) continue;
      // Slow tape wow keeps the pitch slightly unsteady.
      const phase = TAU * hz * t + 1.1 * Math.sin(TAU * 0.9 * t);
      sum += gain * strike(t, 0.004, 0.62) * (Math.sin(phase) + 0.5 * Math.sin(2 * phase) + 0.25 * Math.sin(3 * phase));
    }
    const thud = 0.5 * strike(time - 0.01, 0.001, 0.014) * Math.sin(TAU * 210 * time);
    return sum + thud;
  });
  // Overdriven first, then dulled, as if a clipped line went through a tired speaker.
  const driven = chord.map((x) => Math.tanh(x * 3.4) * 0.78);
  const dull = biquad(biquad(driven, 'low', 1500), 'low', 1900);
  const clipped = dull.map((x) => Math.max(-0.6, Math.min(0.6, x * 1.1)));
  const hum = mix(LENGTH, (t) => 0.034 * Math.sin(TAU * 60 * t) + 0.016 * Math.sin(TAU * 120 * t + 0.6) + 0.009 * Math.sin(TAU * 180 * t + 1.9));
  const side = () => biquad(biquad(mix(LENGTH, hiss), 'high', 500), 'low', 5200).map((x) => x * 0.05);
  const [left, right] = [side(), side()];
  return [clipped.map((x, i) => x + hum[i] + left[i]), clipped.map((x, i) => x * 0.66 + hum[i] * 0.72 + right[i] * 0.72)];
}

function masteredTake() {
  const grit = noise(17);
  const burst = (time) => strike(time, 0.0002, 0.0024) + 0.6 * strike(time - 0.034, 0.0002, 0.0032);
  const texture = biquad(mix(LENGTH, (t) => (t < 0.06 ? grit() * burst(t) : 0)), 'band', 4300, 1.1);
  const click = mix(LENGTH, (t, i) => {
    if (t >= 0.06) return 0;
    const body = strike(t, 0.0003, 0.006) + 0.7 * strike(t - 0.034, 0.0003, 0.007);
    const release = Math.min(1, (0.06 - t) / 0.008);
    return release * (1.5 * texture[i] + body * (0.2 * Math.sin(TAU * 2650 * t) + 0.16 * Math.sin(TAU * 410 * t)));
  });

  const dry = [new Float64Array(LENGTH), new Float64Array(LENGTH)];
  for (const { hz, at, gain, pan } of NOTES) {
    const levels = [Math.cos(((pan + 1) * Math.PI) / 4), Math.sin(((pan + 1) * Math.PI) / 4)];
    for (let i = Math.ceil(at * RATE); i < LENGTH; i++) {
      const t = i / RATE - at;
      const index = 0.25 + 2.1 * Math.exp(-t / 0.11);
      const tone = Math.sin(TAU * hz * t + index * Math.sin(TAU * hz * 2 * t)) * strike(t, 0.0018, 0.62);
      const bell = 0.16 * Math.sin(TAU * hz * 3.01 * t) * strike(t, 0.001, 0.16);
      for (const c of [0, 1]) {
        // The shimmer drifts in opposite directions per side, which gives the chord its air.
        const drift = 1 + (c ? -1 : 1) * 0.0011;
        const air = 0.075 * Math.sin(TAU * hz * 4 * drift * t) * strike(t, 0.05, 0.34) * (1 + 0.35 * Math.sin(TAU * 5.3 * t + c * Math.PI));
        dry[c][i] += gain * levels[c] * (tone + bell + air);
      }
    }
  }

  // First echo answers on the left, the second on the right. Each repeat loses some weight below 320 Hz.
  const echo = biquad(dry[0].map((x, i) => (x + dry[1][i]) * 0.5), 'high', 320);
  const taps = [[0.38, 0.36, 0.1], [0.76, 0.07, 0.25]];
  const wet = [0, 1].map((c) =>
    mix(LENGTH, (time, i) => {
      let sum = dry[c][i] + click[i];
      for (const [delay, ...sides] of taps) sum += sides[c] * (echo[i - Math.round(delay * RATE)] ?? 0);
      // The tail closes to true digital silence before the file ends.
      const close = Math.min(1, Math.max(0, (3.45 - time) / 0.75));
      return sum * close * close * (3 - 2 * close);
    }),
  );
  const [l, r] = wet.map((x) => rms(x));
  return [wet[0].map((x) => x * Math.sqrt(r / l)), wet[1].map((x) => x * Math.sqrt(l / r))];
}

function rms(signal, from = 0, to = signal.length) {
  let sum = 0;
  for (let i = from; i < to; i++) sum += signal[i] ** 2;
  return Math.sqrt(sum / (to - from));
}
const peak = (channels) => channels.reduce((top, channel) => channel.reduce((max, x) => Math.max(max, Math.abs(x)), top), 0);

function write(name, channels, peakDb) {
  const scale = fromDb(peakDb) / peak(channels);
  const data = Buffer.alloc(LENGTH * 4);
  for (let i = 0; i < LENGTH; i++) channels.forEach((channel, c) => data.writeInt16LE(Math.round(channel[i] * scale * 32767), i * 4 + c * 2));
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(2, 22);
  head.writeUInt32LE(RATE, 24);
  head.writeUInt32LE(RATE * 4, 28);
  head.writeUInt16LE(4, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(data.length, 40);
  fs.writeFileSync(path.join(OUT_DIR, name), Buffer.concat([head, data]));
  report(name, data);
}

/** Levels are read back from the written samples, not from the synthesis. */
function report(name, data) {
  const channels = [0, 1].map((c) => Float64Array.from({ length: LENGTH }, (_, i) => data.readInt16LE(i * 4 + c * 2) / 32768));
  const [l, r] = channels.map((x) => rms(x));
  const floor = Math.max(...channels.map((x) => rms(x, LENGTH - RATE / 4)));
  const top = Math.hypot(...channels.map((x) => rms(biquad(biquad(x, 'high', 2200), 'high', 2200))));
  const text = (value) => (Number.isFinite(value) ? value.toFixed(1) : '-inf');
  console.log(
    `${name}: peak ${text(toDb(peak(channels)))} dBFS, RMS ${text(toDb(Math.hypot(l, r) / Math.SQRT2))} dBFS (L ${text(toDb(l))} / R ${text(toDb(r))}), ` +
      `floor in last 250 ms ${text(toDb(floor))} dBFS, energy above 2.2 kHz ${text(toDb(top / Math.hypot(l, r)))} dB`,
  );
}

write('relay_chime_v1.wav', roughTake(), -6);
write('relay_chime_v2.wav', masteredTake(), -1.5);
