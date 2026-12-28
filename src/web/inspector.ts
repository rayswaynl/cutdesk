import { formatBytes, h, icon, repaint, timecode } from './dom';
import { formatDate, t, type Key } from './i18n';
import { state, type Selection } from './state';
import type { Annotation } from './types';
import { versionTag, type NumberedNote } from './viewers/common';
import { statusLabel } from './queue';

interface InspectorActions {
  jump(note: Annotation): void;
  resolve(note: Annotation): void;
  remove(note: Annotation): void;
  panel(panel: 'notes' | 'details'): void;
}

/** Where a note points, in the units an agent needs. */
export function coordinates(note: Pick<Annotation, 'kind'> & Partial<Annotation>): string {
  const percent = (n: number) => `${(n * 100).toFixed(1)}%`;
  const parts: string[] = [];
  if (note.timeSec !== undefined) parts.push(timecode(note.timeSec) + (note.endSec !== undefined ? ` - ${timecode(note.endSec)}` : ''));
  if (note.point3d) parts.push(note.point3d.map((n) => n.toFixed(3)).join(', '));
  if (note.x !== undefined && note.y !== undefined) {
    parts.push(note.x2 !== undefined && note.y2 !== undefined ? `${percent(note.x)}, ${percent(note.y)} - ${percent(note.x2)}, ${percent(note.y2)}` : `${percent(note.x)}, ${percent(note.y)}`);
  }
  if (note.selector) parts.push(note.selector);
  return parts.join(' · ');
}

export function renderInspector(el: HTMLElement, picked: Selection | null, actions: InspectorActions): void {
  el.dataset.panel = state.panel;
  if (!picked) return repaint(el);
  const { version, take, notes } = picked;
  const tag = versionTag(version.version);
  const open = notes.filter(({ note }) => !note.resolved).length;
  const { decision } = version;
  const facts: Array<[Key, string | undefined]> = [
    ['panel.author', version.author],
    ['panel.date', formatDate(version.createdAt)],
    ['panel.file', take.file.name],
    ['panel.size', formatBytes(take.file.sizeBytes)],
    ['panel.dimensions', take.file.width && take.file.height ? `${take.file.width} × ${take.file.height} px` : undefined],
    ['panel.duration', take.file.durationSec ? timecode(take.file.durationSec) : undefined],
  ];

  const tab = (panel: 'notes' | 'details', label: string, count?: number) =>
    h('button', { type: 'button', data: { key: `panel-${panel}` }, 'aria-pressed': String(state.panel === panel), onclick: () => actions.panel(panel) }, label, count !== undefined && h('span', { class: 'count' }, count));

  repaint(
    el,
    h('div', { class: 'panel-tabs' }, tab('notes', t('panel.notes'), open), tab('details', t('panel.details'))),
    h(
      'section',
      { class: 'panel-details' },
      h('div', { class: 'panel-head' }, h('h2', null, t('panel.agentNote')), h('span', { class: 'chip' }, tag)),
      h('p', { class: 'agent-note' }, version.note || t('panel.noAgentNote')),
      decision &&
        h(
          'div',
          { class: 'verdict-card', data: { status: decision.status } },
          h('div', { class: 'verdict-head' }, statusLabel(decision.status), h('span', { class: 'mono' }, formatDate(decision.createdAt))),
          decision.selectedVariant && h('strong', null, t('panel.picked', { label: decision.selectedVariant })),
          decision.summary && h('p', null, decision.summary),
        ),
      h(
        'dl',
        { class: 'facts' },
        facts.filter(([, value]) => value).map(([key, value]) => h('div', null, h('dt', null, t(key)), h('dd', null, value))),
        Object.entries(version.meta ?? {}).map(([key, value]) => h('div', null, h('dt', null, key), h('dd', null, String(value)))),
      ),
    ),
    h(
      'section',
      { class: 'panel-notes' },
      h('div', { class: 'panel-head' }, h('h2', null, t('panel.notes')), h('span', { class: 'count' }, open)),
      notes.length ? h('ol', { class: 'notes' }, notes.map((entry) => item(entry, version.locked, actions))) : h('p', { class: 'empty' }, t('note.none', { v: tag })),
    ),
  );
}

function item({ note, number }: NumberedNote, locked: boolean, actions: InspectorActions): HTMLElement {
  const toggle = t(note.resolved ? 'note.reopen' : 'note.resolve');
  return h(
    'li',
    { class: `note-item ${note.resolved ? 'is-resolved' : ''}`, data: { note: note.id } },
    h(
      'button',
      { type: 'button', class: 'note-main', data: { key: `note-${note.id}` }, 'aria-pressed': String(state.note === note.id), title: t('note.jump', { n: number }), onclick: () => actions.jump(note) },
      h('span', { class: 'note-number', data: { verdict: note.verdict } }, number),
      h(
        'span',
        { class: 'note-body' },
        h('span', { class: 'note-text' }, note.text),
        h('span', { class: 'note-meta' }, h('span', { class: 'tag', data: { verdict: note.verdict } }, t(`verdict.${note.verdict}` as Key)), h('span', { class: 'mono' }, coordinates(note)), note.resolved && h('span', null, t('note.resolved'))),
      ),
    ),
    !locked &&
      h(
        'span',
        { class: 'note-actions' },
        h('button', { type: 'button', class: 'icon-btn', data: { key: `resolve-${note.id}` }, 'aria-pressed': String(note.resolved), 'aria-label': `${toggle} ${number}`, title: toggle, onclick: () => actions.resolve(note) }, icon('check')),
        h('button', { type: 'button', class: 'icon-btn', data: { key: `delete-${note.id}` }, 'aria-label': t('note.delete', { n: number }), title: t('note.delete', { n: number }), onclick: () => actions.remove(note) }, icon('trash')),
      ),
  );
}
