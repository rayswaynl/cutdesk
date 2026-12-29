import { labelOf, uniqueVariant } from '../../shared/variants';
import { h, safeUrl } from '../dom';
import { t } from '../i18n';
import { button, createFrame, press, type Viewer, type ViewerContext } from './common';

export function createViewer(initial: ViewerContext): Viewer {
  let ctx = initial;
  let drawn = '';
  let cards: Array<{ label: string; el: HTMLElement; focus: HTMLButtonElement }> = [];
  const frame = createFrame('stage-variants');
  const grid = h('div', { class: 'variants' });
  frame.stage.append(grid);
  const rejectButton = button(t('variants.rejectAll'), () => ctx.pickVariant(ctx.variant ?? labelOf(ctx.take.file), 'reject_all'), { class: 'btn-danger' });
  frame.tools.append(h('span', { class: 'tools-hint' }, t('variants.hint')), h('span', { class: 'spacer' }), rejectButton);

  function build(): void {
    cards = ctx.take.version.files.map((file, i) => {
      const label = labelOf(file);
      const focus = h(
        'button',
        { type: 'button', class: 'variant-focus', 'aria-label': t('variants.focus', { label }), onclick: () => ctx.setVariant(label) },
        h('span', { class: 'variant-image' }, h('img', { src: safeUrl(file.url), alt: label, draggable: 'false' }), h('kbd', null, i + 1), h('span', { class: 'variant-flag' }, t('variants.winner'))),
        h('span', { class: 'variant-name' }, label),
        h('span', { class: 'variant-why' }, file.rationale ?? ''),
      );
      const el = h(
        'article',
        { class: 'variant' },
        focus,
        h(
          'div',
          { class: 'variant-actions' },
          button(t('variants.pick'), () => ctx.pickVariant(label, 'approve'), { class: 'btn-primary' }),
          button(t('variants.revise'), () => ctx.pickVariant(label, 'revise')),
        ),
      );
      if (!uniqueVariant(ctx.take.version.files, label)) {
        el.title = t('variants.ambiguous');
        el.querySelectorAll('button').forEach(button => { button.disabled = true; });
      }
      return { label, el, focus };
    });
    grid.style.setProperty('--count', String(Math.min(cards.length, 3)));
    grid.replaceChildren(...cards.map((card) => card.el));
  }

  function sync(): void {
    frame.setTitle(ctx);
    frame.setCorner(t('variants.count', { n: ctx.take.version.files.length }));
    const key = ctx.take.version.files.map((file) => `${file.url}|${labelOf(file)}`).join();
    if (key !== drawn) {
      drawn = key;
      build();
    }
    const { files, decision } = ctx.take.version;
    const winner = decision && decision.status !== 'rejected' && uniqueVariant(files, decision.selectedVariant)
      ? decision.selectedVariant : undefined;
    for (const { label, el, focus } of cards) {
      press(focus, ctx.variant === label);
      el.classList.toggle('is-focused', ctx.variant === label);
      el.classList.toggle('is-winner', winner === label);
      el.classList.toggle('is-out', decision?.status === 'rejected' || (winner !== undefined && winner !== label));
      el.querySelector<HTMLElement>('.variant-actions')!.hidden = ctx.locked;
    }
    frame.tools.hidden = ctx.locked;
  }
  sync();

  return {
    el: frame.el,
    update(next) {
      ctx = next;
      sync();
    },
    key(event) {
      const card = cards[Number(event.key) - 1];
      if (!card || card.focus.disabled) return false;
      ctx.setVariant(card.label);
      card.focus.focus({ preventScroll: true });
      return true;
    },
    dispose: () => {},
  };
}
