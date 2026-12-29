import { labelOf, uniqueVariant } from '../shared/variants';
import { api, ApiError, connectEvents, type VariantAction } from './api';
import { openShortcuts, toast } from './dialogs';
import { createDock } from './dock';
import { fill, h, icon, logo, repaint } from './dom';
import { getLocale, setLocale, t } from './i18n';
import { renderInspector } from './inspector';
import { createNoteBar } from './notebar';
import { codeBlock, openOnboarding } from './onboarding';
import { renderQueue, statusLabel } from './queue';
import { STAGES } from './stages';
import { isStage, selection, state, versionsOf, type Selection } from './state';
import type { Annotation, AssetSummary, Decision, SseEvent, StageId } from './types';
import { button, createFrame, versionTag, type Viewer, type ViewerContext, type ViewerFactory } from './viewers/common';

const VIEWERS: Record<string, () => Promise<{ createViewer: ViewerFactory }>> = {
  model: () => import('./viewers/model3d'),
  video: () => import('./viewers/video'),
  audio: () => import('./viewers/audio'),
  image: () => import('./viewers/image'),
  tuner: () => import('./viewers/tuner'),
  variants: () => import('./viewers/variants'),
  other: () => import('./viewers/other'),
};

const store = {
  get(key: string): string | null {
    try {
      return localStorage.getItem(`cutdesk.${key}`);
    } catch {
      return null;
    }
  },
  set(key: string, value: string): void {
    try {
      localStorage.setItem(`cutdesk.${key}`, value);
    } catch {
      /* Private windows may refuse storage. The setting then lasts for this visit. */
    }
  },
};

const app = document.getElementById('app')!;
const topbar = h('header', { class: 'topbar' });
const queue = h('aside', { class: 'queue', id: 'queue' });
const queueBody = h('div', { class: 'queue-body' });
const queueProject = h('div', { class: 'queue-project only-mobile' });
const scrim = h('button', { type: 'button', class: 'scrim', tabindex: -1, 'aria-hidden': 'true', onclick: () => toggleQueue(false) });
const center = h('main', { class: 'center' });
const rail = h('nav', { class: 'rail' });
const head = h('div', { class: 'asset-head' });
const viewerHost = h('div', { class: 'viewer-host' });
const viewerDetails = h('div', {class:'viewer-details'});
const inspector = h('aside', { class: 'inspector' });
const work = h('div', { class: 'work' }, center, inspector);
const noteBar = createNoteBar({ save: saveNote, cancel: cancelNote, resolve: (note) => void toggleResolved(note) });
const dock = createDock({ decide: (status) => void decide(status) });

let viewer: Viewer | null = null;
let viewerKey = '';
let live: HTMLElement;

/* Rendering */

function searchBox(className: string): HTMLElement {
  const input = h('input', {
    type: 'search',
    value: state.query,
    placeholder: t('app.search'),
    'aria-label': t('app.search'),
    oninput: () => {
      state.query = input.value;
      document.querySelectorAll<HTMLInputElement>('input[type=search]').forEach((other) => (other.value = input.value));
      paintQueue();
    },
  });
  return h('label', { class: `search ${className}` }, icon('search'), input);
}

/** Shown in the top bar, and in the queue drawer on screens where the top bar has no room. */
function projectPicker(): HTMLElement | undefined {
  const project = state.projects.find((p) => p.id === state.project);
  if (state.projects.length < 2) return project && h('span', { class: 'pill', title: project.description }, project.name);
  return h(
    'select',
    { class: 'pill project-picker', data: { key: 'project' }, 'aria-label': t('app.project'), value: state.project, onchange: (event: Event) => void openProject((event.target as HTMLSelectElement).value) },
    state.projects.map((p) => h('option', { value: p.id }, p.name)),
  );
}

function paintTopbar(): void {
  const dark = document.documentElement.dataset.theme !== 'light';
  live = h('span', { class: 'live', role: 'status' });
  const more = button(t('app.more'), () => menu(actions.classList.toggle('is-open')), { icon: 'more', iconOnly: true, class: 'btn-ghost only-mobile' });
  const menu = (open: boolean) => {
    actions.classList.toggle('is-open', open);
    more.setAttribute('aria-expanded', String(open));
  };
  const tool = (label: string, name: Parameters<typeof icon>[0], onclick: () => void) =>
    h('button', { type: 'button', class: 'btn btn-ghost', title: label, 'aria-label': label, onclick: () => { menu(false); onclick(); } }, icon(name), h('span', { class: 'only-mobile' }, label));
  const actions = h(
    'div',
    { class: 'actions' },
    tool(t('app.export'), 'export', exportCard),
    h('button', { type: 'button', class: 'btn btn-ghost lang', title: t('app.lang'), 'aria-label': t('app.lang'), onclick: () => changeLocale() }, h('span', { class: 'mono' }, h('b', { class: getLocale() === 'en' ? 'is-on' : '' }, 'EN'), '/', h('b', { class: getLocale() === 'nl' ? 'is-on' : '' }, 'NL')), h('span', { class: 'only-mobile' }, t('app.lang'))),
    tool(t(dark ? 'app.theme.light' : 'app.theme.dark'), dark ? 'sun' : 'moon', () => setTheme(dark ? 'light' : 'dark')),
    tool(t('app.shortcuts'), 'keyboard', openShortcuts),
  );
  const queueButton = button(t('app.queue'), () => toggleQueue(!app.classList.contains('queue-open')), { icon: 'list', iconOnly: true, class: 'btn-ghost only-mobile queue-toggle' });
  queueButton.setAttribute('aria-controls', 'queue');
  fill(
    topbar,
    queueButton,
    h('a', { class: 'brand', href: '/', 'aria-label': 'Cutdesk' }, logo(), h('span', null, 'Cutdesk')),
    projectPicker(),
    searchBox('only-desktop'),
    h('span', { class: 'spacer' }),
    live,
    h('a', { class: 'btn matrix-link', href: '/matrix.html?' + new URLSearchParams(state.project ? { project: state.project } : {}),
      title: 'Batch matrix', 'aria-label': 'Batch matrix' }, icon('matrix'), h('span', null, 'Matrix')),
    h('button', { type: 'button', class: 'btn btn-accent start-button', onclick: openOnboarding }, icon('help'), h('span', null, t('app.getStarted'))),
    actions,
    more,
  );
  repaint(queueProject, projectPicker());
  paintLive();
}

function paintLive(): void {
  live.dataset.state = state.live;
  live.textContent = t(`live.${state.live}`);
}

function paintQueue(): void {
  renderQueue(queueBody, {
    open: (asset) => {
      toggleQueue(false);
      void openAsset(asset.id);
    },
    filter: (filter) => {
      state.filter = filter;
      paintQueue();
    },
    clear: () => {
      state.filter = 'all';
      state.query = '';
      document.querySelectorAll<HTMLInputElement>('input[type=search]').forEach((input) => (input.value = ''));
      paintQueue();
    },
  });
}

function paintRail(): void {
  const { asset } = state;
  rail.setAttribute('aria-label', t('stage.rail'));
  rail.hidden = !asset;
  if (!asset) return;
  repaint(
    rail,
    h(
      'ol',
      null,
      STAGES.map((stage) => {
        const info = asset.stages[stage];
        const filled = versionsOf(asset, stage).length > 0;
        const label = t(`stage.${stage}`);
        return h(
          'li',
          null,
          h(
            'button',
            {
              type: 'button',
              class: 'stage-tab',
              data: { key: `stage-${stage}`, status: filled ? (info?.status ?? 'pending') : 'none' },
              disabled: !filled,
              'aria-current': state.stage === stage ? 'step' : undefined,
              title: filled ? `${label} · ${t(`status.${info?.status ?? 'pending'}`)}` : `${label} · ${t('stage.empty')}`,
              onclick: () => openStage(stage),
            },
            h('span', { class: 'node', 'aria-hidden': 'true' }, info?.status === 'approved' && icon('check')),
            label,
          ),
        );
      }),
    ),
  );
  // On narrow screens the rail scrolls, so keep the open stage visible.
  const current = rail.querySelector<HTMLElement>('[aria-current]');
  if (current && rail.scrollWidth > rail.clientWidth) rail.scrollLeft = current.offsetLeft - (rail.clientWidth - current.offsetWidth) / 2;
}

function paintHead(picked: Selection | null): void {
  head.hidden = !picked;
  if (!picked) return;
  const { asset, versions, version, a, b } = picked;
  const comparing = state.compare && a !== null;
  const side = (n: number) => (!comparing ? null : n === a!.version.version ? 'A' : n === b.version.version ? 'B' : null);
  const canCompare = a !== null && version.route !== 'variants' && version.kind !== 'tuner' && version.kind !== 'audio';
  const rival = version === b.version ? a : b;
  repaint(
    head,
    h('div', { class: 'asset-title' }, h('h1', null, asset.name), statusLabel(version.status), version.locked && h('span', { class: 'badge', data: { tone: 'ok' } }, icon('lock'), t('dock.lock'))),
    h(
      'div',
      { class: 'version-bar' },
      version.files.length > 1 &&
        version.route !== 'variants' &&
        h(
          'select',
          { class: 'pill', 'aria-label': t('version.file'), value: picked.take.file.name, onchange: (event: Event) => { state.file = (event.target as HTMLSelectElement).value; state.draft = null; sync(); } },
          version.files.map((file) => h('option', { value: file.name }, file.name)),
        ),
      h(
        'div',
        { class: 'segmented versions', role: 'group', 'aria-label': t('version.label') },
        versions.map((v) => h('button', { type: 'button', data: { key: `version-${v.version}` }, 'aria-pressed': String(v === version), onclick: () => selectVersion(v.version) }, side(v.version) && h('kbd', null, side(v.version)), versionTag(v.version), v.locked && icon('lock'))),
      ),
      canCompare &&
        h('button', { type: 'button', class: 'btn', data: { key: 'compare' }, 'aria-pressed': String(comparing), title: t('version.compareHint', { a: versionTag(a.version.version), b: versionTag(b.version.version) }), onclick: () => setCompare(!comparing) }, h('span', { class: 'mono' }, 'A/B'), h('span', { class: 'compare-label' }, t('version.compare'))),
      comparing &&
        versions.length > 2 &&
        h(
          'select',
          { class: 'pill', 'aria-label': t('version.compareWith'), value: String(rival!.version.version), onchange: (event: Event) => { state.rival = Number((event.target as HTMLSelectElement).value); sync(); } },
          versions.filter((v) => v !== version).map((v) => h('option', { value: String(v.version) }, versionTag(v.version))),
        ),
    ),
  );
}

function context(picked: Selection): ViewerContext {
  return {
    ...picked,
    stage: state.stage,
    compare: state.compare && picked.a !== null,
    locked: picked.version.locked,
    selectedNote: state.note,
    draft: state.draft,
    variant: state.variant,
    selectNote: (id) => {
      state.note = id;
      state.draft = null;
      sync();
    },
    startNote: (draft) => {
      // A click on the other side of a comparison opens that version, so the note lands on what was clicked.
      if (draft.fileName !== undefined) state.file = draft.fileName;
      if (draft.version !== undefined) selectVersion(draft.version);
      state.draft = draft;
      state.note = null;
      sync();
    },
    selectVersion,
    setCompare,
    setVariant: (label) => {
      focusVariant(picked, label);
      sync();
    },
    pickVariant: (label, action) => {
      focusVariant(picked, label);
      void pickVariant(label, action);
    },
    toast: (message, tone) => toast(message, { tone }),
  };
}

function paintViewer(picked: Selection | null): void {
  if (!picked) return closeViewer();
  const { asset, version } = picked;
  const kind = version.route === 'variants' ? 'variants' : version.kind === 'tuner' ? 'tuner' : picked.take.file.media in VIEWERS ? picked.take.file.media : 'other';
  const key = [asset.projectId, asset.id, state.stage, kind, getLocale()].join('/');
  if (key === viewerKey) {
    viewer?.update(context(picked));
    return;
  }
  closeViewer();
  viewerKey = key;
  const placeholder = createFrame('');
  placeholder.setTitle(context(picked));
  placeholder.message('busy', t('viewer.loading', { file: picked.take.file.name }));
  viewerHost.replaceChildren(placeholder.el);
  VIEWERS[kind]!().then(
    ({ createViewer }) => {
      const now = selection();
      if (viewerKey !== key || !now) return;
      viewer = createViewer(context(now));
      viewerHost.replaceChildren(viewer.el);
      if (viewer.inspector) viewerDetails.replaceChildren(viewer.inspector);
    },
    () => {
      if (viewerKey !== key) return;
      viewerKey = '';
      placeholder.message('error', t('viewer.failed', { file: picked.take.file.name }), picked.take.file);
    },
  );
}

function closeViewer(): void {
  viewer?.dispose();
  viewerDetails.replaceChildren();
  viewer = null;
  viewerKey = '';
  viewerHost.replaceChildren();
}

function emptyState(): HTMLElement {
  if (state.phase === 'loading') return h('div', { class: 'welcome' }, h('p', { class: 'loading' }, t('app.loading')));
  if (state.phase === 'offline') {
    return h('div', { class: 'welcome' }, logo(), h('h1', null, t('offline.title')), h('p', null, t('offline.body')), codeBlock('npx cutdesk serve --demo'), button(t('offline.retry'), () => void boot(), { class: 'btn-primary' }));
  }
  if (state.loadError) return h('div', { class: 'welcome' }, logo(), h('h1', null, t('load.failed', { error: state.loadError })));
  if (state.assets.length) return h('div', { class: 'welcome' }, logo(), h('h1', null, t('select.title')));
  return h('div', { class: 'welcome' }, logo(), h('h1', null, t('welcome.title')), h('p', null, t('welcome.body')), codeBlock('npx cutdesk serve --demo'), button(t('welcome.cta'), openOnboarding, { class: 'btn-primary' }));
}

/** Brings every panel in line with the state. */
function sync(): void {
  const picked = selection();
  if (picked) {
    state.version = picked.version.version;
    writeRoute();
  }
  app.classList.toggle('is-empty', !picked);
  document.title = picked ? `${picked.asset.name} · Cutdesk` : 'Cutdesk';
  paintRail();
  paintHead(picked);
  paintViewer(picked);
  if (!picked) viewerHost.replaceChildren(emptyState());
  noteBar.update(picked);
  renderInspector(inspector, picked, {
    extra: viewerDetails,
    jump: jumpTo,
    resolve: (note) => void toggleResolved(note),
    remove: (note) => void removeNote(note),
    panel: (panel) => {
      state.panel = panel;
      sync();
    },
  });
  dock.update(picked);
}

function paintAll(): void {
  paintTopbar();
  fill(queue, h('div', { class: 'queue-head only-mobile' }, h('h2', null, t('app.queue')), button(t('app.close'), () => toggleQueue(false), { icon: 'close', iconOnly: true, class: 'btn-ghost' })), queueProject, searchBox('only-mobile'), queueBody);
  queue.setAttribute('aria-label', t('app.queue'));
  paintQueue();
  sync();
}

/* Navigation */

function resetSelection(): void {
  Object.assign(state, { rival: null, compare: false, file: null, note: null, draft: null, variant: null, summary: '', loadError: null });
}

function openStage(stage: StageId): void {
  if (!state.asset || state.stage === stage) return;
  resetSelection();
  state.stage = stage;
  state.version = versionsOf(state.asset, stage).at(-1)?.version ?? 0;
  pickDefaults();
  sync();
}

function focusVariant({ version }: Selection, label: string): void {
  const file = uniqueVariant(version.files, label);
  state.variant = file ? label : null;
  state.file = file?.name ?? null;
}

/** Restore a previous pick by its effective label, including filename-only choices. */
function pickDefaults(): void {
  const picked = selection();
  state.variant = null;
  if (picked?.version.route !== 'variants') return;
  state.compare = false;
  const { files, decision } = picked.version;
  focusVariant(picked, decision?.selectedVariant ?? labelOf(files[0]!));
}

let assetRequest = 0;
let assetPending = false;
async function openAsset(id: string, stage?: StageId | null, version?: number): Promise<void> {
  const request = ++assetRequest;
  assetPending = true;
  try {
    const asset = await api.asset(id, state.project);
    if (request !== assetRequest) return;
    resetSelection();
    state.asset = asset;
    state.stage = stage && versionsOf(asset, stage).length ? stage : asset.currentStage;
    const versions = versionsOf(asset, state.stage);
    state.version = versions.find((v) => v.version === version)?.version ?? versions.at(-1)?.version ?? 0;
    pickDefaults();
    work.scrollTop = 0;
  } catch (error) {
    if (request !== assetRequest) return;
    state.asset = null;
    state.loadError = (error as Error).message;
  }
  assetPending = false;
  paintQueue();
  sync();
}

function selectVersion(version: number): void {
  const picked = selection();
  if (!picked || version === picked.version.version || !picked.versions.some((v) => v.version === version)) return;
  // Switching inside a pair keeps the pair; picking a third version starts a new one.
  const paired = version === picked.a?.version.version || version === picked.b.version.version;
  state.rival = paired ? picked.version.version : null;
  Object.assign(state, { version, note: null, draft: null, summary: '' });
  pickDefaults();
  sync();
}

function setCompare(on: boolean): void {
  state.compare = on;
  sync();
}

function jumpTo(note: Annotation): void {
  state.note = note.id;
  state.draft = null;
  if (note.fileName) state.file = note.fileName;
  sync();
  viewer?.focus?.(note);
  if (isNarrow()) viewerHost.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

const isNarrow = () => matchMedia('(max-width: 900px)').matches;

function toggleQueue(open: boolean): void {
  if (app.classList.contains('queue-open') === open) return;
  app.classList.toggle('queue-open', open);
  work.inert = dock.el.inert = open;
  topbar.querySelector('.queue-toggle')?.setAttribute('aria-expanded', String(open));
  (open ? queue.querySelector<HTMLElement>('.queue-head button') : topbar.querySelector<HTMLElement>('.queue-toggle'))?.focus({ preventScroll: true });
}

interface Route {
  asset: string | null;
  stage: StageId | null;
  version: number;
  project: string | null;
}

/** Reads `#project=..&asset=..&stage=..&v=..`, and the short form `#project/asset`. */
function readRoute(): Route {
  const short = /^#([\w.-]+)\/([\w.-]+)$/.exec(location.hash);
  if (short) return { project: short[1]!, asset: short[2]!, stage: null, version: 0 };
  const params = new URLSearchParams(location.hash.slice(1));
  const stage = params.get('stage');
  return { asset: params.get('asset'), stage: isStage(stage) ? stage : null, version: Number(params.get('v')), project: params.get('project') };
}

function writeRoute(): void {
  if (!state.asset) return;
  const hash = `#${new URLSearchParams({ project: state.asset.projectId, asset: state.asset.id, stage: state.stage, v: String(state.version) })}`;
  if (location.hash !== hash) history.replaceState(null, '', hash);
}

/* Changes */

const problem = (error: unknown): string => (error instanceof ApiError && error.status === 0 ? t('offline.title') : (error as Error).message);

async function saveNote(text: string, verdict: Annotation['verdict']): Promise<void> {
  const picked = selection();
  const { draft } = state;
  if (!picked || !draft) return;
  try {
    const note = await api.annotate({ projectId: picked.asset.projectId, assetId: picked.asset.id, stage: state.stage, version: picked.version.version, fileName: picked.take.file.name, ...draft, text, verdict });
    if (!picked.version.annotations.some((other) => other.id === note.id)) picked.version.annotations.push(note);
    if (state.draft === draft) {
      state.draft = null;
      state.note = note.id;
    }
    sync();
    scheduleRefresh();
  } catch (error) {
    toast(t('note.failed', { error: problem(error) }), { tone: 'error' });
  }
}

function cancelNote(): void {
  state.draft = null;
  sync();
}

async function toggleResolved(note: Annotation): Promise<void> {
  const previous = note.resolved;
  note.resolved = !previous;
  sync();
  try {
    await api.patchAnnotation(note.id, { resolved: note.resolved });
    scheduleRefresh();
  } catch (error) {
    note.resolved = previous;
    sync();
    toast(t('note.failed', { error: problem(error) }), { tone: 'error' });
  }
}

async function removeNote(note: Annotation): Promise<void> {
  const picked = selection();
  const list = picked?.version.annotations;
  const index = list?.indexOf(note) ?? -1;
  if (!picked || !list || index < 0) return;
  // Undo stays on screen for a while, and another project may be open by the time it is pressed.
  const { projectId } = picked.asset;
  list.splice(index, 1);
  if (state.note === note.id) state.note = null;
  sync();
  try {
    await api.deleteAnnotation(note.id);
    toast(t('note.deleted'), { action: [t('note.undo'), () => void restoreNote(note, projectId)] });
    scheduleRefresh();
  } catch (error) {
    list.splice(index, 0, note);
    sync();
    toast(t('note.failed', { error: problem(error) }), { tone: 'error' });
  }
}

async function restoreNote({ id: _id, createdAt: _createdAt, resolved, ...body }: Annotation, projectId: string): Promise<void> {
  try {
    const copy = await api.annotate({ ...body, projectId });
    if (resolved) await api.patchAnnotation(copy.id, { resolved });
    scheduleRefresh();
  } catch (error) {
    toast(t('note.failed', { error: problem(error) }), { tone: 'error' });
  }
}

const VARIANT_ACTION: Record<Decision['status'], VariantAction> = { approved: 'approve', changes: 'revise', rejected: 'reject_all' };

async function decide(status: Decision['status']): Promise<void> {
  const picked = selection();
  if (!picked) return;
  if (picked.version.route === 'variants') {
    if (status !== 'rejected' && !state.variant) return;
    return pickVariant(state.variant ?? '', VARIANT_ACTION[status]);
  }
  if (status === 'changes' && !state.summary.trim() && !picked.notes.some(({ note }) => !note.resolved && note.verdict !== 'keep')) return dock.complain();
  await submitVerdict(picked, (ref) => api.decide({ ...ref, status, summary: state.summary.trim() || undefined }).then((r) => r.decision));
}

async function pickVariant(variantLabel: string, action: VariantAction): Promise<void> {
  const picked = selection();
  if (picked) await submitVerdict(picked, (ref) => api.pickVariant({ ...ref, variantLabel, action, note: state.summary.trim() || undefined }).then((r) => r.decision));
}

async function submitVerdict({ asset, version }: Selection, send: (ref: { projectId: string; assetId: string; stage: StageId; version: number }) => Promise<Decision>): Promise<void> {
  if (state.deciding || version.locked) return;
  state.deciding = true;
  const generation = projectGeneration;
  sync();
  try {
    const decision = await send({ projectId: asset.projectId, assetId: asset.id, stage: state.stage, version: version.version });
    Object.assign(version, { decision, status: decision.status, locked: decision.locked });
    const here = generation === projectGeneration;
    if (here) {
      state.summary = '';
      state.draft = null;
    }
    const next = here ? state.assets.find((other) => other.id !== asset.id && other.status === 'in_review') : undefined;
    const openNext = (id: string) => (generation === projectGeneration ? openAsset(id) : openProject(asset.projectId, { asset: id, stage: null, version: 0 }));
    toast(t(`dock.done.${decision.status}`, { name: asset.name, v: versionTag(version.version) }), { action: next && [t('dock.next', { name: next.name }), () => void openNext(next.id)] });
    scheduleRefresh();
  } catch (error) {
    toast(t('dock.failed', { error: problem(error) }), { tone: 'error' });
  } finally {
    state.deciding = false;
    sync();
  }
}

function exportCard(): void {
  if (!state.asset) return toast(t(state.assets.length ? 'select.title' : 'welcome.title'));
  h('a', { href: api.exportUrl(state.asset.id, state.asset.projectId), download: `${state.asset.id}-review.html` }).click();
}

function setTheme(theme: 'dark' | 'light'): void {
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', theme === 'dark' ? '#0B0F14' : '#EEF2F5');
  store.set('theme', theme);
  paintTopbar();
  sync();
}

function changeLocale(): void {
  setLocale(getLocale() === 'en' ? 'nl' : 'en');
  store.set('locale', getLocale());
  paintAll();
}

/* Live data */

let refreshTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleRefresh(): void {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => void refresh(), 120);
}

let refreshStarted = 0;
let refreshShown = 0;
async function refresh(): Promise<void> {
  // A project that is opening reads its own queue first.
  if (state.phase === 'loading') return scheduleRefresh();
  const turn = ++refreshStarted;
  const generation = projectGeneration;
  const open = state.asset;
  const request = assetRequest;
  try {
    const [projects, assets, asset] = await Promise.all([api.projects(), api.assets(state.project), open && api.asset(open.id, open.projectId)]);
    // Drop answers for a project that was left, and answers that a newer refresh overtook.
    if (generation !== projectGeneration || turn < refreshShown) return;
    refreshShown = turn;
    const projectsChanged = projects.length !== state.projects.length;
    state.projects = projects;
    state.assets = settled(assets);
    // Skip the detail when the reviewer moved on while it loaded.
    if (asset && request === assetRequest && state.asset) {
      const before = versionsOf(state.asset, state.stage).at(-1)?.version ?? 0;
      state.asset = asset;
      const latest = versionsOf(asset, state.stage).at(-1)?.version ?? 0;
      if (latest > before) announce(latest);
    }
    if (projectsChanged) paintTopbar();
    paintQueue();
    if (!state.asset && !state.loadError && !assetPending && assets[0]) return void openAsset(assets[0].id);
    sync();
  } catch {
    /* The live indicator already shows a lost connection. The next reconnect refreshes again. */
  }
}

/** Keeps the queue still while someone works in it. Only new deliveries move to the top. */
function settled(next: AssetSummary[]): AssetSummary[] {
  const known = new Map(state.assets.map((asset, i) => [asset.id, { i, version: asset.latestVersion }]));
  const rank = (asset: AssetSummary) => (known.get(asset.id)?.version === asset.latestVersion ? known.get(asset.id)!.i : -1);
  return [...next].sort((x, y) => rank(x) - rank(y));
}

/** A new version never replaces what is being reviewed. It only offers itself. */
function announce(version: number): void {
  const v = versionTag(version);
  toast(t('version.new', { v }), { action: [t('version.view', { v }), () => selectVersion(version)] });
}

function onEvent(event: SseEvent): void {
  if (event.type === 'connected' || event.type === 'page_comment.created') return;
  if (event.projectId && state.project && event.projectId !== state.project) return;
  viewer?.onEvent?.(event);
  scheduleRefresh();
}

/** Every switch gets a new number. An answer that belongs to an older number is ignored. */
let projectGeneration = 0;
async function openProject(id: string | undefined, route: Omit<Route, 'project'> = readRoute()): Promise<void> {
  const generation = ++projectGeneration;
  assetRequest++;
  assetPending = false;
  resetSelection();
  Object.assign(state, { project: id, asset: null, assets: [], phase: 'loading' });
  document.querySelectorAll<HTMLSelectElement>('.project-picker').forEach((picker) => (picker.value = id ?? ''));
  paintQueue();
  sync();
  const assets = await api.assets(id).catch(() => null);
  if (generation !== projectGeneration) return;
  state.phase = assets ? 'ready' : 'offline';
  if (!assets) return sync();
  state.assets = assets;
  const target = state.assets.find((asset) => asset.id === route.asset) ?? state.assets.find((asset) => asset.status === 'in_review') ?? state.assets[0];
  if (target) await openAsset(target.id, target.id === route.asset ? route.stage : null, route.version);
  else {
    paintQueue();
    sync();
  }
}

/** Opens what the address names. An asset id is only unique inside its project, so the project comes first. */
async function followRoute(): Promise<void> {
  const route = readRoute();
  const { project } = route;
  if (project && project !== state.project) {
    if (!state.projects.some((p) => p.id === project)) {
      // The project may be newer than the list on screen.
      const generation = projectGeneration;
      const projects = await api.projects().catch(() => null);
      if (!projects || generation !== projectGeneration || readRoute().project !== project) return;
      if (!projects.some((p) => p.id === project)) {
        writeRoute();
        return toast(t('app.projectUnknown', { id: project }), { tone: 'error' });
      }
      state.projects = projects;
    }
    const opening = openProject(project, route);
    // The picker has to list and show the project that is opening now.
    paintTopbar();
    return opening;
  }
  if (!route.asset) return;
  const moved = route.asset !== state.asset?.id || (route.stage !== null && route.stage !== state.stage) || (route.version > 0 && route.version !== state.version);
  if (moved) await openAsset(route.asset, route.stage, route.version);
  else writeRoute();
}

let stopEvents: (() => void) | undefined;
async function boot(): Promise<void> {
  const generation = ++projectGeneration;
  state.phase = 'loading';
  sync();
  const route = readRoute();
  const projects = await api.projects().catch(() => null);
  if (generation === projectGeneration) {
    if (projects) {
      // A retry stays with the project that was chosen before the connection dropped.
      const project = projects.find((p) => p.id === (state.project ?? route.project)) ?? projects[0];
      Object.assign(state, { projects, project: project?.id });
      paintTopbar();
      await openProject(project?.id, route);
    } else {
      state.phase = 'offline';
      paintQueue();
      sync();
    }
  }
  stopEvents ??= connectEvents(onEvent, (next, reconnected) => {
    state.live = next;
    paintLive();
    if (next !== 'live') return;
    if (state.phase === 'offline') void boot();
    else if (reconnected) {
      scheduleRefresh();
      viewer?.onReconnect?.();
    }
  });
}

/* Keyboard */

let tabbing = false;
document.addEventListener('keydown', (event) => {
  if (event.key === 'Tab') tabbing = true;
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || document.querySelector('dialog[open]')) return;
  const target = event.target as HTMLElement;
  if (event.key === 'Escape') {
    if (app.classList.contains('queue-open')) toggleQueue(false);
    else if (topbar.querySelector('.actions.is-open')) topbar.querySelector<HTMLElement>('.actions.is-open')!.classList.remove('is-open');
    else if (state.draft) cancelNote();
    else if (state.note) context(selection()!).selectNote(null);
    return;
  }
  if (target.matches('input, textarea, select, summary, [contenteditable]')) return;
  // Someone who tabbed to a button expects Space to press it. After a mouse click, Space means play.
  if (event.key === ' ' && tabbing && target.matches('button, a')) return;
  if (event.key === '?') {
    event.preventDefault();
    return openShortcuts();
  }
  const picked = selection();
  if (!picked) return;
  const side = { a: picked.a, b: picked.b }[event.key.toLowerCase()];
  if (side) {
    event.preventDefault();
    return selectVersion(side.version.version);
  }
  if (viewer?.key?.(event)) event.preventDefault();
});

document.addEventListener('pointerdown', (event) => {
  tabbing = false;
  const menu = topbar.querySelector('.actions.is-open');
  if (menu && !(event.target as Element).closest('.actions, [aria-expanded]')) menu.classList.remove('is-open');
});

window.addEventListener('hashchange', () => void followRoute());

document.documentElement.dataset.theme = store.get('theme') === 'light' ? 'light' : 'dark';
setLocale(store.get('locale') === 'nl' ? 'nl' : 'en');
center.append(rail, head, viewerHost, noteBar.el);
app.append(topbar, queue, work, dock.el, scrim);
paintAll();
void boot();
