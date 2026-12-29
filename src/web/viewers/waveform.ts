export interface WaveformAnalysis {
  duration: number;
  peak: number;
  rms: number;
  deadSpans: Array<{ start: number; end: number }>;
  spikes: Array<{ time: number; peak: number; kind: 'clip' | 'transient' }>;
}

const channels = (buffer: AudioBuffer) => Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));

export function analyzeBuffer(buffer: AudioBuffer): WaveformAnalysis {
  const { duration, sampleRate, length } = buffer;
  const data = channels(buffer);
  // One pass over samples. Prefix energy on a 5 ms grid supports overlapping
  // 25 ms silence windows and a local 50 ms reference for impulsive peaks.
  const count = Math.ceil(duration * 200);
  const boundary = (i: number) => Math.min(length, Math.round(i * sampleRate / 200));
  const energy = new Float64Array(count + 1);
  const peaks = new Float32Array(count);
  const indices = new Uint32Array(count);
  let peak = 0;
  for (let i = 0; i < count; i++) {
    const start = boundary(i);
    const end = boundary(i + 1);
    let sum = 0;
    for (const channel of data) {
      for (let j = start; j < end; j++) {
        const sample = channel[j];
        sum += sample * sample;
        if (Math.abs(sample) > peaks[i]) {
          peaks[i] = Math.abs(sample);
          indices[i] = j;
        }
      }
    }
    energy[i + 1] = energy[i] + sum;
    peak = Math.max(peak, peaks[i]);
  }
  const rms = (a: number, b: number) => Math.sqrt((energy[b] - energy[a]) / Math.max(1, (boundary(b) - boundary(a)) * data.length));
  const deadSpans: WaveformAnalysis['deadSpans'] = [];
  const spikes: WaveformAnalysis['spikes'] = [];
  let lastHit = -Infinity;
  for (let i = 0; i < count; i++) {
    const start = boundary(i) / sampleRate;
    const endIndex = Math.min(count, i + 5);
    if (rms(i, endIndex) < 0.00398) {
      const end = boundary(endIndex) / sampleRate;
      const prev = deadSpans.at(-1);
      if (prev && start - prev.end < 0.02 - 1e-9) prev.end = end;
      else deadSpans.push({ start, end });
    }
    const value = peaks[i];
    if (value <= 0.25) continue;
    const clip = value >= Math.fround(0.95);
    if (!clip && value <= 4 * rms(Math.max(0, i - 5), Math.min(count, i + 5))) continue;
    const time = indices[i] / sampleRate;
    const hit: WaveformAnalysis['spikes'][number] = { time, peak: value, kind: clip ? 'clip' : 'transient' };
    if (time - lastHit >= 0.08 - 1e-9) spikes.push(hit);
    else if (value > spikes.at(-1)!.peak) spikes[spikes.length - 1] = hit;
    lastHit = time;
  }
  return {
    duration, peak, rms: rms(0, count),
    deadSpans: deadSpans.filter(({ start, end }) => end - start >= 0.08 - 1e-9),
    spikes: spikes.sort((a, b) => b.peak - a.peak).slice(0, 64).sort((a, b) => a.time - b.time),
  };
}

interface Envelope {
  mins: Float32Array;
  maxs: Float32Array;
  rms: Float32Array;
}

export function computeEnvelope(buffer: AudioBuffer, totalDuration: number, startSec: number, endSec: number, columns: number): Envelope {
  const count = Math.max(0, Math.floor(columns));
  const mins = new Float32Array(count);
  const maxs = new Float32Array(count);
  const rms = new Float32Array(count);
  const data = channels(buffer);
  const limit = Math.min(buffer.length, Math.ceil(totalDuration * buffer.sampleRate));
  const edge = (i: number) => Math.floor((startSec + (endSec - startSec) * i / count) * buffer.sampleRate + 1e-8);
  for (let i = 0; i < count && endSec > startSec; i++) {
    const left = edge(i);
    const right = Math.max(left + 1, edge(i + 1));
    if (left >= limit || right <= 0) continue;
    const start = Math.max(0, left);
    const end = Math.min(limit, right);
    // Include padded silence only where the column actually crosses a boundary.
    let low = start !== left || end !== right ? 0 : Infinity;
    let high = -low;
    let sum = 0;
    for (const channel of data) {
      for (let j = start; j < end; j++) {
        const sample = channel[j];
        low = Math.min(low, sample);
        high = Math.max(high, sample);
        sum += sample * sample;
      }
    }
    mins[i] = low;
    maxs[i] = high;
    rms[i] = Math.sqrt(sum / ((right - left) * data.length));
  }
  return { mins, maxs, rms };
}

/** Keep stereo detail when layouts match. Fold mismatched layouts to mono before subtraction. */
export function computeDiffBuffer(a: AudioBuffer, b: AudioBuffer): AudioBuffer {
  const sampleRate = Math.max(a.sampleRate, b.sampleRate);
  const length = Math.max(...[a, b].map((src) => Math.ceil(src.length * sampleRate / src.sampleRate)));
  const numberOfChannels = a.numberOfChannels === 2 && b.numberOfChannels === 2 ? 2 : 1;
  const out = new AudioBuffer({ numberOfChannels, length, sampleRate });
  const sourceData = (src: AudioBuffer) => {
    const data = channels(src);
    if (numberOfChannels === data.length) return data;
    const mono = new Float32Array(src.length);
    for (let i = 0; i < mono.length; i++) {
      let sum = 0;
      for (const channel of data) sum += channel[i];
      mono[i] = sum / data.length;
    }
    return [mono];
  };
  const left = sourceData(a);
  const right = sourceData(b);
  const sample = (data: Float32Array, at: number) => {
    const index = Math.floor(at);
    if (index >= data.length) return 0;
    const value = data[index];
    return index === at ? value : value + ((data[index + 1] ?? 0) - value) * (at - index);
  };
  const scaleA = a.sampleRate / sampleRate;
  const scaleB = b.sampleRate / sampleRate;
  for (let c = 0; c < numberOfChannels; c++) {
    const dest = out.getChannelData(c);
    for (let j = 0; j < length; j++) dest[j] = sample(left[c], j * scaleA) - sample(right[c], j * scaleB);
  }
  return out;
}

export function probePeakDb(buffer: AudioBuffer, timeSec: number, windowSec = 0.025): number {
  const radius = Math.max(0, windowSec) / 2;
  const start = Math.max(0, Math.floor((timeSec - radius) * buffer.sampleRate));
  const end = Math.min(buffer.length, Math.max(start + 1, Math.ceil((timeSec + radius) * buffer.sampleRate)));
  let peak = 0;
  for (const data of channels(buffer)) {
    for (let j = start; j < end; j++) peak = Math.max(peak, Math.abs(data[j]));
  }
  return 20 * Math.log10(peak);
}

interface DrawOptions {
  color: string;
  rmsColor?: string;
  deadColor?: string;
  spikeColor?: string;
  clipColor?: string;
  active?: boolean;
  progressX?: number;
  startSec: number;
  endSec: number;
  duration: number;
  deadSpans?: WaveformAnalysis['deadSpans'];
  spikes?: WaveformAnalysis['spikes'];
  diff?: boolean;
  region?: [number, number] | null;
  looping?: boolean;
  playheadX?: number;
  headColor?: string;
}

export function drawEnvelope(g: CanvasRenderingContext2D, width: number, height: number, env: Envelope, options: DrawOptions): void {
  const { color, startSec, endSec, region, playheadX } = options;
  g.clearRect(0, 0, width, height);
  if (!width || !height || endSec <= startSec) return;
  const x = (time: number) => (time - startSec) * width / (endSec - startSec);
  const mid = Math.floor(height / 2);
  // More compression on the residual makes low hum visible. Measurements stay linear.
  const gain = options.diff ? 16 : 3;
  const scale = Math.max(1, mid - 3) / Math.asinh(gain * (options.diff ? 2 : 1));
  const y = (v: number) => mid - Math.asinh(v * gain) * scale;
  g.save();
  g.fillStyle = color;
  g.globalAlpha = 0.25;
  g.fillRect(0, mid, width, 1);
  if (region) {
    g.globalAlpha = options.looping ? 0.2 : 0.11;
    g.fillRect(x(region[0]), 0, x(region[1]) - x(region[0]), height);
  }
  g.fillStyle = g.strokeStyle = options.deadColor ?? '#df9928';
  g.setLineDash([4, 3]);
  for (const span of options.deadSpans ?? []) {
    if (span.end <= startSec || span.start >= endSec) continue;
    const left = x(span.start);
    const right = x(span.end);
    g.globalAlpha = 0.1;
    g.fillRect(left, 0, right - left, height);
    g.globalAlpha = 0.85;
    g.beginPath();
    g.moveTo(left, mid + 0.5);
    g.lineTo(right, mid + 0.5);
    g.stroke();
  }
  const w = width / env.mins.length;
  for (const inner of [false, true]) {
    g.fillStyle = inner ? options.rmsColor ?? color : color;
    const opacity = (inner ? 0.98 : 0.62) * (options.active === false ? 0.75 : 1);
    for (let i = 0; i < env.mins.length; i++) {
      if (!env.rms[i]) continue;
      const high = inner ? Math.min(env.maxs[i], env.rms[i]) : env.maxs[i];
      const low = inner ? Math.max(env.mins[i], -env.rms[i]) : env.mins[i];
      if (high < low) continue;
      const top = y(high);
      g.globalAlpha = opacity * (i * w > (options.progressX ?? width) ? 0.78 : 1);
      g.fillRect(i * w, top, w, Math.max(1, y(low) - top));
    }
  }
  for (const spike of options.spikes ?? []) {
    if (spike.time < startSec || spike.time > endSec) continue;
    const left = Math.floor(x(spike.time));
    g.fillStyle = spike.kind === 'clip' ? options.clipColor ?? '#e34b70' : options.spikeColor ?? '#df9928';
    g.globalAlpha = 0.82;
    g.fillRect(left, 0, 1, height);
    g.globalAlpha = 1;
    g.beginPath();
    g.moveTo(left - 4, 0);
    g.lineTo(left + 5, 0);
    g.lineTo(left + 0.5, 6);
    g.fill();
  }
  g.globalAlpha = 1;
  g.fillStyle = color;
  if (region) for (const edge of region) g.fillRect(x(edge) - 1, 0, 2, height);
  if (playheadX !== undefined && playheadX >= 0 && playheadX <= width) {
    g.fillStyle = options.headColor ?? color;
    g.fillRect(Math.min(playheadX, width - 1.5), 0, 1.5, height);
  }
  g.restore();
}

export function formatFrame(timeSec: number, fps: number): string {
  return `F${String(Math.floor(Math.max(0, timeSec) * fps + 1e-7)).padStart(3, '0')}`;
}

/** Grid aligned to whole frames, with room for a timecode and frame number on major ticks. */
export function computeTicks(startSec: number, endSec: number, width: number, fps: number) {
  const ticks: Array<{ x: number; time: number; major: boolean }> = [];
  if (width <= 0 || endSec <= startSec || fps <= 0) return ticks;
  const px = width / ((endSec - startSec) * fps);
  const frames = Math.ceil(128 / px);
  const major = [1, 2, 3, 4, 6, 8, 12, 15, 20, 24, 30, 60].find(n => n >= frames) ?? Math.ceil(frames / fps) * fps;
  const step = [1, 2, 3, 4, 5, 6, 10, 12].find(n => !(major % n) && n * px >= 7) ?? major;
  for (let n = Math.ceil(startSec * fps / step) * step; n <= endSec * fps; n += step) {
    ticks.push({ x: (n - startSec * fps) * px, time: n / fps, major: n % major === 0 });
  }
  return ticks;
}
