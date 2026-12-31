import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, unlinkSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { z } from 'zod';
import { labelOf, variantLabelLimit } from '../shared/variants.js';
import type { Annotation, AssetDetail, AssetSummary, AssetVersion, Decision, FileEntry,
  MediaKind, PageComment, Project, SourceDiff, SseEvent, StageId } from '../shared/types.js';
import { getBlobPath, putBlob } from './cas.js';
import { checkedSource, diffVersionSources } from './sources.js';

export const stages = ['brief', 'concept', 'model', 'look', 'in_engine', 'final'] as const;
export const stageId = z.enum(stages);
export const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/);
export const author = z.string().trim().min(1).max(100).default('Reviewer');
export const now = () => new Date().toISOString();
export class Problem extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409 | 413 | 500 = 400) { super(message); }
}

export function checkSegment(name: string) {
  if (!name || name.length > 240 || name.includes('..') || /[\\/:*?"<>|]|[. ]$/.test(name) || [...name].some(c=>c.charCodeAt(0)<32)
      || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) throw new Problem('Invalid path', 403);
}

export function safePath(root: string, ...segments: string[]) {
  let path = root;
  for (const name of segments) {
    checkSegment(name);
    path = resolve(path, name);
    if (!path.startsWith(root.endsWith(sep) ? root : root + sep) || lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Problem('Unsafe path', 403);
  }
  return path;
}

const formats: Record<string, [MediaKind, string]> = {
  '.glb': ['model','model/gltf-binary'], '.gltf': ['model','model/gltf+json'],
  '.mp4': ['video','video/mp4'], '.webm': ['video','video/webm'], '.mov': ['video','video/quicktime'],
  '.wav': ['audio','audio/wav'], '.mp3': ['audio','audio/mpeg'], '.ogg': ['audio','audio/ogg'],
  '.flac': ['audio','audio/flac'], '.m4a': ['audio','audio/mp4'],
  '.png': ['image','image/png'], '.webp': ['image','image/webp'], '.gif': ['image','image/gif'],
  '.jpg': ['image','image/jpeg'], '.jpeg': ['image','image/jpeg'], '.avif': ['image','image/avif'],
  '.html': ['web','text/html'], '.json': ['doc','application/json'], '.txt': ['doc','text/plain'],
  '.pdf': ['doc','application/pdf'], '.css': ['doc','text/css'], '.js': ['doc','text/javascript'],
  '.svg': ['image','image/svg+xml'], '.woff2': ['doc','font/woff2'], '.ico': ['image','image/x-icon'],
};
export function format(name: string): [MediaKind, string] {
  return formats[extname(name).toLowerCase()] ?? ['doc', 'application/octet-stream'];
}

export const media = z.enum(['model','video','audio','image','web','tuner','doc']);
export const upload = z.object({
  name: z.string().min(1), data: z.instanceof(Buffer), media: media.optional(),
  variantLabel: z.string().trim().max(variantLabelLimit).optional(), rationale: z.string().max(1000).optional(),
  width: z.number().positive().optional(), height: z.number().positive().optional(),
  fps: z.number().positive().optional(), durationSec: z.number().positive().optional(),
});
const sourceEntrySchema = z.object({
  path:z.string(), content:z.string(), sha256:z.string().optional(), sizeBytes:z.number().optional(),
}).transform(entry => checkedSource(entry));
export const submission = z.object({
  projectId: identifier.optional(), assetId: identifier, stage: stageId, name: z.string().trim().min(1).max(200).optional(),
  kind: media.optional(), route: z.enum(['asset','video','audio','web','tuner','variants']).optional(),
  description: z.string().max(5000).optional(), author: author.default('Agent'), note: z.string().max(10000).default(''),
  meta: z.record(z.string(),z.union([z.string(),z.number().finite(),z.boolean()])).optional(),
  prompt: z.string().max(10000).optional(),
  sources: z.array(sourceEntrySchema).max(20).optional(),
  files: z.array(upload).min(1).max(100),
});
export const target = z.object({
  projectId: identifier.optional(), assetId: identifier, stage: stageId, version: z.number().int().positive(),
});
const fraction = z.number().min(0).max(1);
const note = z.string().trim().min(1).max(10000);
const verdict = z.enum(['change','keep','reject']);
export const annotation = target.extend({
  fileName: z.string(), kind: z.enum(['pin','draw','timecode','audio','point3d','page']),
  x: fraction.optional(), y: fraction.optional(), x2: fraction.optional(), y2: fraction.optional(),
  point3d: z.tuple([z.number(),z.number(),z.number()]).optional(), selector: z.string().max(2000).optional(),
  timeSec: z.number().nonnegative().optional(), endSec: z.number().nonnegative().optional(),
  frame: z.number().int().safe().nonnegative().optional(), fps: z.number().positive().max(1000).optional(),
  author, verdict: verdict.default('change'), text: note,
});
const decision = target.extend({
  status: z.enum(['approved','changes','rejected']), summary: z.string().max(10000).default(''),
  selectedVariant: z.string().max(variantLabelLimit).optional(), author,
});
const page = z.object({
  pageUrl: z.string().url().max(4096).regex(/^https?:\/\//i), selector: z.string().max(2000).optional(),
  x: fraction, y: fraction, text: note, author,
});
type VersionRow = { id: number; stage: StageId; version: number; status: AssetVersion['status']; payload: string };
type AssetRow = Pick<AssetDetail, 'id'|'name'|'projectId'|'kind'|'route'|'currentStage'|'description'|'updatedAt'>;

function inferRoute(kind: MediaKind, files: { variantLabel?: string }[]): AssetVersion['route'] {
  if (files.some(file => file.variantLabel)) return 'variants';
  return kind === 'video' || kind === 'audio' || kind === 'tuner' || kind === 'web' ? kind : 'asset';
}

export class Store {
  readonly db: DatabaseSync;
  readonly root: string;
  constructor(dir: string) {
    mkdirSync(resolve(dir), { recursive: true });
    this.root = realpathSync(dir);
    this.db = new DatabaseSync(safePath(this.root, 'cutdesk.sqlite'));
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS measurements(hash TEXT PRIMARY KEY, payload TEXT);' +
      'CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, name TEXT, description TEXT, createdAt TEXT);' +
      'CREATE TABLE IF NOT EXISTS assets(projectId TEXT REFERENCES projects, id TEXT, name TEXT, kind TEXT, route TEXT, ' +
      'description TEXT, currentStage TEXT, updatedAt TEXT, PRIMARY KEY(projectId,id));' +
      'CREATE TABLE IF NOT EXISTS versions(id INTEGER PRIMARY KEY, projectId TEXT, assetId TEXT, stage TEXT, version INTEGER, ' +
      'status TEXT, payload TEXT, FOREIGN KEY(projectId,assetId) REFERENCES assets, UNIQUE(projectId,assetId,stage,version));' +
      'CREATE TABLE IF NOT EXISTS files(versionId INTEGER REFERENCES versions, name TEXT, payload TEXT, PRIMARY KEY(versionId,name));' +
      'CREATE TABLE IF NOT EXISTS annotations(id TEXT PRIMARY KEY, versionId INTEGER REFERENCES versions, payload TEXT);' +
      'CREATE INDEX IF NOT EXISTS notes_by_version ON annotations(versionId);' +
      'CREATE TABLE IF NOT EXISTS decisions(id TEXT PRIMARY KEY, versionId INTEGER REFERENCES versions, payload TEXT);' +
      'CREATE INDEX IF NOT EXISTS decisions_by_version ON decisions(versionId);' +
      'CREATE TABLE IF NOT EXISTS tuner_saves(projectId TEXT REFERENCES projects, payload TEXT);' +
      'CREATE TABLE IF NOT EXISTS page_comments(id TEXT PRIMARY KEY, url TEXT, payload TEXT);' +
      'CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, payload TEXT);'
    );
  }
  rows<T>(sql: string, ...params: SQLInputValue[]) {
    return this.db.prepare(sql).all(...params) as T[];
  }
  run(sql: string, ...params: SQLInputValue[]) {
    return this.db.prepare(sql).run(...params);
  }
  payloads<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.rows<{payload: string}>(sql, ...params).map(row => JSON.parse(row.payload));
  }
  atomic<T>(fn: () => T, beforeRollback?: () => void): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { beforeRollback?.(); }
      finally { this.db.exec('ROLLBACK'); }
      throw error;
    }
  }
  event(event: Omit<SseEvent,'at'>) {
    const at = now();
    if (event.assetId) this.run('UPDATE assets SET updatedAt=? WHERE projectId=? AND id=?', at, event.projectId!, event.assetId);
    this.run('INSERT INTO events(payload) VALUES (?)', JSON.stringify({ ...event, at }));
  }
  projects() { return this.rows<Project>('SELECT * FROM projects ORDER BY rowid'); }
  project(id?: string) { return identifier.parse(id ?? this.projects()[0]?.id ?? 'default'); }
  addProject(id: string, name = id === 'default' ? 'Default' : id, description = '') {
    this.run('INSERT OR IGNORE INTO projects VALUES (?,?,?,?)', identifier.parse(id), name, description, now());
  }
  private versionRow(ref: z.infer<typeof target>) {
    const row = this.rows<VersionRow>('SELECT * FROM versions WHERE projectId=? AND assetId=? AND stage=? AND version=?',
      this.project(ref.projectId), ref.assetId, ref.stage, ref.version)[0];
    if (!row) throw new Problem('Version not found', 404);
    if (row.status === 'approved') throw new Problem('Approved version is locked. Submit a new version.', 409);
    return row;
  }
  private version(row: VersionRow): AssetVersion {
    const payload = JSON.parse(row.payload);
    const files = this.payloads<FileEntry>('SELECT payload FROM files WHERE versionId=? ORDER BY rowid', row.id);
    // A legacy asset's explicit route belongs only to its last submission. Older
    // versions have no reliable route other than their own labels and media.
    const latest = payload.route ? undefined : this.rows<Pick<AssetRow,'kind'|'route'>>(
      'SELECT a.kind,a.route FROM versions v JOIN assets a ON a.projectId=v.projectId AND a.id=v.assetId ' +
      'WHERE v.id=? AND v.id=(SELECT MAX(id) FROM versions WHERE projectId=v.projectId AND assetId=v.assetId)',row.id)[0];
    const kind = payload.kind ?? latest?.kind ?? files[0].media;
    const route = payload.route ?? latest?.route ?? inferRoute(kind,files);
    return {
      ...payload, kind, route, files, version: row.version, status: row.status, locked: row.status === 'approved',
      annotations: this.payloads<Annotation>('SELECT payload FROM annotations WHERE versionId=? ORDER BY rowid', row.id),
      decision: this.payloads<Decision>('SELECT payload FROM decisions WHERE versionId=? ORDER BY rowid DESC LIMIT 1', row.id)[0],
    };
  }
  private summary(asset: AssetRow): AssetSummary {
    const { description: _description, ...base } = asset;
    const state: AssetSummary['stages'] = {};
    let openNotes = 0, thumbnailUrl: string | undefined;
    const latest = this.rows<VersionRow>('SELECT v.* FROM versions v JOIN ' +
      '(SELECT stage, MAX(version) AS version FROM versions WHERE projectId=? AND assetId=? GROUP BY stage) t ' +
      'USING(stage, version) WHERE v.projectId=? AND v.assetId=?', asset.projectId, asset.id, asset.projectId, asset.id);
    for (const row of latest) {
      state[row.stage] = { latestVersion: row.version, locked: row.status === 'approved', status: row.status };
      if (row.stage === asset.currentStage) {
        const version = this.version(row);
        openNotes = version.annotations.filter(a => !a.resolved).length;
        thumbnailUrl = version.files.find(f => f.media === 'image')?.url;
      }
    }
    return { ...base, ...state[asset.currentStage]!, stages: state, openNotes, thumbnailUrl };
  }
  list(project?: string, status?: string, q = '') {
    return this.rows<AssetRow>('SELECT * FROM assets WHERE projectId=? ORDER BY updatedAt DESC, rowid', this.project(project))
      .filter(a => [a.id,a.name,a.description].join(' ').toLowerCase().includes(q.toLowerCase()))
      .map(a => this.summary(a)).filter(a => !status || a.status === status);
  }
  detail(id: string, project?: string): AssetDetail {
    const projectId = this.project(project);
    const asset = this.rows<AssetRow>('SELECT * FROM assets WHERE projectId=? AND id=?', projectId, id)[0];
    if (!asset) throw new Problem('Asset not found', 404);
    const versions = {} as AssetDetail['versions'];
    for (const stage of stages) versions[stage] = [];
    for (const row of this.rows<VersionRow>('SELECT * FROM versions WHERE projectId=? AND assetId=? ORDER BY version', projectId,id))
      versions[row.stage].push(this.version(row));
    return { ...this.summary(asset), description: asset.description, stageOrder: [...stages], versions };
  }
  resolveMediaFile(projectId: string, assetId: string, stage: StageId, version: number, fileName: string) {
    const file = this.payloads<FileEntry>(
      'SELECT f.payload FROM files f JOIN versions v ON v.id=f.versionId ' +
      'WHERE v.projectId=? AND v.assetId=? AND v.stage=? AND v.version=? AND f.name=?',
      projectId,assetId,stage,version,fileName)[0];
    if (!file) throw new Problem('Media not found',404);
    const path = file.sha256 !== undefined ? getBlobPath(this.root,file.sha256,fileName)
      : safePath(this.root,'media',projectId,assetId,stage,'v'+String(version).padStart(3,'0'),fileName);
    return {path,sha256:file.sha256};
  }
  sourceDiff(assetId: string, projectId?: string, stage?: StageId, version?: number, fromVersion?: number): SourceDiff[] {
    const asset = this.detail(assetId,projectId);
    const versions = asset.versions[stage ?? asset.currentStage];
    const target = version ?? versions.at(-1)?.version;
    if (!target) throw new Problem('Version not found',404);
    return diffVersionSources(versions,target,fromVersion);
  }
  submit(input: z.input<typeof submission>, seedVersion?: number, gate?: {gateStatus:string;gateSha256:string}) {
    const body = submission.parse(input);
    const { assetId, stage, note, author, files, prompt, sources } = body;
    // The public upload metadata cannot stand in for an imported file report.
    const meta = body.meta || gate ? {...body.meta,gateStatus:gate?.gateStatus,gateSha256:gate?.gateSha256} : undefined;
    if (sources && new Set(sources.map(s => s.path.toLowerCase())).size !== sources.length)
      throw new Problem('Duplicate source path',409);
    const created: ReturnType<typeof putBlob>[] = [];
    let versionId: number | bigint;
    return this.atomic(() => {
      const projectId = this.project(body.projectId);
      this.addProject(projectId);
      const latest = this.rows<{n: number}>('SELECT COALESCE(MAX(version),0) n FROM versions WHERE projectId=? AND assetId=? AND stage=?',
        projectId, assetId, stage)[0].n;
      if (seedVersion && latest >= seedVersion) return;
      const version = seedVersion ?? latest + 1;
      const createdAt = now();
      const kind = body.kind ?? files[0].media ?? format(files[0].name)[0];
      const route = body.route ?? inferRoute(kind,files);
      if (route === 'variants') {
        const labels = files.map(labelOf);
        if (labels.some(label => label.length > variantLabelLimit))
          throw new Problem(`Variant labels and fallback filenames must be at most ${variantLabelLimit} characters`);
        if (new Set(labels).size !== files.length) throw new Problem('Duplicate variant label',409);
      }
      // Preserve the last legacy route before overwriting the asset summary, even
      // for an explicit variants round with no labels. Leave existing keys intact.
      this.run("UPDATE versions AS v SET payload=json_insert(v.payload,'$.kind',a.kind,'$.route',a.route) " +
        "FROM assets AS a WHERE a.projectId=? AND a.id=? AND json_type(v.payload,'$.route') IS NULL " +
        'AND v.id=(SELECT MAX(id) FROM versions WHERE projectId=a.projectId AND assetId=a.id)',projectId,assetId);
      this.run('INSERT INTO assets VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(projectId,id) DO UPDATE SET ' +
        'name=COALESCE(?,assets.name), kind=excluded.kind, route=excluded.route, ' +
        'currentStage=excluded.currentStage, updatedAt=excluded.updatedAt',
        projectId, assetId, body.name ?? assetId, kind, route, body.description ?? '', stage, createdAt, body.name ?? null);
      const parts = ['media',projectId,assetId,stage,'v' + String(version).padStart(3,'0')];
      const paths = files.map(f => safePath(this.root,...parts,f.name));
      if (new Set(paths.map(p => p.toLowerCase())).size !== files.length)
        throw new Problem('Duplicate file name',409);
      versionId = this.run('INSERT INTO versions(projectId,assetId,stage,version,status,payload) VALUES (?,?,?,?,?,?)',
        projectId,assetId,stage,version,'in_review',JSON.stringify({ note,author,createdAt,meta,kind,route,prompt,sources })).lastInsertRowid;
      for (const [i,{ data, name, ...attrs }] of files.entries()) {
        const blob = putBlob(this.root,data,name);
        if (blob.created) created.push(blob);
        const [inferred,mimeType] = format(name);
        const file: FileEntry = { name, ...attrs, media:attrs.media ?? (i === 0 ? kind : inferred), mimeType, sizeBytes: data.length,
          sha256:blob.sha256,deduped:blob.deduped,url: '/' + [...parts,name].map(encodeURIComponent).join('/') };
        this.run('INSERT INTO files VALUES (?,?,?)', versionId,name,JSON.stringify(file));
      }
      this.event({ type:'asset.updated', projectId,assetId,stage,version });
      return this.version(this.rows<VersionRow>('SELECT * FROM versions WHERE id=?', versionId)[0]);
    },() => {
      // The writer lock still covers this check. Ignore only rows about to roll back.
      for (const blob of created) {
        const refs = this.rows("SELECT 1 FROM files WHERE versionId<>? AND json_extract(payload,'$.sha256')=? LIMIT 1",
          versionId,blob.sha256);
        if (!refs.length) unlinkSync(blob.absPath);
      }
    });
  }
  annotate(input: unknown, measured?: FileEntry) {
    const { projectId: project, ...data } = annotation.parse(input);
    return this.atomic(() => {
      const projectId = this.project(project);
      const { id } = this.versionRow({ ...data, projectId });
      const file = this.payloads<FileEntry>('SELECT payload FROM files WHERE versionId=? AND name=?',id,data.fileName)[0];
      if (!file) throw new Problem('File not found',404);
      if (data.frame !== undefined || data.fps !== undefined) {
        if (data.frame === undefined || !data.fps || !['audio','video'].includes(file.media)
            || data.kind !== (file.media === 'audio' ? 'audio' : 'timecode'))
          throw new Problem('A frame pin requires media, frame and fps.');
        const rate = measured?.fps ?? file.fps;
        if (file.media === 'video' && rate) {
          if (Math.abs(rate - data.fps) > 0.00051) throw new Problem('Use the source video frame rate.');
          data.fps = rate;
        }
        const duration = measured?.durationSec ?? file.durationSec;
        const start = data.frame / data.fps;
        if (!Number.isFinite(start) || (duration && start >= duration))
          throw new Problem('Frame outside this take.');
        data.timeSec = start;
      }
      const item: Annotation = { ...data,id:randomUUID(),resolved:false,createdAt:now() };
      this.run('INSERT INTO annotations VALUES (?,?,?)',item.id,id,JSON.stringify(item));
      const {assetId,stage,version} = item;
      this.event({ type:'annotation.created', projectId,assetId,stage,version });
      return item;
    });
  }
  editAnnotation(id: string, patch: unknown | null) {
    return this.atomic(() => {
      const row = this.rows<{ projectId: string; payload: string }>(
        'SELECT v.projectId,a.payload FROM annotations a JOIN versions v ON v.id=a.versionId WHERE a.id=?',id)[0];
      if (!row) throw new Problem('Annotation not found',404);
      const item: Annotation = JSON.parse(row.payload);
      const { assetId,stage,version } = item;
      const ref = { projectId:row.projectId,assetId,stage,version };
      this.versionRow(ref);
      if (patch === null) this.run('DELETE FROM annotations WHERE id=?',id);
      else {
        Object.assign(item,z.object({ resolved:z.boolean(),text:note,verdict }).partial().strict().parse(patch));
        this.run('UPDATE annotations SET payload=? WHERE id=?',JSON.stringify(item),id);
      }
      this.event({ type:item.resolved && patch !== null ? 'annotation.resolved' : 'asset.updated',...ref });
      return item;
    });
  }
  decide(input: unknown, variant = false) {
    const { projectId: project,...data } = decision.parse(input);
    return this.atomic(() => {
      const projectId = this.project(project);
      const row = this.versionRow({ ...data,projectId });
      const round = this.version(row);
      if (round.route === 'variants' && data.status === 'approved' && !data.selectedVariant)
        throw new Problem('Select a variant');
      if (data.selectedVariant) {
        const matches = round.files.filter(file => labelOf(file) === data.selectedVariant);
        if (round.route !== 'variants' || !matches.length) throw new Problem('Variant not found',404);
        if (matches.length !== 1) throw new Problem('Ambiguous variant label',409);
      }
      const item: Decision = { ...data,id:randomUUID(),locked:data.status === 'approved',createdAt:now() };
      this.run('INSERT INTO decisions VALUES (?,?,?)',item.id,row.id,JSON.stringify(item));
      this.run('UPDATE versions SET status=? WHERE id=?',item.status,row.id);
      const { assetId,stage,version } = item;
      this.event({ type:variant ? 'variant.picked' : 'decision.created',projectId,assetId,stage,version });
      return item;
    });
  }
  comments(url?: string) {
    return this.payloads<PageComment>('SELECT payload FROM page_comments WHERE (? IS NULL OR url=?) ORDER BY rowid',url ?? null,url ?? null);
  }
  comment(input: unknown) {
    const item: PageComment = { ...page.parse(input),id:randomUUID(),createdAt:now(),resolved:false };
    this.atomic(() => {
      this.run('INSERT INTO page_comments VALUES (?,?,?)',item.id,item.pageUrl,JSON.stringify(item));
      this.event({type:'page_comment.created'});
    });
    return item;
  }
  resolveComment(id: string, input: unknown, origin?: string) {
    return this.atomic(() => {
      const item = this.payloads<PageComment>('SELECT payload FROM page_comments WHERE id=?',id)[0];
      if (!item || (origin && new URL(item.pageUrl).origin !== origin)) throw new Problem('Comment not found',404);
      item.resolved = z.object({ resolved:z.boolean().optional() }).parse(input).resolved ?? !item.resolved;
      this.run('UPDATE page_comments SET payload=? WHERE id=?',JSON.stringify(item),id);
      this.event({type:'page_comment.created'});
      return item;
    });
  }
}
