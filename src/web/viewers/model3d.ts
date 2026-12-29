import { h, icon, safeUrl, svg } from '../dom';
import { formatNumber, t } from '../i18n';
import type { Annotation } from '../types';
import { button, createDivider, createFrame, fileLink, PinLayer, press, segmented, versionTag, type Take, type Viewer, type ViewerContext } from './common';
import type { CompareMode, Hit, ModelInfo, ModelScene, Point, Side, Surface } from './model3d-scene';

function hasWebgl(): boolean {
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    return Boolean(gl);
  } catch {
    return false;
  }
}

/** Metres in, the most readable metric unit out. */
function lengths(values: number[]): string {
  const largest = Math.max(...values);
  const [factor, unit, digits] = largest >= 1 ? [1, 'm', 2] : largest >= 0.1 ? [100, 'cm', 1] : [1000, 'mm', 1];
  return `${values.map((v) => formatNumber(v * factor, digits)).join(' × ')} ${unit}`;
}

export function createViewer(initial: ViewerContext): Viewer {
  let ctx = initial;
  const frame = createFrame('stage-model');

  if (!hasWebgl()) {
    frame.stage.append(h('div', { class: 'fallback' }, icon('model'), h('h2', null, t('model.noWebgl')), h('p', null, t('model.noWebglBody')), fileLink(ctx.take.file)));
    frame.tools.hidden = true;
    frame.setTitle(ctx);
    return { el: frame.el, update: (next) => frame.setTitle(next), dispose: () => {} };
  }

  let scene: ModelScene | null = null;
  let disposed = false;
  let shown = '';
  let mode: 'orbit' | 'pin' | 'measure' = 'orbit';
  let surface: Surface = 'material';
  let wire = false;
  let info: ModelInfo | null = null;
  let measured: Hit[] = [];
  let compareMode: CompareMode = 'wipe';
  let draws = 0;
  /** The takes on screen. They trail `ctx` while another pair loads. */
  let onScreen: { main: Take; left: Take | null } | null = null;

  const pins = new PinLayer();
  const line = svg('line', { class: 'measure-line' });
  const ends = [svg('circle', { r: 5, class: 'measure-end' }), svg('circle', { r: 5, class: 'measure-end' })];
  const ruler = svg('svg', { class: 'measure', 'aria-hidden': 'true' }, line, ...ends);
  const rulerLabel = h('output', { class: 'measure-label', hidden: true });
  const axisLines = ['var(--rose)', 'var(--accent)', 'var(--sky)'].map((stroke) => svg('line', { x1: 0, y1: 0, stroke, 'stroke-width': 2, 'stroke-linecap': 'round' }));
  const gizmo = svg('svg', { class: 'gizmo', viewBox: '-34 -34 68 68', 'aria-hidden': 'true' }, ...axisLines, svg('circle', { r: 3, fill: 'var(--stage-text)' }));
  const hint = h('div', { class: 'stage-hint', role: 'status', hidden: true });
  const divider = createDivider(t('model.divider'), () => frame.stage.getBoundingClientRect(), (at) => scene?.setWipe(at));
  divider.set(0.5);
  const splitTags = ['a', 'b'].map((side) => h('span', { class: `chip split-tag split-tag-${side}` }));
  const splitParts = [h('div', { class: 'split-line', 'aria-hidden': 'true' }), ...splitTags];
  frame.stage.append(ruler, pins.el, rulerLabel, gizmo, hint);

  const setMode = (next: typeof mode) => {
    mode = mode === next ? 'orbit' : next;
    if (mode !== 'measure') measured = [];
    sync();
  };
  const pinButton = button(t('viewer.pin'), () => setMode('pin'), { icon: 'pin', pressed: false, title: `${t('viewer.pin')} (P)` });
  const measureButton = button(t('model.measure'), () => setMode('measure'), { icon: 'measure', pressed: false });
  const surfaces = segmented<Surface>(
    t('model.mode'),
    [
      ['material', t('model.material')],
      ['clay', t('model.clay')],
      ['normals', t('model.normals')],
      ['uv', t('model.uv')],
    ],
    surface,
    (next) => {
      surface = next;
      surfaces.set(next);
      scene?.setSurface(next);
      corner();
    },
  );
  const layouts = segmented<CompareMode>(
    t('model.compareMode'),
    [
      ['wipe', t('model.wipe')],
      ['split', t('model.split')],
    ],
    compareMode,
    (next) => {
      compareMode = next;
      layouts.set(next);
      scene?.setCompareMode(next);
      sync();
      // The models moved on screen, so the pins may be hidden by other parts now.
      occlusion();
    },
  );
  layouts.el.classList.add('compare-layout');
  const toggleWire = () => {
    wire = !wire;
    press(wireButton, wire);
    scene?.setWire(wire);
  };
  const wireButton = button(t('model.wire'), toggleWire, { pressed: false, title: `${t('model.wire')} (W)` });
  const reset = () => {
    measured = [];
    scene?.reset();
    divider.set(0.5);
    sync();
  };
  const orbit = h('input', {
    type: 'range',
    min: -180,
    max: 180,
    'aria-label': t('model.orbitAngle'),
    oninput: () => {
      if (scene) scene.azimuth = Number(orbit.value);
    },
  });
  const degrees = h('output', { class: 'mono' });
  frame.tools.append(
    pinButton,
    measureButton,
    layouts.el,
    surfaces.el,
    wireButton,
    button(t('viewer.reset'), reset, { title: `${t('viewer.reset')} (R)` }),
    h('label', { class: 'orbit' }, h('span', null, t('model.orbit')), orbit, degrees),
  );

  function corner(): void {
    if (!info) return;
    const detail = surface === 'uv' && info.withoutUv ? t('model.noUv', { n: info.withoutUv }) : t('model.tris', { n: formatNumber(info.triangles) });
    frame.setCorner(
      h('span', null, lengths(info.size)),
      h('span', { class: 'corner-extra' }, draws > 0 ? `${detail} · ${t('model.draws', { n: formatNumber(draws) })}` : detail),
    );
  }

  function overlay(): void {
    if (!scene) return;
    if (draws !== scene.drawCalls) {
      draws = scene.drawCalls;
      corner();
    }
    const side = noteSide();
    for (const { note } of ctx.notes) pins.place(note.id, note.point3d ? scene.project(note.point3d, side) : null, hidden.has(note.id));
    pins.place('draft', ctx.draft?.point3d ? scene.project(ctx.draft.point3d, side) : null);

    // Each end stays in the half where it was clicked.
    const at = measured.map((hit) => scene!.project(hit.point, hit.side));
    ends.forEach((end, i) => {
      end.classList.toggle('is-hidden', !at[i]);
      if (at[i]) end.setAttribute('transform', `translate(${at[i]!.x} ${at[i]!.y})`);
    });
    const [from, to] = at;
    line.classList.toggle('is-hidden', !(from && to));
    rulerLabel.hidden = !(from && to);
    if (from && to) {
      for (const [name, value] of Object.entries({ x1: from.x, y1: from.y, x2: to.x, y2: to.y })) line.setAttribute(name, String(value));
      const [a, b] = measured.map((hit) => hit.point) as [Point, Point];
      rulerLabel.textContent = lengths([Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])]);
      rulerLabel.style.transform = `translate(-50%, -150%) translate(${(from.x + to.x) / 2}px, ${(from.y + to.y) / 2}px)`;
    }
    scene.axes().forEach((axis, i) => {
      axisLines[i]!.setAttribute('x2', String(axis.x * 28));
      axisLines[i]!.setAttribute('y2', String(axis.y * 28));
    });
    orbit.value = String(scene.azimuth);
    degrees.textContent = `${scene.azimuth}°`;
  }

  const comparing = () => ctx.compare && ctx.a !== null;
  const canPin = () => (comparing() ? !ctx.a!.version.locked || !ctx.b.version.locked : !ctx.locked);
  const isLocked = (version: number) => Boolean(ctx.asset.versions[ctx.stage]?.find((v) => v.version === version)?.locked);
  /** Side that shows the selected version, whose notes are drawn. */
  const noteSide = (): Side => (onScreen?.left?.version.version === ctx.take.version.version ? 'left' : 'main');

  // Occlusion needs a raycast per pin, so it runs once the camera settles.
  const hidden = new Set<string>();
  function occlusion(): void {
    if (!scene) return;
    hidden.clear();
    for (const { note } of ctx.notes) if (note.point3d && scene.occluded(note.point3d, noteSide())) hidden.add(note.id);
    overlay();
  }

  let pressedAt: [number, number] | null = null;
  function listen(canvas: HTMLCanvasElement): void {
    canvas.addEventListener('pointerdown', (event) => (pressedAt = event.isPrimary && event.button === 0 ? [event.clientX, event.clientY] : null));
    canvas.addEventListener('pointerup', (event) => {
      if (!pressedAt || mode === 'orbit' || Math.hypot(event.clientX - pressedAt[0], event.clientY - pressedAt[1]) > 6) return;
      const hit = scene?.pick(event.clientX, event.clientY);
      const take = hit && onScreen?.[hit.side];
      if (!hit || !take) return;
      const { point } = hit;
      if (mode === 'pin') {
        const { version } = take.version;
        if (isLocked(version)) return ctx.toast(t('note.locked', { v: versionTag(version) }), 'error');
        ctx.startNote({ kind: 'point3d', point3d: point, version, fileName: take.file.name });
      } else {
        measured = measured.length === 2 ? [hit] : [...measured, hit];
        sync();
      }
    });
  }

  function sync(): void {
    frame.setTitle(ctx);
    if (!canPin() && mode === 'pin') mode = 'orbit';
    pinButton.disabled = !canPin();
    press(pinButton, mode === 'pin');
    press(measureButton, mode === 'measure');
    frame.stage.classList.toggle('is-aiming', mode !== 'orbit');
    hint.hidden = mode === 'orbit' || Boolean(ctx.draft) || measured.length === 2;
    hint.textContent = mode === 'pin' ? t('model.pinHint') : t('model.measureHint');
    const split = comparing() && compareMode === 'split';
    layouts.el.hidden = !comparing();
    if (comparing() && !split) frame.stage.append(divider.el);
    else divider.el.remove();
    if (split) {
      splitTags[0]!.textContent = versionTag(ctx.a!.version.version);
      splitTags[1]!.textContent = versionTag(ctx.b.version.version);
      frame.stage.append(...splitParts);
    } else for (const el of splitParts) el.remove();
    pins.sync(ctx);
    overlay();
    void show();
  }

  async function show(): Promise<void> {
    if (!scene) return;
    const main = comparing() ? ctx.b : ctx.take;
    const left = comparing() ? ctx.a : null;
    const mainFile = main.file;
    const url = safeUrl(mainFile.url);
    const leftUrl = left ? safeUrl(left.file.url) : null;
    const request = `${url}|${leftUrl ?? ''}`;
    if (request === shown) return;
    shown = request;
    frame.message('busy', t('viewer.loading', { file: mainFile.name }));
    try {
      const result = await scene.show(url, leftUrl);
      if (!result) return;
      info = result;
      onScreen = { main, left };
      frame.message();
      corner();
      occlusion();
    } catch {
      if (disposed || shown !== request) return;
      shown = '';
      frame.message('error', t('viewer.failed', { file: mainFile.name }), mainFile);
    }
  }

  frame.message('busy', t('viewer.loading', { file: ctx.take.file.name }));
  sync();
  import('./model3d-scene').then(
    ({ ModelScene }) => {
      if (disposed) return;
      scene = new ModelScene(frame.stage);
      scene.setCompareMode(compareMode);
      scene.onframe = overlay;
      scene.onidle = occlusion;
      listen(scene.canvas);
      sync();
    },
    () => frame.message('error', t('viewer.failed', { file: ctx.take.file.name }), ctx.take.file),
  );

  return {
    el: frame.el,
    update(next) {
      const saved = ctx.draft && !next.draft;
      ctx = next;
      if (saved && mode === 'pin') mode = 'orbit';
      sync();
      occlusion();
    },
    focus: (note: Annotation) => {
      if (note.point3d) scene?.face(note.point3d, noteSide());
    },
    key(event) {
      const action = { w: toggleWire, r: reset, p: () => canPin() && setMode('pin') }[event.key.toLowerCase()];
      action?.();
      return Boolean(action);
    },
    dispose() {
      disposed = true;
      scene?.dispose();
    },
  };
}
