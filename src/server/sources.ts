import { randomUUID } from 'node:crypto';
import { closeSync, constants, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync,
  renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, parse, relative, resolve, sep } from 'node:path';
import type { AssetVersion, RestoreResult, SourceDiff, SourceEntry, StageId } from '../shared/types.js';
import { hashFile, sha256Hex, verifyBlob } from './cas.js';
import { checkSegment, Problem, safePath, type Store } from './db.js';

export const SECRET_FILE_RE = /^(?:\.env(?:\..*)?|.*\.(?:pem|key|pfx|p12)|id_(?:rsa|ed25519).*|.*credentials.*|.*\.sqlite.*|\.npmrc|\.netrc)$/i;
export const SECRET_CONTENT_RE = /sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/;
const maxBytes = 512 * 1024;

export function assertSafeSourceContent(content: string) {
  if (SECRET_CONTENT_RE.test(content)) throw new Problem('Refused source file containing potential secret',403);
  if (content.includes('\0')) throw new Problem('Expected UTF-8 text without NUL bytes');
}

function sourceParts(path: string) {
  const segments = path.split('/');
  for (const part of segments) {
    checkSegment(part);
    if (SECRET_FILE_RE.test(part)) throw new Problem('Refused sensitive source path',403);
  }
  return segments;
}

// Recompute metadata for both local snapshots and untrusted JSON/multipart submissions.
export function checkedSource(entry: Pick<SourceEntry,'path'|'content'> & Partial<SourceEntry>): SourceEntry {
  const {path,content} = entry;
  sourceParts(path);
  if (Buffer.byteLength(content) > maxBytes) throw new Problem('Source exceeds 512 KiB',413);
  assertSafeSourceContent(content);
  const bytes = Buffer.from(content);
  if (bytes.toString() !== content) throw new Problem('Invalid UTF-8 source');
  const sha256 = sha256Hex(bytes);
  if ((entry.sha256 !== undefined && entry.sha256 !== sha256) ||
      (entry.sizeBytes !== undefined && entry.sizeBytes !== bytes.length))
    throw new Problem('Source snapshot hash or size mismatch');
  return {path,content,sha256,sizeBytes:bytes.length};
}

function inside(root: string, path: string) {
  const rel = relative(root,path);
  return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..'+sep);
}

export function readSourceSnapshots(rawPaths: string[], projectRoot = process.cwd()): SourceEntry[] {
  if (rawPaths.length > 20) throw new Problem('At most 20 sources are allowed',413);
  const root = realpathSync(projectRoot);
  return rawPaths.map(raw => {
    const absolute = resolve(root,raw);
    if (raw.split(/[\\/]/).includes('..') || !inside(root,absolute)) throw new Problem('Unsafe source path',403);
    const path = relative(root,absolute).split(sep).join('/');
    const file = safePath(root,...sourceParts(path));
    const stat = lstatSync(file,{throwIfNoEntry:false});
    if (!stat?.isFile() || !inside(root,realpathSync(file))) throw new Problem('Expected a regular project file',403);
    if (stat.size > maxBytes) throw new Problem('Source exceeds 512 KiB',413);
    const bytes = readFileSync(file);
    const content = bytes.toString();
    if (!bytes.equals(Buffer.from(content))) throw new Problem('Invalid UTF-8 source');
    return checkedSource({path,content});
  });
}

type Lines = SourceDiff['lines'];
function lineChanges(from: string, to: string, limit: number) {
  const lines: Lines = [];
  let add = 0, del = 0;
  if (from === to) return {lines,add,del};
  // Keep terminators while comparing so a changed final newline is visible.
  const a = from ? from.split(/(?<=\n)/) : [], b = to ? to.split(/(?<=\n)/) : [];
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA-1] === b[endB-1]) { endA--; endB--; }
  const m = endA-start, n = endB-start;
  function emit(kind: Lines[number]['kind'], raw: string) {
    if (lines.length < limit) lines.push({kind,text:raw.replace(/\r?\n$/,'')});
  }
  function context(first: number, last: number) {
    for (let k=first; k<last && lines.length<limit; k++) emit('context',a[k]);
  }
  context(Math.max(0,start-Math.min(3,Math.max(0,limit-2))),start);
  if (!m || !n || m*n > 60_000) {
    // One replacement hunk. Reserve space for both sides even for very large edits.
    del = m;
    add = n;
    const space = Math.max(0,limit-lines.length);
    const oldCount = Math.min(m,Math.max(Math.floor(space/2),space-n));
    for (let i=0; i<oldCount; i++) emit('del',a[start+i]);
    for (let i=0; i<Math.min(n,space-oldCount); i++) emit('add',b[start+i]);
  } else {
    const width = n+1;
    const lcs = new Uint16Array((m+1)*width);
    for (let i=m-1; i>=0; i--) for (let j=n-1; j>=0; j--) {
      const k = i*width+j;
      lcs[k] = a[start+i] === b[start+j] ? 1+lcs[k+width+1] : Math.max(lcs[k+width],lcs[k+1]);
    }
    let i = 0, j = 0;
    while (i<m || j<n) {
      const first = i;
      while (i<m && j<n && a[start+i] === b[start+j]) { i++; j++; }
      context(start+first,start+Math.min(i,first+3));
      context(start+Math.max(first+3,i-3),start+i);
      if (i===m && j===n) break;
      if (j===n || (i<m && lcs[(i+1)*width+j] >= lcs[i*width+j+1])) {
        emit('del',a[start+i++]);
        del++;
      } else {
        emit('add',b[start+j++]);
        add++;
      }
    }
  }
  context(endA,Math.min(endA+3,a.length));
  return {lines,add,del};
}

export function computeLineDiff(fromText: string, toText: string, maxLines = 400): Lines {
  return lineChanges(fromText,toText,maxLines).lines;
}

export function diffVersionSources(versions: AssetVersion[], targetVersion: number, fromVersion?: number): SourceDiff[] {
  const index = versions.findIndex(v => v.version === targetVersion);
  const target = versions[index];
  const base = fromVersion === undefined ? versions[index-1] : versions.find(v => v.version === fromVersion);
  if (!target || (fromVersion !== undefined && !base)) throw new Problem('Version not found',404);
  const before = new Map(base?.sources?.map(s => [s.path,s]));
  const after = new Map(target.sources?.map(s => [s.path,s]));
  return [...new Set([...after.keys(),...before.keys()])].map(path => {
    const old = before.get(path), current = after.get(path);
    const status = !old ? 'added' : !current ? 'removed' : old.sha256 === current.sha256 ? 'unchanged' : 'modified';
    return {path,fromVersion:base?.version,toVersion:targetVersion,status,
      sha256:current?.sha256,fromSha256:old?.sha256,
      lines:status === 'unchanged' ? [] : computeLineDiff(old?.content ?? '',current?.content ?? '')};
  });
}

type RestoreOptions = {
  projectId?: string; assetId: string; stage?: StageId; version?: number;
  projectRoot?: string; outMedia?: string; dryRun?: boolean; force?: boolean;
};

function dirtySummary(path: string, content: string) {
  if (lstatSync(path).size <= maxBytes) {
    const {add,del} = lineChanges(readFileSync(path,'utf8'),content,0);
    return '+'+add+'/-'+del+' lines';
  }
  // The working file could have been replaced with a large binary since submission.
  // Treat oversized files as one replacement and count lines in bounded chunks.
  const buf = Buffer.allocUnsafe(128 * 1024);
  const fd = openSync(path,'r');
  let del = 0, last = 10;
  try {
    let n: number;
    while ((n = readSync(fd,buf,0,buf.length,null)) > 0) {
      for (let i=0; i<n; i++) if (buf[i] === 10) del++;
      last = buf[n-1];
    }
  } finally { closeSync(fd); }
  if (last !== 10) del++;
  return '+'+lineChanges('',content,0).add+'/-'+del+' lines';
}

type Write = {
  dest: string;
  bytes: Buffer | string; // A source snapshot, or the path to a verified media file.
  sha256: string;
  previous?: string;
  backup: string[];
};

function checkedOutput(path: string) {
  const root = parse(path).root;
  return safePath(root,...relative(root,path).split(sep));
}

// Use a sibling temporary file so a failed copy cannot truncate an existing destination.
function publish(write: Write) {
  const {dest,bytes,sha256,previous} = write;
  checkedOutput(dest);
  mkdirSync(dirname(dest),{recursive:true});
  const temp = resolve(dirname(dest),'.cutdesk-'+randomUUID()+'.tmp');
  try {
    if (typeof bytes === 'string') copyFileSync(bytes,temp,constants.COPYFILE_EXCL);
    else writeFileSync(temp,bytes,{flag:'wx',mode:previous ? lstatSync(dest).mode : undefined});
    if (!verifyBlob(temp,sha256)) throw new Problem('Restored data failed verification',500);
    if (previous) {
      if (!verifyBlob(dest,previous)) throw new Problem('Destination changed during restore',409);
      renameSync(temp,dest);
    } else linkSync(temp,dest);
  } finally {
    if (lstatSync(temp,{throwIfNoEntry:false})) unlinkSync(temp);
  }
}

export function restoreVersion(store: Store, opts: RestoreOptions): RestoreResult {
  const asset = store.detail(opts.assetId,opts.projectId);
  const stage = opts.stage ?? asset.currentStage;
  const versions = asset.versions[stage];
  const round = opts.version === undefined ? versions.at(-1) : versions.find(v => v.version === opts.version);
  if (!round) throw new Problem('Version not found',404);
  const root = realpathSync(opts.projectRoot ?? process.cwd());
  const result: RestoreResult = {projectId:asset.projectId,assetId:asset.id,stage,version:round.version,
    dryRun:opts.dryRun ?? false,restoredSources:[],restoredMedia:[]};
  const writes: Write[] = [], dirty: string[] = [];
  const destinations: string[] = [];
  function inspect(dest: string) {
    const key = dest.toLowerCase();
    if (destinations.some(other => other === key || inside(other,key) || inside(key,other)))
      throw new Problem('Conflicting restore destinations',409);
    destinations.push(key);
    if (dest === store.root || inside(store.root,dest))
      throw new Problem('Cannot overwrite Cutdesk storage',403);
    const stat = lstatSync(dest,{throwIfNoEntry:false});
    if (stat && !stat.isFile()) throw new Problem('Expected a regular destination file',409);
    return stat ? hashFile(dest) : undefined;
  }

  for (const entry of round.sources ?? []) {
    const {path,content,sha256} = checkedSource(entry);
    const parts = sourceParts(path);
    const dest = safePath(root,...parts);
    const previous = inspect(dest);
    if (previous === sha256) {
      result.restoredSources.push({path,sha256,status:'unchanged'});
      continue;
    }
    let diffSummary: string | undefined;
    if (previous) {
      diffSummary = dirtySummary(dest,content);
      dirty.push(path+' ('+diffSummary+')');
    }
    result.restoredSources.push({path,sha256,diffSummary,status:result.dryRun
      ? (previous ? 'dirty' : 'would_restore') : (previous ? 'backed_up' : 'restored')});
    writes.push({dest,bytes:Buffer.from(content),sha256,previous,backup:parts});
  }

  const output = opts.outMedia ? (() => {
    if (opts.outMedia.split(/[\\/]/).includes('..')) throw new Problem('Unsafe outMedia path',403);
    const resolved = resolve(root,opts.outMedia);
    if (!inside(root,resolved)) throw new Problem('outMedia must stay inside projectRoot',403);
    return resolved;
  })() : undefined;
  const mediaFolder = writes.some(w => w.backup[0].toLowerCase() === 'media') ? 'media-'+randomUUID() : 'media';
  for (const file of round.files) {
    const {path,sha256} = store.resolveMediaFile(asset.projectId,asset.id,stage,round.version,file.name);
    const stat = lstatSync(path,{throwIfNoEntry:false});
    if (!stat?.isFile()) throw new Problem('Media not found',404);
    // Legacy files have a recorded size but no original digest. Hash them now to verify the copy.
    const digest = hashFile(path);
    if (stat.size !== file.sizeBytes || (sha256 !== undefined && digest !== sha256))
      throw new Problem('Media failed verification: '+file.name,500);
    const outPath = output ? (round.files.length === 1 ? checkedOutput(output)
      : safePath(checkedOutput(output),file.name)) : undefined;
    const item: RestoreResult['restoredMedia'][number] = {
      name:file.name,sha256:digest,outPath,verified:sha256 !== undefined,status:'skipped',
    };
    result.restoredMedia.push(item);
    if (!outPath) continue;
    const previous = inspect(outPath);
    if (previous === digest) continue;
    if (previous) dirty.push(outPath+' (media)');
    item.status = result.dryRun ? 'would_restore' : 'restored';
    writes.push({dest:outPath,bytes:path,sha256:digest,previous,backup:[mediaFolder,basename(outPath)]});
  }
  if (result.dryRun) return result;
  if (dirty.length && !opts.force) throw new Problem('Dirty files: '+dirty.join(', ')+'. Pass --force to back up and restore.',409);
  if (dirty.length) {
    const backups = safePath(store.root,'backups');
    mkdirSync(backups,{recursive:true});
    result.backupDir = mkdtempSync(safePath(backups,new Date().toISOString().replace(/[:.]/g,'-')+'-'));
    for (const write of writes) {
      if (!write.previous) continue;
      const backup = safePath(result.backupDir,...write.backup);
      mkdirSync(dirname(backup),{recursive:true});
      copyFileSync(write.dest,backup,constants.COPYFILE_EXCL);
      if (!verifyBlob(backup,write.previous)) throw new Problem('Backup verification failed',409);
    }
  }
  for (const write of writes) publish(write);
  return result;
}
