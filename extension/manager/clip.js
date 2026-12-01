// Cut, copy and paste of bookmarks, and links that arrive from outside (a paste or a drop).

import { displayUrl, restoreNode, slim } from '../lib/bm.js';
import { confirmDialog } from '../lib/dialog.js';
import { plural, toast } from '../lib/ui.js';
import { setCursor, syncRowClasses } from './list.js';
import { expandTo, inOrder, opPlace, topLevel } from './ops.js';
import { S, withBusy } from './state.js';
import { live, undoable } from './undo.js';

const WEB = /^(https?|ftp|file):\/\/\S+$/i;

// Links in plain text: one address per line, or a Markdown link per line. `html`, when a drop
// carries it, supplies titles from its anchors.
export function parseLinks(text, html = '') {
  const titles = new Map();
  if (html) {
    for (const a of new DOMParser().parseFromString(html, 'text/html').querySelectorAll('a[href]')) {
      const title = a.textContent.trim();
      if (title) titles.set(a.getAttribute('href'), title);
    }
  }
  const out = [], seen = new Set();
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    const md = /^\[(.*)\]\((\S+)\)$/.exec(line);
    const url = md ? md[2] : line;
    if (!WEB.test(url) || seen.has(url)) continue;
    seen.add(url);
    out.push({ url, title: md ? md[1].replace(/\\([[\]])/g, '$1') : titles.get(url) || '' });
  }
  // one link, one anchor: the anchor names it even when the two addresses are spelled differently
  if (out.length === 1 && !out[0].title && titles.size === 1) [out[0].title] = titles.values();
  return out;
}

const sameText = (a, b) => a.replace(/\r\n/g, '\n').trim() === b.replace(/\r\n/g, '\n').trim();

function dropClip() {
  S.clip = null;
  syncRowClasses();
}

export function clearCut() {
  if (!S.clip?.cut) return false;
  dropClip();
  return true;
}

// Ctrl+C / Ctrl+X. The addresses also go to the system clipboard, for pasting elsewhere.
export function clipSet(ids, cut = false) {
  ids = inOrder(topLevel(ids));
  if (!ids.length) return;
  const nodes = ids.map((id) => S.m.idx.byId.get(id));
  const text = nodes.map((n) => n.url || n.title).join('\n');
  S.clip = { cut, ids: new Set(ids), text };
  syncRowClasses();
  navigator.clipboard.writeText(text).catch(() => { /* the copy still works inside Heatmark */ });
  const links = nodes.every((n) => n.url);
  if (cut) toast(`Cut ${plural(ids.length, 'item')} · Ctrl V moves ${ids.length === 1 ? 'it' : 'them'} to the folder you pick`);
  else toast(!links ? `Copied ${plural(ids.length, 'item')}` : ids.length === 1 ? 'Link copied' : `Copied ${ids.length} links`);
}

// The spot right after an item, among its siblings.
export function spotAfter(id) {
  const { parentId } = S.m.idx.byId.get(id);
  const kids = S.m.idx.byId.get(parentId).children;
  return { parentId, beforeId: kids[kids.findIndex((c) => c.id === id) + 1]?.id ?? null };
}

// The end of the folder on screen, when it is one that can hold bookmarks.
export function spotHere() {
  const f = S.route.kind === 'folder' && S.m.idx.folderById.get(S.route.id);
  return f && f.depth >= 1 ? { parentId: f.node.id, beforeId: null } : null;
}

// Where Ctrl+V lands: inside the folder under the cursor, right after the bookmark under the
// cursor in the tree, or at the end of the folder on screen.
function pasteSpot() {
  const r = S.rows[S.rowIndex.get(S.cursor)];
  if (r?.folder) return { parentId: r.id, beforeId: null };
  return r?.e && S.mode === 'tree' ? spotAfter(r.id) : spotHere();
}

async function indexOf(parentId, beforeId) {
  const kids = await chrome.bookmarks.getChildren(parentId);
  const i = beforeId == null ? -1 : kids.findIndex((k) => k.id === beforeId);
  return i < 0 ? kids.length : i;
}

// Put the cursor on the first of the items just created, when the list shows it.
const pointAt = (ids) => { if (ids.length && S.rowIndex.has(ids[0])) setCursor(ids[0]); };

const removeAll = async (ids) => {
  for (const id of ids) await chrome.bookmarks.removeTree(live(id)).catch(() => { /* already gone */ });
};

// Bookmark links that came from outside, at a spot in a folder.
export async function addLinks(links, parentId, beforeId = null) {
  if (links.length > 25 && !(await confirmDialog({ title: `Add ${links.length} bookmarks?`, ok: 'Add' }))) return;
  const made = [];
  await withBusy(async () => {
    expandTo(parentId);
    let index = await indexOf(parentId, beforeId), failed = 0;
    for (const { url, title } of links) {
      try {
        made.push((await chrome.bookmarks.create({ parentId, index, title: title || displayUrl(url), url })).id);
        index++;
      } catch (err) { failed++; console.error(err); }
    }
    if (made.length) undoable(`Added ${plural(made.length, 'bookmark')}${failed ? ` · ${failed} failed` : ''}`, () => removeAll(made));
    else toast('Chrome could not bookmark these addresses');
  });
  pointAt(made);
}

// Copies of bookmarks and folders (with their contents) at a spot in a folder.
async function copyNodes(ids, { parentId, beforeId }) {
  const nodes = ids.map((id) => slim(S.m.idx.byId.get(id)));
  const made = [];
  await withBusy(async () => {
    expandTo(parentId);
    let index = await indexOf(parentId, beforeId);
    for (const node of nodes) made.push((await restoreNode(node, parentId, index++)).id);
    undoable(`Pasted ${plural(made.length, 'copy', 'copies')}`, () => removeAll(made));
  });
  pointAt(made);
}

// Ctrl+V with the system clipboard's text, or a menu's Paste at a given spot (no text: what
// Heatmark holds).
export function opPaste(text = null, at = null) {
  if (S.clip && text != null && !sameText(text, S.clip.text)) dropClip(); // something else was copied since
  const spot = at || pasteSpot();
  const links = S.clip ? [] : parseLinks(text || '');
  if (!S.clip && !links.length) { toast('The clipboard has no links to paste'); return; }
  if (!spot) { toast('Select a folder to paste into'); return; }
  if (!S.clip) return addLinks(links, spot.parentId, spot.beforeId);
  const { cut } = S.clip;
  const ids = inOrder([...S.clip.ids].filter((id) => S.m.idx.byId.has(id)));
  if (!ids.length) { dropClip(); toast('What you copied is no longer there'); return; }
  if (!cut) return copyNodes(ids, spot);
  dropClip();
  return opPlace(ids, spot.parentId, spot.beforeId);
}
