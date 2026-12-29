import type { Annotation, AssetDetail, AssetSummary, Decision, Project, SourceDiff, SseEvent, StageId, TunerState } from './types';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function messageFrom(body: unknown, fallback: string): string {
  if (body && typeof body === 'object') {
    const { error, message } = body as { error?: unknown; message?: unknown };
    if (typeof message === 'string') return message;
    if (typeof error === 'string') return error;
    if (error && typeof error === 'object') return messageFrom(error, fallback);
  }
  return fallback;
}

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'offline');
  }
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, messageFrom(data, `HTTP ${response.status}`));
  if (data === null) throw new ApiError(0, 'offline');
  return data as T;
}

const query = (params: Record<string, string | undefined>): string => {
  const entries = Object.entries(params).filter((e): e is [string, string] => Boolean(e[1]));
  return entries.length ? `?${new URLSearchParams(entries)}` : '';
};
const seg = encodeURIComponent;

export interface NewAnnotation extends Partial<Pick<Annotation, 'x' | 'y' | 'x2' | 'y2' | 'point3d' | 'timeSec' | 'frame' | 'fps' | 'endSec' | 'verdict'>> {
  projectId?: string;
  assetId: string;
  stage: StageId;
  version: number;
  fileName: string;
  kind: Annotation['kind'];
  text: string;
  author?: string;
  selector?: string;
}

export interface VersionRef {
  projectId?: string;
  assetId: string;
  stage: StageId;
  version: number;
}

export type VariantAction = 'approve' | 'revise' | 'reject_all';

export const api = {
  projects: () => request<{ projects: Project[] }>('/api/projects').then((r) => r.projects),
  assets: (project?: string) => request<{ assets: AssetSummary[] }>(`/api/assets${query({ project })}`).then((r) => r.assets),
  asset: (id: string, project?: string) => request<AssetDetail>(`/api/assets/${seg(id)}${query({ project })}`),
  /** Attached scripts compared with the previous version, or with `from` when given. */
  sourceDiff: (id: string, params: { project?: string; stage: StageId; version: number; from?: number }) =>
    request<{ diffs: SourceDiff[] }>(
      `/api/assets/${seg(id)}/diff${query({
        project: params.project,
        stage: params.stage,
        version: String(params.version),
        from: params.from !== undefined ? String(params.from) : undefined,
      })}`,
    ).then((r) => r.diffs),
  annotate: (body: NewAnnotation) => request<{ annotation: Annotation }>('/api/annotations', 'POST', body).then((r) => r.annotation),
  patchAnnotation: (id: string, body: Partial<Pick<Annotation, 'resolved' | 'text' | 'verdict'>>) =>
    request<{ annotation: Annotation }>(`/api/annotations/${seg(id)}`, 'PATCH', body).then((r) => r.annotation),
  deleteAnnotation: (id: string) => request<{ ok: true }>(`/api/annotations/${seg(id)}`, 'DELETE'),
  decide: (body: VersionRef & { status: Decision['status']; summary?: string }) => request<{ decision: Decision; locked: boolean }>('/api/decisions', 'POST', body),
  pickVariant: (body: VersionRef & { variantLabel: string; action: VariantAction; note?: string }) => request<{ decision: Decision }>('/api/variants/pick', 'POST', body),
  tuner: (project?: string) => request<TunerState>(`/api/tuner${query({ project })}`),
  applyTuner: (body: { projectId?: string; expectedHash: string; values: Record<string, number | boolean> }) => request<TunerState>('/api/tuner/apply', 'POST', body),
  exportUrl: (id: string, project?: string) => `/api/export/${seg(id)}${query({ project })}`,
};

export type LiveState = 'connecting' | 'live' | 'offline';

/** Live updates. Reopens a stream that the browser gave up on. */
export function connectEvents(onEvent: (event: SseEvent) => void, onState: (state: LiveState, reconnected: boolean) => void): () => void {
  let source: EventSource | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = 1000;
  let dropped = false;

  const receive = (message: MessageEvent<string>) => {
    try {
      const event = JSON.parse(message.data) as SseEvent;
      if (event && typeof event.type === 'string') onEvent(event);
    } catch {
      /* Heartbeats and malformed lines carry no update. */
    }
  };

  const open = () => {
    onState('connecting', false);
    const current = new EventSource('/api/events');
    source = current;
    current.onopen = () => {
      delay = 1000;
      onState('live', dropped);
      dropped = false;
    };
    current.onmessage = receive;
    current.onerror = () => {
      dropped = true;
      onState('offline', false);
      if (current.readyState !== EventSource.CLOSED) return;
      clearTimeout(retry);
      retry = setTimeout(open, delay);
      delay = Math.min(delay * 2, 15000);
    };
  };
  open();
  return () => {
    clearTimeout(retry);
    source?.close();
  };
}
