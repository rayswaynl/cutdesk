import { copyFileSync, existsSync, mkdirSync, readFileSync, constants } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Annotation, AssetSummary, FileEntry, StageId } from '../shared/types.js';
import { safePath, Store } from './db.js';

export const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const fixturesPath = (dir?: string) => dir === undefined ? resolve(PKG_ROOT,'fixtures') : resolve(dir);

// The server detects a demo workspace by this id, so it stays as it is when the title changes.
const projectId = 'relay-demo';
type Note = { at: Pick<Annotation,'kind'> & Partial<Pick<Annotation,'x'|'y'|'timeSec'|'point3d'>>; text: string; verdict?: Annotation['verdict'] };
type Take = { note: string; pins?: Note[]; changes?: string };
interface Sample {
  assetId: string; name: string; kind: AssetSummary['kind']; stage: StageId; description: string;
  /** `#` is the version number. Variants list one file per option instead. */
  pattern?: string; variants?: [file: string, label: string, rationale: string][];
  attrs?: Partial<FileEntry>; takes: Take[];
}
const point = (x: number, y: number, z: number): Note['at'] => ({ kind:'point3d',point3d:[x,y,z] });
const pin = (x: number, y: number): Note['at'] => ({ kind:'pin',x,y });
const still = { width:1280,height:720 }, clip = { fps:18,durationSec:4,width:960,height:540 };
const rough = 'Early rough pass for A/B baseline comparison.';

/** In queue order: the first one opens with the workspace. */
const samples: Sample[] = [
  { assetId:'relay-radio',name:'Relay 06 Radio',kind:'model',stage:'model',pattern:'relay_06_v#.glb',
    description:'Beveled field radio housing, perforated hex grille, backlit LCD, and machined controls.',
    takes:[
      { note:rough,changes:'Replace rough blockout with beveled PBR enclosure, LCD graphics, and machined controls.',pins:[
        { at:point(0.64,0.36,0.425),text:'Add machined knurling and a bright index collar to the tuning dial.' },
      ] },
      { note:'Beveled PBR enclosure with LCD graphics and machined controls.',pins:[
        { at:point(0.64,0.36,0.425),verdict:'keep',text:'Keep the lime index collar and concave thumb dimple. Reads clearly at arm’s length.' },
        { at:point(-0.38,0.53,0.346),text:'Check perforated hex grille normal depth under grazing rim light.' },
        { at:point(-0.66,1.82,-0.06),verdict:'keep',text:'Keep the telescopic mast tip accent and collar proportions.' },
      ] },
    ] },
  { assetId:'turntable-clip',name:'Turntable clip',kind:'video',stage:'look',pattern:'demo_clip_v#.mp4',attrs:clip,
    description:'Inspect the 360-degree Cycles turntable for seam alignment and rim highlights at 18 fps.',
    takes:[{ note:rough },{ note:'Final lighting on the beveled enclosure.',pins:[
      { at:{ kind:'timecode',timeSec:0.9,x:0.55,y:0.52 },text:'Carry handle lug bevel catches the rim cleanly through the 3/4 turn.' },
      { at:{ kind:'timecode',timeSec:2.8,x:0.46,y:0.54 },text:'Rear battery latch seam looks solid on the back swing.' },
    ] }] },
  { assetId:'hero-render',name:'Hero render',kind:'image',stage:'in_engine',pattern:'render_v#.png',attrs:still,
    description:'Wipe from blockout v1 to Cycles PBR hero v2 to verify bevels, grille, and dial glow.',
    takes:[{ note:rough },{ note:'Cycles hero frame with the beveled enclosure.',pins:[
      { at:pin(0.59,0.56),verdict:'keep',text:'FM 102.4 MHz LCD glass clearcoat catches the key light cleanly.' },
      { at:pin(0.39,0.65),text:'Hex grille specular reads crisp across the whole bezel.' },
    ] }] },
  { assetId:'chassis-colorways',name:'Chassis colorways',kind:'image',stage:'concept',attrs:still,
    description:'Three finishes on the same enclosure.',takes:[{ note:'Choose a finish for the field prototype.' }],
    variants:[
      ['variant_orange.png','Safety Orange','Easy to spot in low light among dark equipment.'],
      ['variant_sky.png','Signal Sky','The cool shell separates the controls from the enclosure.'],
      ['variant_lime.png','Field Lime','A bright finish carries the dial accent across the whole case.'],
    ] },
  { assetId:'relay-chime',name:'Lock Chime',kind:'audio',stage:'look',pattern:'relay_chime_v#.wav',attrs:{ durationSec:4 },
    description:'Compare the noisy raw take against the clean mastered confirmation chime.',
    takes:[{ note:rough },{ note:'Mastered take with the noise floor and hum removed.',pins:[
      { at:{ kind:'audio',timeSec:0.06 },verdict:'keep',text:'Clean mechanical detent click before the lock chord.' },
      { at:{ kind:'audio',timeSec:1.4 },text:'Noise floor and 60 Hz hum removed compared to v1.' },
    ] }] },
  { assetId:'relay-tuner',name:'Live Parameters',kind:'tuner',stage:'in_engine',pattern:'demo-config.json',attrs:{ media:'tuner' },
    description:'Tune geometry, material, lighting and audio.',takes:[{ note:'Tune geometry, material, lighting and audio.' }] },
];

export function seed(store: Store, fixturesDir: string) {
  const title = 'Relay 06 Studio';
  const description = 'Review the radio design, turntable cuts and sound.';
  store.addProject(projectId,title,description);
  // Retain reviews and media from earlier demos. Only replace the bundled project label.
  store.run("UPDATE projects SET name=?, description=? WHERE id=? AND name='Field Studio'",title,description,projectId);
  const root = resolve(fixturesDir);
  function file(name: string, attrs: Partial<FileEntry> = {}) {
    const path = safePath(root,name);
    return existsSync(path) ? [{ ...attrs,name,data:readFileSync(path) }] : [];
  }
  mkdirSync(safePath(store.root,projectId),{ recursive:true });
  for (const name of ['demo-config.json','tuner.spec.json']) {
    const path = safePath(root,name), copy = safePath(store.root,projectId,name);
    if (existsSync(path) && !existsSync(copy)) {
      try { copyFileSync(path,copy,constants.COPYFILE_EXCL); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
  }
  function add(sample: Sample): void {
    const { assetId,name,kind,stage,description,pattern,variants,attrs,takes } = sample;
    for (const [i,{ note,pins = [],changes }] of takes.entries()) {
      const version = i + 1;
      const files = variants ? variants.flatMap(([fileName,variantLabel,rationale]) => file(fileName,{ ...attrs,variantLabel,rationale }))
        : file(pattern!.replace('#',String(version)),attrs);
      if (!files.length) continue;
      const ref = { projectId,assetId,stage,version };
      if (!store.submit({ ...ref,name,kind,description,files,note,route:variants && 'variants' },version)) continue;
      for (const { at,text,verdict } of pins) store.annotate({ ...ref,...at,fileName:files[0]!.name,text,verdict });
      if (changes) store.decide({ ...ref,status:'changes',summary:changes });
    }
  }
  // The queue lists the last change first, by the millisecond. So the featured asset goes in last,
  // and no two assets may share a timestamp.
  for (const sample of [...samples].reverse()) {
    add(sample);
    for (const end = Date.now(); Date.now() === end;);
  }
}

export interface StoreOptions { dataDir?: string; fixturesDir?: string; demo?: boolean }
export function openStore(options: StoreOptions) {
  const store = new Store(resolve(options.dataDir ?? '.cutdesk'));
  if (options.demo === true) seed(store,fixturesPath(options.fixturesDir));
  return store;
}
