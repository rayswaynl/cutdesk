import { openDialog } from './dialogs';
import { h, icon, type IconName } from './dom';
import { t, type Key } from './i18n';
import { segmented } from './viewers/common';

export const QUICK_START = ['npm install', 'npm run build', 'npx cutdesk serve --demo'].join('\n');

const BIN = '/path/to/cutdesk/bin/cutdesk.js';
const DATA = '/path/to/cutdesk/.cutdesk';

const INIT = `node ${BIN} init --agents-md`;
const ADD = `node ${BIN} add ./crate.glb --asset supply-crate --stage model --source ./build_crate.py --prompt "Weathered supply crate"`;
const RESTORE = `node ${BIN} restore supply-crate --stage model --version v001`;

type Client = 'claude' | 'codex' | 'gemini';
const CLIENTS: Record<Client, { label: string; file: string; snippet: string }> = {
  claude: { label: 'Claude', file: 'Terminal', snippet: `claude mcp add cutdesk -- node ${BIN} mcp --data ${DATA}` },
  codex: { label: 'Codex', file: '~/.codex/config.toml', snippet: `[mcp_servers.cutdesk]\ncommand = "node"\nargs = ["${BIN}", "mcp", "--data", "${DATA}"]` },
  gemini: {
    label: 'Gemini',
    file: '~/.gemini/settings.json',
    snippet: JSON.stringify({ mcpServers: { cutdesk: { command: 'node', args: [BIN, 'mcp', '--data', DATA] } } }, null, 2),
  },
};

const WORKFLOW: Array<[IconName, Key, Key]> = [
  ['variants', 'start.w1', 'start.w1body'],
  ['pin', 'start.w2', 'start.w2body'],
  ['tuner', 'start.w3', 'start.w3body'],
  ['lock', 'start.w4', 'start.w4body'],
];

const FORMATS: Array<[IconName, string, Key]> = [
  ['model', 'GLB, GLTF', 'start.f.model'],
  ['video', 'MP4, WebM', 'start.f.video'],
  ['audio', 'WAV, MP3, OGG', 'start.f.audio'],
  ['image', 'PNG, JPG, WebP, SVG', 'start.f.image'],
  ['tuner', 'JSON, TOML, CSS, Luau', 'start.f.tuner'],
  ['web', '', 'start.f.web'],
];

export function codeBlock(text: string, caption?: string): HTMLElement {
  // Lines wrap between words only. A browser would also split `--data` after a hyphen.
  const code = h('code', null, text.split(/(\s+)/).map((part) => (part.trim() ? h('span', null, part) : part)));
  const label = h('span', null, t('start.copy'));
  const copy = h('button', { type: 'button', class: 'btn copy' }, icon('copy'), label);
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      label.textContent = t('start.copied');
    } catch {
      getSelection()?.selectAllChildren(code);
      label.textContent = t('start.copyFailed');
    }
    setTimeout(() => (label.textContent = t('start.copy')), 2500);
  });
  return h('figure', { class: 'code' }, h('figcaption', null, h('span', { class: 'mono' }, caption ?? 'Terminal'), copy), h('pre', { tabindex: 0 }, code));
}

export function openOnboarding(): void {
  const snippet = h('div');
  const show = (client: Client) => {
    clients.set(client);
    snippet.replaceChildren(codeBlock(CLIENTS[client].snippet, CLIENTS[client].file));
  };
  const clients = segmented<Client>(
    'MCP client',
    (Object.keys(CLIENTS) as Client[]).map((id) => [id, CLIENTS[id].label]),
    'claude',
    show,
  );
  show('claude');

  openDialog(
    'dialog drawer',
    t('start.title'),
    h('p', { class: 'lead' }, t('start.lead')),
    h('section', null, h('h3', null, t('start.s1')), h('p', null, t('start.s1body')), codeBlock(QUICK_START)),
    h('section', null, h('h3', null, t('start.s2')), h('p', null, t('start.s2body')), clients.el, snippet),
    h(
      'section',
      null,
      h('h3', null, t('start.s3')),
      h('ol', { class: 'workflow' }, WORKFLOW.map(([name, title, body]) => h('li', null, icon(name), h('div', null, h('strong', null, t(title)), h('p', null, t(body)))))),
    ),
    h('section', null, h('h3', null, t('start.s4')), h('p', null, t('start.s4body')), codeBlock(INIT), h('p', null, t('start.s4add')), codeBlock(ADD), h('p', null, t('start.s4restore')), codeBlock(RESTORE)),
    h(
      'section',
      null,
      h('h3', null, t('start.formats')),
      h('table', { class: 'formats' }, h('tbody', null, FORMATS.map(([name, types, use]) => h('tr', null, h('th', { scope: 'row' }, icon(name), h('span', null, types || t('start.livePage'))), h('td', null, t(use)))))),
      h('p', null, t('start.demoPageBody')),
      codeBlock(`<script defer src="${location.origin}/overlay/page-comments.js"></script>`, 'HTML'),
      h('a', { class: 'btn btn-accent', href: '/fixtures/demo-page.html', target: '_blank', rel: 'noopener' }, icon('external'), t('start.demoPage')),
    ),
    h('section', null, h('h3', null, t('start.practices')), h('ul', { class: 'practices' }, (['start.p1', 'start.p2', 'start.p3', 'start.p4'] as const).map((key) => h('li', null, icon('check'), h('span', null, t(key)))))),
  );
}
