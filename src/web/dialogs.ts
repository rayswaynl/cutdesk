import { h, icon, type Child } from './dom';
import { t, type Key } from './i18n';
import { button } from './viewers/common';

/** Native modal dialog: the browser handles focus, Escape and the inert background. */
export function openDialog(className: string, title: string, ...content: Child[]): HTMLDialogElement {
  const dialog = h(
    'dialog',
    { class: className, 'aria-label': title },
    h('header', { class: 'dialog-head' }, h('h2', null, title), button(t('app.close'), () => dialog.close(), { icon: 'close', iconOnly: true })),
    h('div', { class: 'dialog-body' }, ...content),
  );
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

const SHORTCUTS: Array<[string[], Key]> = [
  [['Space'], 'keys.play'],
  [['A', 'B'], 'keys.ab'],
  [['←', '→'], 'keys.step'],
  [['1', '2', '3'], 'keys.variant'],
  [['P'], 'keys.pin'],
  [['W'], 'keys.wire'],
  [['R'], 'keys.reset'],
  [['Esc'], 'keys.escape'],
  [['?'], 'keys.help'],
];

export function openShortcuts(): void {
  openDialog(
    'dialog',
    t('keys.title'),
    h('dl', { class: 'keys' }, SHORTCUTS.map(([keys, label]) => h('div', null, h('dt', null, keys.map((key) => h('kbd', null, key))), h('dd', null, t(label))))),
  );
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;
const toastRegion = h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' });

export function toast(message: string, options: { tone?: 'ok' | 'error'; action?: [string, () => void] } = {}): void {
  if (!toastRegion.isConnected) document.body.append(toastRegion);
  clearTimeout(toastTimer);
  const clear = () => toastRegion.replaceChildren();
  toastRegion.replaceChildren(
    h(
      'div',
      { class: 'toast', data: { tone: options.tone ?? 'ok' } },
      h('span', null, message),
      options.action &&
        button(options.action[0], () => {
          clear();
          options.action![1]();
        }),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': t('app.close'), onclick: clear }, icon('close')),
    ),
  );
  toastTimer = setTimeout(clear, options.action || options.tone === 'error' ? 8000 : 4000);
}
