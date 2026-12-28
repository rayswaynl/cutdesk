export const overlayScript = String.raw`
(() => {
  const base = new URL(document.currentScript.src).origin;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded',mount,{once:true});
  else mount();
  function mount() {
  if (document.getElementById('cutdesk-overlay')) return;
  const pageUrl = location.origin + location.pathname;
  const host = document.createElement('div');
  host.id = 'cutdesk-overlay';
  document.body.append(host);
  const root = host.attachShadow({mode:'open'});
  function element(tag, parent, text = '') {
    const node = document.createElement(tag);
    node.textContent = text;
    parent.append(node);
    return node;
  }
  const link = element('link',root);
  link.rel = 'stylesheet';
  link.href = base + '/overlay/page-comments.css';
  const pins = element('div',root);
  const drawer = element('aside',root);
  drawer.hidden = true;
  const toggle = element('button',root,'Cutdesk · Comments');
  toggle.className = 'toggle';
  toggle.onclick = () => { drawer.hidden = !drawer.hidden; if (drawer.hidden) cancel(); };
  const top = element('header',drawer);
  element('strong',top,'Page notes');
  const pin = element('button',top,'+ Pin note');
  const status = element('small',drawer);
  status.role = 'status';
  const form = element('form',drawer);
  form.hidden = true;
  const note = element('textarea',form);
  note.placeholder = 'What should change here?';
  note.required = true;
  note.maxLength = 10000;
  const save = element('button',form,'Save note');
  const list = element('div',drawer);
  let picking = false, anchor, comments = [];
  function cancel() {
    picking = false;
    pin.textContent = '+ Pin note';
    form.hidden = true;
    anchor = null;
    status.textContent = '';
  }
  pin.onclick = () => {
    if (picking || anchor) return cancel();
    picking = true;
    pin.textContent = 'Cancel';
    status.textContent = 'Click an element to place your pin.';
  };
  document.addEventListener('keydown', e => { if (e.key === 'Escape') cancel(); });
  function selector(el) {
    const path = [];
    while (el && el !== document.documentElement) {
      if (el.id) { path.unshift('#' + CSS.escape(el.id)); break; }
      const index = [...el.parentElement.children].indexOf(el) + 1;
      path.unshift(CSS.escape(el.localName) + ':nth-child(' + index + ')');
      el = el.parentElement;
    }
    return path.join(' > ') || 'html';
  }
  const unit = n => Math.max(0,Math.min(1,n));
  document.addEventListener('click', e => {
    if (!picking || e.composedPath().includes(host)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const rect = e.target.getBoundingClientRect();
    anchor = { selector:selector(e.target),x:unit((e.clientX-rect.left)/(rect.width || 1)),
      y:unit((e.clientY-rect.top)/(rect.height || 1)) };
    picking = false;
    status.textContent = anchor.selector;
    form.hidden = false;
    note.focus();
  },true);
  async function api(path,method = 'GET',body) {
    const response = await fetch(base + '/api/page-comments' + path,{
      method,headers:body ? {'Content-Type':'application/json'} : {},body:body && JSON.stringify(body)
    });
    if (!response.ok) throw Error('Could not sync notes. Check the review server.');
    return response.json();
  }
  function showError(err) { status.textContent = err.message; }
  function position() {
    for (const marker of pins.children) {
      const item = comments[Number(marker.dataset.index)];
      let target;
      try { target = document.querySelector(item.selector); } catch {}
      marker.hidden = !target;
      if (!target) continue;
      const rect = target.getBoundingClientRect();
      marker.style.left = rect.left + rect.width * item.x + 'px';
      marker.style.top = rect.top + rect.height * item.y + 'px';
    }
  }
  async function refresh() {
    comments = (await api('?url=' + encodeURIComponent(pageUrl))).comments;
    pins.replaceChildren();
    list.replaceChildren();
    if (!comments.length) element('p',list,'No notes yet. Pin the first one.');
    comments.forEach((item,i) => {
      const row = element('article',list);
      element('small',row,'#' + (i+1) + ' · ' + item.author + (item.resolved ? ' · Resolved' : ''));
      element('p',row,item.text);
      const action = element('button',row,item.resolved ? 'Reopen' : 'Resolve');
      action.onclick = () => api('/'+encodeURIComponent(item.id),'PATCH',{resolved:!item.resolved}).then(refresh).catch(showError);
      if (item.resolved) return;
      const marker = element('button',pins,String(i+1));
      marker.className = 'marker';
      marker.dataset.index = i;
      marker.title = item.text;
      marker.onclick = () => { drawer.hidden = false; action.focus(); };
    });
    position();
  }
  form.onsubmit = async e => {
    e.preventDefault();
    if (!anchor || !note.value.trim()) return;
    save.disabled = true;
    try {
      await api('','POST',{ ...anchor,pageUrl,text:note.value.trim() });
      note.value = '';
      cancel();
      await refresh();
    } catch (err) { showError(err); } finally { save.disabled = false; }
  };
  addEventListener('resize',position);
  addEventListener('scroll',position,true);
  refresh().catch(showError);
  if (base !== location.origin) {
    addEventListener('focus',() => refresh().catch(showError));
    return;
  }
  const events = new EventSource(base+'/api/events');
  events.onmessage = e => { if (JSON.parse(e.data).type === 'page_comment.created') refresh().catch(showError); };
  addEventListener('pagehide',() => events.close(),{once:true});
  }
})();
`;

export const overlayCss = `
:host{all:initial;font:14px/1.45 system-ui;color:#eef3fc;--accent:#b7f34d}
:host *{box-sizing:border-box}
:host [hidden]{display:none}
:host button{cursor:pointer;background:var(--accent);color:#0b0f14;font:600 13px system-ui;border:none;border-radius:8px;padding:9px 13px}
:host button:focus-visible{outline:2px solid white;outline-offset:3px}
:host .toggle,:host aside,:host .marker{position:fixed;z-index:2147483646;box-shadow:0 6px 26px #0006}
:host .toggle{right:16px;bottom:16px;border:2px solid #121821}
:host aside{right:16px;bottom:72px;width:min(330px,100vw - 32px);max-height:calc(100dvh - 92px);overflow:auto;overflow-wrap:anywhere;padding:16px;border:1px solid #364154;border-radius:14px;background:#121821}
:host header{display:flex;align-items:center;justify-content:space-between;margin-bottom:12px}
:host textarea{width:100%;margin:12px 0;padding:10px;min-height:80px;background:#0b0f14;color:inherit;font:inherit;border:1px solid #485669;border-radius:8px}
:host article{padding:12px 0;border-top:1px solid #364154;margin-top:12px}
:host article button{background:#263244;color:#eef3fc}
:host small{color:#bac6d8}
:host .marker{z-index:2147483645;transform:translate(-50%,-50%);padding:0;border:2px solid #121821;border-radius:50%;width:30px;height:30px}
`;
