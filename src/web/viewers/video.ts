import { beatLane } from './beat-lane';
import { preview } from './seam';
import './beat-tools.css';
import { levels } from '../../shared/timing';
import { clamp, cssVar, h, icon, safeUrl, timecode } from '../dom';
import { t } from '../i18n';
import type { Annotation } from '../types';
import { button, containRect, createDivider, createFrame, PinLayer, segmented, timeMarkers, versionTag, type Take, type Viewer, type ViewerContext } from './common';
import { analyzeBuffer, computeEnvelope, drawEnvelope, formatFrame, type WaveformAnalysis } from './waveform';

const SPEEDS = ['0.25', '0.5', '1', '2'] as const;
type Speed = (typeof SPEEDS)[number];
/** Pins show on frames this close to their timestamp. */
const PIN_WINDOW = 0.35;

interface Pane {
  el: HTMLElement;
  video: HTMLVideoElement;
  tag: HTMLElement;
  url: string;
}

function createPane(): Pane {
  const video = h('video', { playsinline: true, preload: 'auto', tabindex: -1 });
  const tag = h('span', { class: 'chip pane-tag' });
  return { el: h('div', { class: 'video-pane' }, video, tag), video, tag, url: '' };
}

export function createViewer(initial: ViewerContext): Viewer {
  let ctx = initial;
  let fps = 24;
  let disposed = false;
  let cancelTick: (() => void) | null = null;
  let mode: 'split' | 'wipe' = 'split';
  let dividerAt = 0.5;
  let rival: Take | null = null;
  let waveRequest: AbortController | null = null;
  let waveform: { buffer: AudioBuffer; analysis: WaveformAnalysis } | null = null;
  let waveCache: { buffer: AudioBuffer; length: number; width: number; env: ReturnType<typeof computeEnvelope> } | null = null;
  let pendingSeek: number | null = null;
  let speed: Speed = '1';
  const frame = createFrame('stage-video');
  const pins = new PinLayer();
  pins.el.classList.add('is-surface');

  // `main` carries the notes. `other` follows it, muted, during a comparison.
  const main = createPane();
  const other = createPane();
  other.video.muted = true;
  main.el.append(pins.el);
  const panes = h('div', { class: 'video-panes' }, main.el);
  frame.stage.append(panes);

  const duration = () => (Number.isFinite(main.video.duration) && main.video.duration) || ctx.take.file.durationSec || 0;
  const seam = preview(frame.stage,main.video,other.video,()=>fps);
  const beats = beatLane(duration,()=>fps,time=>{main.video.pause();seek(time);});
  const frameAt = (time: number, length = duration()) => {
    const index = Math.floor(Math.max(0, time) * fps + 1e-7);
    return length ? Math.min(index, Math.max(0, Math.ceil(length * fps - 1e-6) - 1)) : index;
  };
  const frameNow = () => frameAt(main.video.currentTime);
  const center = (time: number, length = duration()) => {
    const index = frameAt(time, length);
    const end = length ? Math.min(length, (index + 1) / fps) : (index + 1) / fps;
    return (index / fps + end) / 2;
  };
  /** Start time of the visible frame, so the readout and saved notes always name a real frame. */
  const timeNow = () => frameNow() / fps;
  function pinFrame(time = main.video.currentTime): void {
    if (ctx.locked || !duration()) return;
    if (seam.comparing) return ctx.toast('Close Seam A/B to pin the playhead.');
    main.video.pause();
    const frame = frameAt(time);
    seek(frame / fps);
    ctx.startNote({ kind: 'timecode', frame, fps, timeSec: frame / fps });
  }
  const pinButton = button(t('viewer.pinFrame'), () => pinFrame(), { icon: 'pin', title: t('viewer.pinHint'), class: 'pin-frame' });
  const meter = h('span', { class: 'level-chip mono' });

  const played = h('div', { class: 'scrub-played' });
  const head = h('div', { class: 'scrub-head' });
  const markers = h('div', { class: 'scrub-markers' });
  const wave = h('canvas', { class: 'video-wave', hidden: true, role: 'img', 'aria-label': t('video.audioTrack') });
  const probe = h('span', { class: 'scrub-probe mono', hidden: true });
  const track = h('div', { class: 'scrub', role: 'slider', tabindex: 0, 'aria-label': t('video.timeline'), 'aria-valuemin': 0 },
    h('div', { class: 'scrub-rail' }, played), wave, head, probe);
  const chip = h('span', { class: 'sync-chip mono', hidden: true });
  const compareModes = segmented<'split' | 'wipe'>(t('video.compareMode'), [['split', t('video.split')], ['wipe', t('video.wipe')]], mode, (next) => {
    mode = next;
    compareModes.set(mode);
    applyCompare();
    layout();
  });
  const divider = createDivider(t('model.divider'), () => panes.getBoundingClientRect(), at => {
    dividerAt = at;
    clipPanes();
  });
  panes.append(divider.el);
  const clock = h('output', { class: 'timecode' }, timecode(0));
  const playButton = button(t('viewer.play'), () => toggle(), { icon: 'play', iconOnly: true, class: 'btn-play' });
  const speeds = segmented<Speed>(
    t('video.speed'),
    SPEEDS.map((s) => [s, `${s}×`]),
    speed,
    (next) => {
      speed = next;
      speeds.set(next);
      main.video.playbackRate = other.video.playbackRate = Number(next);
    },
  );
  const muteButton = button(
    t('video.mute'),
    () => {
      main.video.muted = !main.video.muted;
      muteButton.replaceChildren(icon(main.video.muted ? 'mute' : 'sound'));
      muteButton.title = t(main.video.muted ? 'video.unmute' : 'video.mute');
      muteButton.setAttribute('aria-label', muteButton.title);
    },
    { icon: 'sound', iconOnly: true },
  );
  frame.tools.classList.add('tools-stacked');
  frame.tools.classList.add('video-tools');
  frame.tools.append(
    h('div',{class:'cut-tools'},beats.row,seam.format,seam.compare,seam.play),
    beats.tools,beats.strip,
    h('div', { class: 'timeline' }, track, markers),
    h(
      'div',
      { class: 'tools-row' },
      playButton,
      button('-1f', () => step(-1), { class: 'mono', title: `${t('video.prev')} (←)` }),
      button('+1f', () => step(1), { class: 'mono', title: `${t('video.next')} (→)` }),
      clock, pinButton, meter,
      h('span', { class: 'spacer' }),
      compareModes.el,
      chip,
      speeds.el,
      muteButton,
    ),
  );

  function clipPanes(): void {
    // Clip both surfaces, including the pin layer. The unselected side stays inert.
    const left = `inset(0 ${(1 - dividerAt) * 100}% 0 0)`;
    const right = `inset(0 0 0 ${dividerAt * 100}%)`;
    const wipe = rival && mode === 'wipe';
    main.el.style.clipPath = wipe ? (rival === ctx.a ? right : left) : '';
    other.el.style.clipPath = wipe ? (rival === ctx.a ? left : right) : '';
  }

  function applyCompare(): void {
    const wipe = !!rival && mode === 'wipe';
    compareModes.el.hidden = chip.hidden = !rival;
    panes.classList.toggle('is-split', !!rival && !wipe);
    panes.classList.toggle('is-wipe', wipe);
    divider.el.hidden = !wipe;
    main.tag.classList.toggle('is-right', wipe && rival === ctx.a);
    other.tag.classList.toggle('is-right', wipe && rival !== ctx.a);
    divider.set(dividerAt);
  }

  function positionFollower(time: number): void {
    if (!rival || !other.video.readyState) return;
    time = seam.followerTime(time);
    const length = other.video.duration;
    // A shorter take holds its last frame while the longer one continues.
    const target = length && time >= length ? center(length, length) : time;
    if (Math.abs(other.video.currentTime - target) > 1e-6) other.video.currentTime = target;
  }

  function seek(time: number): void {
    seam.reset();
    const target = center(time);
    pendingSeek = main.video.readyState ? null : time;
    main.video.currentTime = target;
    positionFollower(target);
    paint();
  }

  function step(by: number): void {
    main.video.pause();
    seek((frameNow() + by) / fps);
  }

  function toggle(): void {
    if (!main.video.paused) return main.video.pause();
    if (main.video.ended) seek(0);
    main.video.play().catch(() => {});
  }

  function layout(): void {
    const { clientWidth, clientHeight } = main.el;
    const { file } = ctx.take;
    const rect = containRect(clientWidth, clientHeight, main.video.videoWidth || file.width || 16, main.video.videoHeight || file.height || 9);
    Object.assign(pins.el.style, { left: `${rect.x}px`, top: `${rect.y}px`, width: `${rect.width}px`, height: `${rect.height}px` });
    drawWave();
    beats.draw();
    seam.layout();
    paint();
  }

  function drawWave(): void {
    if (!waveform || wave.hidden) return;
    const { clientWidth: width, clientHeight: height } = wave;
    const g = wave.getContext('2d');
    if (!g || !width || !height) return;
    const ratio = Math.min(devicePixelRatio || 1, 3);
    wave.width = Math.round(width * ratio);
    wave.height = Math.round(height * ratio);
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    const { buffer, analysis } = waveform;
    const length = duration() || buffer.duration;
    if (!waveCache || waveCache.buffer !== buffer || waveCache.length !== length || waveCache.width !== width) {
      waveCache = { buffer, length, width, env: computeEnvelope(buffer, length, 0, length, width) };
    }
    drawEnvelope(g, width, height, waveCache.env, {
      color: cssVar('--stage-text'), deadColor: cssVar('--amber'), clipColor: cssVar('--rose'), spikeColor: cssVar('--amber'),
      startSec: 0, endSec: length, duration: length, spikes: analysis.spikes, deadSpans: analysis.deadSpans,
    });
  }

  async function loadWave(url: string): Promise<void> {
    waveRequest?.abort();
    wave.hidden = true;
    played.style.opacity = '';
    waveform = null;
    waveCache = null;
    waveRequest = new AbortController();
    const { signal } = waveRequest;
    try {
      const response = await fetch(url, { signal });
      if (!response.ok) return;
      const bytes = await response.arrayBuffer();
      if (signal.aborted) return;
      const buffer = await new OfflineAudioContext(2, 1, 48000).decodeAudioData(bytes);
      if (signal.aborted || !buffer.numberOfChannels || !buffer.length) return;
      const analysis = analyzeBuffer(buffer);
      if (!analysis.peak) return;
      waveform = { buffer, analysis };
      wave.hidden = false;
      played.style.opacity = '0.32';
      drawWave();
    } catch {
      // Silent movies and unsupported audio codecs keep the standard timeline.
    }
  }

  function paint(): void {
    const now = main.video.currentTime;
    const total = duration();
    const at = total ? clamp(now / total, 0, 1) : 0;
    played.style.width = head.style.left = `${at * 100}%`;
    clock.textContent = timecode(timeNow());
    beats.paint(now);
    const index = frameNow();
    main.tag.textContent = `${versionTag(ctx.take.version.version)} · ${formatFrame(index / fps, fps)}`;
    if (rival) {
      const follower = frameAt(other.video.currentTime, other.video.duration);
      other.tag.textContent = `${versionTag(rival.version.version)} · ${formatFrame(follower / fps, fps)}`;
      const drift = Math.abs(frameAt(seam.followerTime(now),other.video.duration) - follower);
      chip.textContent = t('video.drift', { n: drift });
      chip.title = drift ? chip.textContent : t('video.synced');
      chip.classList.toggle('is-drift', drift > 0);
    }
    track.setAttribute('aria-valuemax', total.toFixed(2));
    track.setAttribute('aria-valuenow', now.toFixed(2));
    track.setAttribute('aria-valuetext', timecode(timeNow()));
    frame.setCorner(h('span', null, t('video.frame', { n: frameNow() })), h('span', { class: 'corner-extra' }, `${Number(fps.toFixed(3))} fps`));
    const { clientWidth, clientHeight } = pins.el;
    const place = (note: { x?: number; y?: number }) => (note.x === undefined || note.y === undefined ? null : { x: note.x * clientWidth, y: note.y * clientHeight });
    for (const { note } of ctx.notes) pins.place(note.id, Math.abs((note.timeSec ?? 0) - now) <= PIN_WINDOW ? place(note) : null);
    if (ctx.draft) pins.place('draft', place(ctx.draft));
  }

  function tick(): void {
    cancelTick = null;
    if (disposed || main.video.paused) return;
    seam.advance();
    paint();
    const now = main.video.currentTime;
    if (rival && !other.video.seeking && seam.followerTime(now) < other.video.duration && Math.abs(other.video.currentTime - seam.followerTime(now)) > 0.5 / fps) {
      positionFollower(now);
    }
    if (typeof main.video.requestVideoFrameCallback === 'function') {
      const id = main.video.requestVideoFrameCallback(tick);
      cancelTick = () => main.video.cancelVideoFrameCallback(id);
    } else {
      const id = requestAnimationFrame(tick);
      cancelTick = () => cancelAnimationFrame(id);
    }
  }

  function load(target: Pane, take: Take): void {
    const url = safeUrl(take.file.url);
    if (target.url === url) return;
    const time = main.video.currentTime;
    const resume = !main.video.paused && !main.video.ended;
    target.url = url;
    if (target === main) {
      seam.reset();
      pendingSeek = null;
      probe.hidden = true;
      frame.message('busy', t('viewer.loading', { file: take.file.name }));
      void loadWave(url);
    }
    target.video.onloadedmetadata = () => {
      if (disposed) return;
      target.video.playbackRate = Number(speed);
      if (target === main) {
        seek(pendingSeek ?? time);
        if (resume) main.video.play().catch(() => {});
      } else if (rival) follow();
      paint();
    };
    target.video.src = url;
  }

  /** Puts the follower on the moment and state of `main`. */
  function follow(): void {
    if (!rival || !other.video.readyState) return;
    const { currentTime, paused, ended } = main.video;
    other.video.playbackRate = Number(speed);
    positionFollower(currentTime);
    if (!paused && !ended && seam.followerTime(currentTime) < other.video.duration) other.video.play().catch(() => {});
    else other.video.pause();
  }

  function sync(): void {
    fps = ctx.take.file.fps || 24;
    pinButton.disabled = ctx.locked || !duration();
    meter.textContent = levels(ctx.take.file);
    meter.hidden = !meter.textContent;
    frame.setTitle(ctx);
    rival = ctx.compare && ctx.a ? (ctx.take.version.version === ctx.a.version.version ? ctx.b : ctx.a) : null;
    // A reopened comparison with the same file never fires `loadedmetadata` again.
    const reopened = rival !== null && !other.el.isConnected && other.url === safeUrl(rival.file.url);
    // Once metadata is available, both panes follow the selected take's timeline.
    if (rival) load(other, rival);
    load(main, ctx.take);
    // The older version stays on the left, whichever one is being annotated.
    const order = rival ? (rival === ctx.a ? [other.el, main.el] : [main.el, other.el]) : [main.el];
    if (!rival) other.video.pause();
    // Moving a playing <video> in the DOM pauses it, so only the grid order changes.
    if (rival && !other.el.isConnected) panes.append(other.el);
    if (!rival) other.el.remove();
    if (reopened) follow();
    order.forEach((el, i) => (el.style.order = String(i)));
    applyCompare();
    pins.el.classList.toggle('is-locked', ctx.locked);
    pins.sync(ctx);
    markers.replaceChildren(...timeMarkers(ctx, duration(), focus));
    layout();
  }

  function focus(note: Annotation): void {
    main.video.pause();
    if (note.frame !== undefined && note.fps) seek(note.frame / note.fps);
    else if (note.timeSec !== undefined) seek(note.timeSec + 0.0005);
  }

  const showPlaying = (on: boolean) => {
    playButton.replaceChildren(icon(on ? 'pause' : 'play'));
    playButton.setAttribute('aria-label', t(on ? 'viewer.pause' : 'viewer.play'));
  };
  main.video.addEventListener('play', () => {
    if (disposed) return;
    showPlaying(true);
    follow();
    cancelTick?.();
    tick();
  });
  main.video.addEventListener('pause', () => {
    if (disposed || !main.video.paused) return;
    cancelTick?.();
    cancelTick = null;
    showPlaying(false);
    other.video.pause();
    positionFollower(main.video.currentTime);
    paint();
  });
  main.video.addEventListener('seeked', () => {
    if (disposed) return;
    if (!main.video.paused) follow();
    paint();
  });
  other.video.addEventListener('seeked', () => {
    if (!disposed && rival) paint();
  });
  main.video.addEventListener('loadeddata', () => {
    if (disposed) return;
    frame.message();
    sync();
  });
  main.video.addEventListener('error', () => {
    if (main.url) frame.message('error', t('viewer.failed', { file: ctx.take.file.name }), ctx.take.file);
  });
  pins.el.addEventListener('click', (event) => {
    if (ctx.locked || seam.comparing) return;
    main.video.pause();
    const box = pins.el.getBoundingClientRect();
    ctx.startNote({
      kind: 'timecode',
      x: clamp((event.clientX - box.left) / box.width, 0, 1),
      y: clamp((event.clientY - box.top) / box.height, 0, 1),
      timeSec: timeNow(), frame: frameNow(), fps,
    });
  });
  function scrub(event: PointerEvent, seeking: boolean): void {
    const box = track.getBoundingClientRect();
    const x = clamp(event.clientX - box.left, 0, box.width);
    const raw = x / box.width * duration();
    const time = event.altKey ? raw : beats.target(raw);
    const start = frameAt(time) / fps;
    probe.textContent = `${timecode(start)} · ${formatFrame(start, fps)}`;
    probe.hidden = false;
    const half = Math.min(box.width, probe.offsetWidth) / 2;
    probe.style.left = `${clamp(x, half, box.width - half)}px`;
    if (seeking) seek(time);
  }
  track.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    track.setPointerCapture(event.pointerId);
    main.video.pause();
    scrub(event, true);
  });
  track.addEventListener('pointermove', (event) => scrub(event, track.hasPointerCapture(event.pointerId)));
  track.addEventListener('pointerleave', () => { probe.hidden = true; });
  track.addEventListener('pointercancel', () => { probe.hidden = true; });
  track.addEventListener('pointerup', (event) => {
    if (event.pointerType === 'touch') probe.hidden = true;
    if (event.shiftKey && track.hasPointerCapture(event.pointerId)) {
      scrub(event,true);
      probe.hidden = true;
      pinFrame();
    }
  });
  const observer = new ResizeObserver(layout);
  observer.observe(main.el);
  observer.observe(track);
  sync();

  return {
    el: frame.el,
    inspector: beats.inspector,
    update(next) {
      ctx = next;
      sync();
    },
    focus,
    key(event) {
      if(beats.key(event.key)) return true;
      const action = { p: () => pinFrame(), ' ': toggle, ArrowLeft: () => step(-1), ArrowRight: () => step(1), r: () => seek(0) }[event.key.length === 1 ? event.key.toLowerCase() : event.key];
      action?.();
      return Boolean(action);
    },
    dispose() {
      disposed = true;
      cancelTick?.();
      waveRequest?.abort();
      waveform = null;
      waveCache = null;
      seam.reset();
      beats.dispose();
      observer.disconnect();
      for (const pane of [main, other]) {
        pane.url = '';
        pane.video.onloadedmetadata = null;
        pane.video.pause();
        pane.video.removeAttribute('src');
        pane.video.load();
      }
    },
  };
}
