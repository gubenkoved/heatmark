// Context menus for bookmarks, selections, folders, shelves and empty space.

import { below, openMenu } from '../lib/menu.js';
import { moveShelf, setDefaultShelf } from '../lib/store.js';
import { openLink } from '../lib/ui.js';
import { clipSet, opPaste, spotAfter, spotHere } from './clip.js';
import { columnMenu } from './columns.js';
import { targets } from './detail.js';
import { setFolderMode, toggleFolder } from './list.js';
import {
  canShift, changeShelfStorage, collapseAll, copyText, editUrl, expandAll, extraCopies, linksUnder, markdownLink,
  newBookmark, newFolder, newShelf, opArchive, opDedupe, opDelete, opPin, opShift, opUnarchive,
  openEntries, openInWindow, pickFolder, pickShelf, pickSort, removeShelf, renameItem,
  renameShelfInline, reveal, selectAll,
} from './ops.js';
import { E, S, go, withBusy } from './state.js';

// Bookmarks (one or many, possibly mixed with folders)
export function entryMenu(ids) {
  const m = S.m;
  ids = ids.filter((id) => m.idx.byId.has(id));
  if (ids.length === 1 && m.idx.folderById.has(ids[0])) return folderMenu(ids[0]);
  const es = ids.map((id) => m.idx.entryById.get(id)).filter(Boolean);
  const n = es.length;
  const one = ids.length === 1 ? es[0] : null;
  const shelf = m.defaultShelfName;
  const pinned = n && es.every((e) => m.isPinnedOnDefault(e.node.id));
  const archived = ids.every((id) => m.idx.entryById.get(id)?.inArchive || m.idx.folderById.get(id)?.inArchive);
  const urls = es.map((e) => e.node.url);
  const inTreeHere = one && S.mode === 'tree' && S.rowIndex.has(one.node.id);
  const copies = one && m.dupKey.has(one.node.id) ? m.idx.urls.filter((x) => x !== one && x.norm === one.norm) : [];
  return [
    ids.length > 1 && { header: `${ids.length} selected` },
    n && { label: n > 1 ? `Open ${n} in new tabs` : 'Open in new tab', key: '↵', run: () => openEntries(es.map((e) => e.node.id)) },
    one && { label: 'Open in this tab', key: 'Shift ↵', run: () => openLink(one.node.url, 'here') },
    n && { label: n > 1 ? `Open ${n} in new window` : 'Open in new window', run: () => openInWindow(urls) },
    n && { label: n > 1 ? `Open ${n} in incognito window` : 'Open in incognito window', run: () => openInWindow(urls, { incognito: true }) },
    '-',
    { label: 'Cut', key: 'Ctrl X', run: () => clipSet(ids, true) },
    n === ids.length
      ? { label: n > 1 ? `Copy ${n} links` : 'Copy link', key: 'Ctrl C', run: () => clipSet(ids) }
      : { label: 'Copy', key: 'Ctrl C', run: () => clipSet(ids) },
    n && { label: 'Copy as Markdown', run: () => copyText(es.map(markdownLink).join('\n'), 'Copied as Markdown') },
    ...(inTreeHere ? pasteItems('Paste after this', spotAfter(one.node.id)) : []),
    '-',
    n && { label: pinned ? `Unpin from ${shelf}` : `Pin to ${shelf}`, key: 'P', run: () => opPin(es.map((e) => e.node.id)) },
    n && { label: 'Pin to shelf…', key: 'Shift P', run: () => pickShelf(ids) },
    '-',
    one && { label: 'Rename…', key: 'E', run: () => renameItem(one.node.id) },
    one && { label: 'Edit URL…', run: () => editUrl(one.node.id) },
    { label: 'Move to…', key: 'M', run: () => pickFolder(ids) },
    ...shiftItems(ids),
    one && !inTreeHere && { label: 'Show in folder', run: () => reveal(one.node.id, { inTree: true }) },
    '-',
    copies.length && { label: 'Show duplicates', run: () => showDuplicates(one) },
    copies.length && { label: `Remove ${copies.length === 1 ? 'the other copy' : `${copies.length} other copies`}`, run: () => opDelete(copies.map((x) => x.node.id)) },
    !one && extraCopies(es).length && { label: 'Keep one bookmark per address…', run: () => opDedupe(ids) },
    '-',
    { label: archived ? 'Unarchive' : 'Archive', key: 'A', run: () => (archived ? opUnarchive(ids) : opArchive(ids)) },
    { label: ids.length > 1 ? `Delete ${ids.length}` : 'Delete', key: 'Del', danger: true, run: () => opDelete(ids) },
  ];
}

// Reordering among siblings, where the list shows Chrome's own order.
function shiftItems(ids, { anywhere = false } = {}) {
  if (!(anywhere || (S.mode === 'tree' && S.sort.key === 'manual')) || !canShift(ids)) return [];
  return [
    { label: 'Move to top', run: () => opShift(ids, 'top') },
    { label: 'Move to bottom', run: () => opShift(ids, 'bottom') },
  ];
}

// Paste what was cut or copied in Heatmark at the spot the menu is for.
function pasteItems(label, spot) {
  return S.clip ? [{ label, disabled: !spot, run: () => opPaste(null, spot) }] : [];
}

function showDuplicates(e) {
  go('view:dups');
  setTimeout(() => { E.filter.value = e.durl; E.filter.dispatchEvent(new Event('input')); }, 0);
}

export function folderMenu(id, { fromSidebar = false } = {}) {
  const m = S.m;
  const f = m.idx.folderById.get(id);
  if (!f) return [];
  const links = linksUnder(id);
  const editable = f.depth >= 2;
  const row = !fromSidebar && S.mode === 'tree' && S.rows[S.rowIndex.get(id)];
  return [
    links.length && { label: `Open all ${links.length}`, run: () => openEntries(links.map((e) => e.node.id)) },
    links.length && { label: 'Open all in new window', run: () => openInWindow(links.map((e) => e.node.url)) },
    links.length && { label: 'Open all in incognito window', run: () => openInWindow(links.map((e) => e.node.url), { incognito: true }) },
    '-',
    row && { label: row.open ? 'Collapse' : 'Expand', key: row.open ? '←' : '→', run: () => toggleFolder(id) },
    !(S.route.kind === 'folder' && S.route.id === id) && { label: 'Show folder', run: () => go(`folder:${id}`) },
    { label: 'New bookmark inside…', run: () => newBookmark(id) },
    { label: 'New folder inside…', run: () => newFolder(id) },
    f.childCount > 1 && { label: 'Sort contents…', run: () => pickSort(id) },
    '-',
    editable && { label: 'Cut', key: fromSidebar ? '' : 'Ctrl X', run: () => clipSet([id], true) },
    editable && { label: 'Copy', key: fromSidebar ? '' : 'Ctrl C', run: () => clipSet([id]) },
    ...pasteItems('Paste inside', { parentId: id, beforeId: null }),
    '-',
    editable && { label: 'Rename…', key: fromSidebar ? '' : 'E', run: () => renameItem(id) },
    editable && { label: 'Move to…', key: fromSidebar ? '' : 'M', run: () => pickFolder([id]) },
    ...(editable ? shiftItems([id], { anywhere: fromSidebar }) : []),
    '-',
    editable && { label: f.inArchive ? 'Unarchive' : 'Archive', key: fromSidebar ? '' : 'A', run: () => (f.inArchive ? opUnarchive([id]) : opArchive([id])) },
    editable && { label: 'Delete folder', key: fromSidebar ? '' : 'Del', danger: true, run: () => opDelete([id]) },
  ];
}

export function shelfMenu(id) {
  const m = S.m;
  const i = m.shelves.findIndex((s) => s.id === id);
  const s = m.shelves[i];
  if (!s) return [];
  const urls = s.items.map((x) => m.idx.entryById.get(x)?.node.url).filter(Boolean);
  return [
    !(S.route.kind === 'shelf' && S.route.id === id) && { label: 'Show shelf', key: i < 9 ? String(i + 1) : '', run: () => go(`shelf:${id}`) },
    urls.length && { label: `Open all ${urls.length}`, run: () => openEntries(s.items) },
    urls.length && { label: 'Open all in new window', run: () => openInWindow(urls) },
    '-',
    s.id !== m.defaultShelf && { label: 'Make default on this computer', run: () => withBusy(() => setDefaultShelf(id)) },
    { label: 'Rename…', run: () => renameShelfInline(id) },
    { label: s.scope === 'local' ? 'Share shelf…' : 'Make local copy…', run: () => changeShelfStorage(id) },
    m.shelves[i - 1]?.scope === s.scope && { label: 'Move up', run: () => withBusy(() => moveShelf(id, -1)) },
    m.shelves[i + 1]?.scope === s.scope && { label: 'Move down', run: () => withBusy(() => moveShelf(id, 1)) },
    '-',
    { label: 'New shelf…', run: () => newShelf() },
    { label: 'Delete shelf', danger: true, run: () => removeShelf(id) },
  ];
}

// Empty space in the list
export function listMenu() {
  const r = S.route;
  const sortable = r.kind === 'folder' && S.m.idx.folderById.get(r.id)?.depth >= 1 && S.m.idx.folderById.get(r.id).childCount > 1;
  return [
    r.kind === 'folder' && { label: 'New bookmark…', run: () => newBookmark(r.id) },
    r.kind === 'folder' && { label: 'New folder…', run: () => newFolder(r.id) },
    sortable && { label: 'Sort this folder…', run: () => pickSort(r.id) },
    ...(r.kind === 'folder' ? pasteItems('Paste', spotHere()) : []),
    r.kind === 'shelf' && { label: 'Rename shelf…', run: () => renameShelfInline(r.id) },
    S.rows.length && { label: 'Select all', key: 'Ctrl A', run: selectAll },
    '-',
    r.kind === 'folder' && { label: S.mode === 'tree' ? 'Show as flat list' : 'Show as folder tree', key: 'V', run: () => setFolderMode(S.mode === 'tree' ? 'flat' : 'tree') },
    S.mode === 'tree' && { label: 'Expand all', run: expandAll },
    S.mode === 'tree' && { label: 'Collapse all', run: collapseAll },
    { label: 'Customize columns…', run: () => openMenu(columnMenu(null), below(E.colhead)) },
  ];
}

export function showRowMenu(el, pos) {
  el?.classList.add('menu-open');
  openMenu(entryMenu(targets()), { ...pos, onClose: () => el?.classList.remove('menu-open') });
}
