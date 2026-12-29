import { createHash, randomUUID } from 'node:crypto';
import { closeSync, linkSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, extname, relative, resolve, sep } from 'node:path';
import { Problem, safePath } from './db.js';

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

export function getBlobPath(root: string, sha256: string, fileName: string): string {
  if (!/^[a-f0-9]{64}$/i.test(sha256)) throw new Problem('Invalid SHA-256');
  if (lstatSync(resolve(root),{throwIfNoEntry:false})?.isSymbolicLink()) throw new Problem('Unsafe store root',403);
  const digest = sha256.toLowerCase();
  const ext = extname(fileName).toLowerCase();
  return safePath(resolve(root),'cas',digest.slice(0,2),digest + (/^\.[a-z0-9]{1,12}$/.test(ext) ? ext : ''));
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
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return reuse();
      throw error;
    }
    return {sha256,relPath,absPath,deduped:false,created:true};
  } finally { unlinkSync(temp); }
}
