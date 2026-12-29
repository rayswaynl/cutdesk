import { stamp } from '../../shared/timing';
import { clamp, h, icon, safeUrl, type Child, type IconName } from '../dom';
import { t } from '../i18n';
import type { Annotation, AssetDetail, AssetVersion, FileEntry, SseEvent, StageId } from '../types';
import type { VariantAction } from '../api';

export interface Take {
  version: AssetVersion;
  file: FileEntry;
}

export interface NumberedNote {
  number: number;
  note: Annotation;
}

/** `version` and `fileName` name the take that was clicked, when that can differ from the selected one. */
export type NoteDraft = Pick<Annotation, 'kind'> & Partial<Pick<Annotation, 'x' | 'y' | 'x2' | 'y2' | 'point3d' | 'timeSec' | 'frame' | 'fps' | 'endSec' | 'version' | 'fileName'>>;

/** Everything a viewer may read or ask for. The workspace owns all state. */
export interface ViewerContext {
  asset: AssetDetail;
  stage: StageId;
  take: Take;
  /** Older and newer side of the current comparison. `a` is null with a single version. */
  a: Take | null;
  b: Take;
  compare: boolean;
  locked: boolean;
  notes: NumberedNote[];
  selectedNote: string | null;
  draft: NoteDraft | null;
  variant: string | null;
  selectNote(id: string | null): void;
  startNote(draft: NoteDraft): void;
  selectVersion(version: number): void;
  setCompare(on: boolean): void;
  setVariant(label: string): void;
  pickVariant(label: string, action: VariantAction): void;
  toast(message: string, tone?: 'ok' | 'error'): void;
}

export interface Viewer {
  el: HTMLElement;
  inspector?: HTMLElement;
  update(ctx: ViewerContext): void;
  /** Bring a note into view after it was chosen in the list. */
  focus?(note: Annotation): void;
  key?(event: KeyboardEvent): boolean;
  onEvent?(event: SseEvent): void;
  /** The live stream came back, so events may have been missed. */
  onReconnect?(): void;
  dispose(): void;
}

export type ViewerFactory = (ctx: ViewerContext) => Viewer;

export const versionTag = (version: number): string => `v${version}`;

export interface Frame {
  el: HTMLElement;
  stage: HTMLElement;
  tools: HTMLElement;
  setTitle(ctx: ViewerContext): void;
  setCorner(...content: Child[]): void;
  /** Shows a message over the stage. Call without arguments to clear it. */
  message(tone?: 'busy' | 'error', text?: string, file?: FileEntry): void;
}

export function createFrame(className: string): Frame {
  const id = h('div', { class: 'stage-id' });
  const corner = h('div', { class: 'stage-corner' });
  const notice = h('div', { class: 'stage-message', role: 'status', hidden: true });
  const stage = h('div', { class: `stage ${className}` }, id, corner, notice);
  const tools = h('div', { class: 'tools' });
  return {
    el: h('div', { class: 'viewer' }, stage, tools),
    stage,
    tools,
    setTitle: ({ take, compare, a, b }) =>
      id.replaceChildren(
        h('span', { class: 'stage-file' }, take.file.name),
        h('span', { class: 'chip' }, compare && a ? `${versionTag(a.version.version)} | ${versionTag(b.version.version)}` : versionTag(take.version.version)),
      ),
    setCorner: (...content) => corner.replaceChildren(h('span', null, ...content)),
    message: (tone, text, file) => {
      notice.hidden = !tone;
      notice.dataset.tone = tone ?? '';
      notice.replaceChildren(h('p', null, text ?? ''), file && tone === 'error' ? fileLink(file) : '');
    },
  };
}

export function fileLink(file: FileEntry, label = t('viewer.openFile')): HTMLElement {
  return h('a', { class: 'btn', href: safeUrl(file.url) || undefined, target: '_blank', rel: 'noopener' }, icon('external'), label);
}

export function button(label: string, onclick: () => void, options: { icon?: IconName; pressed?: boolean; class?: string; title?: string; iconOnly?: boolean } = {}): HTMLButtonElement {
  return h(
    'button',
    {
      type: 'button',
      class: `btn ${options.class ?? ''}`.trim(),
      onclick,
      title: options.title ?? (options.iconOnly ? label : undefined),
      'aria-label': options.iconOnly ? label : undefined,
      'aria-pressed': options.pressed === undefined ? undefined : String(options.pressed),
    },
    options.icon && icon(options.icon),
    !options.iconOnly && h('span', null, label),
  );
}

export const press = (el: HTMLElement, on: boolean): void => el.setAttribute('aria-pressed', String(on));

export interface Segmented<T extends string> {
  el: HTMLElement;
  set(value: T): void;
}

export function segmented<T extends string>(label: string, options: Array<[T, string]>, value: T, onpick: (value: T) => void): Segmented<T> {
  const buttons = options.map(([id, text]) => h('button', { type: 'button', 'aria-pressed': String(id === value), onclick: () => onpick(id) }, text));
  return {
    el: h('div', { class: 'segmented', role: 'group', 'aria-label': label }, buttons),
    set: (next) => buttons.forEach((el, i) => press(el, options[i]![0] === next)),
  };
}

/** Numbered pins, updated in place so keyboard focus survives a refresh. */
export class PinLayer {
  readonly el = h('div', { class: 'pin-layer' });
  private pins = new Map<string, HTMLButtonElement>();
  private draftPin = h('span', { class: 'pin pin-draft', 'aria-hidden': 'true' }, '+');

  sync(ctx: ViewerContext): void {
    const seen = new Set<string>();
    for (const { note, number } of ctx.notes) {
      seen.add(note.id);
      let pin = this.pins.get(note.id);
      if (!pin) {
        pin = h('button', { type: 'button', class: 'pin' });
        this.pins.set(note.id, pin);
        this.el.append(pin);
      }
      const selected = ctx.selectedNote === note.id && !ctx.draft;
      pin.onclick = (event) => {
        event.stopPropagation();
        ctx.selectNote(note.id);
      };
      pin.textContent = String(number);
      pin.title = note.text;
      pin.dataset.verdict = note.verdict;
      pin.classList.toggle('is-resolved', note.resolved);
      pin.setAttribute('aria-label', `${t('note.jump', { n: number })}: ${note.text}`);
      press(pin, selected);
    }
    for (const [id, pin] of this.pins) {
      if (seen.has(id)) continue;
      pin.remove();
      this.pins.delete(id);
    }
    if (ctx.draft) this.el.append(this.draftPin);
    else this.draftPin.remove();
  }

  /** Pixels inside the layer, or null to hide the pin. */
  place(id: string, at: { x: number; y: number } | null, faded = false): void {
    const pin = id === 'draft' ? this.draftPin : this.pins.get(id);
    if (!pin) return;
    pin.classList.toggle('is-hidden', !at);
    pin.classList.toggle('is-behind', faded);
    if (at) pin.style.transform = `translate(-50%, -50%) translate(${at.x.toFixed(1)}px, ${at.y.toFixed(1)}px)`;
  }
}

/** Largest rectangle with the media's aspect ratio inside a container. */
export function containRect(width: number, height: number, mediaWidth: number, mediaHeight: number): { x: number; y: number; width: number; height: number } {
  const scale = Math.min(width / (mediaWidth || 1), height / (mediaHeight || 1));
  const w = mediaWidth * scale;
  const hgt = mediaHeight * scale;
  return { x: (width - w) / 2, y: (height - hgt) / 2, width: w, height: hgt };
}

/** Vertical compare divider, usable by pointer and arrow keys. Reports a 0..1 position. */
export function createDivider(label: string, host: () => DOMRect, onmove: (at: number) => void): { el: HTMLElement; set(at: number): void } {
  let position = 0.5;
  const el = h('div', { class: 'divider', role: 'slider', tabindex: 0, 'aria-label': label, 'aria-valuemin': 0, 'aria-valuemax': 100 }, h('span', { class: 'divider-grip', 'aria-hidden': 'true' }, 'A', h('i'), 'B'));
  const set = (at: number) => {
    position = Math.min(1, Math.max(0, at));
    el.style.left = `${position * 100}%`;
    el.setAttribute('aria-valuenow', String(Math.round(position * 100)));
    onmove(position);
  };
  el.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    event.stopPropagation();
    el.focus({ preventScroll: true });
    el.setPointerCapture(event.pointerId);
  });
  el.addEventListener('pointermove', (event) => {
    if (!el.hasPointerCapture(event.pointerId)) return;
    const box = host();
    set((event.clientX - box.left) / box.width);
  });
  el.addEventListener('click', (event) => event.stopPropagation());
  el.addEventListener('keydown', (event) => {
    const step = { ArrowLeft: -0.02, ArrowRight: 0.02 }[event.key];
    if (!step) return;
    event.preventDefault();
    event.stopPropagation();
    set(position + step);
  });
  return { el, set };
}

/** Numbered markers on a time axis, shared by the video timeline and the waveforms. */
export function timeMarkers(ctx: ViewerContext, total: number, jump: (note: Annotation) => void): HTMLElement[] {
  if (!total) return [];
  return ctx.notes
    .filter(({ note }) => note.timeSec !== undefined)
    .map(({ note, number }) => {
      const at = stamp(note);
      return h(
        'button',
        {
          type: 'button',
          class: `marker ${note.resolved ? 'is-resolved' : ''}`,
          data: { verdict: note.verdict },
          style: { left: `${clamp(note.timeSec! / total, 0, 1) * 100}%` },
          'aria-label': `${t('note.jump', { n: number })}, ${at}`,
          'aria-pressed': String(ctx.selectedNote === note.id),
          title: `${at} · ${note.text}`,
          onclick: () => {
            ctx.selectNote(note.id);
            jump(note);
          },
        },
        number,
      );
    });
}
