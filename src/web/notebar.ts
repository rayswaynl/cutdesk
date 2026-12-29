import { h, icon } from './dom';
import { t, type Key } from './i18n';
import { coordinates } from './inspector';
import { kindOf } from './queue';
import { state, type Selection } from './state';
import type { Annotation } from './types';
import { button, segmented, versionTag, type NoteDraft } from './viewers/common';

interface NoteBarActions {
  save(text: string, verdict: Annotation['verdict']): Promise<void>;
  cancel(): void;
  resolve(note: Annotation): void;
}

/** The strip under the viewer: a hint, the selected note, or the composer for a new one. */
export function createNoteBar(actions: NoteBarActions): { el: HTMLElement; update(picked: Selection | null): void } {
  const el = h('div', { class: 'notebar' });
  let composing: NoteDraft | null = null;
  let collapsed = false;

  function compose(draft: NoteDraft): void {
    let verdict: Annotation['verdict'] = 'change';
    let saving = false;
    const text = h('textarea', { rows: 2, placeholder: t('note.placeholder'), 'aria-label': t('note.new'), maxlength: 4000 });
    const kinds = segmented<Annotation['verdict']>(
      t('note.verdict'),
      (['change', 'keep', 'reject'] as const).map((id) => [id, t(`verdict.${id}`)]),
      verdict,
      (next) => {
        verdict = next;
        kinds.set(next);
      },
    );
    const submit = async () => {
      if (!text.value.trim() || saving) return text.focus();
      saving = save.disabled = true;
      await actions.save(text.value.trim(), verdict);
      saving = save.disabled = false;
    };
    const save = button(t('note.save'), () => void submit(), { class: 'btn-primary' });
    text.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      void submit();
    });
    el.className = 'notebar is-composing';
    el.replaceChildren(
      h('div', { class: 'composer-head' }, h('strong', null, t('note.new')), h('span', { class: 'mono' }, coordinates(draft))),
      text,
      h('div', { class: 'composer-foot' }, kinds.el, h('span', { class: 'spacer' }), button(t('note.cancel'), actions.cancel), save),
    );
    text.focus({ preventScroll: true });
    el.scrollIntoView({ block: 'nearest' });
  }

  function update(picked: Selection | null): void {
    el.hidden = !picked;
    if (!picked) {
      composing = null;
      return;
    }
    // The composer stays untouched while its draft is open, so live updates never eat typed text.
    if (state.draft) {
      if (composing !== state.draft) compose(state.draft);
      composing = state.draft;
      return;
    }
    composing = null;
    const entry = picked.notes.find(({ note }) => note.id === state.note);
    const locked = picked.version.locked;
    const kind = kindOf(picked.version);
    const hint = locked ? t('note.locked', { v: versionTag(picked.version.version) }) : t((`note.empty.${kind}` in HINTS ? `note.empty.${kind}` : 'note.empty.other') as Key);
    const label = t(collapsed ? 'note.expand' : 'note.collapse');
    el.className = `notebar ${collapsed ? 'is-collapsed' : ''}`;
    el.replaceChildren(
      ...(entry
        ? [
            h('span', { class: 'note-number is-active', data: { verdict: entry.note.verdict } }, entry.number),
            h('div', { class: 'notebar-text' }, h('p', null, entry.note.text), h('span', { class: 'mono' }, `${entry.note.author} · ${coordinates(entry.note)}`)),
            locked || collapsed ? '' : button(t(entry.note.resolved ? 'note.reopen' : 'note.resolve'), () => actions.resolve(entry.note), { icon: 'check' }),
          ]
        : [h('span', { class: 'notebar-icon' }, icon(locked ? 'lock' : 'note')), h('div', { class: 'notebar-text' }, h('p', null, hint))]),
      h(
        'button',
        {
          type: 'button',
          class: 'icon-btn notebar-toggle',
          'aria-label': label,
          title: label,
          'aria-expanded': String(!collapsed),
          onclick: () => {
            collapsed = !collapsed;
            update(picked);
            el.querySelector<HTMLElement>('.notebar-toggle')?.focus();
          },
        },
        icon('chevron'),
      ),
    );
  }

  return { el, update };
}

const HINTS = { 'note.empty.model': 1, 'note.empty.video': 1, 'note.empty.audio': 1, 'note.empty.image': 1, 'note.empty.variants': 1, 'note.empty.tuner': 1 };
