import type { Decision, FileEntry, StageId } from './types.js';

export interface Candidate {
  assetId: string;
  name: string;
  stage: StageId;
  version: number;
  file: FileEntry;
  aspect: string;
  gate: 'FILE_OK' | 'BLOCKED' | 'Unchecked';
  listening: 'Not heard yet' | 'No audio track';
  verdict?: Decision['status'];
  summary?: string;
}

export interface Matrix {
  projectId: string;
  projectName: string;
  stage?: StageId;
  availableStages: StageId[];
  clips: Candidate[];
  url: string;
}
