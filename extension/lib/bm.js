// Bookmark-tree helpers shared by the popup, the manager page and the background worker.

export const ARCHIVE_TITLE = 'Archive';

export async function getRoot() {
  const [root] = await chrome.bookmarks.getTree();
  return root;
}

// Chrome 134+ tags permanent folders with folderType; older versions use fixed ids.
function isOtherRoot(n) {
  return n.folderType ? n.folderType === 'other' : n.id === '2';
}

// "Other bookmarks" — preferring the synced (account) copy when Chrome has both. With
// `localOnly`, a device-only folder when this profile has one: a profile with Chrome Sync
// on keeps a single, synced set of folders.
export async function getOtherRootId(localOnly = false) {
  return otherRoot(await getRoot(), localOnly).id;
}

function otherRoot(root, localOnly = false) {
  const others = root.children.filter(isOtherRoot);
  const local = localOnly && (others.find((node) => node.syncing === false)
    || root.children.find((node) => node.folderType === 'bookmarks-bar' && node.syncing === false));
  return local || others.find((n) => n.syncing) || others[0] || root.children[root.children.length - 1];
}

// Archive = a plain folder inside "Other bookmarks". Non-destructive, still synced.
// The folder this computer recorded, or else an "Archive" folder already in Other bookmarks,
// which is then recorded: another computer may have made it and synced it here. null if none.
export async function findArchiveFolder(root = null) {
  const { archiveFolderId } = await chrome.storage.local.get('archiveFolderId');
  if (archiveFolderId) {
    try {
      const [n] = await chrome.bookmarks.get(archiveFolderId);
      if (n && !n.url) return n.id;
    } catch { /* deleted: look it up again */ }
  }
  root ??= await getRoot();
  const found = (otherRoot(root).children || []).find((c) => !c.url && c.title === ARCHIVE_TITLE);
  if (!found) return null;
  await chrome.storage.local.set({ archiveFolderId: found.id });
  return found.id;
}

export async function ensureArchiveFolder() {
  const id = await findArchiveFolder();
  if (id) return id;
  const folder = await chrome.bookmarks.create({ parentId: await getOtherRootId(), title: ARCHIVE_TITLE });
  await chrome.storage.local.set({ archiveFolderId: folder.id });
  return folder.id;
}

// Flatten the tree. URL entries and folders know their path and ancestor ids.
export function indexTree(root, archiveId) {
  const byId = new Map();
  const urls = [];
  const entryById = new Map();
  const folders = [];
  const folderById = new Map();

  function walk(node, path, ancestors, depth, inArchive) {
    byId.set(node.id, node);
    if (node.url) {
      const e = { node, path, pathStr: path.join(' / '), ancestors, inArchive };
      urls.push(e);
      entryById.set(node.id, e);
      return;
    }
    const here = depth === 0 ? [] : [...path, node.title];
    const anc = [...ancestors, node.id];
    const isArchive = node.id === archiveId;
    const f = {
      node, path: here, pathStr: here.join(' / '), parentPathStr: path.join(' / '),
      ancestors, depth, isRoot: depth <= 1, isArchive, inArchive: inArchive || isArchive,
      childCount: (node.children || []).length,
    };
    folders.push(f);
    folderById.set(node.id, f);
    for (const c of node.children || []) walk(c, here, anc, depth + 1, inArchive || isArchive);
  }

  walk(root, [], [], 0, false);
  return { root, byId, urls, entryById, folders, folderById };
}

export async function pathOf(id) {
  const parts = [];
  for (let guard = 0; id && guard < 64; guard++) {
    let n;
    try { [n] = await chrome.bookmarks.get(id); } catch { break; }
    if (!n || !n.parentId) break; // invisible root
    parts.unshift(n.title);
    id = n.parentId;
  }
  return parts;
}

// Identity used for matching visits and finding duplicates: scheme, "www." and trailing
// slashes are ignored; the host is case-insensitive, while path, query and fragment keep their
// case (YouTube ids, Docs ids and short links are case-sensitive).
export function normUrl(u) {
  try {
    const x = new URL(u);
    if (!/^https?:$/.test(x.protocol)) return String(u);
    return x.host.replace(/^www\./, '') + x.pathname.replace(/\/+$/, '') + x.search + x.hash;
  } catch {
    return String(u);
  }
}

export function host(u) {
  try { return new URL(u).host.replace(/^www\./, ''); } catch { return ''; }
}

// The last two folders of a path: enough to place an item, short enough to read in a column.
export function shortPath(parts) {
  return parts.slice(-2).join(' / ');
}

// URL without scheme / www — what people actually read and type.
export function displayUrl(u) {
  return String(u).replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');
}

// Keep only what's needed to recreate a removed subtree.
export function slim(n) {
  const out = { id: n.id, title: n.title, dateAdded: n.dateAdded, syncing: n.syncing };
  if (n.url) out.url = n.url;
  if (n.children) out.children = n.children.map(slim);
  return out;
}

export function countUrls(n) {
  if (n.url) return 1;
  return (n.children || []).reduce((s, c) => s + countUrls(c), 0);
}

// Positions in `a` of a longest increasing run; entries below zero never count.
function longestRun(a) {
  const tails = [], prev = new Array(a.length).fill(-1);
  for (let i = 0; i < a.length; i++) {
    if (a[i] < 0) continue;
    let lo = 0, hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (a[tails[mid]] < a[i]) lo = mid + 1; else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }
  const keep = new Set();
  for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = prev[i]) keep.add(i);
  return keep;
}

// Give these children of a folder the relative order `want`, with as few moves as possible;
// ids in `want` that live in another folder are moved in. Returns how many moves failed.
//
// chrome.bookmarks.move reads `index` as "insert before the item now at that index", for a
// move inside one folder too (moving A to index 3 in ABCD gives BCAD). Every move here targets
// the current index of the item that should follow, so that rule never needs a correction.
export async function applyOrder(parentId, want) {
  const cur = (await chrome.bookmarks.getChildren(parentId)).map((n) => n.id);
  const at = new Map(cur.map((id, i) => [id, i]));
  const keep = longestRun(want.map((id) => at.get(id) ?? -1));
  let failed = 0;
  // Last first: when an item moves, the one that should follow it is already in place.
  for (let i = want.length - 1; i >= 0; i--) {
    if (keep.has(i)) continue;
    const id = want[i];
    const before = () => {
      for (let j = i + 1; j < want.length; j++) {
        const k = cur.indexOf(want[j]);
        if (k >= 0) return k;
      }
      return cur.length;
    };
    try {
      await chrome.bookmarks.move(id, { parentId, index: before() });
      const from = cur.indexOf(id);
      if (from >= 0) cur.splice(from, 1);
      cur.splice(before(), 0, id);
    } catch (err) {
      failed++;
      console.error(err);
    }
  }
  return failed;
}

// Recreate a removed subtree. idMap collects old id → new id (to re-pin).
export async function restoreNode(node, parentId, index, idMap = new Map()) {
  const args = { parentId, title: node.title };
  if (node.url) args.url = node.url;
  if (index != null) {
    const siblings = await chrome.bookmarks.getChildren(parentId);
    args.index = Math.min(index, siblings.length);
  }
  const created = await chrome.bookmarks.create(args);
  idMap.set(node.id, created.id);
  for (const c of node.children || []) await restoreNode(c, created.id, undefined, idMap);
  return created;
}
