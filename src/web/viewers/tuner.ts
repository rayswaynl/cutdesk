import { api, ApiError } from '../api';
import { clamp, cssVar, h } from '../dom';
import { formatDate, formatNumber, t, type Key } from '../i18n';
import type { TunerField, TunerState } from '../types';
import { button, createFrame, press, type Viewer, type ViewerContext } from './common';

type Value = number | boolean;

interface Row {
  field: TunerField;
  el: HTMLElement;
  show(): void;
  /** Puts the slider thumb at a 0..1 position while it glides to a preset. */
  glide?(at: number): void;
}

interface Preset {
  label: Key;
  swatch: string;
  /** Values per field id. Without values, every field goes to its own default. */
  values?: Record<string, Value>;
}

/** Offered when a config knows most of these fields. They only move sliders; saving stays a separate step. */
const PRESETS: Preset[] = [
  { label: 'tuner.preset.studio', swatch: 'linear-gradient(135deg, #ff9a57, #d9480f)' },
  {
    label: 'tuner.preset.daylight',
    swatch: 'linear-gradient(135deg, #fffbe8, #8fd3ff)',
    values: { chassisWidthMm: 190, dialRadiusMm: 19, antennaHeightMm: 80, cornerBevelMm: 5, shellRoughness: 0.3, dialEmission: 0.25, speakerMetalness: 0.86, keyIntensity: 4.2, rimIntensity: 0.8, ambientExposure: 1.2, chimeDecaySec: 1.2, confirmPitchHz: 1040, enableClickFeedback: true },
  },
  {
    label: 'tuner.preset.night',
    swatch: 'linear-gradient(135deg, #b7f34d, #14283c 62%)',
    values: { chassisWidthMm: 176, dialRadiusMm: 22, antennaHeightMm: 104, cornerBevelMm: 9, shellRoughness: 0.74, dialEmission: 1.35, speakerMetalness: 0.4, keyIntensity: 0.9, rimIntensity: 2.6, ambientExposure: 0.6, chimeDecaySec: 2.6, confirmPitchHz: 660, enableClickFeedback: false },
  },
  {
    label: 'tuner.preset.hero',
    swatch: 'linear-gradient(135deg, #ffffff, #ff7a1a 45%, #3a1206)',
    values: { chassisWidthMm: 204, dialRadiusMm: 24, antennaHeightMm: 92, cornerBevelMm: 8, shellRoughness: 0.16, dialEmission: 0.9, speakerMetalness: 0.96, keyIntensity: 3.4, rimIntensity: 2.2, ambientExposure: 1.05, chimeDecaySec: 3.2, confirmPitchHz: 880, enableClickFeedback: true },
  },
];
const PRESET_FIELDS = Object.keys(PRESETS[1]!.values!);

const digits = (field: TunerField): number => (String(field.step ?? 1).split('.')[1] ?? '').length;
const same = (a: Value, b: Value): boolean => (typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) < 1e-9 : a === b);
/** Typed numbers land on the same steps the slider and the server accept. */
function snap(field: TunerField, value: number): number {
  const low = field.min ?? -Infinity;
  const high = field.max ?? Infinity;
  const bounded = clamp(value, low, high);
  if (!field.step) return bounded;
  const base = field.min ?? 0;
  const steps = Math.min(Math.round((bounded - base) / field.step), Math.floor((high - base) / field.step + 1e-7));
  return Number((base + steps * field.step).toFixed(8));
}
const normal = (field: TunerField, value: Value): number =>
  typeof value === 'boolean' ? Number(value) : clamp((value - (field.min ?? 0)) / ((field.max ?? 1) - (field.min ?? 0) || 1), 0, 1);

export function createViewer(initial: ViewerContext): Viewer {
  let ctx = initial;
  let state: TunerState | null = null;
  let values: Record<string, Value> = {};
  let rows: Row[] = [];
  let busy = false;
  let conflict = false;
  let disposed = false;
  let raf = 0;
  let request = 0;
  let loading = false;
  /** The disk may have changed while a load or an apply was running. */
  let unchecked = false;
  /** Eased 0..1 value per field, so the preview glides behind the slider. */
  const eased = new Map<string, number>();
  /** Fields whose slider thumb still travels to a preset. `values` already holds the final value. */
  const gliding = new Set<string>();

  const frame = createFrame('stage-tuner');
  const canvas = h('canvas', { class: 'tuner-canvas', role: 'img', 'aria-label': t('tuner.previewLabel') });
  const legend = h('div', { class: 'tuner-legend' }, h('span', { class: 'is-draft' }, t('tuner.draft')), h('span', { class: 'is-disk' }, t('tuner.onDisk')));
  const fields = h('div', { class: 'tuner-fields' });
  const banner = h('div', { class: 'conflict', role: 'alert', hidden: true });
  const presetButtons = PRESETS.map((preset) => {
    const el = button(t(preset.label), () => choose(preset), { class: 'filter', pressed: false, title: t('tuner.presetHint') });
    el.prepend(h('span', { 'aria-hidden': 'true', style: { flex: 'none', width: '12px', height: '12px', 'border-radius': '50%', background: preset.swatch } }));
    el.style.borderRadius = '999px';
    return el;
  });
  const presets = h('div', { role: 'group', 'aria-label': t('tuner.presets'), hidden: true }, h('div', { style: { display: 'flex', 'flex-wrap': 'wrap', gap: '6px', padding: '2px 16px 12px' } }, presetButtons));
  frame.stage.append(h('div', { class: 'tuner' }, h('div', { class: 'tuner-preview' }, canvas, legend), h('div', { class: 'tuner-side' }, banner, presets, fields)));

  const badge = h('span', { class: 'badge', role: 'status' });
  const applyButton = button(t('tuner.apply'), () => void apply(), { class: 'btn-primary' });
  const diskButton = button(t('tuner.resetDisk'), () => setAll((field) => field.value));
  const defaultsButton = button(t('tuner.resetDefaults'), () => setAll((field) => field.defaultValue));
  frame.tools.append(badge, diskButton, defaultsButton, h('span', { class: 'spacer' }), applyButton);

  /** Inputs rest while an apply runs, so no edit can fall between the request and its answer. */
  const frozen = () => ctx.locked || busy;
  const dirty = () => (state?.fields ?? []).filter((field) => !same(values[field.id]!, field.value));

  const edits = () => Object.fromEntries(dirty().map((field) => [field.id, values[field.id]!]));

  function setAll(pick: (field: TunerField) => Value): void {
    if (busy) return;
    gliding.clear();
    for (const field of state?.fields ?? []) values[field.id] = pick(field);
    refresh();
  }

  /** The value a preset gives a field, or undefined when it leaves the field alone. */
  function presetValue(preset: Preset, field: TunerField): Value | undefined {
    if (!preset.values) return field.defaultValue;
    const value = preset.values[field.id];
    if (typeof value !== field.type) return undefined;
    return typeof value === 'number' ? snap(field, value) : value;
  }

  function choose(preset: Preset): void {
    if (frozen()) return;
    for (const field of state?.fields ?? []) {
      const value = presetValue(preset, field);
      if (value === undefined || same(value, values[field.id]!)) continue;
      values[field.id] = value;
      gliding.add(field.id);
    }
    refresh();
  }

  function set(field: TunerField, value: Value): void {
    if (busy) return;
    gliding.delete(field.id);
    values[field.id] = typeof value === 'number' ? snap(field, value) : value;
    refresh();
  }

  function buildRow(field: TunerField): Row {
    const id = `tune-${field.id}`;
    const delta = h('span', { class: 'delta mono' });
    const reset = h('button', { type: 'button', class: 'link', 'aria-label': t('tuner.resetOne', { label: field.label }), onclick: () => set(field, field.defaultValue) }, t('viewer.reset'));
    const label = h('label', { for: id }, field.label);
    if (field.type === 'boolean') {
      const input = h('input', { type: 'checkbox', role: 'switch', class: 'switch', id, onchange: () => set(field, input.checked) });
      const text = h('span', { class: 'mono' });
      const el = h('div', { class: 'tune', title: field.description }, h('div', { class: 'tune-head' }, label, h('span', { class: 'tune-value' }, text, input)), h('div', { class: 'tune-foot' }, delta, reset));
      return {
        field,
        el,
        show: () => {
          const value = Boolean(values[field.id]);
          input.checked = value;
          input.disabled = frozen();
          text.textContent = t(value ? 'tuner.on' : 'tuner.off');
          mark(field, el, delta, reset);
        },
      };
    }
    const attrs = { min: field.min, max: field.max, step: field.step ?? 'any' };
    const range = h('input', { type: 'range', id, ...attrs, oninput: () => set(field, Number(range.value)) });
    const number = h('input', {
      type: 'number',
      class: 'mono',
      'aria-label': field.label,
      ...attrs,
      onchange: () => {
        if (Number.isFinite(number.valueAsNumber)) set(field, number.valueAsNumber);
        number.value = Number(values[field.id]).toFixed(digits(field));
      },
    });
    const thumb = (at: number) => {
      range.value = String((field.min ?? 0) + at * ((field.max ?? 1) - (field.min ?? 0)));
      range.style.setProperty('--fill', `${at * 100}%`);
    };
    const el = h(
      'div',
      { class: 'tune', title: field.description },
      h('div', { class: 'tune-head' }, label, h('span', { class: 'tune-value' }, number, h('span', { class: 'unit' }, field.unit ?? ''))),
      range,
      h('div', { class: 'tune-foot' }, delta, reset),
    );
    return {
      field,
      el,
      glide: thumb,
      show: () => {
        const value = Number(values[field.id]);
        if (!gliding.has(field.id)) {
          range.value = String(value);
          range.style.setProperty('--fill', `${normal(field, value) * 100}%`);
        }
        // A live update must not overwrite a number that is still being typed.
        if (document.activeElement !== number) number.value = value.toFixed(digits(field));
        range.disabled = number.disabled = frozen();
        mark(field, el, delta, reset);
      },
    };
  }

  function mark(field: TunerField, el: HTMLElement, delta: HTMLElement, reset: HTMLButtonElement): void {
    const value = values[field.id]!;
    const atDefault = same(value, field.defaultValue);
    el.classList.toggle('is-dirty', !same(value, field.value));
    reset.hidden = atDefault || ctx.locked;
    reset.disabled = busy;
    if (atDefault) delta.textContent = t('tuner.atDefault');
    else if (typeof value === 'number' && typeof field.defaultValue === 'number') {
      const change = value - field.defaultValue;
      delta.textContent = `${change > 0 ? '+' : ''}${change.toFixed(digits(field))} ${field.unit ?? ''}`.trim();
    } else delta.textContent = `${t('tuner.default')}: ${t(field.defaultValue ? 'tuner.on' : 'tuner.off')}`;
  }

  function build(): void {
    if (!state) return;
    const groups = new Map<string, TunerField[]>();
    for (const field of state.fields) groups.set(field.group, [...(groups.get(field.group) ?? []), field]);
    rows = [];
    const history = state.history.slice(0, 6);
    fields.replaceChildren(
      ...[...groups].map(([name, members]) => {
        const built = members.map(buildRow);
        rows.push(...built);
        return h('section', { class: 'tune-group' }, h('h3', null, name), built.map((row) => row.el));
      }),
      ...(history.length
        ? [
            h(
              'details',
              { class: 'tune-history' },
              h('summary', null, t('tuner.history')),
              history.map((entry) => h('p', { class: 'mono' }, `${formatDate(entry.at)} · ${Object.entries(entry.changes).map(([key, value]) => `${key}=${value}`).join(', ')}`)),
            ),
          ]
        : []),
    );
  }

  function refresh(): void {
    if (!state) return;
    const count = dirty().length;
    rows.forEach((row) => row.show());
    badge.textContent = count ? t('tuner.dirty', { n: count }) : t('tuner.clean');
    badge.dataset.tone = count ? 'warn' : 'ok';
    applyButton.disabled = !count || busy || conflict || ctx.locked;
    applyButton.querySelector('span')!.textContent = t(busy ? 'tuner.applying' : 'tuner.apply');
    diskButton.disabled = !count || busy;
    defaultsButton.disabled = frozen();
    fields.setAttribute('aria-busy', String(busy));
    banner.hidden = !conflict;
    const { fields: all } = state;
    presets.hidden = all.filter((field) => PRESET_FIELDS.includes(field.id)).length < 6;
    PRESETS.forEach((preset, i) => {
      const el = presetButtons[i]!;
      el.disabled = frozen();
      press(el, all.every((field) => same(presetValue(preset, field) ?? values[field.id]!, values[field.id]!)));
    });
    animate();
  }

  function adopt(next: TunerState, keep: Record<string, Value> = {}): void {
    state = next;
    gliding.clear();
    values = Object.fromEntries(next.fields.map((field) => [field.id, keep[field.id] ?? field.value]));
    conflict = false;
    frame.message();
    frame.setCorner(`#${next.hash.slice(0, 8)}`);
    build();
    refresh();
  }

  async function load(keepEdits = false): Promise<void> {
    const turn = ++request;
    loading = true;
    try {
      const next = await api.tuner(ctx.asset.projectId);
      if (disposed || turn !== request) return;
      // Collected on arrival, so edits made while loading are kept too.
      adopt(next, keepEdits ? edits() : {});
    } catch (error) {
      if (disposed || turn !== request) return;
      if (state) ctx.toast(t('tuner.failed', { error: (error as Error).message }), 'error');
      else frame.message('error', t('viewer.failed', { file: ctx.take.file.name }), ctx.take.file);
    }
    loading = false;
    catchUp();
  }

  /** Compares with the disk after a change elsewhere, or after the live stream was away. Edits are never dropped. */
  async function recheck(): Promise<void> {
    if (busy || loading) {
      unchecked = true;
      return;
    }
    if (!state) return load();
    const turn = ++request;
    const next = await api.tuner(ctx.asset.projectId).catch(() => null);
    if (!next || disposed || turn !== request || next.hash === state.hash) return;
    if (!dirty().length) adopt(next);
    else if (!conflict) showConflict();
  }

  function catchUp(): void {
    if (!unchecked) return;
    unchecked = false;
    void recheck();
  }

  function showConflict(): void {
    conflict = true;
    banner.replaceChildren(
      h('p', null, t('tuner.conflict', { file: state?.fileName ?? '' })),
      h('div', { class: 'conflict-actions' }, button(t('tuner.keepEdits'), () => void load(true)), button(t('tuner.discardEdits'), () => void load())),
    );
    refresh();
    banner.scrollIntoView({ block: 'nearest' });
  }

  async function apply(): Promise<void> {
    if (!state || busy || ctx.locked) return;
    busy = true;
    // An answer that is still under way would bring back the values from before this apply.
    request++;
    loading = false;
    refresh();
    try {
      const next = await api.applyTuner({
        projectId: ctx.asset.projectId,
        expectedHash: state.hash,
        values: edits(),
      });
      if (disposed) return;
      busy = false;
      adopt(next);
      catchUp();
      ctx.toast(t('tuner.applied', { file: next.fileName }));
    } catch (error) {
      if (disposed) return;
      busy = false;
      if (error instanceof ApiError && error.status === 409) showConflict();
      else {
        ctx.toast(t('tuner.failed', { error: (error as Error).message }), 'error');
        refresh();
      }
      catchUp();
    }
  }

  function animate(): void {
    if (!raf && !disposed) raf = requestAnimationFrame(paint);
  }

  function paint(): void {
    raf = 0;
    if (!state || disposed) return;
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    let moving = false;
    for (const field of state.fields) {
      const target = normal(field, values[field.id]!);
      const now = eased.get(field.id) ?? target;
      const next = still || Math.abs(target - now) < 0.001 ? target : now + (target - now) * 0.2;
      moving ||= next !== target;
      eased.set(field.id, next);
    }
    for (const row of rows) {
      const { id } = row.field;
      if (!gliding.has(id)) continue;
      const at = eased.get(id)!;
      if (at === normal(row.field, values[id]!)) {
        gliding.delete(id);
        row.show();
      } else row.glide?.(at);
    }
    drawPreview(canvas, state.fields, (field) => eased.get(field.id)!, (field) => normal(field, field.value));
    if (moving) animate();
  }

  const observer = new ResizeObserver(animate);
  observer.observe(canvas);
  frame.setTitle(ctx);
  frame.message('busy', t('viewer.loading', { file: ctx.take.file.name }));
  void load();

  return {
    el: frame.el,
    update(next) {
      ctx = next;
      frame.setTitle(ctx);
      refresh();
    },
    onEvent(event) {
      if (event.type === 'tuner.applied') void recheck();
    },
    onReconnect: () => void recheck(),
    key(event) {
      if (event.key.toLowerCase() !== 'r') return false;
      setAll((field) => field.value);
      return true;
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(raf);
      observer.disconnect();
    },
  };
}

type Read = (field: TunerField) => number;

/** Position and size of a drawing area in canvas pixels. */
interface Plot {
  x: number;
  y: number;
  w: number;
  h: number;
}

const LIME = '183 243 77';
const actual = (field: TunerField, at: number): number => (field.min ?? 0) + at * ((field.max ?? 1) - (field.min ?? 0));

/**
 * Stylised preview. Fields whose names describe a device (width, radius, glow, key light...) shape a radio,
 * and a decay field draws its chime. Any other config gets a response curve with one band per numeric field.
 */
function drawPreview(canvas: HTMLCanvasElement, fields: TunerField[], live: Read, disk: Read): void {
  const g = canvas.getContext('2d');
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!g || !width || !height) return;
  const ratio = Math.min(devicePixelRatio || 1, 2);
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  g.setTransform(ratio, 0, 0, ratio, 0, 0);

  const find = (pattern: RegExp, type: TunerField['type'] = 'number') => fields.find((field) => field.type === type && pattern.test(`${field.id} ${field.label}`));
  const shape = { width: find(/width/i), dial: find(/radius|dial.*size/i), mast: find(/antenna|mast/i), bevel: find(/bevel|corner/i) };
  const device = Object.values(shape).filter(Boolean).length >= 2;
  const split = device ? Math.round(height * 0.62) : 0;

  if (device) {
    const parts = {
      ...shape,
      rough: find(/rough/i),
      glow: find(/emission|glow|backlight/i),
      metal: find(/metal/i),
      key: find(/\bkey/i) ?? find(/intensity/i),
      rim: find(/\brim/i),
      exposure: find(/exposure/i),
    };
    const look = (at: Read) => Object.fromEntries(Object.entries(parts).map(([name, field]) => [name, field ? at(field) : 0.5])) as unknown as RadioLook;
    const unit = Math.min(width / 430, split / 262);
    g.save();
    g.translate(width / 2, split * 0.66);
    g.scale(unit, unit);
    drawRadio(g, look(live), look(disk));
    g.restore();
  }

  const pad = 18;
  const plot = { x: pad, y: split + (device ? 26 : 56), w: width - pad * 2, h: height - split - (device ? 62 : 92) };
  if (plot.h < 20) return;
  const decay = find(/decay|release|tail/i);
  if (device && decay) drawChime(g, plot, { decay, pitch: find(/pitch|freq/i), click: find(/click|detent/i, 'boolean') }, live, disk);
  else drawResponse(g, plot, fields.filter((field) => field.type === 'number'), live, disk);
}

function gridLines(g: CanvasRenderingContext2D, plot: Plot, rows: number): void {
  g.strokeStyle = cssVar('--border-strong');
  g.lineWidth = 1;
  g.globalAlpha = 0.55;
  g.beginPath();
  for (let i = 0; i <= rows; i++) {
    const y = Math.round(plot.y + (plot.h * i) / rows) + 0.5;
    g.moveTo(plot.x, y);
    g.lineTo(plot.x + plot.w, y);
  }
  g.stroke();
  g.globalAlpha = 1;
}

/** The dashed line on disk, then the edited one on top. */
function strokePair(g: CanvasRenderingContext2D, onDisk: () => void, edited: () => void): void {
  g.lineJoin = 'round';
  onDisk();
  g.setLineDash([4, 5]);
  g.strokeStyle = cssVar('--muted');
  g.lineWidth = 1.5;
  g.stroke();
  g.setLineDash([]);
  edited();
  g.strokeStyle = cssVar('--accent-text');
  g.lineWidth = 2.5;
  g.stroke();
}

function drawResponse(g: CanvasRenderingContext2D, plot: Plot, numeric: TunerField[], live: Read, disk: Read): void {
  const curve = (at: Read) => (x: number) => {
    let sum = 0.06;
    numeric.forEach((field, i) => {
      const center = (i + 0.5) / numeric.length;
      sum += at(field) * Math.exp(-(((x - center) * numeric.length * 1.15) ** 2));
    });
    return 1.06 * (1 - Math.exp(-1.35 * sum));
  };
  const trace = (fn: (x: number) => number) => () => {
    g.beginPath();
    for (let px = 0; px <= plot.w; px += 3) g.lineTo(plot.x + px, plot.y + plot.h - fn(px / plot.w) * plot.h * 0.94);
  };
  gridLines(g, plot, 4);
  trace(curve(live))();
  g.lineTo(plot.x + plot.w, plot.y + plot.h);
  g.lineTo(plot.x, plot.y + plot.h);
  const wash = g.createLinearGradient(0, plot.y, 0, plot.y + plot.h);
  wash.addColorStop(0, cssVar('--accent-text'));
  wash.addColorStop(1, 'transparent');
  g.globalAlpha = 0.2;
  g.fillStyle = wash;
  g.fill();
  g.globalAlpha = 1;
  strokePair(g, trace(curve(disk)), trace(curve(live)));
}

/** The confirmation sound over time: a detent click, then a tone that rings out inside its decay envelope. */
function drawChime(g: CanvasRenderingContext2D, plot: Plot, sound: { decay: TunerField; pitch: TunerField | undefined; click: TunerField | undefined }, live: Read, disk: Read): void {
  const onset = 0.16;
  const span = (sound.decay.max ?? 4) + onset;
  const middle = plot.y + plot.h / 2;
  const x = (time: number) => plot.x + (time / span) * plot.w;
  const seconds = actual(sound.decay, live(sound.decay));
  const hertz = sound.pitch ? actual(sound.pitch, live(sound.pitch)) : 880;
  // The tail length is the time in which the tone drops by 40 dB.
  const level = (at: Read, time: number) => (time < onset ? 0 : Math.min(1, (time - onset) / 0.03) * Math.exp((-4.6 * (time - onset)) / Math.max(0.05, actual(sound.decay, at(sound.decay)))));
  const envelope = (at: Read) => {
    g.beginPath();
    for (let px = 0; px <= plot.w; px += 2) g.lineTo(plot.x + px, middle - level(at, (px / plot.w) * span) * plot.h * 0.48);
  };
  const accent = cssVar('--accent-text');

  gridLines(g, plot, 2);
  g.font = '600 11.5px Consolas, monospace';
  g.fillStyle = cssVar('--muted');
  g.textBaseline = 'alphabetic';
  g.textAlign = 'right';
  for (let tick = 1; tick <= Math.floor(span); tick++) {
    g.fillRect(Math.round(x(tick)), plot.y + plot.h - 4, 1, 4);
    g.fillText(`${tick} s`, x(tick) - 4, plot.y + plot.h - 4);
  }
  g.fillStyle = cssVar('--stage-text');
  g.fillText([`${formatNumber(seconds, 1)} s`, sound.pitch && `${formatNumber(hertz)} ${sound.pitch.unit ?? ''}`].filter(Boolean).join(' · '), plot.x + plot.w, plot.y - 8);
  g.textAlign = 'left';
  g.fillText(sound.decay.label, plot.x, plot.y - 8);

  // Fewer waves than the real pitch, so single periods stay visible. Higher pitches still look denser.
  const wave = Math.min(hertz / 90, plot.w / span / 5);
  g.beginPath();
  for (let px = 0; px <= plot.w; px += 0.75) {
    const time = (px / plot.w) * span;
    g.lineTo(plot.x + px, middle - level(live, time) * Math.sin(Math.PI * 2 * wave * (time - onset)) * plot.h * 0.46);
  }
  g.globalAlpha = 0.62;
  g.strokeStyle = accent;
  g.lineWidth = 1.2;
  g.lineJoin = 'round';
  g.stroke();
  envelope(live);
  for (let px = plot.w; px >= 0; px -= 2) g.lineTo(plot.x + px, middle + level(live, (px / plot.w) * span) * plot.h * 0.48);
  g.globalAlpha = 0.14;
  g.fillStyle = accent;
  g.fill();
  g.globalAlpha = 1;

  const click = sound.click ? live(sound.click) : 0;
  if (click > 0.01) {
    g.fillStyle = cssVar('--amber');
    [0.55, 1, 0.7, 0.34].forEach((size, i) => {
      const reach = size * click * plot.h * 0.4;
      g.fillRect(x(0.035) + i * 3, middle - reach, 1.8, reach * 2);
    });
  }
  strokePair(g, () => envelope(disk), () => envelope(live));
}

/** Every value runs from 0 to 1. */
interface RadioLook {
  width: number;
  dial: number;
  mast: number;
  bevel: number;
  rough: number;
  glow: number;
  metal: number;
  key: number;
  rim: number;
  exposure: number;
}

const BODY = 142;
const bodyWidth = (look: RadioLook): number => 214 + look.width * 106;
const mastHeight = (look: RadioLook): number => 20 + look.mast * 80;

function drawRadio(g: CanvasRenderingContext2D, look: RadioLook, disk: RadioLook): void {
  const w = bodyWidth(look);
  const hgt = BODY;
  const x = -w / 2;
  const y = -hgt / 2 + 8;
  const corner = 6 + look.bevel * 26;
  const gloss = 1 - look.rough;
  const bright = 0.78 + look.exposure * 0.44;
  // A key that outweighs the rim light climbs from the side to a steeper angle.
  const angle = clamp(0.5 + (look.key - look.rim) * 0.6, 0, 1);
  const lamp = { x: 180 - angle * 58, y: -104 - angle * 46 };

  type Paint = string | CanvasGradient;
  type Stop = [number, string];
  const rect = (rx: number, ry: number, rw: number, rh: number, r: number, paint: Paint) => {
    g.beginPath();
    g.roundRect(rx, ry, rw, rh, r);
    g.fillStyle = paint;
    g.fill();
  };
  const disc = (cx: number, cy: number, r: number, paint: Paint) => {
    g.beginPath();
    g.arc(cx, cy, r, 0, Math.PI * 2);
    g.fillStyle = paint;
    g.fill();
  };
  const linear = (from: [number, number], to: [number, number], ...stops: Stop[]) => {
    const paint = g.createLinearGradient(...from, ...to);
    for (const [at, color] of stops) paint.addColorStop(at, color);
    return paint;
  };
  const radial = (cx: number, cy: number, r: number, ...stops: Stop[]) => {
    const paint = g.createRadialGradient(cx, cy, 0, cx, cy, r);
    for (const [at, color] of stops) paint.addColorStop(at, color);
    return paint;
  };

  // Key light: a softbox whose beam widens towards the radio.
  const heading = Math.atan2(20 - lamp.y, -20 - lamp.x);
  g.save();
  g.translate(lamp.x, lamp.y);
  g.rotate(heading);
  g.beginPath();
  g.moveTo(4, -15);
  g.lineTo(250, -78);
  g.lineTo(250, 78);
  g.lineTo(4, 15);
  g.fillStyle = linear([4, 0], [250, 0], [0, `rgb(255 226 176 / ${0.08 + look.key * 0.42})`], [1, 'rgb(255 226 176 / 0)']);
  g.fill();
  disc(4, 0, 34, radial(4, 0, 34, [0, `rgb(255 240 210 / ${0.2 + look.key * 0.7})`], [1, 'rgb(255 240 210 / 0)']));
  rect(-9, -19, 11, 38, 3, '#2a3542');
  rect(1, -17, 4, 34, 2, `hsl(42 100% ${62 + look.key * 34}%)`);
  g.restore();

  // Contact shadow, pushed away from the key light.
  g.save();
  g.translate(-lamp.x * 0.09, y + hgt + 4);
  g.scale(1, 0.12);
  disc(0, 0, w * 0.64, radial(0, 0, w * 0.64, [0, `rgb(0 0 0 / ${0.4 + look.key * 0.25})`], [1, 'rgb(0 0 0 / 0)']));
  g.restore();

  // Telescopic mast.
  const mast = mastHeight(look);
  const mastX = x + 35;
  const chrome = (half: number) => linear([mastX - half, 0], [mastX + half, 0], [0, '#5c6874'], [0.28, '#ffffff'], [0.5, '#a9b5c0'], [0.72, '#3f4a55'], [1, '#c7d2dc']);
  rect(mastX - 7, y - 8, 14, 12, 3, '#26303b');
  for (const [half, from, to] of [[4, 0, 0.42], [3, 0.4, 0.74], [2, 0.72, 1]] as const) rect(mastX - half, y - mast * to, half * 2, mast * (to - from) + 2, 1, chrome(half));
  disc(mastX, y - mast, 20, radial(mastX, y - mast, 20, [0, `rgb(${LIME} / ${look.glow * 0.6})`], [1, `rgb(${LIME} / 0)`]));
  disc(mastX, y - mast, 5.5, radial(mastX + 1.5, y - mast - 2, 7, [0, '#f3ffd9'], [0.5, '#b7f34d'], [1, '#6a9a1e']));
  rect(x + w - 62, y - 8, 34, 14, 4, '#26303b');
  rect(x + w - 60, y - 7, 30, 2, 1, `rgb(255 255 255 / ${0.1 + look.key * 0.4})`);

  // Shell.
  const shade = (30 + look.key * 24) * bright;
  const tone = (hue: number, light: number) => `hsl(${hue} 96% ${clamp(light, 6, 82)}%)`;
  rect(x - 3, y - 3, w + 6, hgt + 6, corner + 3, '#141b23');
  rect(x, y, w, hgt, corner, linear([x + w, y], [x + w * 0.25, y + hgt], [0, tone(27, shade + 18)], [0.4, tone(20, shade + 5)], [1, tone(13, shade - 13)]));
  g.save();
  g.beginPath();
  g.roundRect(x, y, w, hgt, corner);
  g.clip();
  // A polished shell mirrors the softbox in a narrow hard streak. A rough one spreads it into a haze.
  const center = x + w * (0.92 - angle * 0.34);
  const spread = 16 + look.rough * 92;
  const slant = 34 + (1 - angle) * 40;
  const sheen = (0.12 + 0.88 * gloss ** 1.5) * (0.3 + look.key * 0.62);
  const edge = 0.5 - 0.42 * gloss;
  const white = (alpha: number) => `rgb(255 250 240 / ${alpha})`;
  g.fillStyle = linear([center - spread, y + slant * 0.2], [center + spread, y + slant], [0, white(0)], [edge, white(sheen * 0.25)], [0.5, white(sheen)], [1 - edge, white(sheen * 0.25)], [1, white(0)]);
  g.fillRect(x, y, w, hgt);
  // A glossy shell shows the horizon of the studio in its lower half.
  g.fillStyle = linear([0, y + hgt * 0.62], [0, y + hgt], [0, `rgb(20 6 0 / ${gloss * 0.34})`], [0.5, 'rgb(20 6 0 / 0)'], [1, `rgb(255 214 170 / ${gloss * 0.2})`]);
  g.fillRect(x, y + hgt * 0.62, w, hgt * 0.38);
  // Moulded grain for the matte end. The spots sit on a fixed pattern, so they never flicker.
  g.fillStyle = `rgb(30 8 0 / ${look.rough ** 2 * 0.34})`;
  for (let i = 0; i < 620; i++) g.fillRect(x + ((i * 0.618034) % 1) * w, y + ((i * 0.754878) % 1) * hgt, 1.3, 1.3);
  g.restore();
  // The bevel catches the key light on top and the cool rim light on the far side.
  g.lineWidth = 1.6 + look.bevel * 2;
  g.beginPath();
  g.roundRect(x + 1.5, y + 1.5, w - 3, hgt - 3, Math.max(2, corner - 1.5));
  g.strokeStyle = linear([x + w, y], [x + w * 0.45, y + hgt * 0.7], [0, `rgb(255 246 226 / ${0.25 + look.key * 0.7})`], [1, 'rgb(255 246 226 / 0)']);
  g.stroke();
  g.strokeStyle = linear([x, 0], [x + 46, 0], [0, `rgb(120 205 255 / ${look.rim})`], [1, 'rgb(120 205 255 / 0)']);
  g.stroke();

  // Speaker grille.
  const inner = Math.max(5, corner - 8);
  rect(x + 12, y + 12, 118, 118, inner, '#141c25');
  const grille = { x: x + 71, y: y + 71 };
  const metal = (light: number) => `hsl(210 ${14 - look.metal * 6}% ${light}%)`;
  const flash = 34 + look.metal * (38 + look.key * 24);
  const ring = g.createConicGradient(heading, grille.x, grille.y);
  for (const [at, light] of [[0, flash], [0.12, 30], [0.36, 22 + look.metal * 26], [0.5, flash * 0.86], [0.64, 22 + look.metal * 20], [0.88, 30], [1, flash]] as const) ring.addColorStop(at, metal(light));
  disc(grille.x, grille.y, 53, ring);
  disc(grille.x, grille.y, 47, '#0a0f14');
  for (let gx = -42; gx <= 42; gx += 7) {
    for (let gy = -42; gy <= 42; gy += 7) {
      if (Math.hypot(gx, gy) > 43) continue;
      const lit = (gx * Math.cos(heading) + gy * Math.sin(heading)) / -86 + 0.5;
      disc(grille.x + gx, grille.y + gy, 2.1, metal(20 + look.metal * (18 + lit * (20 + look.key * 26))));
    }
  }

  // Control panel, display and dial.
  const panelX = x + 140;
  const panelW = w - 152;
  const middle = panelX + panelW / 2;
  const dialY = y + 93;
  rect(panelX, y + 12, panelW, 118, inner, '#1a232d');
  rect(panelX + 8, y + 20, panelW - 16, 34, 4, `hsl(88 ${20 + look.glow * 40}% ${5 + look.glow * 9}%)`);
  g.save();
  g.shadowColor = `rgb(${LIME})`;
  g.shadowBlur = look.glow * 24;
  g.fillStyle = `hsl(82 ${50 + look.glow * 38}% ${38 + look.glow * 34}%)`;
  g.font = '700 17px Consolas, monospace';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText('102.4', middle, y + 37.5);
  g.restore();
  // Glass over the display.
  rect(panelX + 8, y + 20, panelW - 16, 34, 4, linear([panelX + panelW, y + 14], [panelX + panelW * 0.45, y + 58], [0, `rgb(255 255 255 / ${0.1 + look.key * 0.26})`], [0.42, 'rgb(255 255 255 / 0.04)'], [0.43, 'rgb(255 255 255 / 0)']));

  const dial = Math.min(14 + look.dial * 17, panelW / 2 - 5);
  const halo = dial + 10 + look.glow * 46;
  g.save();
  g.globalCompositeOperation = 'lighter';
  disc(middle, dialY, halo, radial(middle, dialY, halo, [0, `rgb(${LIME} / ${look.glow * 0.8})`], [dial / halo, `rgb(${LIME} / ${look.glow * 0.5})`], [1, `rgb(${LIME} / 0)`]));
  g.restore();
  disc(middle, dialY, dial, `hsl(82 ${40 + look.glow * 46}% ${30 + look.glow * 36}%)`);
  disc(middle, dialY, dial * 0.76, linear([middle + dial, dialY - dial], [middle - dial, dialY + dial], [0, `hsl(90 20% ${22 + look.key * 24}%)`], [0.55, '#1a2412'], [1, '#0d1309']));
  g.strokeStyle = '#d7ff83';
  g.lineWidth = 3;
  g.lineCap = 'round';
  g.beginPath();
  g.moveTo(middle, dialY - dial * 0.62);
  g.lineTo(middle, dialY - dial * 0.3);
  g.stroke();

  // The size on disk stays visible as a dashed outline while an edit changes it.
  const saved = { x: -bodyWidth(disk) / 2, mast: mastHeight(disk) };
  if (Math.abs(saved.x - x) < 0.5 && Math.abs(saved.mast - mast) < 0.5) return;
  g.setLineDash([4, 5]);
  g.lineCap = 'butt';
  g.lineWidth = 1.5;
  g.strokeStyle = cssVar('--stage-text');
  g.globalAlpha = 0.6;
  g.beginPath();
  g.roundRect(saved.x, y, -saved.x * 2, hgt, 6 + disk.bevel * 26);
  g.moveTo(saved.x + 35, y);
  g.lineTo(saved.x + 35, y - saved.mast);
  g.moveTo(saved.x + 28, y - saved.mast);
  g.lineTo(saved.x + 42, y - saved.mast);
  g.stroke();
  g.setLineDash([]);
  g.globalAlpha = 1;
}
