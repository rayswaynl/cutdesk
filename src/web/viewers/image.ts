import { clamp, h, safeUrl } from '../dom';
import { formatNumber, t } from '../i18n';
import type { Annotation } from '../types';
import { button, containRect, createDivider, createFrame, PinLayer, press, segmented, versionTag, type Take, type Viewer, type ViewerContext } from './common';

type View = 'single' | 'wipe' | 'heat';
const HEAT_LIMIT = 2048;

/** Dark blue through lime and amber to rose: larger differences read as hotter. */
function heatColor(value: number): [number, number, number] {
  const stops = [
    [18, 32, 60],
    [56, 189, 248],
    [183, 243, 77],
    [245, 158, 11],
    [255, 96, 110],
  ];
  const at = value * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(at));
  return stops[i]!.map((low, c) => low + (stops[i + 1]![c]! - low) * (at - i)) as [number, number, number];
}
const HEAT = Array.from({ length: 256 }, (_, i) => heatColor(i / 255));

export function createViewer(initial: ViewerContext): Viewer {
  let ctx = initial;
  let view: View = ctx.compare ? 'wipe' : 'single';
  let tool: 'pin' | 'box' = 'pin';
  let fit = true;
  let threshold = 8;
  let heatKey = '';
  let resized = false;
  const frame = createFrame('stage-image');
  const pins = new PinLayer();
  const boxes = h('div', { class: 'box-layer' });
  const main = h('img', { alt: '', draggable: 'false' });
  const left = h('img', { alt: '', draggable: 'false', class: 'image-left' });
  const heat = h('canvas', { class: 'image-heat', hidden: true });
  let split = 0.5;
  const divider = createDivider(t('model.divider'), () => sheet.getBoundingClientRect(), (at) => {
    split = at;
    left.style.clipPath = `inset(0 ${(1 - at) * 100}% 0 0)`;
  });
  const sheet = h('div', { class: 'sheet' }, main, left, heat, boxes, pins.el, divider.el);
  const scroller = h('div', { class: 'sheet-scroll' }, sheet);
  divider.set(0.5);
  frame.stage.append(scroller);

  const tools = segmented<'pin' | 'box'>(
    t('image.tool'),
    [
      ['pin', t('viewer.pin')],
      ['box', t('image.box')],
    ],
    tool,
    (next) => {
      tool = next;
      sync();
    },
  );
  const views = segmented<View>(
    t('image.view'),
    [
      ['single', t('image.single')],
      ['wipe', t('image.wipe')],
      ['heat', t('image.heat')],
    ],
    view,
    (next) => {
      view = next;
      if (ctx.compare !== (next !== 'single')) ctx.setCompare(next !== 'single');
      else sync();
    },
  );
  const zoom = (next: boolean) => {
    fit = next;
    layout();
  };
  const fitButton = button(t('image.fit'), () => zoom(true), { pressed: true });
  const fullButton = button('100%', () => zoom(false), { pressed: false, class: 'mono' });
  const slider = h('input', {
    type: 'range',
    min: 0,
    max: 96,
    value: String(threshold),
    oninput: () => {
      threshold = Number(slider.value);
      renderHeat();
    },
  });
  const thresholdControl = h('label', { class: 'threshold', hidden: true }, h('span', null, t('image.threshold')), slider);
  frame.tools.append(tools.el, views.el, thresholdControl, h('span', { class: 'spacer' }), fitButton, fullButton);

  const natural = () => ({ width: main.naturalWidth || ctx.take.file.width || 1600, height: main.naturalHeight || ctx.take.file.height || 900 });

  function setSource(img: HTMLImageElement, take: Take | null): void {
    const url = take ? safeUrl(take.file.url) : '';
    if (img.getAttribute('src') === (url || null)) return;
    if (url) img.src = url;
    else img.removeAttribute('src');
    if (img === main) frame.message('busy', t('viewer.loading', { file: take!.file.name }));
  }

  function layout(): void {
    const { width, height } = natural();
    const inset = scroller.clientWidth < 520 ? 0 : 20;
    const box = containRect(scroller.clientWidth - inset * 2, scroller.clientHeight - inset * 2, width, height);
    sheet.style.width = `${fit ? Math.min(box.width, width) : width}px`;
    sheet.style.height = `${fit ? Math.min(box.height, height) : height}px`;
    scroller.classList.toggle('is-full', !fit);
    press(fitButton, fit);
    press(fullButton, !fit);
    place();
  }

  function place(): void {
    const { clientWidth, clientHeight } = sheet;
    const at = (note: { x?: number; y?: number }) => (note.x === undefined || note.y === undefined ? null : { x: note.x * clientWidth, y: note.y * clientHeight });
    for (const { note } of ctx.notes) pins.place(note.id, at(note));
    if (ctx.draft) pins.place('draft', at(ctx.draft));
  }

  function boxFor(note: Partial<Annotation>, active: boolean): HTMLElement | null {
    if (note.x === undefined || note.y === undefined || note.x2 === undefined || note.y2 === undefined) return null;
    const percent = (n: number) => `${n * 100}%`;
    return h('div', {
      class: `box ${active ? 'is-active' : ''} ${note.resolved ? 'is-resolved' : ''}`,
      data: { verdict: note.verdict ?? 'change' },
      style: { left: percent(Math.min(note.x, note.x2)), top: percent(Math.min(note.y, note.y2)), width: percent(Math.abs(note.x2 - note.x)), height: percent(Math.abs(note.y2 - note.y)) },
    });
  }

  function drawBoxes(live?: Partial<Annotation>): void {
    const drawn = [...ctx.notes.map(({ note }) => boxFor(note, note.id === ctx.selectedNote)), live ? boxFor(live, true) : ctx.draft && boxFor(ctx.draft, true)];
    boxes.replaceChildren(...drawn.filter((el): el is HTMLElement => el !== null));
  }

  function renderHeat(): void {
    if (view !== 'heat' || !main.complete || !left.complete || !main.naturalWidth || !left.naturalWidth) return;
    const key = `${main.src}|${left.src}|${threshold}`;
    if (key === heatKey) return;
    heatKey = key;
    const scale = Math.min(1, HEAT_LIMIT / Math.max(main.naturalWidth, main.naturalHeight));
    const width = Math.max(1, Math.round(main.naturalWidth * scale));
    const height = Math.max(1, Math.round(main.naturalHeight * scale));
    resized = main.naturalWidth !== left.naturalWidth || main.naturalHeight !== left.naturalHeight;
    const read = (img: HTMLImageElement) => {
      const canvas = new OffscreenCanvas(width, height);
      const g = canvas.getContext('2d', { willReadFrequently: true })!;
      g.drawImage(img, 0, 0, width, height);
      return g.getImageData(0, 0, width, height);
    };
    const before = read(left).data;
    const image = read(main);
    const { data } = image;
    let changed = 0;
    for (let i = 0; i < data.length; i += 4) {
      const delta = Math.max(Math.abs(data[i]! - before[i]!), Math.abs(data[i + 1]! - before[i + 1]!), Math.abs(data[i + 2]! - before[i + 2]!), Math.abs(data[i + 3]! - before[i + 3]!));
      if (delta > threshold) {
        changed++;
        // A square root keeps small but real differences visible.
        [data[i], data[i + 1], data[i + 2]] = HEAT[Math.round(Math.sqrt(delta / 255) * 255)]!;
      } else {
        const gray = (data[i]! * 0.3 + data[i + 1]! * 0.59 + data[i + 2]! * 0.11) * 0.28 + 10;
        data[i] = data[i + 1] = data[i + 2] = gray;
      }
      data[i + 3] = 255;
    }
    heat.width = width;
    heat.height = height;
    heat.getContext('2d')!.putImageData(image, 0, 0);
    corner((changed / (width * height)) * 100);
  }

  let changedPercent = 0;
  function corner(percent = changedPercent): void {
    changedPercent = percent;
    const { width, height } = natural();
    if (view === 'heat' && heatKey) {
      frame.setCorner(h('span', null, t('image.changed', { n: formatNumber(percent, 2) })), resized && ctx.a && h('span', { class: 'corner-extra' }, t('image.resized', { a: `v${ctx.a.version.version}` })));
    } else frame.setCorner(`${width} × ${height} px`);
  }

  /** In a wipe, a note belongs to the image under the pointer. Every other view marks the selected version. */
  const takeAt = (x: number): Take => (view === 'wipe' && ctx.a ? (x < split ? ctx.a : ctx.b) : ctx.take);
  const canMark = () => (view === 'wipe' && ctx.a ? !ctx.a.version.locked || !ctx.b.version.locked : !ctx.locked);

  function sync(): void {
    if (!ctx.a) view = 'single';
    else if (ctx.compare && view === 'single') view = 'wipe';
    else if (!ctx.compare) view = 'single';
    const comparing = view !== 'single' && ctx.a !== null;
    frame.setTitle({ ...ctx, compare: comparing });
    setSource(main, comparing ? ctx.b : ctx.take);
    setSource(left, comparing ? ctx.a : null);
    main.alt = ctx.take.file.name;
    left.hidden = divider.el.hidden = view !== 'wipe';
    heat.hidden = thresholdControl.hidden = view !== 'heat';
    views.el.hidden = !ctx.a;
    views.set(view);
    tools.set(tool);
    const open = canMark();
    sheet.classList.toggle('is-locked', !open);
    sheet.classList.toggle('is-boxing', tool === 'box' && open);
    tools.el.querySelectorAll('button').forEach((el) => (el.disabled = !open));
    pins.sync(ctx);
    drawBoxes();
    renderHeat();
    corner();
    place();
  }

  main.addEventListener('load', () => {
    frame.message();
    layout();
    renderHeat();
    corner();
  });
  left.addEventListener('load', renderHeat);
  for (const img of [main, left]) {
    img.addEventListener('error', () => {
      if (!img.hasAttribute('src')) return;
      const { file } = img === left && ctx.a ? ctx.a : ctx.take;
      frame.message('error', t('viewer.failed', { file: file.name }), file);
    });
  }

  const pointAt = (event: PointerEvent) => {
    const box = sheet.getBoundingClientRect();
    return { x: clamp((event.clientX - box.left) / box.width, 0, 1), y: clamp((event.clientY - box.top) / box.height, 0, 1) };
  };
  let start: { x: number; y: number; clientX: number; clientY: number; take: Take } | null = null;
  sheet.addEventListener('pointerdown', (event) => {
    if (!canMark() || event.button !== 0 || (event.target as Element).closest('.pin, .divider')) return;
    const at = pointAt(event);
    const take = takeAt(at.x);
    if (take.version.locked) return ctx.toast(t('note.locked', { v: versionTag(take.version.version) }), 'error');
    start = { ...at, clientX: event.clientX, clientY: event.clientY, take };
    if (tool === 'box') sheet.setPointerCapture(event.pointerId);
  });
  sheet.addEventListener('pointermove', (event) => {
    if (!start || tool !== 'box') return;
    const end = pointAt(event);
    drawBoxes({ x: start.x, y: start.y, x2: end.x, y2: end.y });
  });
  sheet.addEventListener('pointerup', (event) => {
    if (!start) return;
    const origin = start;
    start = null;
    const end = pointAt(event);
    // The side where the gesture began decides, even when a box is dragged across the divider.
    const target = { version: origin.take.version.version, fileName: origin.take.file.name };
    const travelled = Math.hypot(event.clientX - origin.clientX, event.clientY - origin.clientY);
    if (tool === 'box' && travelled > 8) {
      ctx.startNote({ ...target, kind: 'draw', x: Math.min(origin.x, end.x), y: Math.min(origin.y, end.y), x2: Math.max(origin.x, end.x), y2: Math.max(origin.y, end.y) });
    } else if (travelled <= 8) ctx.startNote({ ...target, kind: 'pin', x: end.x, y: end.y });
    else drawBoxes();
  });
  sheet.addEventListener('pointercancel', () => {
    start = null;
    drawBoxes();
  });

  const observer = new ResizeObserver(layout);
  observer.observe(scroller);
  sync();

  return {
    el: frame.el,
    update(next) {
      ctx = next;
      sync();
    },
    focus(note) {
      if (fit || note.x === undefined || note.y === undefined) return;
      scroller.scrollTo({ left: note.x * sheet.clientWidth - scroller.clientWidth / 2, top: note.y * sheet.clientHeight - scroller.clientHeight / 2, behavior: 'smooth' });
    },
    key(event) {
      const action = {
        p: () => {
          tool = tool === 'pin' ? 'box' : 'pin';
          sync();
        },
        r: () => {
          divider.set(0.5);
          zoom(true);
        },
      }[event.key.toLowerCase()];
      action?.();
      return Boolean(action);
    },
    dispose: () => observer.disconnect(),
  };
}
