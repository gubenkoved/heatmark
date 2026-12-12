// Operations on bookmarks and shelves (move, reorder, sort, archive, delete, pin, edit, restore,
// import/export). Those that can be reversed record an Undo entry (see undo.js).

import { applyOrder, displayUrl, ensureArchiveFolder, getOtherRootId, restoreNode, slim } from '../lib/bm.js';
import { confirmDialog, formDialog, promptDialog } from '../lib/dialog.js';
import { parseQuery } from '../lib/query.js';
import {
  createShelf, deleteShelf, importExport, markRestored, setPins, renameShelf,
  resetAll, restoreFromLogEntry, setShelfItems, togglePins, shareShelf, copyShelfLocally,
} from '../lib/store.js';
import { buildExport, looksLikeExport, summarize as summarizeExport } from '../lib/transfer.js';
import { h, lsClear, lsSet, plural, toast, openLink } from '../lib/ui.js';
import { pal } from '../manager.js';
import { resetColumnCache } from './columns.js';
import { renderDetail } from './detail.js';
import { cmpRows, entryRow, folderRow, render, renderStatus, rowEl, setCursor, syncRowClasses } from './list.js';
import { E, KINDS, S, go, inFolder, withBusy } from './state.js';
import { live, remember, undoable } from './undo.js';

// Existing, movable items whose ancestor isn't also in the list (it travels with the parent).
export function topLevel(ids) {
  const byId = S.m.idx.byId;
  ids = ids.filter((id) => byId.has(id) && !(S.m.idx.folderById.get(id)?.depth <= 1));
  const set = new Set(ids);
  return ids.filter((id) => {
    for (let p = byId.get(id)?.parentId; p; p = byId.get(p)?.parentId) if (set.has(p)) return false;
    return true;
  });
}

// The same ids in the order of the tree, top to bottom, whatever order they were picked in.
export function inOrder(ids) {
  const pos = new Map();
  let i = 0;
  for (const id of S.m.idx.byId.keys()) pos.set(id, i++);
  return [...ids].sort((a, b) => pos.get(a) - pos.get(b));
}

async function each(ids, fn) {
  let failed = 0;
  for (const id of ids) {
    try { await fn(id); } catch (err) { failed++; console.error(err); }
  }
  return failed;
}

const done = (verb, n, failed) => `${verb} ${plural(n - failed, 'item')}${failed ? ` · ${failed} failed` : ''}`;

// Where items are now, ordered by folder and position.
function snapshot(ids) {
  return ids
    .map((id) => {
      const n = S.m.idx.byId.get(id);
      return { id, node: n, parentId: n.parentId, index: n.index ?? 0 };
    })
    .sort((a, b) => (a.parentId === b.parentId ? a.index - b.index : a.parentId < b.parentId ? -1 : 1));
}

// Put items back where a snapshot found them. Per folder, the old order is rebuilt from what
// the folder holds now, with each item back at its old index.
async function moveBack(snaps) {
  const byParent = new Map();
  for (const sn of snaps) {
    if (!byParent.has(sn.parentId)) byParent.set(sn.parentId, []);
    byParent.get(sn.parentId).push(sn);
  }
  let failed = 0;
  for (const [parentId, list] of byParent) {
    try {
      const ids = list.map((sn) => live(sn.id));
      const back = new Set(ids);
      const want = (await chrome.bookmarks.getChildren(live(parentId))).map((n) => n.id).filter((id) => !back.has(id));
      list.forEach((sn, i) => want.splice(Math.min(sn.index, want.length), 0, ids[i]));
      failed += await applyOrder(live(parentId), want);
    } catch (err) {
      failed += list.length;
      console.error(err);
    }
  }
  if (failed) throw new Error(`Could not put back ${plural(failed, 'item')}`);
}

// Move items into a folder, keeping their order in the tree, right before the sibling
// `beforeId` (null: at the end). Items already in that folder are reordered.
async function placeItems(ids, parentId, beforeId, verb, { quiet = false } = {}) {
  // A folder created a moment ago (the Archive, on first use) isn't in the model yet: it is empty.
  const parent = S.m.idx.folderById.get(parentId);
  if (parent?.depth === 0) return;
  const above = new Set([...(parent?.ancestors || []), parentId]); // a folder can't go inside itself
  ids = inOrder(topLevel(ids)).filter((id) => !above.has(id));
  if (!ids.length) return;
  const moving = new Set(ids);
  const kids = (parent?.node.children || []).map((c) => c.id);
  const rest = kids.filter((id) => !moving.has(id));
  // an anchor that is moving too stands for the next sibling that stays
  let anchor = beforeId == null ? -1 : kids.indexOf(beforeId);
  while (anchor >= 0 && anchor < kids.length && moving.has(kids[anchor])) anchor++;
  const at = anchor < 0 || anchor >= kids.length ? rest.length : rest.indexOf(kids[anchor]);
  const want = [...rest.slice(0, at), ...ids, ...rest.slice(at)];
  if (want.join() === kids.join()) return;
  const snaps = snapshot(ids);
  const stayed = snaps.every((sn) => sn.parentId === parentId);
  const failed = await applyOrder(parentId, want);
  undoable(done(stayed ? 'Reordered' : verb, ids.length, failed), () => moveBack(snaps), { quiet });
}

const notIn = (ids, parentId) => ids.filter((id) => S.m.idx.byId.get(id)?.parentId !== parentId);

// Into a folder, at the end; items that are already in it stay where they are.
export const opMove = (ids, parentId) => withBusy(() => placeItems(notIn(ids, parentId), parentId, null, 'Moved'));

// Into a folder at an exact spot; this is also how items are reordered inside one folder.
export const opPlace = (ids, parentId, beforeId = null, opts) => withBusy(() => placeItems(ids, parentId, beforeId, 'Moved', opts));

export const opArchive = (ids) => withBusy(async () => {
  const archive = await ensureArchiveFolder();
  await placeItems(notIn(ids, archive), archive, null, 'Archived');
});

// The folder all these items sit in, or null when they are spread over several.
function sharedParent(ids) {
  const parents = new Set(ids.map((id) => S.m.idx.byId.get(id).parentId));
  return parents.size === 1 ? [...parents][0] : null;
}

// Reorder among siblings from the keyboard or a menu: one step up or down, or to an end.
// A selection that isn't contiguous is gathered at the place it moves to.
export async function opShift(ids, to) {
  if (S.busy) return;
  ids = topLevel(ids);
  if (!ids.length) return;
  const parentId = sharedParent(ids);
  if (parentId == null) { toast('Select items from one folder to reorder them'); return; }
  const kids = S.m.idx.byId.get(parentId).children.map((c) => c.id);
  const moving = new Set(ids);
  const first = kids.findIndex((id) => moving.has(id)), last = kids.findLastIndex((id) => moving.has(id));
  const firstStaying = kids.find((id) => !moving.has(id)) ?? null;
  const beforeId = to === 'top' || (to === 'up' && first === 0) ? firstStaying
    : to === 'up' ? kids[first - 1]
      : to === 'down' ? kids[last + 2] ?? null : null;
  await opPlace(ids, parentId, beforeId, { quiet: to === 'up' || to === 'down' });
  rowEl(S.cursor)?.scrollIntoView({ block: 'nearest' });
}

// Can these items be reordered together from a menu?
export const canShift = (ids) => {
  const top = topLevel(ids);
  return top.length > 0 && top.length === ids.length && sharedParent(top) != null;
};

export const SORTS = [
  { key: 'name', dir: 1, name: 'Name', hint: 'A to Z', by: 'name' },
  { key: 'v30', dir: -1, name: 'Most visited', hint: 'visits in 30 days', by: 'visits' },
  { key: 'last', dir: -1, name: 'Last visited', hint: 'most recent first', by: 'last visit' },
  { key: 'added', dir: -1, name: 'Newest', hint: 'by date added', by: 'date added, newest first' },
  { key: 'added', dir: 1, name: 'Oldest', hint: 'by date added', by: 'date added, oldest first' },
];

// Rewrite the order of a folder's own contents (not of its subfolders): folders first, as in
// Chrome's "Sort by name".
export function opSort(folderId, sort) {
  return withBusy(async () => {
    const m = S.m;
    const f = m.idx.folderById.get(folderId);
    if (!f || f.depth === 0) return;
    const rows = (f.node.children || []).map((c) => (c.url ? entryRow(m.idx.entryById.get(c.id)) : folderRow(m.idx.folderById.get(c.id))));
    const cmp = cmpRows(sort);
    const want = [...rows.filter((r) => r.folder).sort(cmp), ...rows.filter((r) => !r.folder).sort(cmp)].map((r) => r.id);
    const ids = rows.map((r) => r.id);
    if (want.join() === ids.join()) { toast('Already in that order'); return; }
    const snaps = snapshot(ids);
    const failed = await applyOrder(folderId, want);
    undoable(`Sorted “${f.node.title}” by ${sort.by}${failed ? ` · ${failed} failed` : ''}`, () => moveBack(snaps));
  });
}

export function pickSort(folderId) {
  const f = S.m.idx.folderById.get(folderId);
  if (!f || f.depth === 0) return;
  pal.open({
    mode: 'pick', title: `Sort “${f.node.title}” by`, placeholder: 'Name, visits, date…',
    choices: SORTS.map((sort) => ({ name: sort.name, hint: sort.hint, run: () => opSort(folderId, sort) })),
  });
}

export function opUnarchive(ids) {
  ids = topLevel(ids);
  const snaps = snapshot(ids);
  return withBusy(async () => {
    const fallback = await getOtherRootId();
    const failed = await each(ids, (id) => {
      const entry = S.m.log.find((l) => l.kind === 'archived' && l.id === id && !l.imported);
      const target = entry && S.m.idx.byId.has(entry.oldParentId) ? entry.oldParentId : fallback;
      return chrome.bookmarks.move(id, { parentId: target });
    });
    undoable(done('Moved back', ids.length, failed), () => moveBack(snaps));
  });
}

export async function opDelete(ids, { confirmed = false } = {}) {
  const m = S.m;
  ids = topLevel(ids);
  if (!ids.length) return;
  const snaps = snapshot(ids);
  const links = snaps.reduce((s, sn) => s + (sn.node.url ? 1 : (m.idx.folderById.get(sn.id)?.agg.count || 0)), 0);
  if (!confirmed && links > 25 && !(await confirmDialog({
    title: `Delete ${plural(links, 'bookmark')}?`,
    message: `${snaps.some((sn) => !sn.node.url) ? 'This includes the contents of the selected folders. ' : ''}They are also removed from Chrome sync. You can undo right after, and every deletion stays restorable from the log.`,
    ok: 'Delete', danger: true,
  }))) return;
  const trees = snaps.map((sn) => ({ ...sn, node: slim(sn.node) }));
  const pinsBefore = m.shelves.flatMap((s) => s.items.map((id) => ({ shelf: s.id, id })));
  return withBusy(async () => {
    const gone = new Set();
    const failed = await each(ids, async (id) => {
      await (m.idx.byId.get(id).url ? chrome.bookmarks.remove(id) : chrome.bookmarks.removeTree(id));
      gone.add(id);
    });
    undoable(done('Deleted', ids.length, failed), async () => {
      const idMap = new Map();
      for (const { id, node, parentId, index } of trees) {
        if (!gone.has(id)) continue;
        const [parent] = await chrome.bookmarks.get(live(parentId)).catch(() => []);
        const localOnly = node.syncing === false;
        const sameParent = parent && !parent.url && (!localOnly || parent.syncing === false);
        await restoreNode(node, sameParent ? parent.id : await getOtherRootId(localOnly), sameParent ? index : undefined, idMap);
      }
      remember(idMap);
      for (const p of pinsBefore) if (idMap.has(p.id)) await setPins([idMap.get(p.id)], p.shelf, true);
      await markRestored(idMap);
    });
  });
}

// Among these bookmarks, the copies that are surplus: each address keeps one, a pinned copy
// first, then one outside the Archive, then the oldest.
export function extraCopies(entries) {
  const m = S.m;
  const groups = new Map();
  for (const e of entries) {
    if (!groups.has(e.norm)) groups.set(e.norm, []);
    groups.get(e.norm).push(e);
  }
  const rank = (e) => (m.isPinned(e.node.id) ? 0 : 2) + (e.inArchive ? 1 : 0);
  const extra = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => rank(a) - rank(b) || a.added - b.added);
    extra.push(...group.slice(1));
  }
  return extra;
}

export async function opDedupe(ids) {
  const entries = ids.map((id) => S.m.idx.entryById.get(id)).filter(Boolean);
  const extra = extraCopies(entries);
  if (!extra.length) { toast('No address is bookmarked twice among these'); return; }
  const addresses = new Set(extra.map((e) => e.norm)).size;
  const ok = await confirmDialog({
    title: `Remove ${plural(extra.length, 'extra copy', 'extra copies')}?`,
    message: `${plural(addresses, 'address is', 'addresses are')} bookmarked more than once here. Each keeps one bookmark: a pinned one if there is one, otherwise the oldest. You can undo right after, and the log keeps every removed copy.`,
    ok: 'Remove copies', danger: true,
  });
  if (ok) await opDelete(extra.map((e) => e.node.id), { confirmed: true });
}

export function opPin(ids, shelfId, onlyPin = false) {
  const links = ids.filter((id) => S.m.idx.entryById.has(id));
  if (!links.length) return;
  return withBusy(async () => {
    const r = await togglePins(links, shelfId, onlyPin);
    if (!r.changed.length) { toast(`Already pinned to ${r.shelf}`); return; }
    const pinned = r.kind === 'pinned';
    undoable(`${pinned ? 'Pinned' : 'Unpinned'} ${plural(r.changed.length, 'bookmark')} ${pinned ? 'to' : 'from'} ${r.shelf}`,
      () => setPins(r.changed.map(live), r.shelfId, !pinned));
  });
}

// A new order for a shelf's pins.
export function opShelfOrder(shelfId, items) {
  const before = S.m.shelves.find((s) => s.id === shelfId)?.items;
  if (!before || S.busy) return;
  return withBusy(async () => {
    await setShelfItems(shelfId, items);
    undoable('Reordered the shelf', () => setShelfItems(shelfId, before), { quiet: true });
  });
}

export function restoreFromLog(key) {
  return withBusy(async () => {
    const r = await restoreFromLogEntry(key);
    if (r.already) toast(`“${r.title}” was already restored`);
    else toast(r.parentOk ? `Restored “${r.title}”` : `Restored “${r.title}” into Other bookmarks (its folder is gone)`);
  });
}

export async function openEntries(ids, how = 'tab') {
  const es = ids.map((id) => S.m.idx.entryById.get(id)).filter(Boolean);
  if (es.length > 15 && !(await confirmDialog({ title: `Open ${es.length} tabs?`, ok: 'Open all' }))) return;
  es.forEach((e, i) => openLink(e.node.url, es.length > 1 ? (i === 0 && how === 'tab' ? 'tab' : 'background') : how));
}

export function newShelf(pinIds = []) {
  pal.open({
    mode: 'shelf', title: pinIds.length ? 'Pin to' : 'New shelf', placeholder: 'Name the new shelf…',
    onPick: (s) => withBusy(async () => {
      const id = s.create ? await createShelf(s.create) : s.id;
      if (pinIds.length) await togglePins(pinIds, id);
      else go(`shelf:${id}`);
    }),
  });
}

export function pickShelf(ids) {
  const links = ids.filter((id) => S.m.idx.entryById.has(id));
  if (!links.length) return;
  pal.open({
    mode: 'shelf', title: `Pin ${plural(links.length, 'bookmark')} to`,
    onPick: async (s) => {
      let id = s.id;
      if (s.create) {
        try { id = await createShelf(s.create); } catch (err) { toast(String(err.message || err)); return; }
      }
      await opPin(links, id, true);
    },
  });
}

// A folder new items can go into: the one asked for, or Other bookmarks from the top level and
// from views.
async function homeFolder(parentId) {
  const f = parentId && S.m.idx.folderById.get(parentId);
  return f && f.depth >= 1 ? parentId : getOtherRootId();
}

export const expandTo = (folderId) => {
  for (const id of [...(S.m.idx.folderById.get(folderId)?.ancestors || []), folderId]) S.expanded.add(id);
  lsSet('expanded', [...S.expanded]);
};

// Take back a folder Heatmark created, unless something has been put into it since.
async function removeCreatedFolder(id) {
  try { await chrome.bookmarks.remove(live(id)); } catch { throw new Error('The new folder has items in it now, so it stays'); }
}

// Move items into a folder made for them. It takes the place of the first item when they
// all come from the folder it is created in.
function opMoveToNew(ids, parentId, title) {
  return withBusy(async () => {
    const moved = inOrder(topLevel(ids));
    if (!moved.length) return;
    const snaps = snapshot(moved);
    const inPlace = snaps.every((sn) => sn.parentId === parentId);
    const folder = await chrome.bookmarks.create({ parentId, title, ...(inPlace ? { index: snaps[0].index } : {}) });
    expandTo(parentId);
    const failed = await applyOrder(folder.id, moved);
    undoable(`${done('Moved', moved.length, failed)} to the new folder “${title}”`, async () => {
      await moveBack(snaps);
      await removeCreatedFolder(folder.id);
    });
  });
}

export async function pickFolder(ids) {
  const m = S.m;
  ids = ids.filter((id) => m.idx.byId.has(id));
  if (!ids.length) return;
  // A new folder goes next to the items when they share a folder, else into the folder on screen.
  const near = m.idx.folderById.get(sharedParent(ids) ?? (S.route.kind === 'folder' ? S.route.id : null));
  const home = m.idx.folderById.get(await homeFolder(near?.node.id));
  pal.open({
    mode: 'folder', title: `Move ${plural(ids.length, 'item')} to`, newFolderIn: { id: home.node.id, path: home.pathStr },
    onPick: (f) => (f.create ? opMoveToNew(ids, f.parentId, f.create) : opMove(ids, f.node.id)),
  });
}

// Select a bookmark in the list; with inTree, always show it in its place in the folder tree.
export function reveal(target, { inTree = false } = {}) {
  const m = S.m;
  const node = target.node || m.idx.byId.get(target);
  if (!node) return;
  if (!node.url) return go(`folder:${node.id}`);
  for (const id of m.idx.entryById.get(node.id).ancestors) S.expanded.add(id);
  lsSet('expanded', [...S.expanded]);
  const rootK = `folder:${m.idx.root.id}`;
  const visible = S.route.kind !== 'activity' && S.rowIndex.has(node.id) && (!inTree || S.mode === 'tree');
  if (!visible || inTree) {
    if (inTree && S.folderMode !== 'tree') { S.folderMode = 'tree'; lsSet('folderMode', 'tree'); }
    if (location.hash.slice(1) !== rootK) { location.hash = rootK; S.route = { kind: 'folder', id: m.idx.root.id }; }
    S.q = ''; S.pq = parseQuery(''); E.filter.value = '';
    render();
  }
  setCursor(node.id);
  E.list.focus();
}

export async function exportJSON() {
  const data = await buildExport(S.m);
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = h('a', { href: url, download: `heatmark-${new Date().toISOString().slice(0, 10)}.json` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export async function copyText(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    toast(message);
  } catch {
    toast('Could not copy to the clipboard');
  }
}

export const markdownLink = (e) => `[${(e.node.title || e.durl).replace(/([[\]])/g, '\\$1')}](${e.node.url})`;

export async function openInWindow(urls, { incognito = false } = {}) {
  urls = urls.filter((u) => !/^javascript:/i.test(u));
  if (!urls.length) return;
  const where = incognito ? 'an incognito window' : 'a new window';
  if (urls.length > 15 && !(await confirmDialog({ title: `Open ${urls.length} tabs in ${where}?`, ok: 'Open all' }))) return;
  try { await chrome.windows.create({ url: urls, incognito }); } catch (err) { toast(`Chrome can't open these URLs: ${err.message || err}`); }
}

export function linksUnder(folderId) {
  const f = S.m.idx.folderById.get(folderId);
  return S.m.idx.urls.filter((e) => inFolder(e, f) && (f.inArchive || !e.inArchive));
}

export function expandAll() {
  for (const f of S.m.idx.folders) S.expanded.add(f.node.id);
  lsSet('expanded', [...S.expanded]);
  render();
}

export function collapseAll() {
  S.expanded.clear();
  lsSet('expanded', []);
  render();
}

export function selectAll() {
  S.selected = new Set(S.rows.map((x) => x.id));
  syncRowClasses();
  renderDetail();
  renderStatus();
}

// Change a bookmark's title or address, or a folder's title.
export function opEdit(id, changes) {
  const n = S.m.idx.byId.get(id);
  if (!n) return;
  const next = {}, old = {};
  for (const [field, value] of Object.entries(changes)) {
    if (value !== n[field]) { next[field] = value; old[field] = n[field]; }
  }
  if (!Object.keys(next).length) return;
  return withBusy(async () => {
    await chrome.bookmarks.update(id, next);
    undoable('url' in next ? 'Address changed' : `Renamed to “${next.title}”`, () => chrome.bookmarks.update(live(id), old));
  });
}

export async function renameItem(id) {
  const n = S.m.idx.byId.get(id);
  if (!n) return;
  const title = await promptDialog({ title: n.url ? 'Rename bookmark' : 'Rename folder', value: n.title, ok: 'Rename' });
  if (title != null) opEdit(id, { title });
}

// A full address, or what the user most likely meant by a bare one (example.com/page).
export const asUrl = (v) => (/^[a-z][\w+.-]*:/i.test(v) ? v : /^[^\s/]+\.[^\s]+$/.test(v) ? `https://${v}` : null);

export async function editUrl(id) {
  const n = S.m.idx.byId.get(id);
  if (!n?.url) return;
  const url = await promptDialog({
    title: 'Edit URL', value: n.url, ok: 'Save',
    validate: (v) => (/^[a-z][\w+.-]*:/i.test(v) ? null : 'Enter a full URL, including https://'),
  });
  if (url != null) opEdit(id, { url });
}

// Create one item, show it, and put the cursor on it.
async function createIn(parentId, args, label) {
  let created = null;
  await withBusy(async () => {
    created = await chrome.bookmarks.create({ parentId, ...args });
    expandTo(parentId);
    undoable(label, () => (created.url ? chrome.bookmarks.remove(live(created.id)) : removeCreatedFolder(created.id)));
  });
  if (created && S.rowIndex.has(created.id)) setCursor(created.id);
}

export async function newFolder(parentId) {
  parentId = await homeFolder(parentId);
  const where = S.m.idx.folderById.get(parentId)?.pathStr || 'Other bookmarks';
  const title = await promptDialog({ title: 'New folder', message: `Inside ${where}`, placeholder: 'Folder name', ok: 'Create' });
  if (title != null) await createIn(parentId, { title }, `Created the folder “${title}”`);
}

export async function newBookmark(parentId) {
  parentId = await homeFolder(parentId);
  const where = S.m.idx.folderById.get(parentId)?.pathStr || 'Other bookmarks';
  const v = await formDialog({
    title: 'New bookmark', message: `Inside ${where}`, ok: 'Add',
    fields: [
      { key: 'url', label: 'Address', placeholder: 'https://…' },
      { key: 'title', label: 'Name', placeholder: 'Optional: the address is used without one', optional: true },
    ],
    validate: (values) => (asUrl(values.url) ? null : 'Enter a web address, like example.com/page'),
  });
  if (!v) return;
  const url = asUrl(v.url), title = v.title || displayUrl(url);
  await createIn(parentId, { title, url }, `Added “${title}”`);
}

// Merge an export (from this or another install) into this one. The worker does the work.
export function importJSON() {
  const input = h('input', { type: 'file', accept: 'application/json,.json' });
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    if (!file) return;
    let data;
    try { data = JSON.parse(await file.text()); } catch { toast('That file is not valid JSON'); return; }
    if (!looksLikeExport(data)) { toast('That file is not a Heatmark export'); return; }
    const s = summarizeExport(data);
    const ok = await confirmDialog({
      title: 'Import Heatmark data?',
      message: `${plural(s.shelves, 'shelf', 'shelves')}, ${plural(s.log, 'log entry', 'log entries')} and visit counts for ${plural(s.pages, 'page')}.\n\nThis adds pins to Local shelves by name and URL. Heatmark skips log entries you already have.`,
      ok: 'Import',
    });
    if (!ok) return;
    await withBusy(async () => {
      const v = await importExport(data);
      toast(`Imported ${plural(v.log, 'log entry', 'log entries')}, ${plural(v.pins, 'pin')}${v.shelves ? ` (${plural(v.shelves, 'new shelf', 'new shelves')})` : ''}, visits for ${plural(v.pages, 'page')}`
        + (v.unmatched ? ` · ${v.unmatched} pinned bookmarks not found here` : ''), { ms: 9000 });
    });
  });
  input.click();
}

export async function renameShelfInline(id) {
  const s = S.m.shelves.find((x) => x.id === id);
  if (!s) return;
  const name = await promptDialog({ title: 'Rename shelf', value: s.name, ok: 'Rename' });
  if (name && name !== s.name) withBusy(() => renameShelf(id, name));
}

export async function changeShelfStorage(id) {
  const shelf = S.m.shelves.find((s) => s.id === id);
  if (!shelf) return;
  const share = shelf.scope === 'local';
  const ok = await confirmDialog({
    title: share ? `Share “${shelf.name}”?` : `Make a local copy of “${shelf.name}”?`,
    message: share
      ? 'Chrome Sync will share this shelf and its pin references with your other computers. A pin appears when its Chrome bookmark is available there.'
      : 'Copy the pins available on this computer. The shared shelf stays available to other computers.',
    ok: share ? 'Share shelf' : 'Make local copy',
  });
  if (!ok) return;
  await withBusy(async () => go(`shelf:${await (share ? shareShelf(id) : copyShelfLocally(id))}`));
}

export async function removeShelf(id) {
  const s = S.m.shelves.find((x) => x.id === id);
  if (!s) return;
  if ((s.items.length || s.scope === 'shared') && !(await confirmDialog({
    title: `Delete shelf “${s.name}”?`,
    message: s.scope === 'shared'
      ? 'Chrome Sync will remove this shelf from your other computers. Its Chrome bookmarks stay in place.'
      : 'The bookmarks on this shelf stay in their Chrome folders.',
    ok: 'Delete shelf', danger: true,
  }))) return;
  withBusy(async () => {
    await deleteShelf(id);
    if (S.route.kind === 'shelf' && S.route.id === id) go(`folder:${S.m.idx.root.id}`);
  });
}

// Clear the data on this Chrome profile.
export async function deleteAllStoredData() {
  const ok = await confirmDialog({
    title: 'Delete local Heatmark data?',
    message: 'This clears the change log, visit record, local shelves, view settings, and shared edits waiting to be saved from this profile. Your Chrome bookmarks and shelves already saved to Chrome Sync stay available.',
    ok: 'Delete local data', danger: true,
  });
  if (!ok) return;
  await withBusy(async () => {
    await resetAll();
    lsClear();
    S.folderMode = 'tree';
    resetColumnCache();
    S.expanded = new Set(S.m.idx.root.children.map((c) => c.id));
    S.sideOpen.clear();
    S.sideClosed.clear();
    S.actv.kinds = new Set(Object.keys(KINDS));
    toast('Stored data deleted');
  });
}
