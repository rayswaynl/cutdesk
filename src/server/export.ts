import type { AssetDetail } from '../shared/types.js';
import { levels, stamp } from '../shared/timing.js';
import { labelOf } from '../shared/variants.js';
import { diffVersionSources } from './sources.js';

function escape(value: unknown) {
  return String(value ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
    .replaceAll('"','&quot;').replaceAll("'",'&#39;');
}
export function exportCard(asset: AssetDetail) {
  const versions = asset.stageOrder.flatMap(stage => [...asset.versions[stage]].reverse().map(v => {
    const d = v.decision;
    const files = v.files.map(f => `<li><strong>${escape(labelOf(f))}</strong>
      <small>${escape(f.variantLabel ? f.name : f.mimeType)} · ${escape(f.sizeBytes)} bytes
      ${f.loudness ? ' · <strong>'+escape(levels(f))+'</strong>' : ''}
      ${f.sha256 ? ' · SHA-256 <code>'+escape(f.sha256.slice(0,12))+'</code>' : ''}
      ${f.deduped === true ? ' · <strong>deduped</strong>' : ''}</small>
      ${f.rationale ? '<p>'+escape(f.rationale)+'</p>' : ''}</li>`).join('');
    const sources = v.sources?.map(s => `<li><code>${escape(s.path)}</code>
      <small> · SHA-256 <code>${escape(s.sha256.slice(0,12))}</code> · ${escape(s.sizeBytes)} bytes</small></li>`).join('');
    const diffs = diffVersionSources(asset.versions[stage],v.version).filter(d => d.status !== 'unchanged').map(diff => {
      const prefix = {add:'+',del:'-',context:' '};
      const lines = diff.lines.map(({kind,text}) =>
        `<span class="${escape(kind)}">${prefix[kind]}${escape(text)}</span>`).join('\n');
      return `<small><code>${escape(diff.path)}</code> · ${escape(diff.status)}</small>
        ${lines ? '<pre class="diff">'+lines+'</pre>' : ''}`;
    }).join('');
    const restore = `cutdesk restore ${asset.id} --stage ${stage} --version v${String(v.version).padStart(3,'0')} --project ${asset.projectId}`;
    const notes = v.annotations.map(a => {
      const anchor = a.point3d?.join(', ') ?? (a.timeSec !== undefined ? stamp(a) :
        a.selector ?? (a.x !== undefined ? [a.x,a.y].join(', ') : ''));
      return `<li><small>${escape(a.fileName)} · ${escape(a.kind)} ${escape(anchor)} · ${escape(a.author)}
        · ${a.resolved ? 'Resolved' : 'Open'} · ${escape(a.verdict)}</small><p>${escape(a.text)}</p></li>`;
    }).join('');
    return `<article><header><b>${escape(stage)} / v${escape(v.version)}</b><strong>${escape(v.status)}${v.locked ? ' · Locked' : ''}</strong></header>
      <small>${escape(v.author)} · ${escape(v.createdAt)}</small><p>${escape(v.note)}</p><ul>${files}</ul>
      ${v.prompt ? '<h3>Prompt</h3><p>'+escape(v.prompt)+'</p>' : ''}
      ${sources ? '<h3>Sources</h3><ul>'+sources+'</ul>' : ''}
      ${diffs ? '<h3>Source diff</h3>'+diffs : ''}
      <h3>Restore</h3><pre class="restore"><code>${escape(restore)}</code></pre>
      ${v.meta ? '<pre>'+escape(JSON.stringify(v.meta,null,2))+'</pre>' : ''}
      <h3>Annotations · ${v.annotations.length}</h3><ol>${notes}</ol>
      ${d ? `<aside><strong>${escape(d.status)} ${escape(d.selectedVariant)}</strong><p>${escape(d.summary)}</p>
      <small>${escape(d.author)} · ${escape(d.createdAt)}</small></aside>` : ''}</article>`;
  }));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <title>${escape(asset.name)} · Review</title><style>
    *{box-sizing:border-box}body{margin:0 auto;padding:5vw;max-width:920px;background:#0B0F14;color:#edf2f7;font:16px/1.5 system-ui;overflow-wrap:anywhere}
    article{margin:24px 0;padding:clamp(16px,4vw,36px);background:#121821;border:1px solid #293345;border-radius:16px}
    header{display:flex;justify-content:space-between;flex-wrap:wrap;gap:12px}b,strong{color:#B7F34D}b,h3{font:600 14px monospace;text-transform:uppercase;letter-spacing:.08em}
    small{color:#abb8ca}li{margin:12px 0}aside{border-left:3px solid #B7F34D;padding:12px 20px}p,pre{white-space:pre-wrap;margin:8px 0}
    .restore,.diff{background:#0b0f14;border-radius:8px;padding:12px;font-size:14px}.restore{user-select:all}
    .diff span{display:inline-block;width:100%;padding:0 6px}.add{background:#123128;color:#9be7bd}.del{background:#361e2a;color:#ffb4c3}
    </style></head><body><b>Cutdesk / ${escape(asset.projectId)}</b><h1>${escape(asset.name)}</h1>
    <p>${escape(asset.description)}</p><small>${escape(asset.id)} · ${escape(asset.updatedAt)}</small>
    ${versions.join('')}<script type="application/json" id="review-data">${JSON.stringify(asset).replaceAll('<','\\u003c').replaceAll('>','\\u003e').replaceAll('&','\\u0026')}</script></body></html>`;
}
