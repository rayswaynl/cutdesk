import { clamp, h, icon, safeUrl, timecode } from '../dom';
import { t } from '../i18n';
import type { Annotation } from '../types';
import { button, containRect, createFrame, PinLayer, segmented, timeMarkers, versionTag, type Take, type Viewer, type ViewerContext } from './common';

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
  let raf = 0;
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
  const frameNow = () => Math.floor(main.video.currentTime * fps + 0.01);
  /** Start time of the visible frame, so the readout and saved notes always name a real frame. */
  const timeNow = () => Math.round((frameNow() / fps) * 1000) / 1000;

  const played = h('div', { class: 'scrub-played' });
  const head = h('div', { class: 'scrub-head' });
  const markers = h('div', { class: 'scrub-markers' });
  const track = h('div', { class: 'scrub', role: 'slider', tabindex: 0, 'aria-label': t('video.timeline'), 'aria-valuemin': 0 }, h('div', { class: 'scrub-rail' }, played), head);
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
  frame.tools.append(
    h('div', { class: 'timeline' }, track, markers),
    h(
      'div',
      { class: 'tools-row' },
      playButton,
      button('-1f', () => step(-1), { class: 'mono', title: `${t('video.prev')} (←)` }),
      button('+1f', () => step(1), { class: 'mono', title: `${t('video.next')} (→)` }),
      clock,
      h('span', { class: 'spacer' }),
      speeds.el,
      muteButton,
    ),
  );

  function seek(time: number): void {
    const target = clamp(time, 0, Math.max(0, duration() - 0.001));
    main.video.currentTime = target;
    if (ctx.compare && other.url) other.video.currentTime = Math.min(target, other.video.duration || target);
    paint();
  }

  function step(by: number): void {
    main.video.pause();
    // Aim at the middle of a frame: a seek to its exact start can land on the previous one.
    seek((frameNow() + by + 0.5) / fps);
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
    paint();
  }

  function paint(): void {
    const now = main.video.currentTime;
    const total = duration();
    const at = total ? clamp(now / total, 0, 1) : 0;
    played.style.width = head.style.left = `${at * 100}%`;
    clock.textContent = timecode(timeNow());
    track.setAttribute('aria-valuemax', total.toFixed(2));
    track.setAttribute('aria-valuenow', now.toFixed(2));
    track.setAttribute('aria-valuetext', timecode(timeNow()));
    frame.setCorner(h('span', null, t('video.frame', { n: frameNow() })), h('span', { class: 'corner-extra' }, `${fps} fps`));
    const { clientWidth, clientHeight } = pins.el;
    const place = (note: { x?: number; y?: number }) => (note.x === undefined || note.y === undefined ? null : { x: note.x * clientWidth, y: note.y * clientHeight });
    for (const { note } of ctx.notes) pins.place(note.id, Math.abs((note.timeSec ?? 0) - now) <= PIN_WINDOW ? place(note) : null);
    if (ctx.draft) pins.place('draft', place(ctx.draft));
  }

  function tick(): void {
    paint();
    if (ctx.compare && other.url && Math.abs(other.video.currentTime - main.video.currentTime) > 0.12) other.video.currentTime = main.video.currentTime;
    raf = main.video.paused ? 0 : requestAnimationFrame(tick);
  }

  function load(target: Pane, take: Take): void {
    target.tag.textContent = versionTag(take.version.version);
    const url = safeUrl(take.file.url);
    if (target.url === url) return;
    const time = main.video.currentTime;
    const resume = !main.video.paused && !main.video.ended;
    target.url = url;
    if (target === main) frame.message('busy', t('viewer.loading', { file: take.file.name }));
    target.video.src = url;
    target.video.addEventListener(
      'loadedmetadata',
      () => {
        target.video.playbackRate = Number(speed);
        target.video.currentTime = Math.min(time || 0.5 / fps, Math.max(0, target.video.duration - 0.05));
        if (resume && target.el.isConnected) target.video.play().catch(() => {});
      },
      { once: true },
    );
  }

  /** Puts the follower on the moment and state of `main`. */
  function follow(): void {
    const { currentTime, paused, ended } = main.video;
    other.video.playbackRate = Number(speed);
    other.video.currentTime = Math.min(currentTime, Math.max(0, (other.video.duration || Infinity) - 0.05));
    if (!paused && !ended) other.video.play().catch(() => {});
  }

  function sync(): void {
    fps = ctx.take.file.fps || 24;
    frame.setTitle(ctx);
    const rival = ctx.compare && ctx.a ? (ctx.take.version.version === ctx.a.version.version ? ctx.b : ctx.a) : null;
    // A reopened comparison with the same file never fires `loadedmetadata` again.
    const reopened = rival !== null && !other.el.isConnected && other.url === safeUrl(rival.file.url);
    // The follower loads first, so it copies the current time before `main` switches source.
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
    panes.classList.toggle('is-split', Boolean(rival));
    pins.el.classList.toggle('is-locked', ctx.locked);
    pins.sync(ctx);
    markers.replaceChildren(...timeMarkers(ctx, duration(), focus));
    layout();
  }

  function focus(note: Annotation): void {
    main.video.pause();
    // Slightly past the start, because a seek to a frame boundary can show the frame before it.
    if (note.timeSec !== undefined) seek(note.timeSec + 0.002);
  }

  const showPlaying = (on: boolean) => {
    playButton.replaceChildren(icon(on ? 'pause' : 'play'));
    playButton.setAttribute('aria-label', t(on ? 'viewer.pause' : 'viewer.play'));
  };
  main.video.addEventListener('play', () => {
    showPlaying(true);
    if (ctx.compare && other.url) {
      other.video.currentTime = main.video.currentTime;
      other.video.play().catch(() => {});
    }
    cancelAnimationFrame(raf);
    tick();
  });
  main.video.addEventListener('pause', () => {
    showPlaying(false);
    other.video.pause();
    if (ctx.compare && other.url) other.video.currentTime = main.video.currentTime;
    paint();
  });
  main.video.addEventListener('seeked', paint);
  main.video.addEventListener('loadeddata', () => {
    frame.message();
    sync();
  });
  main.video.addEventListener('error', () => {
    if (main.url) frame.message('error', t('viewer.failed', { file: ctx.take.file.name }), ctx.take.file);
  });
  pins.el.addEventListener('click', (event) => {
    if (ctx.locked) return;
    main.video.pause();
    const box = pins.el.getBoundingClientRect();
    ctx.startNote({
      kind: 'timecode',
      x: clamp((event.clientX - box.left) / box.width, 0, 1),
      y: clamp((event.clientY - box.top) / box.height, 0, 1),
      timeSec: timeNow(),
    });
  });
  const scrubTo = (event: PointerEvent) => {
    const box = track.getBoundingClientRect();
    seek(clamp((event.clientX - box.left) / box.width, 0, 1) * duration());
  };
  track.addEventListener('pointerdown', (event) => {
    track.setPointerCapture(event.pointerId);
    main.video.pause();
    scrubTo(event);
  });
  track.addEventListener('pointermove', (event) => {
    if (track.hasPointerCapture(event.pointerId)) scrubTo(event);
  });
  const observer = new ResizeObserver(layout);
  observer.observe(main.el);
  sync();

  return {
    el: frame.el,
    update(next) {
      ctx = next;
      sync();
    },
    focus,
    key(event) {
      const action = { ' ': toggle, ArrowLeft: () => step(-1), ArrowRight: () => step(1), r: () => seek(0) }[event.key];
      action?.();
      return Boolean(action);
    },
    dispose() {
      cancelAnimationFrame(raf);
      observer.disconnect();
      for (const pane of [main, other]) {
        pane.url = '';
        pane.video.pause();
        pane.video.removeAttribute('src');
        pane.video.load();
      }
    },
  };
}
