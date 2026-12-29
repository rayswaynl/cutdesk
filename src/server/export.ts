import type { AssetDetail } from '../shared/types.js';
import { labelOf } from '../shared/variants.js';

function escape(value: unknown) {
  return String(value ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
    .replaceAll('"','&quot;').replaceAll("'",'&#39;');
}
export function exportCard(asset: AssetDetail) {
  const versions = asset.stageOrder.flatMap(stage => [...asset.versions[stage]].reverse().map(v => {
    const d = v.decision;
    const files = v.files.map(f => `<li><strong>${escape(labelOf(f))}</strong>
      <small>${escape(f.variantLabel ? f.name : f.mimeType)} · ${f.sizeBytes} bytes</small>
      ${f.rationale ? '<p>'+escape(f.rationale)+'</p>' : ''}</li>`).join('');
    const notes = v.annotations.map(a => {
      const anchor = a.point3d?.join(', ') ?? (a.timeSec !== undefined ? a.timeSec+' s' :
        a.selector ?? (a.x !== undefined ? [a.x,a.y].join(', ') : ''));
      return `<li><small>${escape(a.fileName)} · ${escape(a.kind)} ${escape(anchor)} · ${escape(a.author)}
        · ${a.resolved ? 'Resolved' : 'Open'} · ${escape(a.verdict)}</small><p>${escape(a.text)}</p></li>`;
    }).join('');
    return `<article><header><b>${escape(stage)} / v${v.version}</b><strong>${escape(v.status)}${v.locked ? ' · Locked' : ''}</strong></header>
      <small>${escape(v.author)} · ${escape(v.createdAt)}</small><p>${escape(v.note)}</p><ul>${files}</ul>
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
    </style></head><body><b>Cutdesk / ${escape(asset.projectId)}</b><h1>${escape(asset.name)}</h1>
    <p>${escape(asset.description)}</p><small>${escape(asset.id)} · ${escape(asset.updatedAt)}</small>
    ${versions.join('')}<script type="application/json" id="review-data">${JSON.stringify(asset).replaceAll('<','\\u003c').replaceAll('>','\\u003e').replaceAll('&','\\u0026')}</script></body></html>`;
}
