import { levels } from '../../shared/timing';
import { clamp, cssVar, h, icon, safeUrl, timecode } from '../dom';
import { t } from '../i18n';
import type { Annotation } from '../types';
import { button, createFrame, press, segmented, timeMarkers, versionTag, type Take, type Viewer, type ViewerContext } from './common';
import { analyzeBuffer, computeDiffBuffer, computeEnvelope, computeTicks, drawEnvelope, formatFrame, probePeakDb, type WaveformAnalysis } from './waveform';

interface Clip extends WaveformAnalysis {
  buffer: AudioBuffer;
}

interface Lane {
  el: HTMLElement;
  canvas: HTMLCanvasElement;
  ruler: HTMLCanvasElement;
  markers: HTMLElement;
  title: HTMLElement;
  levels: HTMLElement;
  badges: HTMLElement;
  listen: HTMLButtonElement | null;
  crosshair: HTMLElement;
  probe: HTMLElement;
  take: Take | null;
  clip: Clip | null;
  cache?: { start: number; end: number; env: ReturnType<typeof computeEnvelope> };
}

const SAMPLE_RATE = 48000;
const FADE = 0.008;
const round = (n: number): number => Math.round(n * 1000) / 1000;
const db = (value: number): number => (value > 0.00001 ? 20 * Math.log10(value) : -100);
const dbText = (value: number): string => `${value <= -99 ? '-∞' : value.toFixed(1)} dBFS`;

async function decode(url: string, signal: AbortSignal): Promise<Clip> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  // An offline context decodes without needing a user gesture first.
  const buffer = await new OfflineAudioContext(2, 1, SAMPLE_RATE).decodeAudioData(await response.arrayBuffer());
  return { buffer, ...analyzeBuffer(buffer) };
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

  const lifetime = new AbortController();
  let fps = 24;
  let zoom = 1;
  let viewStart = 0;
  let showDiff = false;
  let lastPlaybackTime: number | null = null;
  let hover: { lane: Lane; fraction: number } | null = null;

  const createLane = (side: 'a' | 'b' | 'diff'): Lane => {
    const diff = side === 'diff';
    const canvas = h('canvas', { class: 'wave-canvas', role: 'img' });
    const ruler = h('canvas', { class: 'wave-ruler', 'aria-hidden': 'true', style: { margin: '0 12px', width: 'calc(100% - 24px)', flex: 'none' } });
    const markers = h('div', { class: 'wave-markers' });
    const title = h('span', { class: 'wave-title' });
    const levels = h('span', { class: 'wave-levels mono' });
    const badges = h('span', { class: 'wave-badges' });
    const crosshair = h('span', { class: 'wave-crosshair', hidden: true });
    const probe = h('span', { class: 'wave-probe mono', hidden: true });
    const listen = diff ? null : h('button', { type: 'button', class: 'wave-head' });
    const header = listen ?? h('div', { class: 'wave-head', title: t('audio.deltaHint') });
    header.append(h('kbd', null, diff ? 'Δ' : side.toUpperCase()), title, badges, levels);
    const body = h('div', { class: 'wave-body' }, canvas, markers, crosshair, probe);
    const el = h('section', { class: diff ? 'wave wave-diff' : 'wave', data: { side } }, header, !diff && ruler, body);
    const lane: Lane = { el, canvas, ruler, markers, title, levels, badges, listen, crosshair, probe, take: null, clip: null };
    listen?.addEventListener('click', () => lane.take && ctx.selectVersion(lane.take.version.version));
    bindWave(lane);
    return lane;
  };
  const laneA = createLane('a');
  const laneB = createLane('b');
  const delta = createLane('diff');
  // The difference is visual only. It never joins the pair of playback voices.
  const lanes = [laneA, laneB];
  const all = [...lanes, delta];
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
  function pinFrame(time = position(), take = ctx.take): void {
    if (!ready || take.version.locked) return;
    if (playing) pause();
    const decoded = lanes.find(l => l.take === take)?.clip?.duration ?? total();
    const length = Math.min(decoded, take.file.durationSec ?? decoded);
    if (!length) return;
    const frame = clamp(Math.floor(time * fps + 1e-7), 0, Math.max(0, Math.ceil(length * fps - 1e-6) - 1));
    region = null;
    seek(frame / fps);
    ctx.startNote({ kind: 'audio', frame, fps, timeSec: frame / fps, version: take.version.version, fileName: take.file.name });
  }
  const noteButton = button(
    t('audio.noteAt', { t: timecode(0) }),
    () => region ? ctx.startNote({ kind: 'audio', timeSec: round(region[0]), endSec: round(region[1]) }) : pinFrame(),
    { icon: 'pin', class: 'pin-frame', title: t('viewer.pinHint') },
  );
  const noteLabel = noteButton.querySelector('span')!;
  const meterPeak = h('i', { class: 'meter-peak' });
  const meterRms = h('i', { class: 'meter-rms' });
  const meterText = h('output', { class: 'mono meter-text' });
  const views = segmented<'dual' | 'diff'>(t('audio.view'), [['dual', t('audio.dual')], ['diff', t('audio.diff')]], 'dual', (value) => {
    showDiff = value === 'diff';
    views.set(value);
    sync();
  });
  const zooms = segmented(t('audio.zoom'), ['1', '2', '4', '8'].map(n => [n, n + '×']), '1', n => setZoom(Number(n)));
  zooms.el.classList.add('wave-zoom');
  const pan = h('input', { type: 'range', class: 'wave-scroll', min: 0, max: 1, step: 'any', hidden: true, 'aria-label': t('video.timeline'), style: { 'flex-basis': '96px' } });
  pan.addEventListener('input', () => {
    viewStart = pan.valueAsNumber;
    draw();
  });
  const frameGrid = h('select', { class: 'pill audio-fps', value: fps },
    [18, 24, 30, 60].map(n => h('option', { value: n }, `${n} fps`)));
  frameGrid.addEventListener('change', () => {
    fps = Number(frameGrid.value);
    sync();
  });
  const prevFrame = button('-1f', () => step(-1), { class: 'mono', title: t('audio.prevFrame') });
  const nextFrame = button('+1f', () => step(1), { class: 'mono', title: t('audio.nextFrame') });
  const prevEvent = button(t('audio.prevEvent'), () => jump(-1), { icon: 'chevron', iconOnly: true });
  const nextEvent = button(t('audio.nextEvent'), () => jump(1), { icon: 'chevron', iconOnly: true });
  prevEvent.style.transform = 'rotate(180deg)';
  frame.tools.append(
    playButton, prevFrame, nextFrame, clock, frameGrid,
    h('div', { class: 'wave-events' }, prevEvent, nextEvent),
    loopButton,
    clearButton,
    noteButton,
    h('div', { class: 'meter', role: 'img', 'aria-label': t('audio.level') }, h('div', { class: 'meter-bar' }, meterRms, meterPeak), meterText),
    views.el, zooms.el, pan,
  );

  const total = () => Math.max(laneA.clip?.duration ?? 0, laneB.clip?.duration ?? 0);
  const active = () => (laneA.take?.version.version === ctx.take.version.version ? laneA : laneB);
  const loopRange = (): [number, number] => region ?? [0, total()];

  const span = () => total() / zoom;
  const events = () => {
    const clip = active().clip;
    return clip ? [...clip.spikes.map(hit => hit.time), ...clip.deadSpans.map(gap => gap.start)].sort((a, b) => a - b) : [];
  };

  function jump(direction: number): void {
    const points = events();
    if (!points.length) return;
    if (playing) pause();
    if (direction < 0) points.reverse();
    seek(points.find(time => (time - offset) * direction > 1 / SAMPLE_RATE) ?? points[0]);
  }

  function step(direction: number): void {
    if (!ready) return;
    if (playing) pause();
    seek(offset + direction / fps);
  }

  function setZoom(next: number, anchor?: number): void {
    if (!total()) return;
    const at = anchor ?? clamp((position() - viewStart) / span(), 0, 1);
    const time = viewStart + at * span();
    zoom = clamp(next, 1, 8);
    viewStart = clamp(time - at * span(), 0, total() - span());
    zooms.set(String(zoom));
    draw();
  }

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
      offset = viewStart = 0;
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
    if (ready && (offset < viewStart || offset > viewStart + span())) viewStart = clamp(offset - span() / 2, 0, total() - span());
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

  function draw(): void {
    const now = position();
    clock.textContent = `${timecode(now)} · ${formatFrame(now, fps)}`;
    noteLabel.textContent = region ? t('audio.noteLoop') : t('viewer.pinFrame');
    measure();
    // Page only when playback crosses an edge. A manual pan can inspect another
    // part of the track without snapping straight back on the next animation frame.
    const wasVisible = lastPlaybackTime === null || (lastPlaybackTime >= viewStart && lastPlaybackTime < viewStart + span());
    if (playing && zoom > 1 && (wasVisible || now < (lastPlaybackTime ?? 0)) && (now < viewStart || now >= viewStart + span())) {
      viewStart = clamp(now - span() * 0.1, 0, total() - span());
    }
    lastPlaybackTime = playing ? now : null;
    pan.hidden = !ready || zoom === 1;
    pan.max = String(total() - span());
    pan.value = String(viewStart);
    pan.setAttribute('aria-valuetext', timecode(viewStart));
    for (const lane of all) if (lane.el.parentElement) drawLane(lane, now);
    if (hover) probeAt(hover.lane, hover.fraction);
  }

  function context(canvas: HTMLCanvasElement): CanvasRenderingContext2D | null {
    const { clientWidth: width, clientHeight: height } = canvas;
    const g = canvas.getContext('2d');
    if (!g || !width || !height) return null;
    const ratio = Math.min(devicePixelRatio || 1, 3);
    if (canvas.width !== Math.round(width * ratio)) canvas.width = Math.round(width * ratio);
    if (canvas.height !== Math.round(height * ratio)) canvas.height = Math.round(height * ratio);
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    return g;
  }

  function drawRuler(canvas: HTMLCanvasElement): void {
    const g = context(canvas);
    if (!g) return;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    g.clearRect(0, 0, width, height);
    g.fillStyle = cssVar('--muted');
    g.font = getComputedStyle(canvas).font;
    for (const { x, time, major } of computeTicks(viewStart, viewStart + span(), width, fps)) {
      const size = major ? 7 : 3;
      g.fillRect(Math.floor(x), height - size, 1, size);
      if (major && x + 116 < width) g.fillText(`${timecode(time)} · ${formatFrame(time, fps)}`, x + 4, 11);
    }
  }

  function drawLane(lane: Lane, now: number): void {
    const { canvas, clip } = lane;
    const g = context(canvas);
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!g) return;
    if (!clip || !span()) {
      g.clearRect(0, 0, width, height);
      drawRuler(lane.ruler);
      return;
    }
    const end = viewStart + span();
    if (!lane.cache || lane.cache.start !== viewStart || lane.cache.end !== end || lane.cache.env.mins.length !== width) {
      lane.cache = { start: viewStart, end, env: computeEnvelope(clip.buffer, total(), viewStart, end, width) };
      drawRuler(lane.ruler);
    }
    lane.markers.style.width = `${zoom * 100}%`;
    lane.markers.style.left = `${-viewStart / span() * 100}%`;
    const head = (now - viewStart) / span() * width;
    drawEnvelope(g, width, height, lane.cache.env, {
      color: cssVar(lane === laneA ? '--sky' : lane === delta ? '--amber' : '--accent-text'),
      headColor: cssVar('--stage-text'), deadColor: cssVar('--amber'), clipColor: cssVar('--rose'), spikeColor: cssVar('--amber'),
      diff: lane === delta, active: lane === active() || lane === delta,
      startSec: viewStart, endSec: end, duration: clip.duration, deadSpans: clip.deadSpans, spikes: clip.spikes,
      region, looping, playheadX: head, progressX: head,
    });
  }

  function probeAt(lane: Lane, fraction: number): void {
    if (!lane.clip || !span()) return;
    hover = { lane, fraction };
    const time = viewStart + fraction * span();
    for (const row of all) {
      row.crosshair.hidden = false;
      row.crosshair.style.left = `${fraction * 100}%`;
      row.probe.hidden = row !== lane;
    }
    lane.probe.textContent = `${timecode(time)} · ${formatFrame(time, fps)} · ${dbText(probePeakDb(lane.clip.buffer, time))}`;
    const width = lane.canvas.clientWidth;
    lane.probe.style.left = `${clamp(fraction * width + 8, 0, Math.max(0, width - lane.probe.offsetWidth))}px`;
  }

  function hideProbe(): void {
    hover = null;
    for (const lane of all) lane.crosshair.hidden = lane.probe.hidden = true;
  }

  function bindWave(lane: Lane): void {
    const { canvas } = lane;
    let anchor: number | null = null;
    let moved = false;
    const fraction = (event: MouseEvent) => {
      const box = canvas.getBoundingClientRect();
      return clamp((event.clientX - box.left) / box.width, 0, 1);
    };
    const timeAt = (event: PointerEvent) => viewStart + fraction(event) * span();
    canvas.addEventListener('pointerleave', hideProbe);
    canvas.addEventListener('wheel', (event) => {
      if (!ready) return;
      if (event.ctrlKey || event.altKey) {
        event.preventDefault();
        setZoom(zoom * (event.deltaY < 0 ? 2 : 0.5), fraction(event));
      } else if (zoom > 1 && (event.deltaX || event.shiftKey)) {
        event.preventDefault();
        const pixels = (event.deltaX || event.deltaY) * (event.deltaMode === 1 ? 16 : 1);
        viewStart = clamp(viewStart + pixels / canvas.clientWidth * span(), 0, total() - span());
        draw();
      }
    }, { passive: false });
    const nearEdge = (time: number) => {
      const reach = (9 / (canvas.clientWidth || 1)) * span();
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
      probeAt(lane, fraction(event));
      if (anchor === null) {
        canvas.style.cursor = nearEdge(time) >= 0 ? 'ew-resize' : 'text';
        return;
      }
      if (!ready) return;
      const distance = Math.abs(time - anchor);
      if (!moved && (distance / span()) * canvas.clientWidth < 5) return;
      moved = true;
      if (distance < 0.03) return;
      region = [Math.min(anchor, time), Math.max(anchor, time)];
      draw();
    });
    const finish = (event: PointerEvent) => {
      if (anchor === null) return;
      anchor = null;
      if (event.pointerType === 'touch' || event.type === 'pointercancel') hideProbe();
      if (!ready) return;
      if (moved && region) {
        looping = true;
        offset = region[0];
        if (playing) void play();
      } else if (event.type === 'pointerup') {
        if (event.shiftKey) pinFrame(timeAt(event), lane.take ?? ctx.take);
        else seek(timeAt(event));
      }
      sync();
    };
    canvas.addEventListener('pointerup', finish);
    canvas.addEventListener('pointercancel', finish);
  }

  function clipFor(take: Take): Promise<Clip> {
    const url = safeUrl(take.file.url);
    let clip = clips.get(url);
    if (!clip) {
      clip = decode(url, lifetime.signal);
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
    hideProbe();
    viewStart = 0;
    lastPlaybackTime = null;
    for (const lane of all) {
      lane.clip = null;
      lane.cache = undefined;
    }
    const urls = wanted.map((take) => take && safeUrl(take.file.url));
    for (const url of clips.keys()) if (!urls.includes(url)) clips.delete(url);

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
      viewStart = clamp(offset - span() / 2, 0, total() - span());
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
    views.el.hidden = !ctx.a;
    frameGrid.setAttribute('aria-label', t('audio.frameGrid', { fps }));
    const visible = lanes.filter((lane) => lane.take);
    if (showDiff && ctx.a) {
      if (!delta.clip && laneA.clip && laneB.clip) {
        const buffer = computeDiffBuffer(laneA.clip.buffer, laneB.clip.buffer);
        delta.clip = { buffer, ...analyzeBuffer(buffer) };
      }
      visible.push(delta);
    }
    if (list.childElementCount !== visible.length || visible.some((lane, i) => list.children[i] !== lane.el)) {
      hideProbe();
      list.replaceChildren(...visible.map(lane => lane.el));
    }
    list.classList.toggle('is-diff', visible.length === 3);
    for (const lane of visible) {
      const on = lane === active();
      const { clip, take, listen } = lane;
      if (take && listen) {
        const tag = versionTag(take.version.version);
        lane.title.textContent = `${tag} · ${take.file.name}`;
        lane.el.classList.toggle('is-active', on);
        press(listen, on);
        listen.disabled = !ready;
        listen.title = t('audio.listen', { v: tag });
        lane.canvas.setAttribute('aria-label', t('audio.waveform', { v: tag }));
      } else {
        lane.title.textContent = t('audio.deltaLabel');
        lane.canvas.setAttribute('aria-label', t('audio.deltaHint'));
      }
      lane.levels.textContent = clip ? `${t('audio.peak')} ${dbText(db(clip.peak))} · ${t('audio.rms')} ${dbText(db(clip.rms))}` : '';
      lane.badges.replaceChildren();
      if (take?.file.loudness) lane.badges.append(h('span', { class: 'level-chip mono' }, levels(take.file)));
      if (clip?.spikes.length) {
        const tone = clip.spikes.some(hit => hit.kind === 'clip') ? 'danger' : 'warn';
        const count = clip.spikes.length;
        lane.badges.append(h('span', { class: 'wave-badge', data: { tone } }, t(count === 1 ? 'audio.spikeOne' : 'audio.spikes', { n: count })));
      }
      if (clip?.deadSpans.length) lane.badges.append(h('span', { class: 'wave-badge', data: { tone: 'muted' } }, t('audio.dead', { n: clip.deadSpans.length })));
      lane.markers.replaceChildren(...(on ? timeMarkers(ctx, total(), focus) : []));
      drawRuler(lane.ruler);
    }
    prevEvent.disabled = nextEvent.disabled = !events().length;
    prevFrame.disabled = nextFrame.disabled = !ready;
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
    if (playing) pause();
    if (note.fps) {
      fps = note.fps;
      if (!Array.from(frameGrid.options).some(option => option.value === String(fps)))
        frameGrid.add(new Option(`${Number(fps.toFixed(3))} fps`, String(fps)));
      frameGrid.value = String(fps);
    }
    region = note.endSec !== undefined && note.endSec > note.timeSec ? [note.timeSec, note.endSec] : null;
    seek(note.timeSec);
    sync();
  }

  const observer = new ResizeObserver(draw);
  for (const lane of all) observer.observe(lane.canvas);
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
      const action = { p: () => pinFrame(), ' ': toggle, ArrowLeft: () => step(-1), ArrowRight: () => step(1), r: () => seek(0) }[event.key.length === 1 ? event.key.toLowerCase() : event.key];
      action?.();
      return Boolean(action);
    },
    dispose() {
      disposed = true;
      playing = false;
      cancelAnimationFrame(raf);
      observer.disconnect();
      lifetime.abort();
      clips.clear();
      silence();
      void audio?.close();
    },
  };
}
