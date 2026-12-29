import { h } from '../dom';
import { button, containRect, press } from './common';

const formats = {
  '4:5': [1080,1350,'Feed'],
  '9:16': [1080,1920,'Shorts'],
  '16:9': [1920,1080,'Wide'],
} as const;

export function safeGuide(video:HTMLVideoElement) {
  const box = h('div',{class:'safe-crop'},h('i'));
  const overlay = h('div',{class:'safe-overlay',hidden:true,'aria-hidden':'true'},box);
  video.after(overlay);
  return (key:string)=>{
    const format=formats[key as keyof typeof formats];
    overlay.hidden=!format || !video.videoWidth;
    if(overlay.hidden)return;
    const source=containRect(video.clientWidth,video.clientHeight,video.videoWidth,video.videoHeight);
    const crop=containRect(source.width,source.height,format[0],format[1]);
    for(const [el,r] of [[overlay,source],[box,crop]] as const) {
      Object.assign(el.style,{left:r.x+'px',top:r.y+'px',width:r.width+'px',height:r.height+'px'});
    }
  };
}

export function preview(stage:HTMLElement, main:HTMLVideoElement, other:HTMLVideoElement, fps:()=>number) {
  const format=h('select',{'aria-label':'Safe zone',title:'Centered crop with a 5% inset on each edge'});
  format.add(new Option('Safe zones',''));
  for(const [label,[w,height,platform]] of Object.entries(formats)) {
    const option=new Option(label+' · '+w+'×'+height,label);
    option.title=platform+' · '+w+'×'+height;
    format.add(option);
  }
  const guides=[safeGuide(main),safeGuide(other)];
  const edges=h('div',{class:'video-panes is-split seam-edges',hidden:true});
  const stills=['A · Last frame','B · Frame 0'].map(label=>{
    const v=h('video',{muted:true,playsinline:true,preload:'auto'});
    edges.append(h('div',{class:'video-pane'},v,h('span',{class:'chip pane-tag'},label)));
    guides.push(safeGuide(v));
    return v;
  });
  stage.append(edges);
  const layout=()=>guides.forEach(place=>place(format.value));
  format.onchange=()=>{
    format.title=(format.selectedOptions[0].title || 'Centered crop')+' · 5% inset on each edge';
    layout();
  };
  let phase:'tail'|'head'|null=null;
  let span=0;
  const compare=button('Seam A/B',()=>showEdges(edges.hidden),{pressed:false,title:'Compare the final frame with frame zero'});
  const play=button('Play seam',()=>{
    if(phase){main.pause();stop();return;}
    if(!Number.isFinite(main.duration)||!main.duration)return;
    showEdges(false);
    span=Math.min(2,main.duration/2);
    phase='tail';
    main.loop=true;
    main.currentTime=main.duration-span;
    press(play,true);
    play.textContent='Stop seam';
    void main.play().catch(stop);
  },{pressed:false,title:'Play the last two seconds through the first two'});
  function showEdges(on:boolean){
    if(on===!edges.hidden)return;
    edges.hidden=!on;
    press(compare,on);
    if(on){main.pause();stop();}
    stills.forEach((v,i)=>{
      if(!on) {
        v.onloadedmetadata=null;
        v.removeAttribute('src');v.load();
        return;
      }
      v.onloadedmetadata=()=>{
        const last=Math.max(0,Math.ceil(v.duration*fps()-1e-6)-1);
        v.currentTime=i===0?(last/fps()+v.duration)/2:0;
        if(i===0) v.parentElement!.querySelector('.pane-tag')!.textContent='A · Frame '+last;
        layout();
      };
      v.src=main.src;
    });
  }
  function stop(){
    phase=null;
    main.loop=false;
    press(play,false);
    play.textContent='Play seam';
  }
  function advance(){
    if(!phase||main.seeking||main.paused)return;
    if(phase==='tail'&&main.currentTime<main.duration-span-.01) phase='head';
    if(phase==='head'&&main.currentTime>=span){stop();main.pause();}
  }
  main.addEventListener('timeupdate',advance);
  main.addEventListener('seeked',advance);
  main.addEventListener('pause',()=>{if(main.paused)stop();});
  main.addEventListener('play',()=>showEdges(false));
  other.addEventListener('loadedmetadata',layout);
  return {format,compare,play,layout,advance,
    get comparing(){return !edges.hidden;},
    reset(){stop();showEdges(false);},
    followerTime(t:number){
      return phase==='tail' && Number.isFinite(other.duration) ? Math.max(0,other.duration-(main.duration-t)) : t;
    },
  };
}
