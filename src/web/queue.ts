import { h, icon, repaint, type IconName } from './dom';
import { t, type Key } from './i18n';
import { matchesFilter, state, visibleAssets, type Filter } from './state';
import type { AssetSummary } from './types';
import { versionTag } from './viewers/common';

const FILTERS: Filter[] = ['all', 'in_review', 'changes', 'approved'];

interface QueueActions {
  open(asset: AssetSummary): void;
  filter(filter: Filter): void;
  clear(): void;
}

export const kindOf = (asset: Pick<AssetSummary, 'route' | 'kind'>): IconName & AssetSummary['kind'] | 'variants' => (asset.route === 'variants' ? 'variants' : asset.kind);

export function statusLabel(status: AssetSummary['status']): HTMLElement {
  return h('span', { class: 'status', data: { status } }, t(`status.${status}` as Key));
}

export function renderQueue(el: HTMLElement, actions: QueueActions): void {
  const assets = visibleAssets();
  repaint(
    el,
    state.assets.length > 0 && h(
      'div',
      { class: 'chips', role: 'group', 'aria-label': t('app.queue') },
      FILTERS.map((filter) =>
        h(
          'button',
          { type: 'button', class: 'filter', data: { key: `filter-${filter}` }, 'aria-pressed': String(state.filter === filter), onclick: () => actions.filter(filter) },
          t(`filter.${filter}` as Key),
          h('span', { class: 'count' }, state.assets.filter((asset) => matchesFilter(asset, filter)).length),
        ),
      ),
    ),
    assets.length
      ? h('ul', { class: 'cards' }, assets.map((asset) => h('li', null, card(asset, actions))))
      : state.assets.length > 0 && h('div', { class: 'queue-empty' }, h('p', null, t('queue.none')), h('button', { type: 'button', class: 'link', onclick: actions.clear }, t('queue.clear'))),
  );
}

function card(asset: AssetSummary, actions: QueueActions): HTMLElement {
  const kind = kindOf(asset);
  return h(
    'button',
    {
      type: 'button',
      class: 'card',
      data: { key: `asset-${asset.id}`, asset: asset.id },
      'aria-current': state.asset?.id === asset.id ? 'true' : undefined,
      onclick: () => actions.open(asset),
    },
    h('span', { class: 'card-icon', data: { kind } }, icon(kind)),
    h(
      'span',
      { class: 'card-body' },
      h('span', { class: 'card-top' }, h('strong', null, asset.name), h('span', { class: 'chip' }, versionTag(asset.latestVersion))),
      h('span', { class: 'card-sub' }, `${t(`kind.${kind}` as Key)} · ${t(`stage.${asset.currentStage}` as Key)}`),
      h(
        'span',
        { class: 'card-meta' },
        statusLabel(asset.status),
        asset.locked && icon('lock'),
        asset.openNotes > 0 && h('span', { class: 'open-notes', title: t('queue.openLabel', { n: asset.openNotes }) }, icon('note'), t('queue.open', { n: asset.openNotes })),
      ),
    ),
  );
}
