import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

try { await import('node:sqlite'); }
catch (error) {
  if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE' || process.execArgv.includes('--experimental-sqlite')) throw error;
  execFileSync(process.execPath,[...process.execArgv,'--experimental-sqlite',...process.argv.slice(1)],{stdio:'inherit'});
  process.exit(0);
}
const { startServer } = await import('../dist/server/app.js');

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
  {cwd:dir,encoding:'utf8',timeout:6000,windowsHide:true});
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
  const one = await api(submitPath,sample);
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
  mkdirSync(retry);
  writeFileSync(join(retry,'sample.wav'),'incomplete');
  assert.equal((await api(submitPath,form)).version,2);
  assert.equal(readFileSync(join(retry,'sample.wav'),'utf8'),'Revision');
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
  assert.doesNotMatch(html,/<script>unsafe/);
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
    assert.equal((await rpc('tools/list',2)).tools.length,6);
    const result = await rpc('tools/call',3,{name:'cutdesk_list_assets',arguments:{projectId}});
    assert.ok(JSON.parse(result.content[0].text).assets.some(a => a.id === 'smoke'));
    const submit = (id,args) => rpc('tools/call',id,{name:'cutdesk_submit',arguments:{assetId:'choices',stage:'concept',...args}});
    const mixed = await submit(4,{kind:'image',files:[choices[0],{path:choices[1],variantLabel:'B',rationale:'two'}]});
    assert.equal(JSON.parse(mixed.content[0].text).files[1].rationale,'two');
    const legacy = await submit(5,{files:[choices[2]],variant:'C',rationale:'three'});
    assert.equal(JSON.parse(legacy.content[0].text).files[0].variantLabel,'C');
  } finally {
    const exited = child.exitCode === null && child.signalCode === null ? once(child,'exit') : undefined;
    child.stdin.end();
    await exited;
    clearTimeout(timeout);
  }
  pass('MCP initialize, list and both submit formats');
  console.log(count+'/8 passed');
} finally {
  server.events.close();
  server.closeAllConnections();
  await new Promise(done => server.close(done));
  rmSync(dir,{recursive:true,force:true,maxRetries:3});
}
