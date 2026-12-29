import { levels, stamp } from '../shared/timing';
import { api } from './api';
import { toast } from './dialogs';
import { formatBytes, h, icon, repaint, timecode, type Child } from './dom';
import { formatDate, t, type Key } from './i18n';
import { state, type Selection } from './state';
import type { Annotation, SourceDiff } from './types';
import { versionTag, type NumberedNote } from './viewers/common';
import { statusLabel } from './queue';

interface InspectorActions {
  extra: HTMLElement;
  jump(note: Annotation): void;
  resolve(note: Annotation): void;
  remove(note: Annotation): void;
  panel(panel: 'notes' | 'details'): void;
}

/** Where a note points, in the units an agent needs. */
export function coordinates(note: Pick<Annotation, 'kind'> & Partial<Annotation>): string {
  const percent = (n: number) => `${(n * 100).toFixed(1)}%`;
  const parts: string[] = [];
  if (note.timeSec !== undefined) parts.push(stamp(note));
  if (note.point3d) parts.push(note.point3d.map((n) => n.toFixed(3)).join(', '));
  if (note.x !== undefined && note.y !== undefined) {
    parts.push(note.x2 !== undefined && note.y2 !== undefined ? `${percent(note.x)}, ${percent(note.y)} - ${percent(note.x2)}, ${percent(note.y2)}` : `${percent(note.x)}, ${percent(note.y)}`);
  }
  if (note.selector) parts.push(note.selector);
  return parts.join(' · ');
}

type DiffState = SourceDiff[] | 'loading' | 'error';

const MAX_DIFF_CACHE = 64;
/** Fetched diffs and open panels, per version. They live here because every repaint rebuilds the panel. */
const diffs = new Map<string, DiffState>();
const openDiffs = new Set<string>();
function cacheDiff(key: string, value: DiffState): void {
  if (diffs.has(key)) diffs.delete(key);
  else if (diffs.size >= MAX_DIFF_CACHE) {
    const oldest = diffs.keys().next().value;
    if (oldest !== undefined) diffs.delete(oldest);
  }
  diffs.set(key, value);
}
/** Repaints the version on screen now, which may differ from the one that started a request. */
let refresh = (): void => {};

const DIFF_STATUS: Record<SourceDiff['status'], Key> = {
  added: 'panel.sourceAdded',
  modified: 'panel.sourceModified',
  removed: 'panel.sourceRemoved',
  unchanged: 'panel.sourceUnchanged',
};
const DIFF_LINE = { add: ['is-add', '+'], del: ['is-del', '-'], context: ['is-ctx', ' '] } as const;

function toggleDiff(key: string, { asset, version }: Selection): void {
  if (openDiffs.delete(key)) return refresh();
  openDiffs.add(key);
  const known = diffs.get(key);
  if (!known || known === 'error') {
    const settle = (result: DiffState) => {
      cacheDiff(key, result);
      refresh();
    };
    cacheDiff(key, 'loading');
    api.sourceDiff(asset.id, { project: asset.projectId, stage: state.stage, version: version.version }).then(settle, () => settle('error'));
  }
  refresh();
}

function diffBody(found: DiffState | undefined): Child {
  if (found === 'error') return h('p', { class: 'diff-message is-error', role: 'alert' }, t('panel.diffError'));
  if (!found || found === 'loading') return h('p', { class: 'diff-message', role: 'status' }, t('panel.diffLoading'));
  if (found.every((diff) => diff.status === 'unchanged')) return h('p', { class: 'diff-message' }, t('panel.diffEmpty'));
  return found.map((diff, i) =>
    h(
      'div',
      { class: 'diff-file' },
      h('div', { class: 'diff-file-head' }, h('span', { class: 'mono source-path' }, diff.path), h('span', { class: 'diff-status', data: { status: diff.status } }, t(DIFF_STATUS[diff.status]))),
      diff.status !== 'unchanged' &&
        diff.lines.length > 0 &&
        h(
          'div',
          { class: 'diff-code mono', role: 'region', 'aria-label': diff.path, tabindex: 0, data: { key: `diff-code-${i}` } },
          diff.lines.map(({ kind, text }) => {
            const [name, sign] = DIFF_LINE[kind];
            return h('div', { class: `diff-line ${name}` }, sign + text);
          }),
        ),
    ),
  );
}

function sourceSection(picked: Selection): Child {
  const { asset, version, versions } = picked;
  const previous = versions.find((v) => v.version < version.version && v.sources?.length);
  if (!version.sources?.length && !previous) return null;
  const key = JSON.stringify([asset.projectId, asset.id, state.stage, version.version]);
  const open = openDiffs.has(key);
  return h(
    'div',
    { class: 'source-section' },
    h(
      'div',
      { class: 'source-head' },
      h('h3', null, t('panel.sources')),
      h('button', { type: 'button', class: 'btn', data: { key: 'source-diff' }, 'aria-expanded': String(open), 'aria-controls': 'source-diff', onclick: () => toggleDiff(key, picked) }, t(open ? 'panel.hideDiff' : 'panel.showDiff')),
    ),
    version.sources?.length &&
      h(
        'ul',
        { class: 'source-list' },
        version.sources.map((source) =>
          h('li', { class: 'source-item' }, h('span', { class: 'mono source-path' }, source.path), h('span', { class: 'mono source-meta' }, h('span', { title: source.sha256 }, source.sha256.slice(0, 8)), ` · ${formatBytes(source.sizeBytes)}`)),
        ),
      ),
    h('div', { class: 'source-diff', id: 'source-diff', hidden: !open }, open && diffBody(diffs.get(key))),
  );
}

function restoreRow({ asset, version }: Selection): HTMLElement {
  // Without --project the CLI uses the first project, so every other one has to be named.
  const project = asset.projectId === state.projects[0]?.id ? '' : ` --project ${asset.projectId}`;
  const command = `cutdesk restore ${asset.id} --stage ${state.stage} --version v${String(version.version).padStart(3, '0')}${project}`;
  const code = h('code', { class: 'restore-cmd' }, command);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      toast(t('panel.restoreCopied'));
    } catch {
      getSelection()?.selectAllChildren(code);
      toast(t('start.copyFailed'), { tone: 'error' });
    }
  };
  return h(
    'div',
    { class: 'restore-row' },
    h('h3', null, t('panel.restore')),
    code,
    h('button', { type: 'button', class: 'btn restore-copy', data: { key: 'restore-copy' }, onclick: () => void copy() }, icon('copy'), t('panel.restoreCopy')),
  );
}

export function renderInspector(el: HTMLElement, picked: Selection | null, actions: InspectorActions): void {
  refresh = () => renderInspector(el, picked, actions);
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
    actions.extra,
    h('div', { class: 'panel-tabs' }, tab('notes', t('panel.notes'), open), tab('details', t('panel.details'))),
    h(
      'section',
      { class: 'panel-details' },
      h('div', { class: 'panel-head' }, h('h2', null, t('panel.agentNote')), h('span', { class: 'chip' }, tag)),
      take.file.loudness && h('span', { class: 'level-chip mono' }, levels(take.file)),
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
        take.file.sha256 &&
          h(
            'div',
            { class: 'sha-row' },
            h('dt', null, t('panel.sha256')),
            h('dd', null, take.file.deduped === true && h('span', { class: 'dedupe-pill' }, t('panel.deduped')), h('span', { class: 'mono sha-badge', title: take.file.sha256 }, take.file.sha256.slice(0, 12))),
          ),
        Object.entries(version.meta ?? {}).map(([key, value]) => h('div', null, h('dt', null, key), h('dd', null, String(value)))),
      ),
      version.prompt && h('div', { class: 'prompt-box' }, h('h3', { class: 'prompt-label' }, t('panel.prompt')), h('p', null, version.prompt)),
      sourceSection(picked),
      restoreRow(picked),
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
