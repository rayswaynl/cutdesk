/** Safe DOM helpers. Text always lands in text nodes, never in parsed HTML. */
export type Child = Node | string | number | false | null | undefined | Child[];

type Handler = (event: never) => void;
export interface Props {
  class?: string;
  style?: Record<string, string>;
  data?: Record<string, string>;
  [name: string]: unknown;
}

function append(parent: Node, children: Child[]): void {
  for (const child of children) {
    if (child === false || child === null || child === undefined) continue;
    if (Array.isArray(child)) append(parent, child);
    else parent.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

const AS_PROPERTY = new Set(['value', 'checked', 'indeterminate', 'muted', 'srcObject']);

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props?: Props | null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null) continue;
    if (name === 'class') el.className = String(value);
    else if (name === 'style') for (const [k, v] of Object.entries(value as Record<string, string>)) el.style.setProperty(k, v);
    else if (name === 'data') Object.assign(el.dataset, value);
    else if (name.startsWith('on') && typeof value === 'function') el.addEventListener(name.slice(2), value as Handler as EventListener);
    else if (AS_PROPERTY.has(name)) (el as unknown as Record<string, unknown>)[name] = value;
    else if (typeof value === 'boolean' && !name.startsWith('aria-')) el.toggleAttribute(name, value);
    else el.setAttribute(name, String(value));
  }
  append(el, children);
  // A <select> only accepts its value once the options exist.
  if (tag === 'select' && props?.value !== undefined) (el as HTMLSelectElement).value = String(props.value);
  return el;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

export function svg(tag: string, attrs: Record<string, string | number> = {}, ...children: Node[]): SVGElement {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, String(value));
  el.append(...children);
  return el;
}

export function fill(el: Element, ...children: Child[]): void {
  const next = document.createDocumentFragment();
  append(next, children);
  el.replaceChildren(next);
}

const ICONS = {
  model: 'M12 2 2 7v10l10 5 10-5V7L12 2ZM2 7l10 5 10-5M12 12v10M7 4.5l10 5',
  video: 'M3 5h18v14H3z M9 9l6 3-6 3z',
  audio: 'M3 10v4m4-8v12m5-15v18m5-14v10m4-7v4',
  image: 'M3 4h18v16H3zM3 16l5-5 5 5 3-3 5 5M15.5 8.5h.01',
  web: 'M3 5h18v14H3zM3 9h18M6 7h.01M9 7h.01',
  tuner: 'M3 7h5m5 0h8M3 17h10m5 0h3M8 4h5v6H8zM13 14h5v6h-5z',
  doc: 'M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h6',
  variants: 'M2 5h4v14H2zM10 5h4v14h-4zM18 5h4v14h-4z',
  check: 'm5 12.5 4.5 4.5L19 7.5',
  close: 'M6 6l12 12M18 6 6 18',
  search: 'M10.5 4a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13ZM15.5 15.5 21 21',
  sun: 'M12 8a4 4 0 1 1 0 8 4 4 0 0 1 0-8ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4M17.6 17.6 19 19M19 5l-1.4 1.4M6.4 17.6 5 19',
  moon: 'M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z',
  export: 'M12 15V3m-5 5 5-5 5 5M4 14v7h16v-7',
  list: 'M4 6h16M4 12h16M4 18h10',
  more: 'M4 12a1 1 0 1 0 2 0 1 1 0 1 0-2 0Zm7 0a1 1 0 1 0 2 0 1 1 0 1 0-2 0Zm7 0a1 1 0 1 0 2 0 1 1 0 1 0-2 0Z',
  lock: 'M6 11h12v10H6zM8.5 11V7.5a3.5 3.5 0 0 1 7 0V11',
  trash: 'M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13',
  note: 'M4 4h16v12H10l-6 5z',
  copy: 'M9 9h12v12H9zM15 5V3H3v12h2',
  chevron: 'm6 9 6 6 6-6',
  play: 'M7 4.5v15l12-7.5z',
  pause: 'M8 5v14M16 5v14',
  loop: 'M4 12V9a3 3 0 0 1 3-3h12m-3-3 3 3-3 3M20 12v3a3 3 0 0 1-3 3H5m3 3-3-3 3-3',
  sound: 'M4 9.5v5h4l5 4v-13l-5 4zM16.5 9a4 4 0 0 1 0 6',
  mute: 'M4 9.5v5h4l5 4v-13l-5 4zM17 9.5l5 5m0-5-5 5',
  external: 'M14 4h6v6M20 4l-9 9M18 14v6H4V6h6',
  help: 'M9 9a3 3 0 1 1 4.2 2.8c-.8.4-1.2 1-1.2 2M12 17.5h.01M12 2.5a9.5 9.5 0 1 1 0 19 9.5 9.5 0 0 1 0-19Z',
  pin: 'M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11ZM12 7.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5Z',
  measure: 'M3 15 15 3l6 6L9 21zM7 11l2 2M10 8l3 3M13 5l2 2',
  box: 'M4 4h4M4 4v4M20 4h-4m4 0v4M4 20h4m-4 0v-4m16 4h-4m4 0v-4',
  keyboard: 'M2 6h20v12H2zM6 10h.01M10 10h.01M14 10h.01M18 10h.01M8 14h8',
} as const;

export type IconName = keyof typeof ICONS;

export function icon(name: IconName): SVGElement {
  return svg(
    'svg',
    { viewBox: '0 0 24 24', class: 'icon', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' },
    svg('path', { d: ICONS[name] }),
  );
}

export function logo(): SVGElement {
  return svg('svg', { viewBox: '0 0 36 36', class: 'logo', fill: 'currentColor', 'aria-hidden': 'true' }, svg('path', { d: 'M11 3h23l-5 8H15L7 25 2 17zm5 12h10l-4 6H12zM9 29l3-5h19l-5 8H7z' }));
}

/** Only same-origin http(s) paths may reach src or href. */
export function safeUrl(raw: string): string {
  try {
    const url = new URL(raw, location.origin);
    return url.origin === location.origin && url.protocol.startsWith('http') ? url.pathname + url.search : '';
  } catch {
    return '';
  }
}

export function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
}

/** MM:SS.mmm */
export function timecode(seconds: number): string {
  const ms = Math.max(0, Math.round((Number.isFinite(seconds) ? seconds : 0) * 1000));
  const pad = (n: number, w: number) => String(n).padStart(w, '0');
  return `${pad(Math.floor(ms / 60000), 2)}:${pad(Math.floor(ms / 1000) % 60, 2)}.${pad(ms % 1000, 3)}`;
}

/** Replaces content but keeps keyboard focus on the element with the same data-key. */
export function repaint(el: HTMLElement, ...children: Child[]): void {
  const active = document.activeElement;
  const key = active instanceof HTMLElement && el.contains(active) ? active.dataset.key : undefined;
  fill(el, ...children);
  if (key) el.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
}
