import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { identifier, media, Problem, safePath, stageId, stages, type Store } from '../server/db.js';
import { applyTuner, readTuner } from '../server/tuner.js';
import { version } from '../server/app.js';
import { diffVersionSources, readSourceSnapshots, restoreVersion, SECRET_FILE_RE } from '../server/sources.js';
import { measuredDetail, measureFile } from '../server/measure.js';
import { matrix, gateMetadata, exportMatrix } from '../server/matrix.js';
import { casStats } from '../server/cas.js';

const string = {type:'string'};
const project = {projectId:string};
const asset = { ...project,assetId:string,stage:{type:'string',enum:stages} };
const revision = {oneOf:[{type:'integer',minimum:1},{type:'string',pattern:'^v?0*[1-9][0-9]*$'}]};
const localFile = {type:'object',properties:{path:string,variantLabel:string,rationale:string},
  required:['path'],additionalProperties:false};
const tool = (name:string,description:string,properties:Record<string,unknown>,required:string[] = []) => ({
  name:'cutdesk_'+name,description,inputSchema:{type:'object',properties,required,additionalProperties:false},
});
export const tools = [
  tool('list_assets','List assets and open note counts.',{...project,status:string,q:string}),
  tool('matrix','List current video candidates, measurements, gate reports, verdicts and the review wall URL. Set out to a new relative HTML path to export an offline copy.',
    {...project,stage:{type:'string',enum:stages},out:string}),
  tool('submit','Submit local files and optional source snapshots relative to projectRoot (default working directory).',
    { ...asset,files:{type:'array',items:{oneOf:[string,localFile]},minItems:1,maxItems:100},
      projectRoot:string,sources:{type:'array',items:string,maxItems:20},prompt:{type:'string',maxLength:10000},
      kind:{type:'string',enum:media.options},name:string,note:string,author:string,variant:string,rationale:string },
    ['assetId','stage','files']),
  tool('restore','Restore project sources and optionally export media. Use dryRun to preview, force to back up and replace dirty files.',
    {...asset,version:{type:'integer',minimum:1},projectRoot:string,outMedia:string,dryRun:{type:'boolean'},force:{type:'boolean'}},
    ['assetId']),
  tool('diff','Compare source snapshots. Defaults to the previous and latest versions at the current stage.',
    {...asset,from:revision,to:revision},['assetId']),
  tool('stats','Report store-wide CAS file counts, bytes saved and restore backup count.',{}),
  tool('pin','Pin a zero-based frame on a video or audio file. Audio defaults to 24 fps.',
    {...asset,version:revision,fileName:string,frame:{type:'integer',minimum:0},fps:{type:'number',exclusiveMinimum:0,maximum:1000},
      text:string,author:string},['assetId','frame','text']),
  tool('get_notes','Read measurements, annotations and decisions for one asset, optionally by stage.',asset,['assetId']),
  tool('wait_verdict','Wait for the latest submitted version to receive a decision. Timeout is in seconds.',
    {...asset,timeout:{type:'number',minimum:0,maximum:3600,default:300}},['assetId']),
  tool('tuner_read','Read typed parameters, limits, history and the current file hash.',project),
  tool('tuner_write','Apply values keyed by field id, using the current expectedHash.',
    {...project,author:string,expectedHash:string,values:{type:'object',additionalProperties:{type:['boolean','number']}}},
    ['expectedHash','values']),
];
const params = z.object({projectId:identifier.optional(),assetId:identifier.optional(),stage:stageId.optional()});
export const versionNumber = z.union([z.number(),z.string().regex(/^v?\d+$/).transform(s => Number(s.replace(/^v/,'')))])
  .pipe(z.number().int().positive().safe());
const comparison = params.extend({assetId:identifier,from:versionNumber.optional(),to:versionNumber.optional()}).strict();

export function diffSources(store: Store, args: unknown) {
  const input = comparison.parse(args);
  const asset = store.detail(input.assetId,input.projectId);
  const stage = input.stage ?? asset.currentStage;
  const versions = asset.versions[stage];
  const toVersion = input.to ?? versions.at(-1)?.version;
  if (!toVersion) throw new Problem('Version not found',404);
  const diffs = diffVersionSources(versions,toVersion,input.from);
  const fromVersion = input.from ?? versions[versions.findIndex(v => v.version === toVersion)-1]?.version ?? null;
  return {assetId:asset.id,projectId:asset.projectId,stage,fromVersion,toVersion,diffs};
}

const local = params.extend({
  assetId:identifier,stage:stageId,kind:media.optional(),
  projectRoot:z.string().min(1).optional(),sources:z.array(z.string().min(1)).max(20).optional(),
  prompt:z.string().max(10000).optional(),
  files:z.array(z.union([z.string().min(1),z.object({
    path:z.string().min(1),variantLabel:z.string().optional(),rationale:z.string().optional(),
  }).strict()])).min(1).max(100),
  name:z.string().optional(),note:z.string().optional(),author:z.string().optional(),
  variant:z.string().optional(),rationale:z.string().optional(),
});
export function submitFiles(store: Store, args: unknown, opts: { confine?: boolean; gate?: string } = {}) {
  const request = local.parse(args);
  const root = realpathSync(request.projectRoot ?? process.cwd());
  const sources = request.sources && readSourceSnapshots(request.sources,root);
  const single = request.files.length === 1 ? request : undefined;
  const files = request.files.map(entry => {
    const file = typeof entry === 'string' ? {path:entry} : entry;
    if (opts.confine && (file.path.split(/[\\/]/).includes('..') || isAbsolute(file.path)))
      throw new Problem('File path must be relative to projectRoot',403);
    const path = resolve(root,file.path);
    const stat = lstatSync(path,{throwIfNoEntry:false});
    if (!stat?.isFile()) throw new Problem('Expected a regular file',403);
    const real = realpathSync(path);
    if (opts.confine) {
      const rel = relative(root,real);
      if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..'+sep))
        throw new Problem('File escapes projectRoot',403);
    }
    if (SECRET_FILE_RE.test(basename(real))) throw new Problem('Refused sensitive file',403);
    return {name:basename(path),data:readFileSync(real),variantLabel:file.variantLabel ?? single?.variant,
      rationale:file.rationale ?? single?.rationale};
  });
  const source = request.files[0];
  if (opts.gate && (files.length !== 1 || !/\.(mp4|mov|webm)$/i.test(files[0].name)))
    throw new Problem('--gate requires one video.');
  const gate = opts.gate ? gateMetadata(opts.gate,resolve(root,typeof source === 'string' ? source : source.path),files[0].data) : undefined;
  const result = store.submit({...request,files,sources},undefined,gate)!;
  return {projectId:store.project(request.projectId),assetId:request.assetId,stage:request.stage,...result};
}
export async function pin(store: Store, args: unknown) {
  const input = params.extend({
    assetId:identifier, version:versionNumber.optional(), fileName:z.string().optional(),
    frame:z.number().int().safe().nonnegative(), fps:z.number().positive().max(1000).optional(),
    text:z.string(), author:z.string().optional(),
  }).strict().parse(args);
  const asset = store.detail(input.assetId,input.projectId);
  const stage = input.stage ?? asset.currentStage;
  const versions = asset.versions[stage];
  const round = input.version ? versions.find(v => v.version === input.version) : versions.at(-1);
  if (!round) throw new Problem('Version not found',404);
  const choices = round.files.filter(f => ['audio','video'].includes(f.media) && (!input.fileName || f.name === input.fileName));
  if (choices.length !== 1) throw new Problem('Specify one audio or video file by name.');
  const file = choices[0];
  await measureFile(store,asset.projectId,asset.id,stage,round.version,file);
  const fps = (file.media === 'video' && file.fps) || input.fps || 24;
  if (input.fps && Math.abs(fps - input.fps) > 0.00051) throw new Problem('Use the source video frame rate.');
  if (file.durationSec && input.frame / fps >= file.durationSec) throw new Problem('Frame outside this take.');
  return store.annotate({...input,projectId:asset.projectId,stage,version:round.version,fileName:file.name,
    kind:file.media === 'audio' ? 'audio' : 'timecode',fps},file);
}

export async function notes(store: Store, args: unknown) {
  const { projectId,assetId,stage } = params.parse(args);
  const assets = [];
  for (const id of assetId ? [assetId] : store.list(projectId).map(a => a.id))
    assets.push(await measuredDetail(store,id,projectId,stage));
  return assets.flatMap(a => (stage ? [stage] : a.stageOrder).flatMap(s => a.versions[s].map(v => ({
    projectId:a.projectId,assetId:a.id,stage:s,version:v.version,status:v.status,locked:v.locked,
    files:v.files.filter(f => f.loudness).map(({name,loudness,fps,durationSec}) => ({name,loudness,fps,durationSec})),
    annotations:v.annotations,decision:v.decision,
  }))));
}
export async function waitVerdict(store: Store, args: unknown, signal?: AbortSignal) {
  const input = params.extend({assetId:identifier,timeout:z.number().min(0).max(3600).default(300)}).parse(args);
  const asset = store.detail(input.assetId,input.projectId);
  const stage = input.stage ?? asset.currentStage;
  const version = asset.stages[stage]?.latestVersion;
  if (!version) throw new Problem('No version at this stage',404);
  const deadline = Date.now()+input.timeout*1000;
  while (true) {
    const current = store.detail(asset.id,asset.projectId).versions[stage].find(v => v.version === version);
    if (current?.decision) return current.decision;
    const remaining = deadline-Date.now();
    if (remaining <= 0) throw new Problem('Timed out waiting for a verdict');
    await delay(Math.min(500,remaining),undefined,{signal});
  }
}
async function call(store: Store, name: string, args: Record<string,unknown>, signal: AbortSignal) {
  const input = params.parse(args);
  switch (name) {
    case 'cutdesk_list_assets': {
      const query = z.object({status:z.string().optional(),q:z.string().optional()}).parse(args);
      return {assets:store.list(input.projectId,query.status,query.q)};
    }
    case 'cutdesk_add':
    case 'cutdesk_submit': return submitFiles(store,args,{confine:true});
    case 'cutdesk_restore': return restoreVersion(store,params.extend({
      assetId:identifier,version:z.number().int().positive().safe().optional(),projectRoot:z.string().min(1).optional(),
      outMedia:z.string().min(1).optional(),dryRun:z.boolean().optional(),force:z.boolean().optional(),
    }).strict().parse(args));
    case 'cutdesk_diff': {
      const {projectId,assetId,stage,diffs} = diffSources(store,args);
      return {projectId,assetId,stage,diffs};
    }
    case 'cutdesk_matrix': {
      const {out,...query} = args;
      const path = out === undefined ? undefined :
        safePath(realpathSync(process.cwd()),...z.string().min(1).parse(out).split(/[\\/]/));
      const batch = await matrix(store,query);
      if (path) exportMatrix(store,batch,path);
      return path ? {...batch,out} : batch;
    }
    case 'cutdesk_stats':
      z.object({}).strict().parse(args);
      return casStats(store);
    case 'cutdesk_pin': return pin(store,args);
    case 'cutdesk_get_notes': return notes(store,params.extend({assetId:identifier}).parse(args));
    case 'cutdesk_wait_verdict': return waitVerdict(store,args,signal);
    case 'cutdesk_tuner_read': return readTuner(store,input.projectId);
    case 'cutdesk_tuner_write': return applyTuner(store,args);
    default: throw new Problem('Unknown tool');
  }
}

const rpcId = z.union([z.number(),z.string()]);
const request = z.object({jsonrpc:z.literal('2.0'),id:rpcId.optional(),method:z.string(),params:z.record(z.string(),z.unknown()).optional()});
const protocols = ['2025-11-25','2025-06-18','2025-03-26','2024-11-05'];
export function runMcp(store: Store) {
  const pending = new Map<string | number,AbortController>();
  const input = createInterface({input:process.stdin,crlfDelay:Infinity});
  const send = (payload:object) => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...payload})+'\n');
  const error = (id:unknown,code:number,message:string) => send({id,error:{code,message}});
  input.on('line',async line => {
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { return error(null,-32700,'Parse error'); }
    const message = request.safeParse(raw);
    if (!message.success) return error(null,-32600,'Invalid request');
    const {id,method,params = {}} = message.data;
    if (id === undefined) {
      if (method === 'notifications/cancelled') pending.get(params.requestId as string | number)?.abort();
      return;
    }
    const reply = (result:object) => send({id,result});
    switch (method) {
      case 'initialize': {
        const requested = String(params.protocolVersion);
        return reply({protocolVersion:protocols.includes(requested) ? requested : protocols[0],
          capabilities:{tools:{listChanged:false}},serverInfo:{name:'cutdesk',version}});
      }
      case 'ping': return reply({});
      case 'tools/list': return reply({tools});
      case 'tools/call': {
        const invocation = z.object({name:z.string(),arguments:z.record(z.string(),z.unknown()).default({})}).safeParse(params);
        if (!invocation.success || (invocation.data.name !== 'cutdesk_add' && !tools.some(t => t.name === invocation.data.name)))
          return error(id,-32602,'Invalid tool name or arguments');
        const controller = new AbortController();
        pending.set(id,controller);
        try {
          const result = await call(store,invocation.data.name,invocation.data.arguments,controller.signal);
          if (!controller.signal.aborted) reply({content:[{type:'text',text:JSON.stringify(result)}]});
        } catch (err) {
          const text = err instanceof Problem ? err.message : err instanceof z.ZodError
            ? err.issues[0].path.join('.')+' '+err.issues[0].message : 'Tool failed. Check local files and config.';
          if (!controller.signal.aborted) reply({isError:true,content:[{type:'text',text}]});
        } finally { pending.delete(id); }
        return;
      }
      default: return error(id,-32601,'Method not found');
    }
  });
  input.on('close',() => setImmediate(() => {
    for (const controller of pending.values()) controller.abort();
    store.db.close();
  }));
}
