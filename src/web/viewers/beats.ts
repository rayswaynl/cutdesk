// Envelope time is a 30 Hz grid, independent of the delivery's frame rate.
export const HZ = 30;
const stems = ['kick','snare','bass'] as const;
export type Stem = typeof stems[number];
export type Snap = Stem | 'all' | 'bars' | 'off';
export type Lane = {stem: Stem; values: number[]; peaks: number[]; scale: number};
export type Energy = {power: Float64Array; name: string};
export type MixKey = 'music' | 'ambience';
export type Sheet = {
  title: string; bpm: number; lanes: Lane[]; bars: number[];
  mix: Partial<Record<MixKey,Energy>>;
};

export function object(x: unknown): Record<string,unknown> {
  return x && typeof x === 'object' && !Array.isArray(x) ? x as Record<string,unknown> : {};
}
function series(value: unknown): number[] {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 216000 ||
      value.some(x=>typeof x !== 'number' || !Number.isFinite(x) || x < 0))
    throw Error('Expected non-negative envelope values at 30 fps.');
  return value;
}

function distinct(frames: number[]) {
  return Array.from(new Set(frames.map(Math.round))).sort((a,b)=>a-b);
}

function detect(values: number[]) {
  // For curves without authored onsets, mark the steepest attacks rather than sustained peaks.
  const rises = values.map((v,i)=>v-(values[i-1] ?? 0));
  const threshold = rises.reduce((a,b)=>Math.max(a,b),0) * .22;
  const peaks: number[] = [];
  for (let i=0;i<rises.length;i++) {
    if (rises[i] > threshold && rises[i] > (rises[i-1] ?? 0) && rises[i] >= (rises[i+1] ?? 0) &&
        i-(peaks.at(-1) ?? -3) >= 3) peaks.push(i);
  }
  return peaks;
}

export function parseSheet(raw: unknown, title: string): Sheet {
  const x = object(raw);
  if (Number(x.fps ?? HZ) !== HZ) throw Error('Only 30 fps envelopes are supported.');
  const source = object(x.lanes ?? x.envelopes ?? x.stems ?? x);
  const bpm = Number(x.bpm_exact ?? x.bpm ?? 0);
  const beats = Number(x.beats_per_bar ?? 4);
  const rate = Number(x.sample_rate);
  const lanes: Lane[] = [];
  const mix: Sheet['mix'] = {};
  for (const key of ['music','ambience'] as const) {
    const aliases = key === 'music' ? ['music','music_bus'] : ['ambience','ambient','ambiance'];
    for (const id of aliases) {
      const rms = series(object(source[id]).rms ?? source[id+'_rms'] ?? x[id+'_rms']);
      if (rms.length) {
        mix[key] = {power: Float64Array.from(rms,v=>v*v), name: id+' RMS'};
        break;
      }
    }
  }
  for (const stem of stems) {
    const key = Object.keys(source).find(k=>k===stem) ??
      Object.keys(source).find(k=>k.toLowerCase().split(/[_ -]/).includes(stem));
    if (!key) continue;
    const entry = object(source[key]);
    const values = series(entry.env ?? entry.rms ?? entry.values ?? source[key]);
    if (!values.length) continue;
    const samples = object(x.onset_samples)[stem];
    const authored = object(x.onsets)[stem] ?? object(x.onsets)[key] ?? entry.onsets;
    let peaks: number[];
    if (samples != null && Number.isFinite(rate) && rate > 0) peaks = series(samples).map(n=>n*HZ/rate);
    else if (authored != null) peaks = series(authored);
    else peaks = detect(values);
    lanes.push({stem,values,peaks:distinct(peaks).filter(i=>i<values.length),
      scale:values.reduce((a,b)=>Math.max(a,b),1e-8)});
  }
  if (!lanes.length && !mix.music && !mix.ambience) throw Error('No kick, snare, bass or mix RMS lanes found.');
  const count = Math.max(0,...lanes.map(l=>l.values.length));
  let bars = series(x.bar_frames);
  if (!bars.length && Number.isInteger(beats) && beats > 0 && beats <= 32) {
    bars = series(x.beat_frames).filter((_,i)=>i%beats===0);
    if (!bars.length && bpm >= 1 && bpm <= 600) {
      const size = HZ * 60 * beats / bpm;
      bars = Array.from({length:Math.ceil(count/size)},(_,i)=>i*size);
    }
  }
  return {title,bpm:Number.isFinite(bpm) ? bpm : 0,lanes,bars:distinct(bars).filter(i=>i<count),mix};
}

export function markers(sheet: Sheet, mode: Snap, duration: number) {
  const ticks = mode === 'all' || mode === 'bars' ? [...sheet.bars] : [];
  for (const lane of sheet.lanes) if (mode === 'all' || mode === lane.stem) ticks.push(...lane.peaks);
  return distinct(ticks).map(n=>n/HZ).filter(t=>t < duration);
}

export async function readJson(file: File): Promise<unknown> {
  if (!file.name.toLowerCase().endsWith('.json') || file.size > 24*1024*1024) throw Error('Choose an envelope JSON under 24 MB.');
  return JSON.parse((await file.text()).replace(/^\uFEFF/,''));
}

// No playback, conversion or upload. Average sample power across channels without phase cancellation.
export async function measureReference(file: File): Promise<Energy> {
  if (file.size > 128*1024*1024) throw Error('Choose a reference under 128 MB.');
  const buffer = await new OfflineAudioContext(2,1,48000).decodeAudioData(await file.arrayBuffer());
  const power = new Float64Array(Math.ceil(buffer.duration*HZ));
  for (let ch=0;ch<buffer.numberOfChannels;ch++) {
    const data = buffer.getChannelData(ch);
    for (let i=0;i<power.length;i++) {
      const start = Math.round(i*buffer.sampleRate/HZ);
      const end = Math.min(data.length,Math.round((i+1)*buffer.sampleRate/HZ));
      let sum = 0;
      for (let j=start;j<end;j++) sum+=data[j]*data[j];
      power[i]+=sum/Math.max(1,end-start)/buffer.numberOfChannels;
    }
  }
  return {power,name:file.name};
}

export function balance(music: Energy, ambience: Energy, time: number) {
  const frame = Math.floor(time*HZ+1e-7);
  if (frame>=music.power.length || frame>=ambience.power.length) return null;
  let m=0, a=0;
  // Same trailing window on both tracks. Never fill missing audio with silence.
  for (let i=Math.max(0,frame-11);i<=frame;i++) {
    m+=music.power[i];
    a+=ambience.power[i];
  }
  if (m <= 1e-15) return null;
  const db = 10*Math.log10(a/m);
  const state = db > -18+1e-8 ? 'loud' : db <= -22+1e-8 ? 'clean' : 'near';
  return {db,state};
}
