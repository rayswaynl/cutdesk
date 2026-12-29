import { clamp, h } from '../dom';
import { button } from './common';
import { balance, HZ, markers, measureReference, object, parseSheet, readJson, type Energy, type MixKey, type Sheet, type Snap } from './beats';

const colors = { kick:'#65e2ff',snare:'#ffac61',bass:'#da99ff' };
const report = (error:unknown) => error instanceof Error ? error.message : 'Cannot read this file.';

export function beatLane(duration:()=>number, fps:()=>number, jump:(time:number)=>void) {
  let sheet: Sheet | undefined;
  let mode: Snap = 'all';
  let cursor = 0, last = -1, generation = 0, points: number[] = [];
  const mix: Partial<Record<MixKey,Energy>> = {};
  const request = {music:0,ambience:0};
  const fromSheet = new Set<MixKey>();
  const status = h('span',{class:'beat-message',role:'status'});
  const badge = h('strong',{class:'mix-badge'});
  const delta = h('output',{class:'mix-delta mono'});
  const needle = h('i');
  const scale = h('div',{class:'mix-scale',hidden:true},needle);
  const caption = h('small',null,'Use aligned, post-fader stems. Target ≤ −22 dB.');
  const sources = h('div',{class:'mix-sources'});
  function drawMeter() {
    const {music,ambience} = mix;
    const value = music && ambience ? balance(music,ambience,cursor) : null;
    scale.hidden = !value;
    badge.dataset.state = value?.state ?? '';
    badge.textContent = !value ? music && ambience ? 'No reference here' : 'Add both stems'
      : value.state==='clean' ? 'CLEAN (−22 dB or lower)' : value.state==='loud' ? 'AMBIENCE TOO LOUD (> −18 dB)' : 'ABOVE TARGET';
    delta.textContent = value ? (Number.isFinite(value.db) ? value.db.toFixed(1) : '−∞')+' dB' : '— dB';
    if (value) needle.style.left = clamp((value.db+40)/40*100,0,100)+'%';
  }
  function inputs() {
    sources.replaceChildren();
    for (const key of ['music','ambience'] as const) {
      const file = h('input',{type:'file',accept:'audio/*,.wav',hidden:true,'aria-label':'Load '+key});
      const pick = button(key==='music'?'Music':'Ambience',()=>file.click(),{title:'Select '+key+' reference audio'});
      const name = h('span',{title:mix[key]?.name},mix[key]?.name ?? 'Choose audio…');
      const clear = button('×',()=>{ request[key]++; delete mix[key]; inputs();drawMeter(); },{title:'Remove '+key});
      clear.hidden = !mix[key];
      file.onchange = async ()=>{
        const audio = file.files?.[0];
        if (!audio) return;
        file.value='';
        const id = ++request[key];
        delete mix[key]; fromSheet.delete(key); drawMeter();
        name.textContent='Measuring…';
        try {
          const energy = await measureReference(audio);
          if (id!==request[key]) return;
          mix[key]=energy;
          inputs();drawMeter();
        } catch { if(id===request[key]) name.textContent='Cannot read audio'; }
      };
      sources.append(h('div',null,pick,file,name,clear));
    }
  }
  inputs();drawMeter();
  const inspector = h('section',{class:'mix-panel','aria-label':'Ambience to music balance'},
    h('div',{class:'mix-heading'},h('h2',null,'Ambience / music'),delta),
    h('div',{class:'mix-readout'},badge,h('small',null,'400 ms RMS')),scale,sources,caption);

  const marker = h('i',{class:'beat-playhead'});
  const canvas = h('canvas',{'aria-label':'Stem transients',role:'img'});
  const strip = h('div',{class:'beat-strip',hidden:true},canvas,marker);
  const legend = h('div',{class:'beat-legend'});
  const files = h('input',{hidden:true,type:'file',accept:'.json',multiple:true,'aria-label':'Envelope JSON'});
  const folder = h('input',{hidden:true,type:'file',webkitdirectory:true,multiple:true,'aria-label':'Stem bank folder'});
  const bank = h('select',{hidden:true,'aria-label':'Bank track'});
  const snap = h('select',{'aria-label':'Snap to'});
  const prev = button('‹',()=>step(-1),{title:'Previous marker ['});
  const next = button('›',()=>step(1),{title:'Next marker ]'});
  const clear = button('×',()=>{ generation++;reset();status.textContent=''; },{title:'Clear beat lanes'});
  const tools = h('div',{class:'beat-tools',hidden:true},legend,snap,prev,next);
  const row = h('div',{class:'beat-import'},files,folder,
    button('Import stems',()=>files.click(),{title:'Open a 30 fps envelope JSON'}),
    button('Bank folder',()=>folder.click(),{title:'Choose the folder containing bank.json and its curves'}),
    bank,status,clear);
  clear.hidden=true;

  function reset() {
    sheet=undefined;points=[];strip.hidden=tools.hidden=bank.hidden=clear.hidden=true;
    bank.replaceChildren();bank.onchange=null;
    for (const key of ['music','ambience'] as const) {
      request[key]++;delete mix[key];fromSheet.delete(key);
    }
    inputs();drawMeter();
  }
  function draw() {
    if (!sheet) return;
    const total = duration();
    points=markers(sheet,mode,total);
    prev.disabled=next.disabled=!points.length;
    const w=strip.clientWidth, height=strip.clientHeight;
    if(!total || !w || !height) return;
    const ctx=canvas.getContext('2d');
    if(!ctx) return;
    const dpr=Math.min(devicePixelRatio||1,2);
    canvas.width=w*dpr;canvas.height=height*dpr;
    ctx.scale(dpr,dpr);
    const unit=w/(total*HZ);
    ctx.fillStyle='#ffffff35';
    for (const bar of sheet.bars) ctx.fillRect(bar*unit,0,1,height);
    const size=height/sheet.lanes.length;
    sheet.lanes.forEach((lane,i)=>{
      const y=size*i;
      ctx.fillStyle=colors[lane.stem];
      ctx.globalAlpha=.38;
      for(let j=0;j<lane.values.length && j*unit<w;j++){
        const amp=(size-3)*lane.values[j]/lane.scale;
        ctx.fillRect(j*unit,y+(size-amp)/2,Math.max(unit,1),amp);
      }
      ctx.globalAlpha=mode==='all'||mode===lane.stem?1:.5;
      for(const j of lane.peaks) ctx.fillRect(j*unit,y+1,2,size-2);
      ctx.globalAlpha=1;
    });
  }
  function apply(next:Sheet) {
    sheet=next;
    for(const k of ['music','ambience'] as const) {
      if(next.mix[k]) {request[k]++;mix[k]=next.mix[k];fromSheet.add(k);}
      else if(fromSheet.delete(k)) delete mix[k];
    }
    inputs();drawMeter();
    status.replaceChildren();
    if(bank.hidden) status.append(h('span',{class:'beat-name'},next.title));
    status.append(h('span',null,(next.bpm?+next.bpm.toFixed(2)+' BPM · ':'')+'30 fps'));
    status.title=next.title;
    clear.hidden=false;
    strip.hidden=tools.hidden=!next.lanes.length;
    legend.replaceChildren(...next.lanes.map(l=>h('span',{style:{color:colors[l.stem]}},l.stem)));
    snap.replaceChildren(new Option('Snap · all','all'));
    if(next.bars.length) snap.add(new Option('Downbeats','bars'));
    for(const lane of next.lanes) snap.add(new Option('Snap · '+lane.stem,lane.stem));
    snap.add(new Option('Snap off','off'));
    mode='all';draw();
  }
  async function importFiles(input:HTMLInputElement) {
    const chosen=Array.from(input.files??[]).filter(f=>/\.json$/i.test(f.name));
    input.value='';
    const id=++generation;
    if (!chosen.length) {status.textContent='Choose a JSON file.';return;}
    const file=chosen.find(f=>f.name==='bank.json') ?? chosen.find(f=>/envelopes.*\.json$/i.test(f.name)) ?? chosen[0];
    try {
      const raw=await readJson(file);
      if(id!==generation)return;
      bank.hidden=true;bank.replaceChildren();bank.onchange=null;
      if(!Array.isArray(raw)) {apply(parseSheet(raw,file.name));return;}
      if(!raw.length || raw.length>256) throw Error('Invalid bank index.');
      const paths=new Map(chosen.map(f=>[f.webkitRelativePath||f.name,f]));
      const prefix=file.webkitRelativePath.slice(0,-file.name.length);
      const entries=raw.map(item=>{
        const entry=object(item);
        const path=String(entry.curves??'').replaceAll('\\','/');
        const title=String(entry.folder??path).replaceAll('_',' ');
        return {file:paths.get(prefix+path),title};
      });
      if(!entries.some(entry=>entry.file)) throw Error('Use Bank folder to include the referenced curves.');
      entries.forEach(({title,file},index)=>{
        const option=new Option(title,String(index));option.disabled=!file;bank.add(option);
      });
      bank.selectedIndex=entries.findIndex(entry=>entry.file);
      bank.hidden=false;
      const select=async()=>{
        const job=++generation;
        const entry=entries[bank.selectedIndex];
        if(!entry.file)return;
        try {
          const data=await readJson(entry.file);
          if(job===generation)apply(parseSheet(data,entry.title));
        } catch(error) {if(job===generation){reset();status.textContent=report(error);}}
      };
      bank.onchange=()=>void select();
      await select();
    } catch(error) {if(id===generation)status.textContent=report(error);}
  }
  files.onchange=()=>void importFiles(files);
  folder.onchange=()=>void importFiles(folder);
  snap.onchange=()=>{mode=snap.value as Snap;draw();};

  function target(seconds:number,force=false) {
    const value=points.reduce((best,p)=>Math.abs(p-seconds)<Math.abs(best-seconds)?p:best,Infinity);
    if(!Number.isFinite(value)||(!force&&Math.abs(value-seconds)>.10))return seconds;
    return Math.round(value*fps())/fps();
  }
  function step(direction:number) {
    const f=fps();
    const available=points.map(t=>Math.round(t*f)).filter(n=>n/f<duration());
    if(!available.length)return;
    const now=Math.floor(cursor*f+1e-7);
    const n=direction>0?available.find(n=>n>now)??available[0]:available.reverse().find(n=>n<now)??available[0];
    jump(n/f);
  }
  function scrub(event:PointerEvent) {
    const rect=strip.getBoundingClientRect();
    const sec=clamp((event.clientX-rect.left)/rect.width,0,1)*duration();
    jump(event.altKey?sec:target(sec,true));
  }
  strip.onpointerdown=e=>{if(!e.button){strip.setPointerCapture(e.pointerId);scrub(e);}};
  strip.onpointermove=e=>{if(strip.hasPointerCapture(e.pointerId))scrub(e);};
  return {row,tools,strip,inspector,draw,target,
    key(key:string) {
      if(!points.length||!['[',']'].includes(key))return false;
      step(key==='['?-1:1);return true;
    },
    paint(time:number) {
      cursor=time;
      marker.style.left=clamp(time/(duration()||1)*100,0,100)+'%';
      const index=Math.floor(cursor*HZ);
      if(last!==index){last=index;drawMeter();}
    },
    dispose(){generation++;request.music++;request.ambience++;},
  };
}
