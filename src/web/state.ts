import { STAGES } from './stages';
import type { AssetDetail, AssetSummary, AssetVersion, Project, StageId } from './types';
import type { NoteDraft, NumberedNote, Take } from './viewers/common';
import type { LiveState } from './api';

export type Filter = 'all' | 'in_review' | 'changes' | 'approved';

export interface State {
  projects: Project[];
  project: string | undefined;
  assets: AssetSummary[];
  asset: AssetDetail | null;
  stage: StageId;
  version: number;
  /** The other side of a comparison. Defaults to the neighbouring version. */
  rival: number | null;
  compare: boolean;
  file: string | null;
  filter: Filter;
  query: string;
  note: string | null;
  draft: NoteDraft | null;
  variant: string | null;
  summary: string;
  deciding: boolean;
  live: LiveState;
  phase: 'loading' | 'ready' | 'offline';
  loadError: string | null;
  panel: 'notes' | 'details';
}

export const state: State = {
  projects: [],
  project: undefined,
  assets: [],
  asset: null,
  stage: 'brief',
  version: 0,
  rival: null,
  compare: false,
  file: null,
  filter: 'all',
  query: '',
  note: null,
  draft: null,
  variant: null,
  summary: '',
  deciding: false,
  live: 'connecting',
  phase: 'loading',
  loadError: null,
  panel: 'notes',
};

export interface Selection {
  asset: AssetDetail;
  versions: AssetVersion[];
  version: AssetVersion;
  take: Take;
  a: Take | null;
  b: Take;
  notes: NumberedNote[];
}

export function versionsOf(asset: AssetDetail, stage: StageId): AssetVersion[] {
  return [...(asset.versions[stage] ?? [])].sort((x, y) => x.version - y.version);
}

/** Resolves the current state to concrete versions and files. Null when there is nothing to show. */
export function selection(): Selection | null {
  const { asset } = state;
  if (!asset) return null;
  const versions = versionsOf(asset, state.stage);
  const index = Math.max(0, versions.findIndex((v) => v.version === state.version));
  const version = versions[index];
  if (!version?.files.length) return null;
  const fileIndex = Math.max(0, version.files.findIndex((f) => f.name === state.file));
  const take = { version, file: version.files[fileIndex]! };
  const rival = versions.find((v) => v.version === state.rival && v !== version) ?? versions[index - 1] ?? versions[index + 1];
  const rivalFile = rival?.files[fileIndex] ?? rival?.files[0];
  const other = rival && rivalFile ? { version: rival, file: rivalFile } : null;
  const [a, b] = !other ? [null, take] : other.version.version < version.version ? [other, take] : [take, other];
  const notes = version.annotations.map((note, i) => ({ note, number: i + 1 })).filter(({ note }) => version.files.length === 1 || note.fileName === take.file.name);
  return { asset, versions, version, take, a, b, notes };
}

export function visibleAssets(): AssetSummary[] {
  const words = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return state.assets.filter((asset) => {
    if (!matchesFilter(asset, state.filter)) return false;
    const text = `${asset.name} ${asset.id} ${asset.kind} ${asset.currentStage}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

export function matchesFilter(asset: AssetSummary, filter: Filter): boolean {
  if (filter === 'all') return true;
  if (filter === 'in_review') return asset.status === 'in_review' || asset.status === 'pending';
  if (filter === 'changes') return asset.status === 'changes' || asset.status === 'rejected';
  return asset.status === 'approved';
}

export const isStage = (value: string | null): value is StageId => STAGES.includes(value as StageId);
