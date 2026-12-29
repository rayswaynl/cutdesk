import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

try { await import('node:sqlite'); }
catch (error) {
  if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE' || process.execArgv.includes('--experimental-sqlite')) throw error;
  execFileSync(process.execPath,[...process.execArgv,'--experimental-sqlite',...process.argv.slice(1)],{stdio:'inherit'});
  process.exit(0);
}
const { startServer, createApp } = await import('../dist/server/app.js');

const dir = mkdtempSync(resolve('.cutdesk-smoke-'));
const server = startServer({ port:0,dataDir:dir,demo:true,allowHosts:['review.test'] });
const projectId = 'relay-demo';
const ref = {projectId,assetId:'smoke',stage:'look',version:1};
const assetPath = '/api/assets/smoke';
const submitPath = assetPath + '/versions';
const sample = {stage:'look',files:[{name:'sample.wav',base64:Buffer.from('RIFFdata').toString('base64')}]};
let count = 0;
const pass = name => console.log('ok '+(++count)+' - '+name);
const cli = (...args) => execFileSync(process.execPath,[...process.execArgv,resolve('bin/cutdesk.js'),...args],
  {cwd:dir,encoding:'utf8',timeout:6000,windowsHide:true,stdio:'pipe'});
try {
  await once(server,'listening');
  const base = 'http://127.0.0.1:'+server.address().port;
  const get = path => fetch(base+path,{signal:AbortSignal.timeout(6000)});
  async function api(path, body, method = body ? 'POST' : 'GET', expected) {
    const form = body instanceof FormData;
    const res = await fetch(base+path,{ method,signal:AbortSignal.timeout(6000),
      headers:body && !form ? {'Content-Type':'application/json'} : {},
      body:form ? body : JSON.stringify(body) });
    const data = await res.json();
    assert.ok(expected ? res.status === expected : res.ok,method+' '+path+' '+res.status+' '+JSON.stringify(data));
    return data;
  }
  const health = await api('/api/health');
  assert.equal(health.ok,true);
  assert.equal(health.db,'sqlite-wal');
  assert.equal(server.store.db.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
  const hostStatus = host => new Promise((done,fail) => {
    httpGet(base+'/api/health',{headers:{host},signal:AbortSignal.timeout(6000)},res => {
      res.resume();
      done(res.statusCode);
    }).on('error',fail);
  });
  assert.equal(await hostStatus('untrusted.test:4780'),403);
  assert.equal(await hostStatus('review.test:4780'),200);
  for (const origin of ['null','https://untrusted.test'])
    assert.equal((await fetch(base+submitPath,{method:'POST',headers:{origin}})).status,403);
  pass('health, SQLite WAL, Host allowlist and write origins');

  assert.equal((await api('/api/projects')).projects[0].id,projectId);
  const assets = (await api('/api/assets?project='+projectId)).assets;
  const empty = join(dir,'empty');
  assert.deepEqual(JSON.parse(cli('notes','--data',empty,'--json')),[]);
  assert.equal(health.demoMode,true);
  const doctor = JSON.parse(cli('doctor'));
  assert.ok(doctor.sqlite);
  assert.equal(doctor.web,existsSync('dist/web/index.html'));
  assert.equal(doctor.fixtures,existsSync('fixtures/tuner.spec.json'));
  assert.match(cli('--help'),/cutdesk serve/);
  if (existsSync('fixtures/relay_06_v2.glb')) {
    const radio = await api('/api/assets/relay-radio');
    assert.equal(radio.versions.model.at(-1).annotations.length,3);
  }
  if (existsSync('fixtures/demo-page.html')) {
    const demo = await (await get('/fixtures/demo-page.html')).text();
    assert.match(demo,/page-comments\.js/);
    const {comment} = await api('/api/page-comments',{pageUrl:base+'/fixtures/demo-page.html',x:.5,y:.25,text:'Align title'});
    assert.ok((await api('/api/page-comments/'+comment.id,{resolved:true},'PATCH')).comment.resolved);
    const origin = 'http://localhost:5173';
    const local = await fetch(base+'/api/page-comments?url='+encodeURIComponent(origin+'/'),{headers:{origin}});
    assert.equal(local.headers.get('access-control-allow-origin'),origin);
    assert.deepEqual((await local.json()).comments,[]);
  }
  pass('clean workspace and explicit demo seed ('+assets.length+' assets)');

  const stream = (await get('/api/events')).body.getReader();
  const first = await stream.read();
  assert.match(new TextDecoder().decode(first.value),/connected/);
  const one = await api(submitPath,{...sample,prompt:'Try <script>prompt()</script>',
    sources:[{path:'demo.js',content:'<script>source()</script>'}]});
  assert.equal(one.version,1);
  assert.match(new TextDecoder().decode((await stream.read()).value),/asset.updated/);
  await stream.cancel();
  const approval = await api('/api/decisions',{...ref,status:'approved',summary:'<script>unsafe()</script>'});
  assert.equal(approval.locked,true);
  assert.equal(JSON.parse(cli('wait','--data',dir,'--asset','smoke','--timeout','0')).id,approval.decision.id);
  await api('/api/decisions',{...ref,status:'changes'},'POST',409);
  const form = new FormData();
  form.set('stage','look');
  form.append('files',new Blob(['Revision']),'sample.wav');
  const retry = join(dir,'media',projectId,'smoke','look','v002');
  mkdirSync(retry,{recursive:true});
  writeFileSync(join(retry,'sample.wav'),'incomplete');
  const revision = await api(submitPath,form);
  assert.equal(revision.version,2);
  assert.equal(await (await get(revision.files[0].url)).text(),'Revision');
  assert.equal(readFileSync(join(retry,'sample.wav'),'utf8'),'incomplete');
  const versions = (await api(assetPath)).versions.look;
  assert.equal(versions[0].decision.id,approval.decision.id);
  assert.equal(versions[1].locked,false);
  pass('JSON and multipart submission, SSE and immutable approval');

  const note = {...ref,fileName:'sample.wav',kind:'audio',timeSec:.25,text:'Fade in'};
  await api('/api/annotations',note,'POST',409);
  const {annotation} = await api('/api/annotations',{...note,version:2});
  const path = '/api/annotations/'+annotation.id;
  assert.equal((await api(assetPath)).openNotes,1);
  assert.ok((await api(path,{resolved:true,text:'Fade out'},'PATCH')).annotation.resolved);
  assert.ok((await api(path,undefined,'DELETE')).ok);
  assert.equal((await api(assetPath)).versions.look[1].annotations.length,0);
  pass('annotation CRUD and locked-note refusal');

  const tunerCases = [
    ['json','mix.gain','\uFEFF{ "mix": { "gain": 1.5 } }'],
    ['toml','mix.gain','[mix]\ngain = 1.5 # levels\n[[tracks]]\ngain = 7\n[[tracks]]\ngain = 8\n'],
    ['css','--gain',':root { --gain: 1.5px; --tone: 0; } [data-theme="light"] { --tone: 2; }'],
    ['luau','Config.Gain','local Config = { Nested = { Gain = 7 }, Gain = 1.5, Active = true }\n'],
    ['luau','Config.Gain','local Config = {\n Gain = 1.5, -- levels\n}\n'],
    ['luau','Config.Gain','Config.Gain = 1.5 -- levels\n'],
  ];
  for (const [index,[format,key,original]] of tunerCases.entries()) {
    const projectId = 'test-'+format+'-'+index;
    const folder = join(dir,projectId);
    mkdirSync(folder);
    const fileName = 'settings.'+format;
    writeFileSync(join(folder,fileName),original);
    writeFileSync(join(folder,'tuner.spec.json'),JSON.stringify({ fileName,format,
      fields:[{id:'gain',label:'Gain',path:key,type:'number',min:0,max:10,step:.5}] }));
    const state = await api('/api/tuner?project='+projectId);
    const patch = { projectId,expectedHash:state.hash,values:{gain:2} };
    await api('/api/tuner/apply',{...patch,values:{gain:2.1}},'POST',400);
    const saved = await api('/api/tuner/apply',patch);
    assert.equal(saved.fields[0].value,2);
    assert.equal(saved.history.length,1);
    assert.equal(readFileSync(join(folder,fileName),'utf8'),original.replace('1.5',format === 'toml' ? '2.0' : '2'));
    await api('/api/tuner/apply',patch,'POST',409);
    if (format === 'css') {
      writeFileSync(join(folder,fileName),original+'\n.light { --gain: 4px; }');
      await api('/api/tuner?project='+projectId,undefined,'GET',400);
    }
  }
  pass('four tuner formats, step validation, history and stale hash 409');

  const media = one.files[0].url;
  const partial = await fetch(base+media,{headers:{Range:'bytes=1-3'}});
  assert.equal(partial.status,206);
  assert.equal(partial.headers.get('x-content-type-options'),'nosniff');
  assert.equal(partial.headers.get('content-range'),'bytes 1-3/8');
  assert.equal(await partial.text(),'IFF');
  const full = await fetch(base+media,{headers:{Range:'bytes=0-1,4-5'}});
  assert.equal(full.status,200);
  assert.equal(await full.text(),'RIFFdata');
  assert.equal((await fetch(base+media,{headers:{Range:'bytes=90-99'}})).status,416);
  const traversal = await get('/media/relay-demo/smoke/look/v001/..%2fcutdesk.sqlite');
  assert.ok([403,404].includes(traversal.status));
  await api(submitPath,{stage:'look',files:[{name:'../escape',content:'no'}]},'POST',403);
  pass('media ranges (206, 200, 416) and path containment');

  const html = await (await get('/api/export/smoke')).text();
  assert.match(html,/&lt;script&gt;unsafe/);
  assert.match(html,/Try &lt;script&gt;prompt\(\)&lt;\/script&gt;/);
  assert.match(html,/-&lt;script&gt;source\(\)&lt;\/script&gt;/);
  assert.doesNotMatch(html,/<script>/i);
  assert.match(html,/default-src 'none'; style-src 'unsafe-inline'/);
  assert.match(html,/application\/json/);
  const out = join(dir,'review.txt');
  cli('export','smoke','--out',out,'--data',dir);
  assert.equal(readFileSync(out,'utf8'),html);
  const choices = ['A','B','C'].map(label => join(dir,label+'.png'));
  for (const file of choices) writeFileSync(file,'sample');
  const added = JSON.parse(cli('add',...choices,'--asset','card','--stage','concept','--data',empty,
    '--variant','A','--variant','B','--variant','C','--rationale','one','--rationale','two','--rationale','three'));
  assert.equal(added.projectId,'default');
  assert.deepEqual(added.files.map(f => [f.variantLabel,f.rationale]),[['A','one'],['B','two'],['C','three']]);
  const {openStore} = await import('../dist/server/seed.js');
  const clean = openStore({dataDir:empty});
  try {
    assert.deepEqual(clean.projects().map(p => p.name),['Default']);
    assert.equal(clean.detail('card').route,'variants');
    cli('add',out,'--asset','card','--stage','final','--data',empty,'--kind','web','--name','Final card');
    const card = clean.detail('card');
    assert.deepEqual([card.currentStage,card.route,card.kind,card.name],['final','web','web','Final card']);
    assert.equal(card.versions.concept[0].files[0].media,'image');
    assert.equal(card.versions.final[0].files[0].media,'web');
  } finally { clean.db.close(); }
  pass('escaped HTML export, CLI variants and stage changes');

  const child = spawn(process.execPath,[...process.execArgv,'bin/cutdesk.js','mcp','--data',dir],{stdio:['pipe','pipe','inherit']});
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const timeout = setTimeout(() => child.kill(),8000);
  const send = (method,id,params = {}) => child.stdin.write(JSON.stringify({jsonrpc:'2.0',method,id,params})+'\n');
  async function rpc(method,id,params) {
    send(method,id,params);
    const response = JSON.parse((await lines.next()).value);
    assert.equal(response.id,id);
    assert.equal(response.jsonrpc,'2.0');
    assert.ok(response.result && !response.result.isError);
    return response.result;
  }
  try {
    assert.equal((await rpc('initialize',1,{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'smoke',version:'1'}})).serverInfo.name,'cutdesk');
    send('notifications/initialized');
    const catalog = (await rpc('tools/list',2)).tools;
    assert.equal(catalog.length,11);
    assert.ok(catalog.some(tool => tool.name === 'cutdesk_matrix'));
    const out = basename(dir)+'/review.html';
    const wall = await rpc('tools/call',11,{name:'cutdesk_matrix',arguments:{projectId,stage:'look',out}});
    assert.ok(existsSync(out));
    const clips = JSON.parse(wall.content[0].text).clips;
    if (assets.some(a=>a.kind==='video')) assert.ok(clips.length > 0);
    assert.ok(clips.every(c => c.stage === 'look' && c.gate === 'Unchecked' && c.file.media === 'video'));
    assert.deepEqual((await api('/api/matrix?stage=look')).clips,clips);
    const video = resolve('fixtures/demo_clip_v2.mp4');
    if (existsSync(video)) {
      const report = join(dir,'gate.json');
      writeFileSync(report,JSON.stringify({schema_version:'media-gate-v1',raw_diagnostic:false,path:video,
        passed:true,status:'FILE_OK',failures:[]}));
      cli('add',video,'--data',dir,'--asset','test-cut','--stage','final','--gate',report);
      const html = join(dir,'batch.html');
      const batch = JSON.parse(cli('matrix','--data',dir,'--stage','final','--out',html,'--json'));
      const clip = batch.clips.find(c=>c.assetId==='test-cut');
      assert.equal(clip.gate,'FILE_OK');
      assert.ok(existsSync(join(html+'.media',clip.file.sha256+'.mp4')));
      assert.match(readFileSync(html,'utf8'),/id="snapshot"/);
    }
    const result = await rpc('tools/call',3,{name:'cutdesk_list_assets',arguments:{projectId}});
    assert.ok(JSON.parse(result.content[0].text).assets.some(a => a.id === 'smoke'));
    if (assets.some(a => a.id === 'relay-chime')) {
      const pin = await rpc('tools/call',9,{name:'cutdesk_pin',arguments:{
        projectId,assetId:'relay-chime',frame:17,fps:30,text:'Check the tail'}});
      assert.equal(JSON.parse(pin.content[0].text).timeSec,17/30);
      const notes = cli('notes','--data',dir,'--asset','relay-chime');
      assert.match(notes,/F017 · 00:00.567/);
      const html = await (await get('/api/export/relay-chime')).text();
      assert.match(html,/F017 · 00:00.567/);
      if (notes.includes('LUFS')) assert.match(html,/LUFS · -?[0-9.]+ dBTP/);
    }
    const submit = (id,args) => rpc('tools/call',id,{name:'cutdesk_submit',arguments:{assetId:'choices',stage:'concept',projectRoot:dir,...args}});
    const mixed = await submit(4,{kind:'image',files:['A.png',{path:'B.png',variantLabel:'B',rationale:'two'}]});
    assert.equal(JSON.parse(mixed.content[0].text).files[1].rationale,'two');
    const legacy = await submit(5,{files:['C.png'],variant:'C',rationale:'three'});
    assert.equal(JSON.parse(legacy.content[0].text).files[0].variantLabel,'C');
    send('tools/call',8,{name:'cutdesk_submit',arguments:{assetId:'escape',stage:'concept',projectRoot:dir,files:['../escape.png']}});
    const escaped = JSON.parse((await lines.next()).value);
    assert.equal(escaped.id,8);
    assert.equal(escaped.result.isError,true);
    const alias = await rpc('tools/call',6,{name:'cutdesk_add',arguments:{assetId:'alias',stage:'look',
      projectRoot:dir,files:['A.png'],sources:['review.txt'],prompt:'Review'}});
    assert.equal(JSON.parse(alias.content[0].text).sources[0].path,'review.txt');
    // Refusing writes directly into store.root protects AGENT_WORKFLOW.md & tuner files.
    send('tools/call',7,{name:'cutdesk_restore',arguments:{assetId:'alias',projectRoot:dir,dryRun:true}});
    const blocked = JSON.parse((await lines.next()).value);
    assert.equal(blocked.id,7);
    assert.equal(blocked.result.isError,true);
  } finally {
    const exited = child.exitCode === null && child.signalCode === null ? once(child,'exit') : undefined;
    child.stdin.end();
    await exited;
    clearTimeout(timeout);
  }
  pass('MCP initialize, list and both submit formats');
  const dataDir = join(dir,'.cutdesk'), agents = join(dir,'AGENTS.md');
  writeFileSync(agents,'Keep this.\r\n');
  cli('init','--dir',dir);
  assert.equal(readFileSync(agents,'utf8'),'Keep this.\r\n');
  const init = JSON.parse(cli('init','--dir',dir,'--agents-md'));
  assert.deepEqual(init.mcpServers.cutdesk,{command:'cutdesk',args:['mcp','--data',dataDir]});
  for (const name of ['cas','cutdesk.sqlite','AGENT_WORKFLOW.md']) assert.ok(existsSync(join(dataDir,name)));
  const marked = readFileSync(agents,'utf8')+'Keep this too.';
  assert.match(marked,/^Keep this\.\r\n<!-- cutdesk:begin -->[\s\S]+<!-- cutdesk:end -->/);
  writeFileSync(agents,marked);
  cli('init','--dir',dir,'--agents-md');
  assert.equal(readFileSync(agents,'utf8'),marked);
  pass('init creates a store, workflow and MCP config and preserves surrounding AGENTS.md content');

  const script = join(dir,'src','build.py'), original = 'scale = 1\n', edited = 'scale = 2\n';
  mkdirSync(join(dir,'src'));
  const add = () => JSON.parse(cli('add','A.png','--asset','crate','--stage','look',
    '--source','src/build.py','--prompt','Paint the crate'));
  writeFileSync(script,original);
  const v1 = add();
  writeFileSync(script,edited);
  const v2 = add();
  const db = openStore({dataDir});
  try {
    const app = createApp(db);
    const digest = createHash('sha256').update('sample').digest('hex');
    const blobs = () => readdirSync(join(dataDir,'cas'),{recursive:true,withFileTypes:true}).filter(e => e.isFile());
    assert.equal(blobs().length,1);
    assert.equal(v1.files[0].sha256,digest);
    assert.equal(v2.files[0].sha256,digest);
    assert.equal(v2.files[0].deduped,true);
    assert.equal(existsSync(join(dataDir,'media')),false);
    const response = await app.request(v2.files[0].url+'?verify=1');
    assert.equal(response.headers.get('x-cutdesk-sha256'),digest);
    assert.equal(response.headers.get('etag'),'"'+digest+'"');
    assert.equal(await response.text(),'sample');
    const stats = JSON.parse(cli('stats','--json'));
    assert.deepEqual(stats,{blobs:1,logicalFiles:2,logicalBytes:12,storedBytes:6,savedBytes:6,backupDirs:0});
    const diff = JSON.parse(cli('diff','crate','--json'));
    const {diffs} = await (await app.request('/api/assets/crate/diff?stage=look&version=2')).json();
    const comparison = {projectId:'default',assetId:'crate',stage:'look',diffs};
    assert.deepEqual(diff,{...comparison,fromVersion:1,toVersion:2});
    assert.deepEqual(diffs[0].lines,[{kind:'del',text:'scale = 1'},{kind:'add',text:'scale = 2'}]);
    assert.match(cli('diff','crate','--stage','look','--from','v001','--to','2'),/\n-scale = 1\n\+scale = 2\n/);
    const calls = [{name:'cutdesk_diff',arguments:{assetId:'crate',from:1,to:2}},{name:'cutdesk_stats'}];
    const input = calls.map((params,id) => JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params})+'\n').join('');
    const replies = execFileSync(process.execPath,[...process.execArgv,resolve('bin/cutdesk.js'),'mcp'],
      {cwd:dir,input,encoding:'utf8',timeout:6000,windowsHide:true,stdio:'pipe'}).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(replies.map(r => JSON.parse(r.result.content[0].text)),[comparison,stats]);
    const card = await (await app.request('/api/export/crate')).text();
    assert.ok(card.includes('SHA-256 <code>'+digest.slice(0,12)+'</code>'));
    assert.match(card,/deduped.*<\/strong>/);
    assert.match(card,/Prompt<\/h3><p>Paint the crate/);
    assert.match(card,/src\/build\.py<\/code>\s*<small> · SHA-256 <code>[a-f0-9]{12}<\/code> · 10 bytes/);
    assert.match(card,/-scale = 1<\/span>\s*<span class="add">\+scale = 2/);
    assert.match(card,/cutdesk restore crate --stage look --version v002 --project default/);
    pass('CLI and MCP source diffs, CAS savings and reproducible review cards');

    const old = join(dataDir,'media','default','crate','look','v001');
    mkdirSync(old,{recursive:true});
    writeFileSync(join(old,'A.png'),'sample');
    db.run("UPDATE files SET payload=json_remove(payload,'$.sha256','$.deduped') WHERE versionId=1");
    const legacy = await app.request(v1.files[0].url);
    assert.equal(legacy.status,200);
    assert.equal(await legacy.text(),'sample');
    const blob = db.resolveMediaFile('default','crate','look',2,'A.png').path;
    writeFileSync(blob,'broken');
    assert.equal((await app.request(v2.files[0].url+'?verify=1')).status,500);
    assert.throws(() => db.submit({assetId:'crate',stage:'look',files:[
      {name:'new.png',data:Buffer.from('new')},{name:'A.png',data:Buffer.from('sample')},
    ]}),e => e.status === 500);
    assert.equal(db.detail('crate').latestVersion,2);
    assert.equal(blobs().length,1);
    assert.equal(readFileSync(blob,'utf8'),'broken');
    writeFileSync(blob,'sample');
    pass('CAS deduplicates identical media, serves verified bytes and reads legacy media');

    assert.equal(db.detail('crate').versions.look[1].prompt,'Paint the crate');
    assert.equal(diffs[0].fromVersion,1);
    assert.equal(diffs[0].status,'modified');
    const token = 'sk-proj-'+'x'.repeat(21);
    for (const source of [{path:'.env',content:''},{path:'src/build.py',content:token}]) {
      const refused = await app.request('/api/assets/crate/versions',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({...sample,sources:[source]})});
      assert.equal(refused.status,403);
      assert.ok(!(await refused.text()).includes(token));
    }
    writeFileSync(script,token);
    assert.throws(add,error => error.status === 1 && /potential secret/.test(error.stderr) && !error.stderr.includes(token));
    pass('source and prompt snapshots, previous-version diff and secret refusal');

    writeFileSync(script,original);
    const copy = join(dir,'copy.png');
    writeFileSync(copy,'old media');
    const restore = (...args) => JSON.parse(cli('restore','crate','--version','v002','--out-media',copy,...args));
    const dry = restore('--dry-run');
    assert.equal(dry.restoredSources[0].status,'dirty');
    assert.equal(dry.restoredSources[0].diffSummary,'+1/-1 lines');
    assert.equal(dry.restoredMedia[0].status,'would_restore');
    assert.throws(restore,error => error.status === 1 && /--force/.test(error.stderr) && /copy\.png/.test(error.stderr));
    assert.equal(readFileSync(script,'utf8'),original);
    assert.equal(readFileSync(copy,'utf8'),'old media');
    assert.ok(!existsSync(join(dataDir,'backups')));
    const restored = restore('--force');
    assert.equal(JSON.parse(cli('stats','--json')).backupDirs,1);
    assert.equal(restored.restoredSources[0].status,'backed_up');
    assert.equal(readFileSync(join(restored.backupDir,'src','build.py'),'utf8'),original);
    assert.equal(readFileSync(join(restored.backupDir,'media','copy.png'),'utf8'),'old media');
    assert.equal(readFileSync(script,'utf8'),edited);
    assert.ok(restored.restoredMedia[0].verified);
    assert.equal(createHash('sha256').update(readFileSync(copy)).digest('hex'),digest);
    assert.equal(restore().restoredSources[0].status,'unchanged');
    pass('restore previews dirty files, refuses silent writes and backs up sources and media before replacing them');
  } finally { db.db.close(); }
  console.log(count+'/13 passed');
} finally {
  server.events.close();
  server.closeAllConnections();
  await new Promise(done => server.close(done));
  rmSync(dir,{recursive:true,force:true,maxRetries:3});
}
