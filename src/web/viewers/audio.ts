import { clamp, cssVar, h, icon, safeUrl, timecode } from '../dom';
import { t } from '../i18n';
import type { Annotation } from '../types';
import { button, createFrame, press, timeMarkers, versionTag, type Take, type Viewer, type ViewerContext } from './common';

interface Clip {
  buffer: AudioBuffer;
  duration: number;
  peak: number;
  rms: number;
}

interface Lane {
  el: HTMLElement;
  canvas: HTMLCanvasElement;
  markers: HTMLElement;
  title: HTMLElement;
  levels: HTMLElement;
  listen: HTMLButtonElement;
  take: Take | null;
  clip: Clip | null;
  bars: Float32Array;
}

const SAMPLE_RATE = 48000;
const FADE = 0.008;
const round = (n: number): number => Math.round(n * 1000) / 1000;
const db = (value: number): number => (value > 0.00001 ? 20 * Math.log10(value) : -100);
const dbText = (value: number): string => `${value <= -99 ? '-∞' : value.toFixed(1)} dBFS`;

async function decode(url: string): Promise<Clip> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  // An offline context decodes without needing a user gesture first.
  const buffer = await new OfflineAudioContext(2, 1, SAMPLE_RATE).decodeAudioData(await response.arrayBuffer());
  let peak = 0;
  let sum = 0;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    for (const sample of buffer.getChannelData(c)) {
      peak = Math.max(peak, Math.abs(sample));
      sum += sample * sample;
    }
  }
  return { buffer, duration: buffer.duration, peak, rms: Math.sqrt(sum / (buffer.length * buffer.numberOfChannels)) };
}

/** Both takes run as equally long buffers, so A and B stay sample-aligned through loops. */
function padded(clip: Clip, length: number): AudioBuffer {
  if (clip.buffer.length === length) return clip.buffer;
  const out = new AudioBuffer({ length, numberOfChannels: clip.buffer.numberOfChannels, sampleRate: clip.buffer.sampleRate });
  for (let c = 0; c < out.numberOfChannels; c++) out.copyToChannel(clip.buffer.getChannelData(c), c);
  return out;
}

export function createViewer(initial: ViewerContext): Viewer {
  let ctx = initial;
  let disposed = false;
  let request = '';
  /** False from the moment another file is chosen until every shown take is decoded. */
  let ready = false;
  let audio: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let voices: Array<{ source: AudioBufferSourceNode; gain: GainNode; lane: Lane }> = [];
  let playing = false;
  let looping = false;
  let region: [number, number] | null = null;
  let offset = 0;
  let startedAt = 0;
  let raf = 0;
  let heldPeak = -100;
  const samples = new Float32Array(2048);
  const clips = new Map<string, Promise<Clip>>();
  const frame = createFrame('stage-audio');

  const createLane = (side: 'a' | 'b'): Lane => {
    const canvas = h('canvas', { class: 'wave-canvas', role: 'img' });
    const markers = h('div', { class: 'wave-markers' });
    const title = h('span', { class: 'wave-title' });
    const levels = h('span', { class: 'wave-levels mono' });
    const listen = h('button', { type: 'button', class: 'wave-head' }, h('kbd', null, side.toUpperCase()), title, levels);
    const el = h('section', { class: 'wave', data: { side } }, listen, h('div', { class: 'wave-body' }, canvas, markers));
    const lane: Lane = { el, canvas, markers, title, levels, listen, take: null, clip: null, bars: new Float32Array() };
    listen.addEventListener('click', () => lane.take && ctx.selectVersion(lane.take.version.version));
    bindWave(lane);
    return lane;
  };
  const laneA = createLane('a');
  const laneB = createLane('b');
  const lanes = [laneA, laneB];
  const list = h('div', { class: 'waves' });
  frame.stage.append(list);

  const clock = h('output', { class: 'timecode' }, timecode(0));
  const playButton = button(t('viewer.play'), () => toggle(), { icon: 'play', iconOnly: true, class: 'btn-play' });
  const loopButton = button(
    t('audio.loop'),
    () => {
      const at = position();
      looping = !looping;
      if (playing) {
        offset = at;
        void play();
      }
      sync();
    },
    { icon: 'loop', pressed: false },
  );
  const clearButton = button(
    t('audio.clearLoop'),
    () => {
      offset = position();
      region = null;
      if (playing) void play();
      sync();
    },
    { icon: 'close', iconOnly: true },
  );
  const noteButton = button(
    t('audio.noteAt', { t: timecode(0) }),
    () => ctx.startNote(region ? { kind: 'audio', timeSec: round(region[0]), endSec: round(region[1]) } : { kind: 'audio', timeSec: round(position()) }),
    { icon: 'note' },
  );
  const noteLabel = noteButton.querySelector('span')!;
  const meterPeak = h('i', { class: 'meter-peak' });
  const meterRms = h('i', { class: 'meter-rms' });
  const meterText = h('output', { class: 'mono meter-text' });
  frame.tools.append(
    playButton,
    clock,
    loopButton,
    clearButton,
    noteButton,
    h('div', { class: 'meter', role: 'img', 'aria-label': t('audio.level') }, h('div', { class: 'meter-bar' }, meterRms, meterPeak), meterText),
  );

  const total = () => Math.max(laneA.clip?.duration ?? 0, laneB.clip?.duration ?? 0);
  const active = () => (laneA.take?.version.version === ctx.take.version.version ? laneA : laneB);
  const loopRange = (): [number, number] => region ?? [0, total()];

  function position(): number {
    if (!playing || !audio) return offset;
    const now = offset + Math.max(0, audio.currentTime - startedAt);
    if (!looping) return Math.min(now, total());
    const [start, end] = loopRange();
    return now < end ? now : start + ((now - start) % (end - start));
  }

  function silence(): void {
    if (!audio) return;
    const now = audio.currentTime;
    for (const { source, gain } of voices) {
      source.onended = null;
      gain.gain.cancelScheduledValues(now);
      gain.gain.setTargetAtTime(0, now, FADE / 3);
      source.stop(now + FADE * 2);
    }
    voices = [];
  }

  async function play(): Promise<void> {
    if (!ready || !total() || disposed) return;
    const wanted = request;
    if (!audio || !analyser) {
      audio = new AudioContext({ sampleRate: SAMPLE_RATE });
      analyser = audio.createAnalyser();
      analyser.fftSize = samples.length;
      analyser.connect(audio.destination);
    }
    if (audio.state === 'suspended') await audio.resume();
    // Another file may have been opened while the browser started the audio device.
    if (disposed || !ready || request !== wanted) return;
    silence();
    const [start, end] = loopRange();
    if (looping && (offset < start || offset >= end)) offset = start;
    else if (offset >= total() - 0.01) offset = 0;
    const length = Math.max(...lanes.map((lane) => lane.clip?.buffer.length ?? 0));
    startedAt = audio.currentTime + 0.01;
    for (const lane of lanes) {
      if (!lane.clip) continue;
      const gain = new GainNode(audio, { gain: 0 });
      const source = new AudioBufferSourceNode(audio, { buffer: padded(lane.clip, length), loop: looping, loopStart: start, loopEnd: end });
      source.connect(gain).connect(analyser);
      gain.gain.setValueAtTime(0, startedAt);
      gain.gain.linearRampToValueAtTime(lane === active() ? 1 : 0, startedAt + FADE);
      source.start(startedAt, offset);
      voices.push({ source, gain, lane });
    }
    voices[0]!.source.onended = () => {
      playing = false;
      offset = 0;
      voices = [];
      sync();
    };
    playing = true;
    sync();
    cancelAnimationFrame(raf);
    tick();
  }

  function pause(): void {
    offset = position();
    playing = false;
    silence();
    sync();
  }

  function toggle(): void {
    if (playing) pause();
    else void play();
  }

  function seek(time: number): void {
    // While decoding there is no length yet. The load clamps the position afterwards.
    offset = ready ? clamp(time, 0, total()) : Math.max(0, time);
    if (playing) void play();
    draw();
  }

  /** The other take is already running at the same position, so a switch is only a gain change. */
  function crossfade(): void {
    if (!audio) return;
    const now = audio.currentTime;
    for (const { gain, lane } of voices) {
      const level = gain.gain.value;
      gain.gain.cancelScheduledValues(now);
      gain.gain.setValueAtTime(level, now);
      gain.gain.linearRampToValueAtTime(lane === active() ? 1 : 0, now + FADE);
    }
  }

  function measure(): void {
    let peak = 0;
    let sum = 0;
    if (playing && analyser) {
      analyser.getFloatTimeDomainData(samples);
      for (const s of samples) {
        peak = Math.max(peak, Math.abs(s));
        sum += s * s;
      }
    }
    heldPeak = playing ? Math.max(db(peak), heldPeak - 0.6) : -100;
    const scale = (value: number) => `${clamp((value + 60) / 60, 0, 1) * 100}%`;
    meterPeak.style.left = scale(heldPeak);
    meterRms.style.clipPath = `inset(0 calc(100% - ${scale(db(Math.sqrt(sum / samples.length)))}) 0 0)`;
    meterText.textContent = dbText(heldPeak);
  }

  function tick(): void {
    draw();
    raf = playing ? requestAnimationFrame(tick) : 0;
  }

  function computeBars(lane: Lane): void {
    const count = Math.max(1, Math.floor(lane.canvas.clientWidth / 4));
    lane.bars = new Float32Array(count);
    if (!lane.clip) return;
    const { buffer } = lane.clip;
    const perBar = (total() * buffer.sampleRate) / count;
    for (let c = 0; c < buffer.numberOfChannels; c++) {
      const data = buffer.getChannelData(c);
      for (let i = 0; i < count; i++) {
        const end = Math.min(data.length, Math.floor((i + 1) * perBar));
        for (let s = Math.floor(i * perBar); s < end; s++) lane.bars[i] = Math.max(lane.bars[i]!, Math.abs(data[s]!));
      }
    }
  }

  function draw(): void {
    const now = position();
    clock.textContent = timecode(now);
    noteLabel.textContent = region ? t('audio.noteLoop') : t('audio.noteAt', { t: timecode(now) });
    measure();
    for (const lane of lanes) if (lane.take) drawLane(lane, now);
  }

  function drawLane(lane: Lane, now: number): void {
    const { canvas, bars } = lane;
    const g = canvas.getContext('2d');
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!g || !width) return;
    const ratio = Math.min(devicePixelRatio || 1, 3);
    const pixels = [Math.round(width * ratio), Math.round(height * ratio)] as const;
    if (canvas.width !== pixels[0] || canvas.height !== pixels[1]) [canvas.width, canvas.height] = pixels;
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, width, height);
    const color = cssVar(lane === laneA ? '--sky' : '--accent-text');
    const length = total();
    const x = (time: number) => (length ? (time / length) * width : 0);
    if (region) {
      g.fillStyle = color;
      g.globalAlpha = looping ? 0.2 : 0.11;
      g.fillRect(x(region[0]), 0, x(region[1]) - x(region[0]), height);
      g.globalAlpha = 0.9;
      for (const edge of region) g.fillRect(x(edge) - 1, 0, 2, height);
    }
    const head = x(now);
    g.fillStyle = color;
    bars.forEach((value, i) => {
      const size = Math.max(1.5, value * (height - 12));
      g.globalAlpha = (lane === active() ? 1 : 0.55) * (i * 4 <= head ? 1 : 0.72);
      g.beginPath();
      g.roundRect(i * 4, (height - size) / 2, 2.8, size, 1.2);
      g.fill();
    });
    g.globalAlpha = 1;
    g.fillStyle = cssVar('--stage-text');
    g.fillRect(clamp(head, 0, width - 1.5), 0, 1.5, height);
  }

  function bindWave(lane: Lane): void {
    const { canvas } = lane;
    let anchor: number | null = null;
    let moved = false;
    const timeAt = (event: PointerEvent) => {
      const box = canvas.getBoundingClientRect();
      return clamp((event.clientX - box.left) / box.width, 0, 1) * total();
    };
    const nearEdge = (time: number) => {
      const reach = (9 / (canvas.clientWidth || 1)) * total();
      return region ? region.findIndex((edge) => Math.abs(edge - time) < reach) : -1;
    };
    canvas.addEventListener('pointerdown', (event) => {
      if (!total() || event.button !== 0) return;
      canvas.setPointerCapture(event.pointerId);
      const time = timeAt(event);
      const edge = nearEdge(time);
      // Grabbing an edge resizes: the opposite edge becomes the anchor.
      moved = edge >= 0;
      anchor = edge >= 0 ? region![1 - edge]! : time;
    });
    canvas.addEventListener('pointermove', (event) => {
      const time = timeAt(event);
      if (anchor === null) {
        canvas.style.cursor = nearEdge(time) >= 0 ? 'ew-resize' : 'text';
        return;
      }
      if (!ready) return;
      const distance = Math.abs(time - anchor);
      if (!moved && (distance / total()) * canvas.clientWidth < 5) return;
      moved = true;
      if (distance < 0.03) return;
      region = [Math.min(anchor, time), Math.max(anchor, time)];
      draw();
    });
    const finish = (event: PointerEvent) => {
      if (anchor === null) return;
      anchor = null;
      if (!ready) return;
      if (moved && region) {
        looping = true;
        offset = region[0];
        if (playing) void play();
      } else if (event.type === 'pointerup') seek(timeAt(event));
      sync();
    };
    canvas.addEventListener('pointerup', finish);
    canvas.addEventListener('pointercancel', finish);
  }

  function clipFor(take: Take): Promise<Clip> {
    const url = safeUrl(take.file.url);
    let clip = clips.get(url);
    if (!clip) {
      clip = decode(url);
      clip.catch(() => clips.delete(url));
      clips.set(url, clip);
    }
    return clip;
  }

  async function load(): Promise<void> {
    const wanted = [ctx.a, ctx.b];
    const key = wanted.map((take) => take?.file.url ?? '').join('|');
    if (key === request) return;
    request = key;
    offset = position();
    playing = ready = looping = false;
    region = null;
    silence();
    // Nothing of the previous files may stay playable or on screen.
    for (const lane of lanes) lane.clip = null;
    const urls = wanted.map((take) => take && safeUrl(take.file.url));
    for (const url of clips.keys()) if (!urls.includes(url)) clips.delete(url);
    lanes.forEach(computeBars);
    let failed = ctx.take.file;
    frame.message('busy', t('viewer.loading', { file: ctx.take.file.name }));
    try {
      const loaded = await Promise.all(
        wanted.map(
          (take) =>
            take &&
            clipFor(take).catch((error: unknown) => {
              failed = take.file;
              throw error;
            }),
        ),
      );
      if (disposed || request !== key) return;
      lanes.forEach((lane, i) => (lane.clip = loaded[i] ?? null));
      ready = true;
      offset = Math.min(offset, total());
      frame.message();
      lanes.forEach(computeBars);
      sync();
    } catch {
      if (disposed || request !== key) return;
      request = '';
      frame.message('error', t('viewer.failed', { file: failed.name }), failed);
      sync();
    }
  }

  function sync(): void {
    frame.setTitle({ ...ctx, compare: ctx.a !== null });
    frame.setCorner(`${SAMPLE_RATE / 1000} kHz`);
    laneA.take = ctx.a;
    laneB.take = ctx.b;
    const visible = lanes.filter((lane) => lane.take);
    if (list.childElementCount !== visible.length) list.replaceChildren(...visible.map((lane) => lane.el));
    for (const lane of visible) {
      const tag = versionTag(lane.take!.version.version);
      const on = lane === active();
      lane.title.textContent = `${tag} · ${lane.take!.file.name}`;
      lane.levels.textContent = lane.clip ? `${t('audio.peak')} ${dbText(db(lane.clip.peak))} · ${t('audio.rms')} ${dbText(db(lane.clip.rms))}` : '';
      lane.el.classList.toggle('is-active', on);
      press(lane.listen, on);
      lane.listen.disabled = !ready;
      lane.listen.title = t('audio.listen', { v: tag });
      lane.canvas.setAttribute('aria-label', t('audio.waveform', { v: tag }));
      lane.markers.replaceChildren(...(on ? timeMarkers(ctx, total(), focus) : []));
    }
    playButton.replaceChildren(icon(playing ? 'pause' : 'play'));
    playButton.setAttribute('aria-label', t(playing ? 'viewer.pause' : 'viewer.play'));
    playButton.disabled = loopButton.disabled = !ready;
    press(loopButton, looping);
    clearButton.hidden = !region;
    noteButton.disabled = ctx.locked || !ready;
    draw();
  }

  function focus(note: Annotation): void {
    if (note.timeSec === undefined) return;
    region = note.endSec !== undefined && note.endSec > note.timeSec ? [note.timeSec, note.endSec] : null;
    seek(note.timeSec);
    sync();
  }

  const observer = new ResizeObserver(() => {
    lanes.forEach(computeBars);
    draw();
  });
  observer.observe(list);
  void load();
  sync();

  return {
    el: frame.el,
    update(next) {
      const switched = next.take.version.version !== ctx.take.version.version;
      ctx = next;
      // Stops the previous files first, so nothing below can reach them.
      void load();
      sync();
      if (switched) crossfade();
    },
    focus,
    key(event) {
      const action = { ' ': toggle, ArrowLeft: () => seek(position() - 0.1), ArrowRight: () => seek(position() + 0.1), r: () => seek(0) }[event.key];
      action?.();
      return Boolean(action);
    },
    dispose() {
      disposed = true;
      playing = false;
      cancelAnimationFrame(raf);
      observer.disconnect();
      silence();
      void audio?.close();
    },
  };
}
