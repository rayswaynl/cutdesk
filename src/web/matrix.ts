import type { Candidate, Matrix } from '../shared/matrix';

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const wall = get('wall'), empty = get('empty'), hint = get('hint');
const play = get<HTMLButtonElement>('play'), seek = get<HTMLInputElement>('seek');
const solo = get<HTMLButtonElement>('solo'), note = get<HTMLInputElement>('note');
const picker = get<HTMLDialogElement>('picker'), stage = get<HTMLSelectElement>('stage');
const snapshot = get('snapshot');
const votes = Array.from(document.querySelectorAll<HTMLButtonElement>('#votes button'));
const labels = { approved:'Approved',changes:'Revise',rejected:'Rejected' };
const clock = (s:number) => {
  const ms = Math.round(s*1000);
  return [Math.floor(ms/60000),Math.floor(ms/1000)%60].map(n=>String(n).padStart(2,'0')).join(':')+'.'+String(ms%1000).padStart(3,'0');
};
const span = (cls:string,text:string) => {
  const el = document.createElement('span');
  el.className = cls;
  el.textContent = text;
  return el;
};

async function load(): Promise<Matrix> {
  if (snapshot) return JSON.parse(snapshot.textContent!);
  const response = await fetch('/api/matrix'+location.search);
  if (!response.ok) throw new Error('Cannot open this batch. Check the stage and project.');
  return response.json();
}

function mount(data:Matrix) {
  const all = data.clips;
  const drafts = new Map<Candidate,string>();
  let clips = all, page = 0, selected = 0, busy = false, audible = false;
  let playing = false, cursor = 0, origin = 0, tick = 0;
  let cards: ReturnType<typeof card>[] = [];
  const pageSize = () => Math.ceil(clips.length / Math.max(1,Math.ceil(clips.length/9)));
  const current = () => cards[selected]?.clip;
  const length = (v:HTMLVideoElement) => Number.isFinite(v.duration) ? v.duration : 0;
  const duration = () => Math.max(0,...cards.map(c => length(c.video) || c.clip.file.durationSec || 0));

  const title = data.projectId === 'relay-demo' && data.projectName === 'Relay 06 Studio'
    ? 'Relay 06 · Product video review'
    : data.projectName === 'Default' ? 'Video review' : data.projectName;
  get('project').textContent = title;
  document.title = title+' · Cutdesk';
  get<HTMLAnchorElement>('home').href = '/#project='+encodeURIComponent(data.projectId);
  for (const s of data.availableStages) stage.add(new Option(s.replace('_',' '),s));
  if (data.stage && !data.availableStages.includes(data.stage)) stage.add(new Option(data.stage.replace('_',' '),data.stage));
  stage.value = data.stage ?? '';
  stage.onchange = () => {
    const url = new URL(location.href);
    if (stage.value) url.searchParams.set('stage',stage.value);
    else url.searchParams.delete('stage');
    location.href = url.href;
  };
  let unsaved = false;
  if (snapshot) {
    window.addEventListener('beforeunload',event=>{
      if (unsaved) { event.preventDefault(); event.returnValue = true; }
    });
    votes[0].title = 'Mark approved in this review';
    get('home').removeAttribute('href');
    get('save').hidden = false;
    stage.hidden = true;
    get('project').textContent += ' · Offline';
    get('save').onclick = () => {
      const result = all.map(({assetId,stage,version,file,verdict,summary}) =>
        ({projectId:data.projectId,assetId,stage,version,fileName:file.name,sha256:file.sha256,verdict,summary}));
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify(result,null,2)],{type:'application/json'}));
      a.download = 'cutdesk-verdicts.json';
      a.click();
      unsaved = false;
      setTimeout(()=>URL.revokeObjectURL(a.href),1000);
    };
  }

  function position(v:HTMLVideoElement, force:boolean) {
    const end = length(v);
    if (!end) return;
    const target = Math.min(end,cursor);
    if (target >= end && !v.paused) v.pause();
    const drift = Math.abs(v.currentTime-target);
    if (force ? drift > .001 : v.readyState >= 3 && !v.seeking && drift > .08) v.currentTime = target;
  }
  function updateTime() {
    const end = duration();
    seek.max = String(end);
    seek.value = String(cursor);
    get('time').textContent = clock(cursor);
    get('end').textContent = clock(end);
    play.disabled = seek.disabled = !end;
  }
  function pause() {
    cancelAnimationFrame(tick);
    playing = false;
    for (const {video} of cards) video.pause();
    play.textContent = '▶';
    play.setAttribute('aria-label','Play all');
  }
  function advance() {
    cursor = Math.min(duration(), (performance.now()-origin)/1000);
    for (const {video} of cards) position(video,false);
    updateTime();
    if (cursor >= duration()) pause();
    else tick = requestAnimationFrame(advance);
  }
  function run(video:HTMLVideoElement) {
    if (length(video) > cursor) void video.play().catch(error => {
      if (playing && video.isConnected && error.name !== 'AbortError') {
        const failure = cards.find(c=>c.video===video)?.failure;
        if (failure) {
          failure.textContent = 'Playback failed';
          failure.hidden = false;
        }
        if (cards.every(c=>!c.failure.hidden)) pause();
      }
    });
  }
  function toggle() {
    if (playing) return pause();
    if (!duration()) return;
    if (cursor >= duration()) cursor = 0;
    playing = true;
    for (const {video} of cards) { position(video,true); run(video); }
    origin = performance.now()-cursor*1000;
    play.textContent = 'Ⅱ';
    play.setAttribute('aria-label','Pause all');
    advance();
  }
  play.onclick = toggle;
  seek.oninput = () => {
    pause();
    cursor = seek.valueAsNumber;
    for (const {video} of cards) position(video,true);
    updateTime();
  };
  function sound() {
    cards.forEach(({video},i)=>{video.muted = !audible || i !== selected;});
    solo.setAttribute('aria-pressed',String(audible));
    solo.textContent = audible ? 'Mute all' : 'Solo audio';
  }
  solo.onclick = () => { audible = !audible; sound(); };

  function card(clip:Candidate,i:number) {
    const {file} = clip;
    const el = document.createElement('button');
    el.className = 'clip';
    el.onclick = () => select(i);
    const caption = span('caption',''), name = document.createElement('strong');
    name.textContent = clip.name;
    name.title = file.name;
    const version = document.createElement('small');
    version.textContent = clip.stage.replace('_',' ')+' / v'+clip.version;
    caption.append(span('ordinal',String(page*pageSize()+i+1).padStart(2,'0')),name,version);
    const video = document.createElement('video');
    video.muted = video.playsInline = true;
    video.preload = 'auto';
    const container = span('picture',''), flag = span('flag',''), failure = span('failure','Clip unavailable');
    failure.hidden = true;
    container.append(video,flag,failure);
    const spec = span('spec',''), aspect = span('',clip.aspect), runtime = span('',file.durationSec ? clock(file.durationSec) : '—');
    const meter = file.loudness;
    spec.append(aspect,runtime,span('',(meter?.lufs?.toFixed(1) ?? '—')+' LUFS-I'),span('',(meter?.dbtp?.toFixed(2) ?? '—')+' dBTP'));
    const checks = span('checks',''), gate = span('gate',clip.gate);
    gate.dataset.gate = clip.gate;
    checks.append(gate,span('',meter?.status === 'unavailable' ? 'Analysis unavailable · '+clip.listening : clip.listening));
    el.append(caption,container,spec,checks);
    video.onloadedmetadata = () => {
      if (!el.isConnected) return;
      if (length(video)) runtime.textContent = clock(length(video));
      if (clip.aspect === '—' && video.videoHeight) {
        let w = video.videoWidth, h = video.videoHeight;
        while (h) [w,h] = [h,w%h];
        aspect.textContent = video.videoWidth/w+':'+video.videoHeight/w;
      }
      position(video,true);
      updateTime();
      if (playing) run(video);
    };
    video.onerror = () => { failure.hidden = false; };
    video.src = file.url;
    return {el,clip,video,flag,failure};
  }

  function message(text:string,error=false) {
    hint.classList.toggle('error',error);
    hint.textContent = text;
  }
  function select(index:number,scroll=false) {
    if (!cards[index] || busy) return;
    selected = index;
    cards.forEach(({clip,el,flag},i)=>{
      el.setAttribute('aria-pressed',String(i===index));
      flag.hidden = !clip.verdict;
      if (clip.verdict) {
        flag.textContent = labels[clip.verdict];
        flag.dataset.vote = clip.verdict;
        flag.title = clip.summary ?? '';
      }
    });
    sound();
    const clip = current();
    get('active').textContent = clip.name;
    note.value = drafts.get(clip) ?? clip.summary ?? '';
    note.disabled = !snapshot && clip.verdict === 'approved';
    votes.forEach(b => b.disabled = note.disabled);
    message(note.disabled ? 'Approved and locked' : snapshot ? 'Offline review · Save verdicts before closing' : 'Approving locks this take · ← → to switch clips');
    get('count').textContent = all.filter(c=>c.verdict).length+' / '+all.length+' reviewed';
    if (scroll) cards[index].el.scrollIntoView({block:'nearest'});
  }
  note.oninput = () => drafts.set(current(),note.value);

  function show(n:number) {
    pause();
    for (const {video} of cards) {
      video.onerror = video.onloadedmetadata = null;
      video.removeAttribute('src');
      video.load();
    }
    page = n;
    cursor = 0;
    const size = pageSize();
    const group = clips.slice(page*size,(page+1)*size);
    cards = group.map(card);
    const cols = cards.length <= 1 ? 1 : cards.length <= 4 ? 2 : 3;
    wall.style.setProperty('--cols',String(cols));
    wall.style.setProperty('--rows',String(Math.ceil(cards.length/cols)));
    wall.replaceChildren(...cards.map(c=>c.el));
    get('paging').hidden = clips.length <= size;
    get('page').textContent = (n+1)+' / '+Math.ceil(clips.length/size);
    get<HTMLButtonElement>('prev').disabled = n === 0;
    get<HTMLButtonElement>('next').disabled = (n+1)*size >= clips.length;
    updateTime();
    const first = cards.findIndex(c=>!c.clip.verdict);
    select(first<0 ? 0 : first);
  }
  get('prev').onclick = () => { if (!busy) show(page-1); };
  get('next').onclick = () => { if (!busy) show(page+1); };

  async function stamp(button:HTMLButtonElement) {
    if (busy || button.disabled || !current()) return;
    const clip = current(), verdict = button.dataset.vote as NonNullable<Candidate['verdict']>;
    const summary = note.value.trim();
    busy = true;
    note.disabled = stage.disabled = true;
    votes.forEach(b=>b.disabled=true);
    let error = '';
    try {
      if (!snapshot) {
        const response = await fetch('/api/decisions',{method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({projectId:data.projectId,assetId:clip.assetId,stage:clip.stage,version:clip.version,status:verdict,summary})});
        if (!response.ok) throw new Error((await response.json().catch(()=>({}))).error ?? 'Verdict not saved.');
      }
      if (snapshot) unsaved = true;
      clip.verdict = verdict;
      clip.summary = summary;
      drafts.delete(clip);
    } catch (e) { error = (e as Error).message; }
    finally { busy = false; stage.disabled = false; }
    if (error) { select(selected); message(error,true); return; }
    const next = cards.findIndex((c,i)=>i>selected && !c.clip.verdict);
    const pending = next<0 ? cards.findIndex(c=>!c.clip.verdict) : next;
    if (pending<0 && (page+1)*pageSize()<clips.length) show(page+1);
    else select(pending<0 ? selected : pending,true);
  }
  votes.forEach(b=>b.onclick=()=>void stamp(b));
  document.addEventListener('keydown',e=>{
    if (picker.open || e.altKey || e.ctrlKey || e.metaKey || e.repeat ||
        (e.target as HTMLElement).matches('input:not([type=range]),select,textarea')) return;
    if (e.key===' ' && !(e.target as HTMLElement).matches('button:focus-visible')) { e.preventDefault();toggle(); }
    if (['ArrowLeft','ArrowRight'].includes(e.key) && e.target!==seek) {
      e.preventDefault();
      select((selected+(e.key==='ArrowRight'?1:-1)+cards.length)%cards.length,true);
    }
    if (['1','2','3'].includes(e.key)) { e.preventDefault(); void stamp(votes[Number(e.key)-1]); }
  });
  get('full').onclick = () => picker.close('all');
  get('cancel').onclick = () => picker.close('cancel');
  get('choose').onclick = () => {
    if (busy) return;
    const boxes = all.map(clip=>{
      const label = document.createElement('label'), box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = cards.some(c=>c.clip===clip);
      label.append(box,clip.name+' · v'+clip.version);
      return label;
    });
    get('options').replaceChildren(...boxes);
    const picks = () => all.filter((_,i)=>boxes[i].querySelector('input')!.checked);
    const validate = () => {
      const count = picks().length;
      get<HTMLButtonElement>('apply').disabled = count<1 || count>9;
      get('apply').textContent = 'Show '+count;
    };
    picker.onchange = validate;
    validate();
    picker.returnValue = '';
    picker.onclose = () => {
      if (!['all','apply'].includes(picker.returnValue)) return;
      clips = picker.returnValue==='all' ? all : picks();
      show(0);
    };
    picker.showModal();
  };
  empty.hidden = !!all.length;
  if (!all.length) {
    empty.textContent = 'No videos here. Add a video as its own asset or choose another stage.';
    document.querySelector('footer')!.hidden = true;
    document.querySelector<HTMLElement>('.transport')!.hidden = true;
    get('choose').hidden = true;
    return;
  }
  show(0);
}
load().then(mount).catch(error=>{empty.textContent = error.message;});
