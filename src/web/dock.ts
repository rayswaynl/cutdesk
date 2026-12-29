import { h, icon } from './dom';
import { formatDate, getLocale, t } from './i18n';
import { state, type Selection } from './state';
import type { Decision } from './types';
import { button, versionTag } from './viewers/common';

interface DockActions {
  decide(status: Decision['status']): void;
}

/** Verdict controls. Built once per mode so a live update never interrupts typing. */
export function createDock(actions: DockActions): { el: HTMLElement; update(picked: Selection | null): void; complain(): void } {
  const el = h('footer', { class: 'dock' });
  let mode = '';
  let summary: HTMLTextAreaElement | null = null;
  let hint: HTMLElement | null = null;
  let buttons: HTMLButtonElement[] = [];

  function openControls(): void {
    const field = h('textarea', { rows: 2, class: 'dock-summary', 'aria-label': t('dock.summary'), placeholder: t('dock.placeholder'), maxlength: 4000, value: state.summary, oninput: () => (state.summary = field.value) });
    summary = field;
    hint = h('p', { class: 'dock-hint', role: 'status' });
    buttons = [
      button(t('dock.approve'), () => actions.decide('approved'), { icon: 'check', class: 'btn-primary dock-approve' }),
      button(t('dock.revise'), () => actions.decide('changes'), { class: 'dock-revise' }),
      button(t('dock.reject'), () => actions.decide('rejected'), { class: 'btn-danger dock-reject' }),
    ];
    el.replaceChildren(field, h('div', { class: 'dock-actions' }, buttons), hint);
  }

  function lockedBanner({ version }: Selection): void {
    summary = hint = null;
    buttons = [];
    const { decision } = version;
    el.replaceChildren(
      h(
        'div',
        { class: 'lock-banner' },
        icon('lock'),
        h(
          'div',
          null,
          h('strong', null, t('dock.locked')),
          h('p', null, t('dock.lockedBody', { v: versionTag(version.version) })),
          decision && h('p', { class: 'mono' }, `${decision.author} · ${formatDate(decision.createdAt)}`),
        ),
        h('span', { class: 'badge', data: { tone: 'ok' } }, t('dock.lock')),
      ),
    );
  }

  return {
    el,
    update(picked) {
      el.hidden = !picked;
      if (!picked) return;
      const { version, asset } = picked;
      const next = `${getLocale()}|${version.locked ? `locked-${asset.id}-${version.version}` : 'open'}`;
      if (next !== mode) {
        mode = next;
        if (version.locked) lockedBanner(picked);
        else openControls();
      }
      if (version.locked) return;
      if (summary && summary.value !== state.summary) summary.value = state.summary;
      if (hint) {
        const v = versionTag(version.version);
        hint.classList.remove('is-warning');
        hint.textContent = version.route !== 'variants' ? t('dock.hint', { v })
          : state.variant ? t('dock.hintVariant', { label: state.variant, v }) : t('variants.ambiguous');
      }
      const needsPick = version.route === 'variants' && !state.variant;
      for (const el of buttons) el.disabled = state.deciding || (needsPick && !el.classList.contains('dock-reject'));
    },
    complain() {
      if (hint) {
        hint.textContent = t('dock.needNote');
        hint.classList.add('is-warning');
      }
      summary?.focus();
    },
  };
}
