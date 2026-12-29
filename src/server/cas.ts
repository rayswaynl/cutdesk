import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, copyFileSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, extname, relative, resolve, sep } from 'node:path';
import { Problem, safePath, type Store } from './db.js';

export function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export function hashFile(path: string): string {
  if (!lstatSync(path,{throwIfNoEntry:false})?.isFile()) throw new Problem('Expected a regular file',404);
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(128 * 1024);
  const fd = openSync(path,'r');
  try {
    let n: number;
    while ((n = readSync(fd,buf,0,buf.length,null)) > 0) hash.update(buf.subarray(0,n));
    return hash.digest('hex');
  } finally { closeSync(fd); }
}

export function verifyBlob(path: string, expectedSha256: string): boolean {
  return lstatSync(path,{throwIfNoEntry:false})?.isFile() === true && hashFile(path) === expectedSha256;
}

function blobName(digest: string, fileName: string) {
  const ext = extname(fileName).toLowerCase();
  return digest + (/^\.[a-z0-9]{1,12}$/.test(ext) ? ext : '');
}

export function getBlobPath(root: string, sha256: string, fileName: string): string {
  if (!/^[a-f0-9]{64}$/i.test(sha256)) throw new Problem('Invalid SHA-256');
  if (lstatSync(resolve(root),{throwIfNoEntry:false})?.isSymbolicLink()) throw new Problem('Unsafe store root',403);
  const digest = sha256.toLowerCase();
  return safePath(resolve(root),'cas',digest.slice(0,2),blobName(digest,fileName));
}

function entries(path: string) {
  return lstatSync(path,{throwIfNoEntry:false})?.isDirectory() ? readdirSync(path,{withFileTypes:true}) : [];
}

export function casStats(store: Pick<Store,'root'|'db'>) {
  // Legacy media has no CAS reference. The extension is part of the on-disk blob identity.
  const refs = new Map<string,number>();
  let logicalFiles = 0, logicalBytes = 0;
  const rows = store.db.prepare("SELECT name, json_extract(payload,'$.sha256') AS sha, "+
    "json_extract(payload,'$.sizeBytes') AS bytes FROM files WHERE json_type(payload,'$.sha256')='text'").all();
  for (const {name,sha,bytes} of rows) {
    if (typeof name !== 'string' || typeof sha !== 'string' || typeof bytes !== 'number') continue;
    const key = blobName(sha.toLowerCase(),name);
    refs.set(key,(refs.get(key) ?? 0)+bytes);
    logicalFiles++;
    logicalBytes += bytes;
  }
  let blobs = 0, storedBytes = 0, referencedBytes = 0;
  const cas = resolve(store.root,'cas');
  for (const shard of entries(cas)) {
    if (!shard.isDirectory() || !/^[a-f0-9]{2}$/.test(shard.name)) continue;
    const folder = resolve(cas,shard.name);
    for (const file of entries(folder)) {
      if (!file.isFile() || !file.name.startsWith(shard.name) || !/^[a-f0-9]{64}(?:\.[a-z0-9]{1,12})?$/.test(file.name)) continue;
      const stat = lstatSync(resolve(folder,file.name),{throwIfNoEntry:false});
      if (!stat?.isFile()) continue;
      blobs++;
      storedBytes += stat.size;
      referencedBytes += refs.get(file.name) ?? 0;
    }
  }
  // Missing blobs are not savings. Unreferenced blobs still occupy space.
  const savedBytes = Math.max(0,referencedBytes-storedBytes);
  const backupDirs = entries(resolve(store.root,'backups')).filter(entry => entry.isDirectory()).length;
  return {blobs,logicalFiles,logicalBytes,storedBytes,savedBytes,backupDirs};
}

export function putBlob(root: string, data: Buffer, fileName: string) {
  const sha256 = sha256Hex(data);
  const absPath = getBlobPath(root,sha256,fileName);
  const relPath = relative(root,absPath).split(sep).join('/');
  function reuse() {
    if (!verifyBlob(absPath,sha256)) throw new Problem('Corrupt media blob',500);
    return {sha256,relPath,absPath,deduped:true,created:false};
  }
  if (lstatSync(absPath,{throwIfNoEntry:false})) return reuse();
  mkdirSync(dirname(absPath),{recursive:true});
  // An exclusive hard link publishes all bytes at once without replacing a racing writer.
  const temp = absPath + '.' + randomUUID() + '.tmp';
  const fd = openSync(temp,'wx');
  try {
    try { writeFileSync(fd,data); } finally { closeSync(fd); }
    try { linkSync(temp,absPath); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return reuse();
      // Some removable Windows volumes report EISDIR for unsupported hard links.
      // Keep exclusive creation under the same SQLite writer lock on these volumes.
      if (!['EISDIR','ENOSYS','ENOTSUP','EPERM','EXDEV'].includes(code ?? '')) throw error;
      try { copyFileSync(temp,absPath,constants.COPYFILE_EXCL); }
      catch (copyError) {
        if ((copyError as NodeJS.ErrnoException).code === 'EEXIST') return reuse();
        throw copyError;
      }
    }
    return {sha256,relPath,absPath,deduped:false,created:true};
  } finally { unlinkSync(temp); }
}
