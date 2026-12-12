// The sidebar, the header, the bookmark table (tree and flat views) and the status bar.

import { dayKey } from '../lib/activity.js';
import { matchEntry, mentionsArchive, parseQuery } from '../lib/query.js';
import { ago, esc, lsSet, plural, shortDate } from '../lib/ui.js';
import { renderActivity } from './activity.js';
import { applyGridTemplate, colheadHTML, computeLayout, rowCellsHTML, tableKind } from './columns.js';
import { renderDetail } from './detail.js';
import { E, S, VIEWS, inFolder, isEmptyFolder, routeKey } from './state.js';

const METRIC = {
  name: (r) => (r.e ? r.e.lt : (r.f.node.title || '').toLowerCase()),
  url: (r) => (r.e ? r.e.ldurl : ''),
  path: (r) => (r.e ? r.e.lpath : r.f.parentPathStr.toLowerCase()),
  v30: (r) => (r.e ? r.e.v30 : r.f.agg.v30),
  v90: (r) => (r.e ? r.e.v90 : r.f.agg.v90),
  total: (r) => (r.e ? r.e.total : r.f.agg.total),
  last: (r) => (r.e ? r.e.last : r.f.agg.last),
  added: (r) => (r.e ? r.e.added : r.f.node.dateAdded) || 0,
  shelves: (r) => (r.e ? (S.m.pinnedIn.get(r.e.node.id) || []).map((s) => s.name).join(', ').toLowerCase() : ''),
};

export function effectiveSort() {
  if (S.sort.key !== 'manual') return S.sort;
  const r = S.route;
  if (r.kind === 'folder' && !S.pq.empty) return { key: 'last', dir: -1 };
  if (r.kind === 'view') {
    const v = VIEWS[r.id];
    return v.folders ? { key: 'path', dir: 1 } : v.sort;
  }
  return { key: 'manual', dir: -1 };
}

export function cmpRows(sort) {
  if (sort.key === 'dup') {
    return (a, b) => (S.m.dupKey.get(a.id) || '').localeCompare(S.m.dupKey.get(b.id) || '') || METRIC.added(a) - METRIC.added(b);
  }
  const f = METRIC[sort.key];
  return (a, b) => {
    const x = f(a), y = f(b);
    const c = x < y ? -1 : x > y ? 1 : 0;
    return c * sort.dir || METRIC.name(a).localeCompare(METRIC.name(b));
  };
}

export const entryRow = (e, depth = 0) => ({ id: e.node.id, e, depth });

export const folderRow = (f, depth = 0, open = false) => ({ id: f.node.id, f, folder: true, depth, open });

function treeRows(node) {
  const m = S.m;
  const out = [];
  const cmp = S.sort.key === 'manual' ? null : cmpRows(S.sort);
  (function walk(n, depth) {
    let folders = [], links = [];
    for (const c of n.children || []) {
      if (c.url) links.push(entryRow(m.idx.entryById.get(c.id), depth));
      else {
        const f = m.idx.folderById.get(c.id);
        if (f.depth === 1 && f.childCount === 0) continue; // hide empty permanent roots
        folders.push(folderRow(f, depth, S.expanded.has(c.id)));
      }
    }
    let kids;
    if (cmp) kids = [...folders.sort(cmp), ...links.sort(cmp)];
    else {
      const order = new Map((n.children || []).map((c, i) => [c.id, i]));
      kids = [...folders, ...links].sort((a, b) => order.get(a.id) - order.get(b.id));
    }
    for (const r of kids) {
      out.push(r);
      if (r.folder && r.open) walk(r.f.node, depth + 1);
    }
  })(node, 0);
  return out;
}

function buildRows() {
  const m = S.m, r = S.route, pq = S.pq;
  const ctx = { now: m.now, isPinned: m.isPinned, isDup: m.isDup };
  const showArch = mentionsArchive(pq);
  const keep = (e) => matchEntry(e, pq, ctx);
  const sortOr = (rows, def) => rows.sort(cmpRows(S.sort.key === 'manual' ? def : S.sort));

  if (r.kind === 'folder') {
    const f = m.idx.folderById.get(r.id) || m.idx.folderById.get(m.idx.root.id);
    if (pq.empty && S.folderMode === 'tree') return { mode: 'tree', rows: treeRows(f.node), folder: f };
    const rows = m.idx.urls
      .filter((e) => inFolder(e, f) && (showArch || f.inArchive || !e.inArchive) && keep(e))
      .map((e) => entryRow(e));
    if (!pq.empty) return { mode: 'flat', rows: sortOr(rows, { key: 'last', dir: -1 }), folder: f };
    if (S.sort.key !== 'manual') rows.sort(cmpRows(S.sort));
    return { mode: 'flat', rows, folder: f };
  }
  if (r.kind === 'shelf') {
    const shelf = m.shelves.find((s) => s.id === r.id);
    if (!shelf) return { mode: 'flat', rows: [] };
    const rows = shelf.items.map((id) => m.idx.entryById.get(id)).filter((e) => e && keep(e)).map((e) => entryRow(e));
    if (S.sort.key !== 'manual') rows.sort(cmpRows(S.sort));
    return { mode: 'flat', rows, shelf };
  }
  if (r.kind === 'view') {
    const v = VIEWS[r.id];
    if (v.folders) {
      const words = pq.words.map((w) => w.val);
      const rows = m.idx.folders
        .filter(isEmptyFolder)
        .filter((f) => words.every((w) => f.pathStr.toLowerCase().includes(w)))
        .map((f) => folderRow(f));
      return { mode: 'flat', rows: sortOr(rows, { key: 'path', dir: 1 }) };
    }
    const rows = m.idx.urls
      .filter((e) => (v.archive || showArch || !e.inArchive) && v.pred(e, m) && keep(e))
      .map((e) => entryRow(e));
    return { mode: 'flat', rows: sortOr(rows, v.sort) };
  }
  return { mode: 'flat', rows: [] };
}

export function render() {
  if (!S.m) return;
  renderSide();
  if (S.route.kind === 'activity') {
    E.list.parentElement.hidden = true;
    E.colhead.hidden = true;
    E.activity.parentElement.hidden = false;
    S.rows = [];
    S.rowIndex = new Map();
    renderActivity();
  } else {
    E.list.parentElement.hidden = false;
    E.colhead.hidden = false;
    E.activity.parentElement.hidden = true;
    renderList();
  }
  renderHead();
  renderDetail();
  renderStatus();
  renderSync();
}

export function renderSync() {
  if (E.sync.classList.contains('busy')) return;
  const t = S.m.meta.actSyncedAt;
  E.sync.textContent = t ? `History synced ${ago(t) === 'now' ? 'just now' : ago(t) + ' ago'}` : 'Sync history';
}

function count(pred) {
  let n = 0;
  for (const e of S.m.idx.urls) if (pred(e)) n++;
  return n;
}

export function renderSide() {
  const m = S.m, rk = routeKey(S.route);
  const on = (k) => (k === rk ? ' on' : '');
  const sec = (key, title, extra = '') =>
    `<div class="sb-sec"><button class="sb-h${S.sideClosed.has(key) ? ' closed' : ''}" data-sec="${key}" type="button">${title}</button>${extra}</div>`;
  let html = '';

  html += sec('shelves', 'Shelves', '<button class="sb-add" data-act="new-shelf" type="button" title="New shelf">+</button>');
  if (!S.sideClosed.has('shelves')) {
    m.shelves.forEach((s, i) => {
      const k = `shelf:${s.id}`;
      html += `<a class="sb-i${on(k)}" href="#${k}" data-drop="${k}" data-shelf="${s.id}" draggable="true"><span class="ico-shelf"></span><span class="sb-t">${esc(s.name)}</span>`
        + `${s.scope === 'shared' ? '<span class="sb-shared" title="Shared through Chrome Sync">shared</span>' : ''}`
        + `${s.id === m.defaultShelf ? '<span class="sb-def" title="Default shelf: P pins here">P</span>' : ''}`
        + `${i < 9 ? `<span class="sb-key">${i + 1}</span>` : ''}<span class="sb-n">${s.items.length || ''}</span></a>`;
    });
  }

  html += sec('views', 'Views');
  if (!S.sideClosed.has('views')) {
    const live = (e) => !e.inArchive;
    const rootK = `folder:${m.idx.root.id}`;
    html += `<a class="sb-i${on(rootK)}" href="#${rootK}"><span class="ico-all"></span><span class="sb-t">All bookmarks</span><span class="sb-n">${count(live)}</span></a>`;
    html += `<a class="sb-i${on('activity')}" href="#activity"><span class="ico-act"></span><span class="sb-t">Activity &amp; log</span></a>`;
    for (const [id, v] of Object.entries(VIEWS)) {
      const k = `view:${id}`;
      const n = v.folders
        ? m.idx.folders.filter(isEmptyFolder).length
        : count((e) => (v.archive || live(e)) && v.pred(e, m));
      html += `<a class="sb-i${on(k)}" href="#${k}" title="${esc(v.hint)}"><span class="ico-view ico-${id}"></span><span class="sb-t">${v.name}</span><span class="sb-n">${n || ''}</span></a>`;
    }
  }

  html += sec('folders', 'Folders');
  if (!S.sideClosed.has('folders')) {
    const walk = (node, depth) => {
      for (const c of node.children || []) {
        if (c.url) continue;
        const f = m.idx.folderById.get(c.id);
        if (f.depth === 1 && f.childCount === 0) continue;
        const subs = (c.children || []).some((x) => !x.url);
        const open = depth === 0 ? !S.sideClosed.has(c.id) : S.sideOpen.has(c.id);
        const k = `folder:${c.id}`;
        html += `<a class="sb-i sb-f${on(k)}" href="#${k}" data-drop="${k}" draggable="${f.depth >= 2}" style="--d:${depth}">`
          + `<span class="chev${subs ? (open ? ' open' : '') : ' none'}" data-stog="${c.id}"></span>`
          + `<span class="sb-t">${esc(c.title || '(untitled)')}</span>`
          + `${f.agg.v30 ? `<span class="sb-heat" style="--h:${Math.min(1, Math.log2(1 + f.agg.v30) / 7).toFixed(2)}" data-tip="${plural(f.agg.v30, 'visit')} in 30 days"></span>` : ''}`
          + `<span class="sb-n">${f.agg.count || ''}</span></a>`;
        if (subs && open) walk(c, depth + 1);
      }
    };
    walk(m.idx.root, 0);
  }
  const top = E.side.scrollTop;
  E.side.innerHTML = html;
  E.side.scrollTop = top;
}

export function renderHead() {
  const m = S.m, r = S.route;
  let crumbs = '', actions = '';
  if (r.kind === 'folder') {
    const f = m.idx.folderById.get(r.id) || m.idx.folderById.get(m.idx.root.id);
    const parts = [`<a href="#folder:${m.idx.root.id}">All bookmarks</a>`];
    for (const id of [...f.ancestors.slice(1), f.node.id]) {
      if (id === m.idx.root.id) continue;
      const n = m.idx.byId.get(id);
      parts.push(`<a href="#folder:${id}">${esc(n.title || '(untitled)')}</a>`);
    }
    crumbs = parts.join('<span class="sep">/</span>');
    actions = `<span class="cr-acts">`
      + `<span class="mode-tog" role="group" aria-label="View mode">`
      + `<button class="mt-b${S.mode === 'tree' ? ' on' : ''}" data-act="mode-tree" type="button" data-tip="Folder tree · V">Tree</button>`
      + `<button class="mt-b${S.mode === 'flat' ? ' on' : ''}" data-act="mode-flat" type="button" data-tip="Flat list of bookmarks · V">Flat</button>`
      + `</span>`
      + `<button class="ghost sm" data-act="folder-new" type="button" data-tip="New bookmark or folder${f.depth === 0 ? ', in Other bookmarks' : ' here'}">+ New</button></span>`
      + (S.mode === 'tree' && S.sort.key === 'manual' && f.agg.count ? '<span class="cr-hint">drag rows or Alt ↑↓ to reorder</span>' : '');
  } else if (r.kind === 'shelf') {
    const s = m.shelves.find((x) => x.id === r.id);
    crumbs = s ? `<span class="cr-t">${esc(s.name)}</span>` : 'Shelf not found';
    if (s) {
      const i = m.shelves.indexOf(s);
      actions = `<span class="cr-acts">`
        + `<span class="cr-tag">${s.scope === 'shared' ? 'Shared' : 'Local'}</span>`
        + `<button class="ghost sm" data-act="shelf-storage" type="button">${s.scope === 'shared' ? 'Make local copy…' : 'Share…'}</button>`
        + (s.id === m.defaultShelf ? '<span class="cr-tag">default for P</span>' : `<button class="ghost sm" data-act="shelf-default" type="button">Make default</button>`)
        + `<button class="ghost sm" data-act="shelf-rename" type="button">Rename</button>`
        + `<button class="ghost sm" data-act="shelf-up" type="button" title="Move shelf up"${m.shelves[i - 1]?.scope !== s.scope ? ' disabled' : ''}>↑</button>`
        + `<button class="ghost sm" data-act="shelf-down" type="button" title="Move shelf down"${m.shelves[i + 1]?.scope !== s.scope ? ' disabled' : ''}>↓</button>`
        + `<button class="ghost sm danger" data-act="shelf-delete" type="button">Delete</button></span>`
        + `<span class="cr-hint">drag rows or Alt ↑↓ to reorder</span>`;
    }
  } else if (r.kind === 'view') {
    const v = VIEWS[r.id];
    crumbs = `<span class="cr-t">${v.name}</span>`
      + (r.id === 'dups' && S.rows.length ? '<span class="cr-acts"><button class="ghost sm" data-act="dedupe" type="button" data-tip="Keep one bookmark per address, among the selected rows or all of them">Remove extra copies…</button></span>' : '')
      + `<span class="cr-hint">${esc(v.hint)}</span>`;
  } else {
    crumbs = `<span class="cr-t">Activity &amp; log</span><span class="cr-hint">visits from Chrome history, every bookmark change</span>`;
  }
  E.crumbs.innerHTML = crumbs + actions;

  E.filter.parentElement.hidden = r.kind === 'activity';
}

function rowHTML(r, i, mode, layout) {
  const m = S.m;
  const cls = ['row'];
  if (r.folder) cls.push('is-folder');
  if (S.selected.has(r.id)) cls.push('sel');
  if (S.cursor === r.id) cls.push('cur');
  if (S.clip?.cut && S.clip.ids.has(r.id)) cls.push('cut');
  if (r.e && r.e.inArchive && !(S.route.kind === 'view' && S.route.id === 'archive') && !m.idx.folderById.get(S.route.id)?.inArchive) cls.push('dim');
  return `<div class="${cls.join(' ')}" data-i="${i}" draggable="true" style="--d:${r.depth}">${rowCellsHTML(r, mode, layout)}</div>`;
}

export function renderList({ keepHead = false } = {}) {
  const { mode, rows } = buildRows();
  const nextKey = `${routeKey(S.route)}|${mode}|${S.q}`;
  const prevRows = S.rows, sameList = S.rowsKey === nextKey;
  S.mode = mode;
  S.rows = rows;
  S.rowIndex = new Map(rows.map((r, i) => [r.id, i]));
  S.rowsKey = nextKey;
  if (S.cursor && !S.rowIndex.has(S.cursor)) {
    S.cursor = sameList ? survivorNear(prevRows, S.cursor) : null;
    S.anchor = S.cursor;
  }
  const layout = computeLayout(tableKind(S.route, mode));
  applyGridTemplate(layout);
  for (const el of [E.list, E.colhead]) el.classList.toggle('flat', mode === 'flat');
  if (!keepHead) E.colhead.innerHTML = colheadHTML(layout, effectiveSort());
  if (!rows.length) {
    E.list.innerHTML = `<div class="empty">${S.q ? 'Nothing matches this filter.' : emptyText()}</div>`;
    return;
  }
  E.list.innerHTML = rows.map((r, i) => rowHTML(r, i, mode, layout)).join('');
}

// When the cursor's row leaves the list (archived, deleted, moved away), the cursor stays in
// place: on the first row below it that is still listed, or above it at the end of the list.
function survivorNear(prevRows, id) {
  const i = prevRows.findIndex((r) => r.id === id);
  if (i < 0) return null;
  for (let j = i + 1; j < prevRows.length; j++) if (S.rowIndex.has(prevRows[j].id)) return prevRows[j].id;
  for (let j = i - 1; j >= 0; j--) if (S.rowIndex.has(prevRows[j].id)) return prevRows[j].id;
  return null;
}

function emptyText() {
  const r = S.route;
  if (r.kind === 'shelf') return 'This shelf is empty. Select bookmarks and press <kbd>P</kbd>, or drag them onto the shelf in the sidebar.';
  if (r.kind === 'view' && r.id === 'archive') return 'Nothing archived yet. Select bookmarks and press <kbd>A</kbd>.';
  if (r.kind === 'view' && r.id === 'empty') return 'No empty folders.';
  return 'Nothing here.';
}

export function syncRowClasses() {
  for (const el of E.list.children) {
    const i = el.dataset.i;
    if (i == null) continue;
    const r = S.rows[+i];
    el.classList.toggle('cur', r.id === S.cursor);
    el.classList.toggle('sel', S.selected.has(r.id));
    el.classList.toggle('cut', !!S.clip?.cut && S.clip.ids.has(r.id));
  }
}

export function rowEl(id) {
  const i = S.rowIndex.get(id);
  return i == null ? null : E.list.querySelector(`.row[data-i="${i}"]`);
}

export function setCursor(id, { extend = false, toggle = false, scroll = true } = {}) {
  if (id == null) return;
  // A plain move with nothing selected only touches two rows; skip the full pass over the list.
  if (!extend && !toggle && !S.selected.size) {
    const prev = S.cursor;
    S.cursor = id;
    S.anchor = id;
    rowEl(prev)?.classList.remove('cur');
    rowEl(id)?.classList.add('cur');
    if (scroll) rowEl(id)?.scrollIntoView({ block: 'nearest' });
    renderDetail();
    renderStatus();
    return;
  }
  if (extend && S.anchor != null && S.rowIndex.has(S.anchor)) {
    const a = S.rowIndex.get(S.anchor), b = S.rowIndex.get(id);
    S.selected = new Set(S.rows.slice(Math.min(a, b), Math.max(a, b) + 1).map((r) => r.id));
  } else if (toggle) {
    S.selected.has(id) ? S.selected.delete(id) : S.selected.add(id);
    S.anchor = id;
  } else {
    S.selected.clear();
    S.anchor = id;
  }
  S.cursor = id;
  syncRowClasses();
  if (scroll) rowEl(id)?.scrollIntoView({ block: 'nearest' });
  renderDetail();
  renderStatus();
}

const sinceText = (ms) => (!ms ? 'install' : dayKey(ms) === dayKey(Date.now()) ? 'today' : shortDate(ms));

export function renderStatus() {
  const k = (key, label) => `<span><kbd>${key}</kbd>${label}</span>`;
  let left;
  if (S.route.kind === 'activity') {
    left = `<span>${plural(S.m.log.filter((l) => !l.seeded).length, 'change')} logged since ${sinceText(S.m.meta.trackingSince)}</span>`;
  } else {
    const links = S.rows.filter((x) => x.e).map((x) => x.e);
    left = `<span>${plural(S.rows.length, S.rows.length && S.rows.every((x) => x.folder) ? 'folder' : 'row')}</span>`;
    if (S.mode === 'flat' && links.length) {
      left += `<span>${links.reduce((sum, e) => sum + e.v30, 0)} visits · 30d</span><span>${links.filter((e) => !e.last).length} never visited</span>`;
    }
    if (S.selected.size) left += `<span class="st-sel">${S.selected.size} selected</span>`;
  }
  if (S.m.sharedPending) left += '<span>Shared shelf changes pending</span>';
  E.status.innerHTML = `<div class="st-l">${left}</div><div class="st-r">`
    + k('↑↓', 'move') + k('Enter', 'open') + k('X', 'select') + k('P', 'pin') + k('M', 'move') + k('A', 'archive')
    + k('Del', 'delete') + k('Shift F10', 'actions') + k('/', 'filter') + k('Ctrl K', 'search') + k('?', 'all keys') + `</div>`;
}

export function toggleFolder(id, open) {
  const want = open ?? !S.expanded.has(id);
  want ? S.expanded.add(id) : S.expanded.delete(id);
  lsSet('expanded', [...S.expanded]);
  renderList();
  syncRowClasses();
}

export function setFolderMode(want) {
  const next = want === 'flat' ? 'flat' : 'tree';
  const clearFilter = next === 'tree' && S.q;
  S.folderMode = next;
  lsSet('folderMode', next);
  if (clearFilter) {
    S.q = '';
    S.pq = parseQuery('');
    E.filter.value = '';
  }
  if (S.route.kind === 'folder') render();
}
