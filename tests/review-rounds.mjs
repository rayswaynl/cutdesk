// After building the server, run node --test tests/review-rounds.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from '../dist/server/app.js';
import { Store } from '../dist/server/db.js';
import { applyTuner, readTuner } from '../dist/server/tuner.js';

const ref = { assetId:'card', stage:'concept', version:1 };
const file = (name, variantLabel) => ({ name, variantLabel, data:Buffer.from('sample') });
const choices = [file('a.png'), file('b.png','B')];

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(),'cutdesk-round-'));
  const store = new Store(dir);
  t.after(() => {
    store.db.close();
    rmSync(dir,{ recursive:true, force:true });
  });
  const app = createApp(store);
  const post = (path, body) => app.request(path,{
    method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({ ...ref,...body }),
  });
  return { store, dir, post };
}

test('reopening a stage keeps its own route and kind in either submission order', t => {
  const { store } = setup(t);
  const concept = { ...ref,files:choices };
  const model = { ...ref,stage:'model',files:[file('card.glb')] };
  for (const [first,second] of [[concept,model],[model,concept]]) {
    store.submit(first);
    store.submit(second);
    const { route,kind } = store.detail('card').versions[first.stage].at(-1);
    assert.deepEqual([route,kind],first === concept ? ['variants','image'] : ['asset','model']);
  }
});

test('generic approval cannot lock an older variant round without a pick', async t => {
  const { store,post } = setup(t);
  store.submit({ ...ref,files:choices });
  store.submit({ ...ref,stage:'model',files:[file('card.glb')] });
  assert.equal((await post('/api/decisions',{ status:'approved' })).status,400);
  assert.equal(store.detail('card').versions.concept[0].locked,false);
  assert.equal((await post('/api/decisions',{ stage:'model',status:'approved' })).status,200);
});

test('an unlabelled choice can be revised and approved by filename', async t => {
  const { store,post } = setup(t);
  store.submit({ ...ref,files:choices });
  for (const action of ['revise','approve']) {
    const response = await post('/api/variants/pick',{ action,variantLabel:'a.png' });
    assert.equal(response.status,200);
    const { decision } = await response.json();
    assert.equal(decision.selectedVariant,'a.png');
    assert.equal(decision.locked,action === 'approve');
  }
});

test('new variant rounds require unique labels, including filename fallbacks, within 120 characters', t => {
  const { store } = setup(t);
  for (const files of [[file('a.png','B'),file('b.png','B')],[file('a.png'),file('b.png','a.png')]])
    assert.throws(() => store.submit({ ...ref,files }),/duplicate variant/i);
  assert.throws(() => store.submit({ ...ref,route:'variants',files:[file('x'.repeat(117)+'.png')] }),/120/);
  const round = store.submit({ ...ref,route:'variants',files:[file('a.png'),file('b.png')] });
  assert.equal(round.version,1);
  assert.equal(round.route,'variants');
  assert.throws(() => store.decide({ ...ref,status:'approved' }),/select a variant/i);
});

test('legacy duplicates cannot select two winners and can still reject all', async t => {
  const { store,post } = setup(t);
  store.submit({ ...ref,files:choices });
  store.run("UPDATE versions SET payload=json_remove(payload,'$.route','$.kind')");
  store.run("UPDATE files SET payload=json_set(payload,'$.variantLabel','B')");
  const pick = action => post('/api/variants/pick',{ action,variantLabel:'B' });
  assert.equal((await pick('approve')).status,409);
  assert.equal((await pick('revise')).status,409);
  assert.equal((await post('/api/decisions',{ status:'approved',selectedVariant:'B' })).status,409);
  assert.equal((await pick('reject_all')).status,200);
  const round = store.detail('card').versions.concept[0];
  assert.equal(round.status,'rejected');
  assert.equal(round.decision.selectedVariant,undefined);
  assert.equal(round.locked,false);
});

test('legacy versions infer routing from their own files and labels without rewriting history', t => {
  const { store } = setup(t);
  store.submit({ ...ref,files:choices });
  store.submit({ ...ref,files:[file('card.glb')] });
  store.run("UPDATE versions SET payload=json_remove(payload,'$.route','$.kind')");
  const before = store.rows('SELECT payload FROM versions');
  const [first,second] = store.detail('card').versions.concept;
  assert.deepEqual([first.route,first.kind,second.route,second.kind],['variants','image','asset','model']);
  assert.throws(() => store.decide({ ...ref,status:'approved' }),/select a variant/i);
  assert.equal(store.decide({ ...ref,status:'approved',selectedVariant:'a.png' }).locked,true);
  assert.deepEqual(store.rows('SELECT payload FROM versions'),before);
});

test('a legacy explicit round without labels keeps its route when another stage arrives', t => {
  const { store } = setup(t);
  store.submit({ ...ref,route:'variants',files:[file('a.png'),file('b.png')] });
  store.run("UPDATE versions SET payload=json_remove(payload,'$.route','$.kind')");
  assert.throws(() => store.decide({ ...ref,status:'approved' }),/select a variant/i);
  store.submit({ ...ref,stage:'model',files:[file('card.glb')] });
  assert.equal(store.detail('card').versions.concept[0].route,'variants');
  assert.equal(store.decide({ ...ref,status:'approved',selectedVariant:'b.png' }).locked,true);
});

test('unsupported TOML tables stop lookup and writes until a recognized header', t => {
  const { store,dir } = setup(t);
  const project = join(dir,'default');
  mkdirSync(project);
  const path = join(project,'mix.toml');
  writeFileSync(join(project,'tuner.spec.json'),JSON.stringify({
    fileName:'mix.toml', format:'toml', fields:[{ id:'gain',label:'Gain',path:'mix.gain',type:'number' }],
  }));
  const text = '[mix]\nother = 1\n["second"]\ngain = 7\n';
  writeFileSync(path,text);
  const expectedHash = createHash('sha256').update(text).digest('hex');
  assert.throws(() => applyTuner(store,{ expectedHash,values:{ gain:4 } }),/Missing or invalid field mix\.gain/);
  assert.equal(readFileSync(path,'utf8'),text);
  assert.throws(() => readTuner(store),/Missing or invalid field mix\.gain/);
  const valid = '["second"]\ngain = 7\n[[items]]\ngain = 8\n[mix] # target\ngain = 3 # keep\n';
  writeFileSync(path,valid);
  applyTuner(store,{ expectedHash:readTuner(store).hash,values:{ gain:4 } });
  assert.equal(readFileSync(path,'utf8'),valid.replace('gain = 3','gain = 4'));
});
