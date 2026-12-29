import { h, icon } from '../dom';
import { t } from '../i18n';
import { createFrame, fileLink, type Viewer, type ViewerContext } from './common';

/** Web pages and documents open in their own tab, where they behave normally. */
export function createViewer(initial: ViewerContext): Viewer {
  const frame = createFrame('stage-other');
  const panel = h('div', { class: 'fallback' });
  frame.stage.append(panel);
  frame.tools.hidden = true;
  const update = (ctx: ViewerContext) => {
    const { file } = ctx.take;
    const web = ctx.take.version.kind === 'web';
    frame.setTitle(ctx);
    panel.replaceChildren(icon(web ? 'web' : 'doc'), h('h2', null, file.name), h('p', null, t(web ? 'viewer.webHint' : 'viewer.unsupported')), fileLink(file, t(web ? 'viewer.openPage' : 'viewer.openFile')));
  };
  update(initial);
  return { el: frame.el, update, dispose: () => {} };
}
