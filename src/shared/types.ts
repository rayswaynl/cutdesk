export type StageId = 'brief' | 'concept' | 'model' | 'look' | 'in_engine' | 'final';
export type ReviewStatus = 'pending' | 'in_review' | 'changes' | 'approved' | 'rejected';
export type MediaKind = 'model' | 'video' | 'audio' | 'image' | 'web' | 'tuner' | 'doc';

export interface Project {
  id: string;
  name: string;
  description: string;
  createdAt: string;
}

export interface SourceEntry {
  path: string;
  sha256: string;
  sizeBytes: number;
  content: string;
}

export interface SourceDiff {
  path: string;
  fromVersion?: number;
  toVersion: number;
  status: 'added' | 'modified' | 'removed' | 'unchanged';
  sha256?: string;
  fromSha256?: string;
  lines: Array<{ kind: 'context' | 'add' | 'del'; text: string }>;
}

export interface RestoreResult {
  assetId: string;
  projectId: string;
  stage: StageId;
  version: number;
  dryRun: boolean;
  backupDir?: string;
  restoredSources: Array<{
    path: string;
    sha256: string;
    status: 'restored' | 'unchanged' | 'would_restore' | 'backed_up' | 'dirty';
    diffSummary?: string;
  }>;
  restoredMedia: Array<{
    name: string;
    sha256?: string;
    outPath?: string;
    verified: boolean;
    status: 'restored' | 'would_restore' | 'skipped';
  }>;
}

export interface FileEntry {
  name: string;
  media: MediaKind;
  url: string;         // /media/<projectId>/<assetId>/<stage>/v<NNN>/<name>
  sizeBytes: number;
  mimeType: string;
  sha256?: string;
  deduped?: boolean;
  variantLabel?: string; // e.g. "Safety Orange", "Signal Sky", "Field Lime"
  rationale?: string;    // 1-line rationale shown on 3-variant chooser
  width?: number;
  height?: number;
  durationSec?: number;
  fps?: number;
  loudness?: { status: 'measured' | 'no-track' | 'unavailable'; lufs?: number; dbtp?: number };
}

export interface Annotation {
  id: string;
  assetId: string;
  stage: StageId;
  version: number;
  fileName: string;
  kind: 'pin' | 'draw' | 'timecode' | 'audio' | 'point3d' | 'page';
  // Spatial coordinates (normalized 0..1 for 2D/video frames; world meters for 3D)
  x?: number;
  y?: number;
  x2?: number;
  y2?: number;
  point3d?: [number, number, number];
  timeSec?: number;
  frame?: number;
  fps?: number;
  endSec?: number;
  selector?: string;
  text: string;
  author: string;
  verdict: 'change' | 'keep' | 'reject';
  resolved: boolean;
  createdAt: string;
}

export interface Decision {
  id: string;
  assetId: string;
  stage: StageId;
  version: number;
  status: 'approved' | 'changes' | 'rejected';
  summary: string;
  selectedVariant?: string;
  author: string;
  locked: boolean;       // true when status === 'approved'
  createdAt: string;
}

export interface AssetVersion {
  kind: MediaKind;
  route: AssetSummary['route'];
  version: number;
  note: string;
  author: string;
  createdAt: string;
  files: FileEntry[];
  prompt?: string;
  sources?: SourceEntry[];
  status: ReviewStatus;
  locked: boolean;
  decision?: Decision;
  annotations: Annotation[];
  meta?: Record<string, string | number | boolean>;
}

export interface AssetSummary {
  id: string;
  projectId: string;
  name: string;
  kind: MediaKind;
  route: 'asset' | 'video' | 'audio' | 'web' | 'tuner' | 'variants';
  currentStage: StageId;
  latestVersion: number;
  status: ReviewStatus;
  locked: boolean;
  openNotes: number;
  thumbnailUrl?: string;
  updatedAt: string;
  stages: Partial<Record<StageId, { status: ReviewStatus; latestVersion: number; locked: boolean }>>;
}

export interface AssetDetail extends AssetSummary {
  description: string;
  stageOrder: StageId[];
  versions: Record<StageId, AssetVersion[]>;
}

export interface TunerField {
  id: string;
  group: string;
  label: string;
  path: string;          // JSON dot-path, TOML key, CSS --var, or Luau Config.Key
  type: 'number' | 'boolean';
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  description?: string;
  value: number | boolean;
  defaultValue: number | boolean;
}

export interface TunerState {
  projectId: string;
  fileName: string;
  format: 'json' | 'toml' | 'css' | 'luau';
  hash: string;          // SHA-256 of current file on disk for conflict protection
  updatedAt: string;
  fields: TunerField[];
  history: Array<{ at: string; author: string; changes: Record<string, number | boolean>; hash: string }>;
}

export interface SseEvent {
  type: 'connected' | 'asset.updated' | 'annotation.created' | 'annotation.resolved' | 'decision.created' | 'variant.picked' | 'tuner.applied' | 'page_comment.created';
  projectId?: string;
  assetId?: string;
  stage?: StageId;
  version?: number;
  at: string;
}

export interface PageComment {
  id: string;
  pageUrl: string;
  selector?: string;
  x: number;
  y: number;
  text: string;
  author: string;
  resolved: boolean;
  createdAt: string;
}
