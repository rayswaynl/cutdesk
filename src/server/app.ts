import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { resolve, extname } from 'node:path';
import { Readable } from 'node:stream';
import { createAdaptorServer, type HttpBindings } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { annotation, format, Problem, safePath, stageId, submission, target, type Store } from './db.js';
import { verifyBlob } from './cas.js';
import { EventHub } from './events.js';
import { measuredDetail, measureFile } from './measure.js';
import { matrix } from './matrix.js';
import { exportCard } from './export.js';
import { overlayCss, overlayScript } from './overlay.js';
import { fixturesPath, openStore, PKG_ROOT, type StoreOptions } from './seed.js';
import { applyTuner, readTuner } from './tuner.js';

export const version = '2.7.0-alpha.1';
const versionQuery = z.string().regex(/^v?\d+$/).transform(s => Number(s.replace(/^v/,'')))
  .pipe(z.number().int().positive().safe()).optional();
export interface ServerOptions extends StoreOptions { port?: number; host?: string; allowHosts?: string[] }

const inline = z.object({
  name:z.string(), base64:z.string().optional(), dataBase64:z.string().optional(),
  content:z.string().optional(), data:z.string().optional(), encoding:z.enum(['utf8','base64']).optional(),
}).passthrough();
async function parseUpload(c: Context) {
  const assetId = c.req.param('id');
  const type = c.req.header('content-type') ?? '';
  if (type.startsWith('multipart/form-data')) {
    const form = await c.req.formData();
    const fields = Object.fromEntries([...form].filter(([,v]) => typeof v === 'string'));
    const files: unknown[] = [];
    for (const [,value] of form) {
      if (typeof value === 'string') continue;
      const i = files.length;
      files.push({ name:value.name,data:Buffer.from(await value.arrayBuffer()),
        variantLabel:form.getAll('variantLabel')[i] ?? form.getAll('variant')[i],rationale:form.getAll('rationale')[i] });
    }
    return submission.parse({ ...fields,assetId,projectId:fields.projectId ?? fields.project,
      sources:typeof fields.sources === 'string' ? JSON.parse(fields.sources) : undefined,
      meta:typeof fields.meta === 'string' ? JSON.parse(fields.meta) : undefined,files });
  }
  const body = z.object({ files:z.array(inline) }).passthrough().parse(await c.req.json());
  const files = body.files.map(file => {
    const encoded = file.base64 ?? file.dataBase64 ?? (file.encoding === 'base64' ? file.content ?? file.data : undefined);
    const plain = file.content ?? file.data;
    if (encoded === undefined && plain === undefined) throw new Problem('A file needs content or base64 data');
    if (encoded !== undefined && !z.string().base64().safeParse(encoded).success) throw new Problem('Invalid base64');
    return { ...file,data:encoded === undefined ? Buffer.from(plain!) : Buffer.from(encoded,'base64') };
  });
  return submission.parse({ ...body,assetId,projectId:body.projectId ?? body.project,files });
}

function sendFile(c: Context, path: string, media = false) {
  const stat = statSync(path,{ throwIfNoEntry:false });
  if (!stat?.isFile()) return c.notFound();
  const length = stat.size;
  const mime = format(path)[1];
  const headers: Record<string,string> = { 'Content-Type':mime,'Accept-Ranges':'bytes' };
  if (media) {
    headers['Content-Security-Policy'] = "default-src 'none'; sandbox";
    headers['Cache-Control'] = 'private, max-age=31536000, immutable';
    if (!/^(image|audio|video|model)\//.test(mime)) headers['Content-Disposition'] = 'attachment';
  }
  const requested = c.req.header('range');
  // We serve one range only. Ignore multi-range requests and send the full representation.
  const range = requested?.includes(',') ? undefined : requested;
  let start = 0, end = length-1;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(range);
    if (match) {
      start = match[1] ? Number(match[1]) : Math.max(0,length-Number(match[2]));
      if (match[1] && match[2]) end = Math.min(end,Number(match[2]));
    }
    if (!match || start > end || start >= length)
      return c.body(null,416,{ 'Content-Range':'bytes */'+length });
    headers['Content-Range'] = 'bytes '+start+'-'+end+'/'+length;
  }
  headers['Content-Length'] = String(end-start+1);
  const stream = !length || c.req.method === 'HEAD' ? null : Readable.toWeb(createReadStream(path,{start,end}));
  return stream ? c.body(stream,range ? 206 : 200,headers) : c.body(null,range ? 206 : 200,headers);
}

function parts(path: string) {
  try { return path.split('/').map(decodeURIComponent); }
  catch { throw new Problem('Invalid path',403); }
}
function remoteOrigin(c: Context) {
  const origin = c.req.header('origin');
  return origin && origin !== new URL(c.req.url).origin ? origin : undefined;
}
function checkPage(c: Context, url: unknown) {
  const origin = remoteOrigin(c);
  if (origin && new URL(z.string().url().parse(url)).origin !== origin)
    throw new Problem('A page may only access its own comments',403);
}
export function createApp(store: Store, options: ServerOptions = {}, events = new EventHub(store)) {
  const app = new Hono<{Bindings:HttpBindings}>();
  const demoMode = store.projects().some(p => p.id === 'relay-demo');
  const web = resolve(PKG_ROOT,'dist/web');
  const fixtures = fixturesPath(options.fixturesDir);
  const hosts = new Set(['127.0.0.1','localhost','[::1]']);
  for (const host of [options.host ?? '127.0.0.1',...(options.allowHosts ?? [])]) {
    const name = host.trim().toLowerCase();
    hosts.add(name.includes(':') && !name.startsWith('[') ? '['+name+']' : name);
  }
  app.onError((error,c) => {
    if (error instanceof Problem) return c.json({error:error.message},error.status);
    if (error instanceof HTTPException) return c.json({error:error.message},error.status);
    if (error instanceof z.ZodError) return c.json({error:error.issues[0].path.join('.')+' '+error.issues[0].message},400);
    if (error instanceof SyntaxError || error instanceof URIError) return c.json({error:'Invalid request'},400);
    return c.json({error:'Internal server error'},500);
  });
  app.use('*',async (c,next) => {
    const url = new URL(c.req.url);
    const authority = c.req.header('host') ?? (c.env?.incoming ? '' : url.host);
    const host = authority.toLowerCase().replace(/:\d+$/,'');
    if (!host || !hosts.has(host) || url.hostname !== host)
      throw new Problem('Host refused',403);
    c.header('X-Content-Type-Options','nosniff');
    c.header('Referrer-Policy','no-referrer');
    c.header('X-Frame-Options','SAMEORIGIN');
    const overlay = c.req.path.startsWith('/overlay/');
    c.header('Cross-Origin-Resource-Policy',overlay ? 'cross-origin' : 'same-origin');
    c.header('Cache-Control','no-store');
    const raw = c.env?.incoming?.url?.split('?')[0] ?? c.req.path;
    if (parts(raw).some(s => s === '..' || s.includes('\0') || /[\\/]/.test(s))) return c.notFound();
    const origin = remoteOrigin(c);
    // A separate local development server may embed the overlay. Keep the rest of the API private.
    if (origin && /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(origin)
        && (overlay || /^\/api\/page-comments(?:\/|$)/.test(c.req.path))) {
      c.header('Access-Control-Allow-Origin',origin);
      c.header('Vary','Origin');
      c.header('Access-Control-Allow-Methods','GET, POST, PATCH');
      c.header('Access-Control-Allow-Headers','Content-Type');
      if (c.req.method === 'OPTIONS') return c.body(null,204);
    } else if (origin && !['GET','HEAD'].includes(c.req.method))
      throw new Problem('Cross-origin write refused',403);
    await next();
  });
  app.use('/api/*',bodyLimit({maxSize:256*1024*1024}));
  app.get('/api/health',c => c.json({ok:true,version,uptimeSec:Math.floor(process.uptime()),db:'sqlite-wal',demoMode}));
  app.get('/api/projects',c => c.json({projects:store.projects()}));
  app.get('/api/matrix',async c => c.json(await matrix(store,{projectId:c.req.query('project'),stage:c.req.query('stage')})));
  app.get('/api/assets',c => c.json({assets:store.list(c.req.query('project'),c.req.query('status'),c.req.query('q'))}));
  app.get('/api/assets/:id',async c => c.json(await measuredDetail(store,c.req.param('id'),c.req.query('project'))));
  app.get('/api/assets/:id/diff',c => c.json({diffs:store.sourceDiff(c.req.param('id'),c.req.query('project'),
    stageId.optional().parse(c.req.query('stage')),versionQuery.parse(c.req.query('version')),versionQuery.parse(c.req.query('from')))}));
  app.post('/api/assets/:id/versions',async c => {
    const data = await parseUpload(c);
    const added = store.submit(data)!;
    return c.json({assetId:data.assetId,projectId:store.project(data.projectId),stage:data.stage,...added},201);
  });
  app.post('/api/annotations',async c => {
    const body = annotation.parse(await c.req.json());
    if (body.frame === undefined) return c.json({annotation:store.annotate(body)},201);
    const asset = store.detail(body.assetId,body.projectId);
    const file = asset.versions[body.stage].find(v => v.version === body.version)?.files.find(f => f.name === body.fileName);
    if (!file || !['audio','video'].includes(file.media)) throw new Problem('Expected audio or video.');
    await measureFile(store,asset.projectId,asset.id,body.stage,body.version,file);
    return c.json({annotation:store.annotate(body,file)},201);
  });
  app.patch('/api/annotations/:id',async c => {
    const patch = z.record(z.string(),z.unknown()).parse(await c.req.json());
    return c.json({annotation:store.editAnnotation(c.req.param('id'),patch)});
  });
  app.delete('/api/annotations/:id',c => {
    store.editAnnotation(c.req.param('id'),null);
    return c.json({ok:true});
  });
  app.post('/api/decisions',async c => {
    const decision = store.decide(await c.req.json());
    return c.json({decision,locked:decision.locked});
  });
  app.post('/api/variants/pick',async c => {
    const body = target.extend({ variantLabel:z.string(),action:z.enum(['approve','revise','reject_all']),
      note:z.string().optional(),author:z.string().optional() }).parse(await c.req.json());
    if (body.action !== 'reject_all' && !body.variantLabel) throw new Problem('Select a variant');
    return c.json({decision:store.decide({ ...body,summary:body.note,
      selectedVariant:body.action === 'reject_all' ? undefined : body.variantLabel,
      status:{approve:'approved',revise:'changes',reject_all:'rejected'}[body.action] },true)});
  });
  app.get('/api/tuner',c => c.json(readTuner(store,c.req.query('project'))));
  app.post('/api/tuner/apply',async c => c.json(applyTuner(store,await c.req.json())));
  app.get('/api/page-comments',c => {
    const url = c.req.query('url');
    checkPage(c,url);
    return c.json({comments:store.comments(url)});
  });
  app.post('/api/page-comments',async c => {
    const body = await c.req.json();
    checkPage(c,body?.pageUrl);
    return c.json({comment:store.comment(body)},201);
  });
  app.patch('/api/page-comments/:id',async c => {
    const comment = store.resolveComment(c.req.param('id'),await c.req.json(),remoteOrigin(c));
    return c.json({comment});
  });
  app.get('/api/export/:assetId',async c => c.html(exportCard(await measuredDetail(store,c.req.param('assetId'),c.req.query('project')))));
  app.get('/api/events',c => events.connect(c));
  app.all('/api/*',c => c.json({error:'Unknown endpoint'},404));
  app.get('/media/*',c => {
    const segments = parts(c.req.path.slice(1));
    if (segments.length !== 6 || !/^v\d{3,}$/.test(segments[4])) return c.notFound();
    const [,project,asset,stage,version,name] = segments;
    const parsed = stageId.safeParse(stage);
    const number = Number(version.slice(1));
    if (!parsed.success || !Number.isSafeInteger(number)) return c.notFound();
    const file = store.resolveMediaFile(project,asset,parsed.data,number,name);
    if (!statSync(file.path,{throwIfNoEntry:false})?.isFile()) return c.notFound();
    if (file.sha256) {
      if (c.req.query('verify') === '1' && !verifyBlob(file.path,file.sha256)) throw new Problem('Corrupt media blob',500);
      c.header('ETag','"'+file.sha256+'"');
      c.header('X-Cutdesk-SHA256',file.sha256);
    }
    return sendFile(c,file.path,true);
  });
  app.get('/overlay/page-comments.js',c => c.body(overlayScript,200,{'Content-Type':'text/javascript; charset=utf-8'}));
  app.get('/overlay/page-comments.css',c => c.body(overlayCss,200,{'Content-Type':'text/css; charset=utf-8'}));
  app.get('/fixtures/demo-page.html',c => {
    const file = safePath(fixtures,'demo-page.html');
    if (!existsSync(file)) return c.notFound();
    const tags = '<link rel="stylesheet" href="/overlay/page-comments.css"><script defer src="/overlay/page-comments.js"></script>';
    const html = readFileSync(file,'utf8');
    c.header('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'");
    return c.html(/<\/head>/i.test(html) ? html.replace(/<\/head>/i,tags+'</head>') : html+tags);
  });
  app.get('*',c => {
    const route = parts(c.req.path.slice(1)).filter(Boolean);
    if (route.length) {
      const file = safePath(web,...route);
      if (statSync(file,{throwIfNoEntry:false})?.isFile()) return sendFile(c,file);
      if (extname(file)) return c.notFound();
    }
    return sendFile(c,safePath(web,'index.html'));
  });
  return app;
}

export function startServer(options: ServerOptions = {}) {
  const store = openStore(options);
  const events = new EventHub(store);
  const app = createApp(store,options,events);
  const server = createAdaptorServer({fetch:app.fetch});
  server.once('close',() => { events.close(); store.db.close(); });
  server.listen(options.port ?? 4780,options.host ?? '127.0.0.1');
  return Object.assign(server,{app,store,events});
}

