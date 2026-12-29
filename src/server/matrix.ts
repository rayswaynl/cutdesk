import { constants, copyFileSync, mkdirSync, readFileSync, realpathSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, resolve } from 'node:path';
import { z } from 'zod';
import type { Candidate, Matrix } from '../shared/matrix.js';
import { identifier, Problem, stageId, stages, type Store } from './db.js';
import { measureFile } from './measure.js';
import { hashFile, sha256Hex, verifyBlob } from './cas.js';
import { PKG_ROOT } from './seed.js';

const query = z.object({projectId: identifier.optional(), stage: stageId.optional()}).strict();

function ratio(w?: number, h?: number) {
  if (!w || !h) return '—';
  let x = w, y = h;
  while (y) [x,y] = [y,x%y];
  return w/x + ':' + h/x;
}

// A report records a file check only. No user verdict implies a listening session.
export function gateMetadata(reportPath: string, video: string, data: Buffer) {
  const stat = statSync(reportPath,{throwIfNoEntry:false});
  if (!stat?.isFile() || stat.size > 2_000_000) throw new Problem('Expected a media gate JSON report.');
  const report = z.object({
    schema_version:z.literal('media-gate-v1'), path:z.string().min(1), raw_diagnostic:z.literal(false),
    status:z.enum(['FILE_OK','BLOCKED']), passed:z.boolean(), failures:z.array(z.string()),
  }).parse(JSON.parse(readFileSync(reportPath,'utf8').replace(/^\uFEFF/,'')));
  if (!statSync(report.path,{throwIfNoEntry:false})?.isFile() || realpathSync.native(report.path) !== realpathSync.native(video) || stat.mtimeMs < statSync(video).mtimeMs)
    throw new Problem('Gate report is stale or belongs to another file.');
  if (report.passed !== (report.status === 'FILE_OK') || report.passed !== !report.failures.length)
    throw new Problem('Inconsistent gate report.');
  return {gateStatus:report.status, gateSha256:sha256Hex(data)};
}

export async function matrix(store: Store, args: unknown): Promise<Matrix> {
  const input = query.parse(args);
  const projectId = store.project(input.projectId);
  const projectName = store.projects().find(p => p.id === projectId)?.name ?? projectId;
  const clips: Candidate[] = [];
  const available = new Set<string>();
  const jobs: Promise<void>[] = [];
  for (const asset of store.list(projectId)) {
    const stage = input.stage ?? asset.currentStage;
    const versions = store.detail(asset.id,projectId).versions;
    for (const s of stages) {
      const latest = versions[s].at(-1);
      if (latest?.route !== 'variants' && latest?.files.some(f => f.media === 'video')) available.add(s);
    }
    const rounds = versions[stage];
    const latest = rounds.at(-1);
    if (!latest || latest.route === 'variants') continue;
    // The sample wall compares the two actual turntable revisions. Each keeps its own verdict.
    const paired = projectId === 'relay-demo' && asset.id === 'turntable-clip' && stage === 'look' &&
      rounds.length === 2 && rounds.every((r,i)=>r.files[0]?.name === 'demo_clip_v'+(i+1)+'.mp4');
    for (const round of paired ? rounds : [latest]) {
      const file = round.files.find(f => f.media === 'video');
      if (!file) continue;
      const status = round.meta?.gateStatus;
      const gate = file.sha256 && file.sha256 === round.meta?.gateSha256 &&
        (status === 'FILE_OK' || status === 'BLOCKED') ? status : 'Unchecked';
      const clip: Candidate = {
        assetId:asset.id, name:paired ? (round.version === 1 ? 'Radio · First cut' : 'Radio · Studio cut') : asset.name, stage, version:round.version, file, gate,
        aspect:'—', listening:'Not heard yet', verdict:round.decision?.status, summary:round.decision?.summary,
      };
      clips.push(clip);
      jobs.push(measureFile(store,projectId,asset.id,stage,round.version,file).then(() => {
        if (file.loudness?.status === 'no-track') clip.listening = 'No audio track';
        clip.aspect = ratio(file.width,file.height);
      }));
      if (jobs.length === 2) await Promise.all(jobs.splice(0));
    }
  }
  await Promise.all(jobs);
  clips.sort((a,b) => a.name.localeCompare(b.name,'en',{numeric:true}) || a.assetId.localeCompare(b.assetId));
  const params = new URLSearchParams({project:projectId});
  if (input.stage) params.set('stage',input.stage);
  return {projectId,projectName,stage:input.stage,clips,availableStages:stages.filter(s => available.has(s)),
    url:'/matrix.html?'+params};
}

// Keep large clips outside the HTML. The adjacent media directory travels with it.
export function exportMatrix(store: Store, data: Matrix, out: string) {
  if (extname(out).toLowerCase() !== '.html') throw new Problem('Use an .html filename.');
  const web = resolve(PKG_ROOT,'dist/web');
  const folder = basename(out)+'.media';
  const dest = resolve(dirname(out),folder);
  const snapshot = structuredClone(data);
  const html = readFileSync(resolve(web,'matrix.html'),'utf8');
  const bundle = (path:string) => readFileSync(resolve(web,path.slice(1)),'utf8');
  const inline = html
    .replace(/<script [^>]*src="(\/assets\/[^"]+\.js)"[^>]*><\/script>/g,(_,src) =>
      '<script type="module">'+bundle(src).replace(/<\/script/gi,'<\\/script')+'</script>')
    .replace(/<link [^>]*href="(\/assets\/[^"]+\.css)"[^>]*>/g,(_,href) => '<style>'+bundle(href)+'</style>');
  if (statSync(out,{throwIfNoEntry:false})) throw new Problem('Output already exists. Choose a new filename.');
  if (/<(?:script|link) [^>]*(?:src|href)="\/assets\//.test(inline) || !inline.includes('<style>') || !inline.includes('<script type="module">'))
    throw new Problem('Cannot inline the matrix bundle. Rebuild Cutdesk.');
  if (statSync(dest,{throwIfNoEntry:false})) throw new Problem('Media folder already exists. Choose a new filename.');
  mkdirSync(dest);
  const copied = new Set<string>();
  try {
    for (const {assetId,stage,version,file} of snapshot.clips) {
      const {path,sha256} = store.resolveMediaFile(data.projectId,assetId,stage,version,file.name);
      const digest = sha256 ?? hashFile(path);
      const ext = extname(file.name).toLowerCase();
      const name = digest+(['.mp4','.mov','.webm'].includes(ext) ? ext : '.mp4');
      if (!copied.has(name)) {
        if (sha256 && !verifyBlob(path,digest)) throw new Problem('Corrupt media blob',500);
        copyFileSync(path,resolve(dest,name),constants.COPYFILE_EXCL);
        copied.add(name);
      }
      file.sha256 = digest;
      file.url = './'+encodeURIComponent(folder)+'/'+name;
    }
    const payload = JSON.stringify(snapshot).replaceAll('<','\\u003c');
    writeFileSync(out,inline.replace('</body>',() => '<script type="application/json" id="snapshot">'+payload+'</script></body>'),{flag:'wx'});
  } catch (error) {
    // Remove only the media files this export created.
    for (const name of copied) unlinkSync(resolve(dest,name));
    rmdirSync(dest);
    throw error;
  }
}
