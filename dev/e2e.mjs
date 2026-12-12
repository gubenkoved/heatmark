// End-to-end test: loads the unpacked extension into a throwaway Chromium profile and drives the
// real chrome.* APIs over the DevTools protocol. Never touches your real profile.
//
//   node dev/e2e.mjs <path-to-chromium> [extension-dir]      (or set CHROME=<path-to-chromium>)
//
// Branded Google Chrome ignores --load-extension; use Chromium or Chrome for Testing (e.g. the
// build Playwright installs under ~/.cache/ms-playwright/chromium-*/chrome-linux64/chrome).

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, openPage, evaluate, sleep } from './cdp.mjs';

const CHROME = process.argv[2] || process.env.CHROME;
if (!CHROME) {
  console.error('usage: node dev/e2e.mjs <path-to-chromium> [extension-dir]');
  process.exit(2);
}
const EXT = resolve(process.argv[3] || fileURLToPath(new URL('../extension', import.meta.url)));
// An unpacked extension's id is derived from its path: sha256, first 32 hex digits mapped 0-f → a-p.
const EXT_ID = [...createHash('sha256').update(EXT).digest('hex').slice(0, 32)]
  .map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');

const results = [];
const check = (name, ok, detail = '') => results.push({ name, ok: !!ok, detail });

// A local site to visit, so history-based activity is tested end to end.
const site = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<title>Page ${req.url}</title>ok`);
});

let cdp = null;
try {
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${site.address().port}`;
  const host = base.replace('http://', '');
  cdp = await launch(CHROME, [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`]);

  let worker = null;
  for (let i = 0; i < 50 && !worker; i++) {
    worker = (await cdp.targets()).find((t) => t.type === 'service_worker' && t.url === `chrome-extension://${EXT_ID}/background.js`);
    if (!worker) await sleep(200);
  }
  if (!worker) throw new Error(`the extension's service worker never started\n${cdp.stderr.slice(-2000)}`);

  const mgr = await openPage(cdp, `chrome-extension://${EXT_ID}/manager.html`);
  await sleep(1500);

  const ids = await evaluate(cdp, mgr, `
    const [root] = await chrome.bookmarks.getTree();
    const other = root.children.find((c) => c.folderType === 'other' || c.id === '2');
    const f = await chrome.bookmarks.create({ parentId: other.id, title: 'E2E folder' });
    await chrome.bookmarks.create({ parentId: f.id, title: 'Example A', url: '${base}/a' });
    await chrome.bookmarks.create({ parentId: f.id, title: 'Example B', url: '${base}/b' });
    await chrome.bookmarks.create({ parentId: f.id, title: 'Example C', url: 'https://example.com/c' });
    const order = await chrome.bookmarks.create({ parentId: other.id, title: 'Order' });
    for (const n of [1, 2, 3, 4, 5]) await chrome.bookmarks.create({ parentId: order.id, title: 'O' + n, url: 'https://example.com/o' + n });
    return { folder: f.id, order: order.id };
  `);

  // visit A twice and B once in a real tab
  const tab = await openPage(cdp, `${base}/a`);
  await sleep(700);
  await cdp.send('Page.navigate', { url: `${base}/b` }, tab);
  await sleep(700);
  await cdp.send('Page.navigate', { url: `${base}/a` }, tab);
  await sleep(3500); // live visits are recounted in a batch ~1.5 s after the last one

  const HELPERS = `
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const list = document.getElementById('list');
    const key = (k, o = {}, el = list) => el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, ...o }));
    const rowOf = (t) => [...document.querySelectorAll('.row')].find((r) => r.querySelector('.t')?.textContent === t);
    const visits = (suffix, act) => {
      const a = Object.entries(act || {}).find(([k]) => k.endsWith(suffix))?.[1];
      return a && Object.values(a.d).reduce((s, n) => s + n, 0);
    };
  `;

  const r = await evaluate(cdp, mgr, `${HELPERS}
    const before = (await chrome.storage.local.get('act')).act;
    const sync = (await chrome.runtime.sendMessage({ type: 'sync' }))?.value;
    const after = (await chrome.storage.local.get('act')).act;

    // deleting a page from Chrome history removes its stored visits
    await chrome.history.deleteUrl({ url: '${base}/b' });
    await sleep(1500);
    const afterDelete = (await chrome.storage.local.get('act')).act;

    key('k', { ctrlKey: true });
    const input = document.querySelector('.pal-in');
    input.value = 'exa a';
    input.dispatchEvent(new Event('input'));
    await sleep(50);
    const paletteTop = document.querySelector('.pi.sel .pi-t')?.textContent;
    key('Enter', { altKey: true }, input);
    await sleep(300);
    const revealed = document.querySelector('.row.cur .t')?.textContent;
    key('p');
    await sleep(900);
    const { shelves } = await chrome.storage.local.get('shelves');

    rowOf('Example B').click();
    key('a');
    await sleep(900);
    const archived = document.querySelector('a[href="#view:archive"] .sb-n').textContent;

    // right-click opens the app's context menu for the row
    const rowA = rowOf('Example A');
    const rect = rowA.getBoundingClientRect();
    const nativeMenu = rowA.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 30, clientY: rect.top + 5 }));
    const menuItems = [...document.querySelectorAll('.menu .menu-l')].map((x) => x.textContent);
    document.querySelector('.menu')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

    // delete C, then Undo: restored, and its log entry marked restored
    rowOf('Example C').click();
    key('Delete');
    await sleep(900);
    document.querySelector('.toast-act').click();
    await sleep(1500);
    const undone = !!rowOf('Example C');
    const logC = Object.values(await chrome.storage.local.get(null)).find((e) => e?.kind === 'removed' && e.title === 'Example C');

    return {
      liveA: visits('/a', before), liveB: visits('/b', before), syncedA: visits('/a', after), sync,
      deletedB: visits('/b', afterDelete), keptA: visits('/a', afterDelete),
      paletteTop, revealed, pinned: shelves?.[0]?.items.length, archived, menuItems, nativeMenu,
      undone, undoMarked: !!logC?.restoredAt,
    };
  `);

  check('first run sets up tracking', await evaluate(cdp, mgr, `return !!(await chrome.storage.local.get('trackingSince')).trackingSince;`));
  check('live visits recorded from history', r.liveA === 2 && r.liveB === 1, `A=${r.liveA} B=${r.liveB}`);
  check('history re-sync is idempotent', r.syncedA === 2 && r.sync?.matched === 2, `A=${r.syncedA} matched=${r.sync?.matched}`);
  check('history deletion in Chrome is honored', r.deletedB === undefined && r.keptA === 2, `B=${r.deletedB} A=${r.keptA}`);
  check('palette fuzzy search ranks the match first', r.paletteTop === 'Example A', r.paletteTop);
  check('Alt+Enter reveals the item in the tree', r.revealed === 'Example A', r.revealed);
  check('P pins to the default shelf', r.pinned === 1, `items=${r.pinned}`);
  check('A archives', r.archived === '1', `archive count=${r.archived}`);
  check('right-click shows the app context menu', !r.nativeMenu && ['Open in new tab', 'Copy link', 'Move to…', 'Delete'].every((x) => r.menuItems.includes(x)), r.menuItems.join(', '));
  check('undo restores a deleted bookmark and marks the log entry', r.undone && r.undoMarked, `undone=${r.undone} marked=${r.undoMarked}`);

  // another computer archived: the Archive folder arrives by sync, but this one never recorded it
  const ar = await evaluate(cdp, mgr, `${HELPERS}
    const { archiveFolderId } = await chrome.storage.local.get('archiveFolderId');
    const [root] = await chrome.bookmarks.getTree();
    const other = root.children.find((c) => c.folderType === 'other' || c.id === '2');
    const b = await chrome.bookmarks.create({ parentId: other.id, title: 'Archived elsewhere', url: 'https://example.com/elsewhere' });
    await chrome.storage.local.remove('archiveFolderId');
    await sleep(900);
    await chrome.bookmarks.move(b.id, { parentId: archiveFolderId });
    await sleep(1200);
    const log = Object.values(await chrome.storage.local.get(null)).filter((e) => e?.id === b.id && e.kind !== 'created');
    await chrome.storage.local.remove('archiveFolderId'); // the manager finds it on its own too
    return {
      kinds: log.map((e) => e.kind).join(','),
      archived: (await (await import('./lib/model.js')).loadModel()).idx.urls.filter((e) => e.inArchive).map((e) => e.node.title).sort().join(','),
      recorded: (await chrome.storage.local.get('archiveFolderId')).archiveFolderId === archiveFolderId,
    };
  `);
  check('an Archive folder synced from another computer is recognized', ar.kinds === 'archived' && ar.archived === 'Archived elsewhere,Example B' && ar.recorded, JSON.stringify(ar));

  // multi-item undo keeps the order; undoing a mixed pin only reverses what changed
  await evaluate(cdp, mgr, `location.hash = '#folder:${ids.order}'; return 1;`);
  await sleep(500);
  const o = await evaluate(cdp, mgr, `${HELPERS}
    const titles = async () => (await chrome.bookmarks.getChildren('${ids.order}')).map((n) => n.title).join(',');
    rowOf('O2').click();
    rowOf('O3').dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
    key('Delete'); await sleep(800);
    const afterDelete = await titles();
    const cur = () => document.querySelector('.row.cur .t')?.textContent;
    const curAfterDelete = cur();                                  // stays in place: the row below
    document.querySelector('.toast-act').click(); await sleep(1200);
    const afterUndo = await titles();
    rowOf('O5').click(); key('Delete'); await sleep(800);
    const curAfterLast = cur();                                    // last row gone: the row above
    document.querySelector('.toast-act').click(); await sleep(1200);

    rowOf('O1').click(); key('p'); await sleep(700);              // O1 pinned
    rowOf('O4').dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    key('p'); await sleep(700);                                    // O1 + O4 selected: only O4 changes
    document.querySelector('.toast-act').click(); await sleep(900); // undo that
    const { shelves } = await chrome.storage.local.get('shelves');
    const byTitle = Object.fromEntries((await chrome.bookmarks.getChildren('${ids.order}')).map((n) => [n.title, n.id]));
    const pinnedNow = shelves[0].items;
    return { afterDelete, afterUndo, curAfterDelete, curAfterLast, o1Pinned: pinnedNow.includes(byTitle.O1), o4Pinned: pinnedNow.includes(byTitle.O4) };
  `);
  check('undo after deleting several items restores their order', o.afterDelete === 'O1,O4,O5' && o.afterUndo === 'O1,O2,O3,O4,O5', `${o.afterDelete} → ${o.afterUndo}`);
  check('the cursor stays in place when its row is deleted', o.curAfterDelete === 'O4' && o.curAfterLast === 'O4', `${o.curAfterDelete}, last: ${o.curAfterLast}`);
  check('undoing a mixed pin keeps items that were already pinned', o.o1Pinned && !o.o4Pinned, `O1=${o.o1Pinned} O4=${o.o4Pinned}`);

  // import a file "from another computer": different ids, matched by URL; twice = no duplicates
  const imp = await evaluate(cdp, mgr, `${HELPERS}
    const today = new Date(); const day = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
    const [bmA] = await chrome.bookmarks.search({ url: '${base}/a' });
    const exportFile = {
      format: 'heatmark-export', version: 1, trackingSince: '2020-01-01T00:00:00.000Z',
      bookmarks: { id: '0', children: [{ id: '9001', title: 'A elsewhere', url: '${base}/a' }] },
      shelves: [{ id: 'x', name: 'Imported shelf', items: ['9001', '9999'] }],
      log: [{ t: 1600000000000, kind: 'created', id: '9001', title: 'Imported entry', url: '${base}/a', path: ['Old', 'Folder'] },
            { t: 'bad', kind: 'created' }, { t: 1, kind: '<script>' }],
      activity: {
        '${host}/a': { u: '${base}/a', d: { [day]: 7, 'not-a-day': 5 }, last: Date.now() },
        'example.org/not-bookmarked': { u: 'https://example.org/not-bookmarked', d: { [day]: 3 } },
      },
    };
    const imp1 = (await chrome.runtime.sendMessage({ type: 'import', data: exportFile }))?.value;
    const imp2 = (await chrome.runtime.sendMessage({ type: 'import', data: exportFile }))?.value;
    await chrome.runtime.sendMessage({ type: 'sync' }); // imported days must survive a history sync
    const all = await chrome.storage.local.get(null);
    const aRec = Object.entries(all.act).find(([k]) => k.endsWith('/a'))?.[1];
    const importedEntry = Object.values(all).find((e) => e?.title === 'Imported entry');
    return {
      imp1, imp2, bmA: bmA.id, shelf: all.shelves.find((x) => x.name === 'Imported shelf')?.items,
      importedDay: aRec?.x?.[day], notBookmarked: Object.keys(all.act).some((k) => k.includes('not-bookmarked')),
      trackingKept: all.trackingSince === Date.parse('2020-01-01T00:00:00.000Z'),
      entryId: importedEntry?.id, entryImported: importedEntry?.imported,
    };
  `);
  check('import merges by URL, validates, and is idempotent',
    imp.imp1?.log === 1 && imp.imp1?.pins === 1 && imp.imp1?.unmatched === 1 && imp.imp2?.log === 0 && imp.imp2?.pins === 0
      && imp.shelf?.length === 1 && imp.shelf[0] === imp.bmA && imp.trackingKept && imp.entryId === imp.bmA && imp.entryImported,
    JSON.stringify(imp));
  check('imported visits survive a history sync; other pages are not imported', imp.importedDay === 7 && !imp.notBookmarked && imp.imp1?.pages === 1,
    `day=${imp.importedDay} notBookmarked=${imp.notBookmarked} pages=${imp.imp1?.pages}`);

  // reordering, sorting and editing, against Chrome's own bookmark order
  await cdp.send('Page.bringToFront', {}, mgr); // a hidden manager doesn't follow bookmark changes
  const fx = await evaluate(cdp, mgr, `
    const [root] = await chrome.bookmarks.getTree();
    const other = root.children.find((c) => c.folderType === 'other' || c.id === '2');
    const f = await chrome.bookmarks.create({ parentId: other.id, title: 'Reorder' });
    for (const n of [1, 2, 3, 4, 5]) await chrome.bookmarks.create({ parentId: f.id, title: 'R' + n, url: 'https://example.com/r' + n });
    const sub = await chrome.bookmarks.create({ parentId: f.id, title: 'Sub' });
    await chrome.bookmarks.create({ parentId: sub.id, title: 'S1', url: 'https://example.com/s1' });
    const sorting = await chrome.bookmarks.create({ parentId: other.id, title: 'Sorting' });
    for (const t of ['beta', 'Zed folder', 'Charlie', 'alpha']) {
      await chrome.bookmarks.create({ parentId: sorting.id, title: t, ...(t.includes('folder') ? {} : { url: 'https://example.com/sort-' + t }) });
    }
    return { f: f.id, sub: sub.id, sorting: sorting.id };
  `);
  await evaluate(cdp, mgr, `location.hash = '#folder:${fx.f}'; return 1;`);
  await sleep(600);
  const EDIT = `${HELPERS}
    const order = async (id = '${fx.f}') => (await chrome.bookmarks.getChildren(id)).map((n) => n.title).join(',');
    const undo = async () => { key('z', { ctrlKey: true }); await sleep(800); };
    const toastText = () => document.querySelector('.toast')?.textContent || '';
    const sideOf = (t) => [...document.querySelectorAll('#side .sb-i')].find((r) => r.querySelector('.sb-t')?.textContent === t);
    // A drag from one element to a point at 'frac' of another's height; 'fill' stands in for a drag from another page.
    const drag = async (from, to, frac, fill) => {
      const dt = new DataTransfer();
      if (fill) fill(dt); else from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
      const rc = to.getBoundingClientRect();
      const at = { clientX: rc.left + 40, clientY: rc.top + rc.height * frac };
      to.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, ...at }));
      const line = document.querySelector('.drop-into, .drop-before, .drop-after')?.className.match(/drop-\\w+/)[0] || 'refused';
      to.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, ...at }));
      (from || to).dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
      await sleep(800);
      return line;
    };
    const paste = (text) => { const dt = new DataTransfer(); dt.setData('text/plain', text); list.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt })); };
    const ops = await import('./manager/ops.js');
    const out = {};
  `;

  const ro = await evaluate(cdp, mgr, `${EDIT}
    rowOf('R1').click();
    key('ArrowDown', { altKey: true }); await sleep(600);
    key('ArrowDown', { altKey: true }); await sleep(600);
    out.down = await order();
    key('ArrowUp', { altKey: true }); await sleep(600);
    out.up = await order();
    for (let i = 0; i < 3; i++) await undo();
    out.keysUndone = await order();

    out.lineUp = await drag(rowOf('R5'), rowOf('R1'), 0.2);
    out.dragUp = await order();
    out.lineDown = await drag(rowOf('R5'), rowOf('R3'), 0.8);       // down inside one folder: Chrome counts the item itself
    out.dragDown = await order();
    document.querySelector('.toast-act').click(); await sleep(800);
    out.toastUndo = await order();
    await undo();
    out.dragUndone = await order();

    // several rows, picked bottom-up, into another folder and to a spot inside it
    for (const t of ['R4', 'R2']) rowOf(t).dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    out.lineInto = await drag(rowOf('R2'), rowOf('Sub'), 0.5);
    out.into = (await order()) + ' / ' + (await order('${fx.sub}'));
    rowOf('Sub').querySelector('[data-chev]').click(); await sleep(200);
    key('Escape');
    out.lineSpot = await drag(rowOf('R1'), rowOf('S1'), 0.2);
    out.spot = (await order()) + ' / ' + (await order('${fx.sub}'));
    out.selfRefused = await drag(rowOf('Sub'), rowOf('S1'), 0.2);  // a folder can't go inside itself
    await undo(); await undo();
    out.movesUndone = (await order()) + ' / ' + (await order('${fx.sub}'));

    // the sidebar's folders drag too; a permanent folder only takes drops into it
    out.sideLine = await drag(sideOf('Sorting'), sideOf('Reorder'), 0.1);
    const other = (await chrome.bookmarks.get('${fx.f}'))[0].parentId;
    out.sideOrder = (await order(other)).split(',').filter((t) => t === 'Reorder' || t === 'Sorting').join(',');
    await undo();
    out.sideUndone = (await order(other)).split(',').filter((t) => t === 'Reorder' || t === 'Sorting').join(',');

    await ops.opSort('${fx.sorting}', ops.SORTS[0]); await sleep(300);
    out.sorted = await order('${fx.sorting}');
    await undo();
    out.sortUndone = await order('${fx.sorting}');
    return out;
  `);
  check('Alt+↓ and Alt+↑ reorder inside a folder, and Ctrl+Z steps back',
    ro.down === 'R2,R3,R1,R4,R5,Sub' && ro.up === 'R2,R1,R3,R4,R5,Sub' && ro.keysUndone === 'R1,R2,R3,R4,R5,Sub', JSON.stringify(ro));
  check('dragging between rows reorders up and down, with Undo',
    ro.lineUp === 'drop-before' && ro.dragUp === 'R5,R1,R2,R3,R4,Sub' && ro.lineDown === 'drop-after' && ro.dragDown === 'R1,R2,R3,R5,R4,Sub'
      && ro.toastUndo === 'R5,R1,R2,R3,R4,Sub' && ro.dragUndone === 'R1,R2,R3,R4,R5,Sub', JSON.stringify(ro));
  check('a drag moves a selection into a folder or to a spot in it, in tree order',
    ro.lineInto === 'drop-into' && ro.into === 'R1,R3,R5,Sub / S1,R2,R4' && ro.lineSpot === 'drop-before' && ro.spot === 'R3,R5,Sub / R1,S1,R2,R4'
      && ro.selfRefused === 'refused' && ro.movesUndone === 'R1,R2,R3,R4,R5,Sub / S1', JSON.stringify(ro));
  check('sidebar folders reorder by drag', ro.sideLine === 'drop-before' && ro.sideOrder === 'Sorting,Reorder' && ro.sideUndone === 'Reorder,Sorting', JSON.stringify(ro));
  check('sorting a folder rewrites its order, folders first, with Undo',
    ro.sorted === 'Zed folder,alpha,beta,Charlie' && ro.sortUndone === 'beta,Zed folder,Charlie,alpha', JSON.stringify(ro));

  const ed = await evaluate(cdp, mgr, `${EDIT}
    key('Escape'); key('Escape');
    // New bookmark: a bare address gets https://, and an empty name falls back to the address
    ops.newBookmark('${fx.f}'); await sleep(200);
    const fields = [...document.querySelectorAll('.dlg-back .dlg-in')];
    fields[0].value = 'not an address';
    document.querySelector('.dlg-back .btn.primary').click(); await sleep(100);
    out.refused = document.querySelector('.dlg-back .dlg-err')?.textContent;
    fields[0].value = 'example.org/new-page';
    document.querySelector('.dlg-back .btn.primary').click(); await sleep(800);
    const made = (await chrome.bookmarks.getChildren('${fx.f}')).at(-1);
    out.made = made.title + ' ' + made.url;
    out.cursor = document.querySelector('.row.cur .t')?.textContent;
    await undo();
    out.madeUndone = await order();

    // Move to… creates the folder in place of the first item
    rowOf('R1').click();
    rowOf('R2').dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
    key('m'); await sleep(300);
    const input = document.querySelector('.pal-overlay .pal-in');
    input.value = 'Group'; input.dispatchEvent(new Event('input')); await sleep(100);
    out.offer = [...document.querySelectorAll('.pal-overlay .pi')].at(-1)?.textContent;
    key('ArrowUp', {}, input);                                     // wraps to the last choice
    key('Enter', {}, input); await sleep(900);
    const group = (await chrome.bookmarks.getChildren('${fx.f}')).find((n) => n.title === 'Group');
    out.grouped = (await order()) + ' / ' + (group ? await order(group.id) : 'no folder');
    await undo();
    out.groupUndone = await order();

    // a rename from the detail pane can be undone
    key('Escape'); rowOf('R3').click(); await sleep(100);
    const title = document.querySelector('.detail .d-title[data-edit]');
    title.value = 'R3 renamed'; title.dispatchEvent(new Event('change', { bubbles: true })); await sleep(600);
    out.renamed = await order();
    await undo();
    out.renameUndone = await order();

    // cut and paste moves, copy and paste makes a copy, pasted text becomes bookmarks
    rowOf('R1').click();
    key('x', { ctrlKey: true }); await sleep(100);
    out.cut = rowOf('R1').classList.contains('cut');
    rowOf('Sub').click();
    paste('https://example.com/r1'); await sleep(800);
    out.cutPasted = (await order()) + ' / ' + (await order('${fx.sub}'));
    await undo();
    rowOf('R2').click();
    key('c', { ctrlKey: true }); await sleep(100);
    rowOf('R4').click();
    paste('https://example.com/r2'); await sleep(800);
    out.copyPasted = await order();
    await undo();
    rowOf('R5').click();
    paste('a note\\nhttps://example.com/pasted\\n[Named \\\\[x\\\\]](https://example.com/pasted-md)'); await sleep(900);
    out.textPasted = (await chrome.bookmarks.getChildren('${fx.f}')).filter((n) => /pasted/.test(n.url || '')).map((n) => n.title + ' ' + n.index).join(' | ');
    await undo();
    out.pasteUndone = (await order()) + ' / ' + (await order('${fx.sub}'));

    // a link dragged in from another page lands where it is dropped, named by its anchor
    const link = (dt) => { dt.setData('text/uri-list', 'https://example.com/dropped'); dt.setData('text/html', '<a href="https://example.com/dropped">Dropped page</a>'); };
    out.linkLine = await drag(null, rowOf('R2'), 0.2, link);
    out.linkDropped = await order();
    await undo();
    out.linkUndone = await order();
    return out;
  `);
  check('New bookmark validates the address and Ctrl+Z removes it',
    /address/.test(ed.refused) && ed.made === 'example.org/new-page https://example.org/new-page' && ed.cursor === 'example.org/new-page' && ed.madeUndone === 'R1,R2,R3,R4,R5,Sub', JSON.stringify(ed));
  check('Move to… can create the folder, in place, and undo removes it',
    /New folder “Group”/.test(ed.offer) && ed.grouped === 'Group,R3,R4,R5,Sub / R1,R2' && ed.groupUndone === 'R1,R2,R3,R4,R5,Sub', JSON.stringify(ed));
  check('a rename can be undone', ed.renamed === 'R1,R2,R3 renamed,R4,R5,Sub' && ed.renameUndone === 'R1,R2,R3,R4,R5,Sub', JSON.stringify(ed));
  check('cut, copy and paste, and pasting links as text',
    ed.cut && ed.cutPasted === 'R2,R3,R4,R5,Sub / S1,R1' && ed.copyPasted === 'R1,R2,R3,R4,R2,R5,Sub'
      && ed.textPasted === 'example.com/pasted 5 | Named [x] 6' && ed.pasteUndone === 'R1,R2,R3,R4,R5,Sub / S1', JSON.stringify(ed));
  check('a link dropped from another page is bookmarked where it lands',
    ed.linkLine === 'drop-before' && ed.linkDropped === 'R1,Dropped page,R2,R3,R4,R5,Sub' && ed.linkUndone === 'R1,R2,R3,R4,R5,Sub', JSON.stringify(ed));

  const dd = await evaluate(cdp, mgr, `${EDIT}
    key('Escape'); key('Escape');
    // two more bookmarks of R1's page: the oldest one stays
    await chrome.bookmarks.create({ parentId: '${fx.sub}', title: 'R1 again', url: 'https://www.example.com/r1/' });
    await chrome.bookmarks.create({ parentId: '${fx.sub}', title: 'R1 once more', url: 'http://example.com/r1' });
    location.hash = '#view:dups'; await sleep(700);
    const copies = async () => (await chrome.bookmarks.search('example.com/r1')).filter((n) => /\\/r1\\/?$/.test(n.url)).map((n) => n.title).sort().join(',');
    out.before = await copies();
    document.querySelector('[data-act="dedupe"]').click(); await sleep(200);
    out.asks = document.querySelector('.dlg-back .dlg-t')?.textContent;
    document.querySelector('.dlg-back .btn.danger-solid').click(); await sleep(1200);
    out.after = await copies();
    await undo(); await sleep(600);
    out.undone = await copies();
    for (const n of await chrome.bookmarks.getChildren('${fx.sub}')) if (n.title !== 'S1') await chrome.bookmarks.remove(n.id);
    await sleep(600);

    // shelves reorder by drag
    const shelfNames = async () => (await chrome.storage.local.get('shelves')).shelves.map((s) => s.name).join(',');
    out.shelves = await shelfNames();
    const [first, second] = out.shelves.split(',');
    out.shelfLine = await drag(sideOf(second), sideOf(first), 0.2);
    out.shelvesDragged = await shelfNames();
    await drag(sideOf(second), sideOf(first), 0.8);
    out.shelvesBack = await shelfNames();

    // an incognito window opens without the extension being allowed in incognito
    await ops.openInWindow(['https://example.com/r1'], { incognito: true }); await sleep(600);
    out.incognito = toastText();
    return out;
  `);
  check('Remove extra copies keeps one bookmark per address, with Undo',
    dd.before === 'R1,R1 again,R1 once more' && /2 extra copies/.test(dd.asks) && dd.after === 'R1' && dd.undone === 'R1,R1 again,R1 once more', JSON.stringify(dd));
  const [s1, s2] = (dd.shelves || '').split(',');
  check('shelves reorder by drag', !!s2 && dd.shelfLine === 'drop-before' && dd.shelvesDragged === `${s2},${s1}` && dd.shelvesBack === dd.shelves, JSON.stringify(dd));
  check('Open in incognito window', !/can't open/.test(dd.incognito), dd.incognito);

  const z = await evaluate(cdp, mgr, `${HELPERS}
    await chrome.bookmarks.removeTree('${ids.folder}');
    await sleep(900);
    const all = await chrome.storage.local.get(null);
    const log = Object.entries(all).filter(([k]) => k.startsWith('log:')).map(([, e]) => e);
    const removed = log.find((e) => e.kind === 'removed' && e.title === 'E2E folder');
    location.hash = '#activity';
    await sleep(400);
    const img = new Image();
    img.src = 'chrome-extension://' + chrome.runtime.id + '/_favicon/?pageUrl=https%3A%2F%2Fexample.com&size=32';
    const favicon = await new Promise((r) => { img.onload = () => r(img.naturalWidth); img.onerror = () => r(0); });
    return {
      kinds: log.filter((e) => !e.seeded).map((e) => e.kind),
      removedKeepsTree: removed?.node?.children?.length, removedWasPinned: removed?.wasPinned?.length,
      chips: document.querySelectorAll('.vchip').length, nativeBar: list.offsetWidth - list.clientWidth, favicon,
    };
  `);
  check('every change is logged', ['created', 'pinned', 'archived', 'removed'].every((k) => z.kinds.includes(k)), z.kinds.join(','));
  check('removal keeps the subtree and its pins for restore', z.removedKeepsTree === 2 && z.removedWasPinned >= 1,
    `children=${z.removedKeepsTree} wasPinned=${z.removedWasPinned}`);
  check('activity timeline shows visits', z.chips >= 1, `chips=${z.chips}`);
  check('native scrollbar hidden', z.nativeBar === 0, `width=${z.nativeBar}`);
  check('favicon endpoint works', z.favicon > 0, `${z.favicon}px`);

  await cdp.send('Page.bringToFront', {}, mgr);
  const shared = await evaluate(cdp, mgr, `${HELPERS}
    const store = await import('./lib/store.js');
    const { loadModel } = await import('./lib/model.js');
    const { readSharedShelves, SHARED_PREFIX } = await import('./lib/shared-shelves.js');
    const model = () => loadModel();
    const sync = chrome.storage.sync;
    const find = async (n) => (await chrome.bookmarks.search({ title: n }))[0];
    const a = await find('O1'), b = await find('O4'), c = await find('O5');
    const localOnly = (await model()).shelves.every((shelf) => shelf.scope === 'local')
      && !Object.keys(await sync.get(null)).length;
    const localDefault = (await model()).defaultShelf;
    await store.setQuickAccess([localDefault]);
    const work = await store.createShelf('Work');
    const createdShown = (await model()).quickShelves.join() === [localDefault, work].join();
    await store.togglePins([c.id], work);
    const localStillPrivate = !Object.keys(await sync.get(null)).length;
    const start = await store.createShelf('Personal');
    await store.togglePins([a.id], start);
    const shelf = await store.shareShelf(start);
    const rawId = shelf.slice('shared~'.length);
    const converted = (await model()).shelves.some((s) => s.id === shelf && s.scope === 'shared')
      && !(await model()).shelves.some((s) => s.id === start);
    const copy = await store.copyShelfLocally(shelf);
    const localCopy = (await model()).shelves.some((s) => s.id === copy && s.scope === 'local' && s.items.includes(a.id));
    const syncBeforePrefs = JSON.stringify(await sync.get(null));
    await store.setDefaultShelf(work);
    await store.setQuickAccess([shelf, work]);
    const localPrefs = JSON.stringify(await sync.get(null)) === syncBeforePrefs
      && (await model()).defaultShelf === work && (await model()).quickShelves.join() === [shelf, work].join();
    const profile = await chrome.storage.local.get('shelfPreferences');
    const legacyId = 'pinned';
    await sync.set({ [SHARED_PREFIX + 's:pinned']: { name: 'Pinned', at: Date.now() }, [SHARED_PREFIX + 'default']: legacyId });
    await chrome.storage.local.remove('shelfPreferences');
    await chrome.storage.local.set({ shelfMode: 'shared' });
    const legacy = await model();
    const migrated = legacy.shelves.filter((s) => s.name === 'Pinned').length === 2
      && legacy.defaultShelf === 'shared~pinned' && legacy.quickShelves.every((id) => id.startsWith('shared~'));
    await chrome.storage.local.set({ ...profile, shelfMode: 'local',
      sharedPending: { [SHARED_PREFIX + 's:pinned']: { name: 'Paused edit', at: Date.now() } } });
    await store.flushSharedShelves();
    const paused = (await sync.get(SHARED_PREFIX + 's:pinned'))[SHARED_PREFIX + 's:pinned'].name === 'Pinned';
    await store.retrySharedShelves();
    const unpaused = (await sync.get(SHARED_PREFIX + 's:pinned'))[SHARED_PREFIX + 's:pinned'].name === 'Paused edit';
    const migratedPausedWrite = paused && unpaused && !(await model()).sharedPending;
    await sync.remove(SHARED_PREFIX + 's:pinned');
    await sync.set({ [SHARED_PREFIX + 'default']: rawId });
    const remoteDefaultIgnored = (await model()).defaultShelf === work;
    const oldPrefs = await chrome.storage.local.get('shelfPreferences');
    await store.setDefaultShelf(shelf);
    const shelfKey = SHARED_PREFIX + 's:' + rawId;
    const savedShelf = await sync.get(shelfKey);
    await sync.remove(shelfKey);
    const fallback = await model();
    const missingFallsBackLocal = fallback.shelves.find((s) => s.id === fallback.defaultShelf)?.scope === 'local';
    await sync.set(savedShelf);
    await chrome.storage.local.set(oldPrefs);

    await sleep(350);
    document.getElementById('settingsbtn').click();
    const settingsUsesProfile = document.getElementById('default-shelf').value === work
      && document.querySelectorAll('#quick-shelves input:checked').length === 2;
    const workChoice = document.querySelector('#quick-shelves input[data-quick-focus="' + work + '"]');
    workChoice?.click();
    for (let i = 0; i < 25 && (await model()).quickShelves.includes(work); i++) await sleep(80);
    document.getElementById('close-settings').click();
    key('k', { ctrlKey: true });
    const groups = [...document.querySelectorAll('.pal-overlay .pal-sec')].map((node) => node.firstChild.textContent);
    const quickFilters = Boolean(workChoice) && groups.includes('Personal') && !groups.includes('Work')
      && (await model()).shelves.some((s) => s.id === work);
    document.querySelector('.pal-in').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

    const localPage = { url: 'https://example.com/work-local-page', title: 'Work local page' };
    await store.pinPage(localPage);
    const page = (await chrome.bookmarks.search({ url: localPage.url }))[0];
    const localNewPage = page.syncing === false && (await model()).shelves.find((s) => s.id === work).items.includes(page.id);
    await store.pinPage(localPage, copy);
    await store.pinPage({ ...localPage, url: 'https://www.example.com/work-local-page/' }, copy); // the same page to normUrl
    const explicitPinOnly = (await model()).shelves.find((s) => s.id === copy).items.includes(page.id) && (await model()).defaultShelf === work
      && (await model()).idx.urls.filter((e) => e.node.url.includes('work-local-page')).length === 1;
    // A signed-in profile can have account and device-only folders; one with Chrome Sync on
    // has only synced folders, and Local shelves bookmark into its Other bookmarks.
    const { getOtherRootId } = await import('./lib/bm.js');
    const roots = (device) => async () => [{ id: '0', children: [
      { id: 'bar', folderType: 'bookmarks-bar', syncing: true },
      { id: 'account', folderType: 'other', syncing: true },
      ...(device ? [{ id: 'device', folderType: 'other', syncing: false }] : []),
    ] }];
    await sleep(400); // let the page finish reloading before its tree is replaced
    const getTree = chrome.bookmarks.getTree;
    chrome.bookmarks.getTree = roots(true);
    const twoTrees = await getOtherRootId(true) === 'device' && await getOtherRootId() === 'account';
    chrome.bookmarks.getTree = roots(false);
    const syncedProfile = twoTrees && await getOtherRootId(true) === 'account';
    chrome.bookmarks.getTree = getTree;
    let data = await sync.get(null);
    const prefix = SHARED_PREFIX + 'p:' + rawId + ':';
    const aKey = Object.keys(data).find((key) => key.startsWith(prefix));
    const portable = typeof data[aKey].url === 'string' && data[aKey].url !== a.url && !('id' in data[aKey]);
    const elsewhere = { ...a, id: '123456' };
    const pendingBookmark = await readSharedShelves([]);
    const arrivedBookmark = await readSharedShelves([elsewhere, { ...elsewhere, id: '123457', title: 'Duplicate' }]);
    const ambiguousBookmark = await readSharedShelves([elsewhere, { ...elsewhere, id: '123457' }]);
    const matchedOtherProfile = pendingBookmark.unavailable > 0
      && arrivedBookmark.shelves.find((s) => s.id === rawId).items[0] === elsewhere.id
      && ambiguousBookmark.shelves.find((s) => s.id === rawId).items.length === 0;

    // Use real Chrome Sync storage events to stand in for the other computer's updates.
    // Move one key from a temporary shelf to emulate an independently added pin.
    const tempLocal = await store.createShelf('Temporary');
    await store.togglePins([b.id, c.id], tempLocal);
    const temporary = await store.shareShelf(tempLocal);
    data = await sync.get(null);
    const remotePins = Object.entries(data).filter(([key]) => key.startsWith(SHARED_PREFIX + 'p:' + temporary.slice('shared~'.length) + ':'));
    const incoming = Object.fromEntries(remotePins.map(([key, value]) => [prefix + key.split(':').at(-1), value]));
    await store.deleteShelf(temporary);
    location.hash = '#shelf:' + shelf;
    await sleep(400);
    await sync.set(incoming);
    await sleep(450);
    const received = !!rowOf('O4') && !!rowOf('O5') && !!rowOf('O1');
    await store.setShelfItems(shelf, [c.id, a.id]); // stale list did not see O4
    let pins = (await model()).shelves.find((s) => s.id === shelf).items;
    const staleReorderKeptNewPin = pins.includes(b.id) && pins.indexOf(c.id) < pins.indexOf(a.id);
    await sync.remove(aKey);
    await sleep(400);
    const remoteUnpin = !rowOf('O1') && !!rowOf('O4');
    await store.renameShelf(shelf, 'Shared projects');
    const settingsSynced = (await sync.get(shelfKey))[shelfKey].name === 'Shared projects'
      && (await model()).defaultShelf === work;

    const longName = 'a'.repeat(9000);
    const large = await store.shareShelf(await store.createShelf(longName));
    const beforeRetry = await model();
    const pendingOnQuota = beforeRetry.sharedPending && beforeRetry.sharedError.includes('limit')
      && beforeRetry.shelves.some((s) => s.id === large);
    const whilePending = await store.createShelf('Available while sync is full');
    const localWhilePending = (await model()).shelves.some((s) => s.id === whilePending && s.scope === 'local');
    await store.renameShelf(large, 'Short enough');
    const retried = !(await model()).sharedPending && (await model()).shelves.some((s) => s.name === 'Short enough');

    await chrome.bookmarks.update(b.id, { url: 'https://example.com/revised' });
    const urlEdit = (await model()).isPinned(b.id);
    await chrome.bookmarks.remove(b.id);
    await sleep(450);
    const removed = Object.entries(await chrome.storage.local.get(null))
      .find(([key, value]) => key.startsWith('log:') && value.kind === 'removed' && value.id === b.id);
    const deleted = removed?.[1].wasPinned?.some((pin) => pin.shelf === shelf);
    await store.restoreFromLogEntry(removed[0]);
    const restored = await find('O4');
    const restoredPin = (await model()).isPinned(restored.id);

    await store.resetAll();
    const reset = await model();
    const resetStayedLocal = reset.defaultShelf === 'pinned' && reset.quickAccess == null
      && reset.shelves.some((s) => s.id === shelf) && !reset.shelves.some((s) => s.id === work);
    return { localOnly, localStillPrivate, converted, localCopy, localPrefs, createdShown, migrated, migratedPausedWrite, remoteDefaultIgnored, missingFallsBackLocal,
      settingsUsesProfile, quickFilters, localNewPage, explicitPinOnly, syncedProfile, portable, matchedOtherProfile, received, staleReorderKeptNewPin, remoteUnpin,
      settingsSynced, pendingOnQuota, localWhilePending, retried, urlEdit, deleted, restoredPin, resetStayedLocal };
  `);
  check('Local shelves coexist with Shared and publish only on explicit sharing', shared.localOnly && shared.localStillPrivate && shared.converted && shared.localCopy, JSON.stringify(shared));
  check('Quick Access and the pin target are independent per-profile preferences', shared.localPrefs && shared.createdShown && shared.remoteDefaultIgnored && shared.missingFallsBackLocal && shared.settingsUsesProfile && shared.quickFilters, JSON.stringify(shared));
  check('v1.1 shelves with overlapping IDs and the active default survive migration', shared.migrated && shared.migratedPausedWrite);
  check('bookmarking on a Local shelf prefers a device-only folder and explicit pins keep the default', shared.localNewPage && shared.explicitPinOnly && shared.syncedProfile, JSON.stringify(shared));
  check('shared records use portable references and update the open manager', shared.portable && shared.matchedOtherProfile && shared.received && shared.remoteUnpin, JSON.stringify(shared));
  check('reordering a stale view preserves incoming pins', shared.staleReorderKeptNewPin && shared.settingsSynced);
  check('quota rejection preserves shared edits while Local shelves remain writable', shared.pendingOnQuota && shared.localWhilePending && shared.retried);
  check('shared pins follow URL edits and survive delete with restore', shared.urlEdit && shared.deleted && shared.restoredPin);
  check('local reset clears profile preferences and preserves shared shelves', shared.resetStayedLocal);

  // Tree <-> Flat toggle on All bookmarks & folders + customizable, resizable, reorderable columns.
  await cdp.send('Emulation.setDeviceMetricsOverride', { mobile: false, deviceScaleFactor: 1, width: 1600, height: 900 }, mgr);
  await sleep(100);
  const tbl = await evaluate(cdp, mgr, `${HELPERS}
    const colsNow = () => [...document.querySelectorAll('#colhead .ch')].map((el) => el.dataset.col);
    const colWidth = (id) => Math.round(document.querySelector('#colhead .ch[data-col="' + id + '"]').getBoundingClientRect().width);
    const clickMenu = (label) => {
      const b = [...document.querySelectorAll('.menu .menu-i')].find((el) => el.querySelector('.menu-l')?.textContent === label);
      b?.click();
      return !!b;
    };
    const closeMenuEsc = () => document.querySelector('.menu')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

    location.hash = '#folder:0';
    await sleep(250);
    const startCols = colsNow();
    const treeHasFolders = document.querySelectorAll('.row.is-folder').length > 0;
    const inlineUrlInTree = !!document.querySelector('.row:not(.is-folder) .c-name .u');

    // Toggle All bookmarks to Flat via header button
    document.querySelector('[data-act="mode-flat"]').click();
    await sleep(150);
    const flatNoFolders = document.querySelectorAll('.row.is-folder').length === 0 && document.querySelectorAll('.row').length > 0;
    const flatCols = colsNow();
    const flatHasPath = flatCols.includes('path') && !startCols.includes('path');

    // Sort by Added in Flat mode
    document.querySelector('#colhead .ch[data-col="added"] .ch-btn').click();
    await sleep(100);
    const addedArrowDesc = document.querySelector('#colhead .ch[data-col="added"] .ch-l').textContent.includes('↓');

    // Keyboard shortcut V switches back to Tree and back to Flat
    key('v');
    await sleep(100);
    const vToTree = document.querySelectorAll('.row.is-folder').length > 0;
    key('v');
    await sleep(100);
    const vToFlat = document.querySelectorAll('.row.is-folder').length === 0;

    // Open column chooser via button; menu stays open on checkable toggles (keepOpen)
    document.querySelector('[data-col-cfg]').click();
    await sleep(80);
    const nameDisabled = [...document.querySelectorAll('.menu .menu-i')].find((el) => el.querySelector('.menu-l')?.textContent === 'Name')?.disabled === true;
    clickMenu('URL');
    await sleep(80);
    const menuStayedOpen = !!document.querySelector('.menu');
    clickMenu('Total');
    await sleep(80);
    closeMenuEsc();

    const colsWithUrl = colsNow();
    const urlEnabled = colsWithUrl.includes('url') && colsWithUrl.includes('total');
    const inlineUrlHidden = !document.querySelector('.row:not(.is-folder) .c-name .u');
    const urlCellPresent = !!document.querySelector('.row:not(.is-folder) .c-url')?.textContent;

    // Resize URL column by dragging its left handle leftward (taking width from Name)
    const nameBefore = colWidth('name');
    const urlBefore = colWidth('url');
    const handle = document.querySelector('#colhead [data-resize="url"]');
    const hr = handle.getBoundingClientRect();
    handle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: hr.left + 6, clientY: hr.top + 10, pointerId: 1 }));
    window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: hr.left + 6 - 80, clientY: hr.top + 10, pointerId: 1 }));
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: hr.left + 6 - 80, clientY: hr.top + 10, pointerId: 1 }));
    await sleep(80);
    const nameAfter = colWidth('name');
    const urlAfter = colWidth('url');
    const resizedFromName = Math.abs((urlAfter - urlBefore) - 80) <= 2 && Math.abs((nameBefore - nameAfter) - 80) <= 2;

    // Escape during resize cancels and restores previous width
    const h2 = document.querySelector('#colhead [data-resize="url"]');
    const hr2 = h2.getBoundingClientRect();
    h2.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: hr2.left + 6, clientY: hr2.top + 10, pointerId: 2 }));
    window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: hr2.left + 6 - 60, clientY: hr2.top + 10, pointerId: 2 }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(80);
    const cancelRestored = Math.abs(colWidth('url') - urlAfter) <= 1;

    // Double-click Added resize handle auto-fits it to show calendar date (shortDate)
    const addedBeforeText = document.querySelector('.row .c-date:last-of-type')?.textContent || '';
    const addedHandle = document.querySelector('#colhead [data-resize="added"]');
    addedHandle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await sleep(100);
    const addedWidthAfter = colWidth('added');
    const addedColIdx = colsNow().indexOf('added');
    const addedAfterText = document.querySelector('.row')?.children[addedColIdx]?.textContent || '';
    const addedExpandedDate = addedWidthAfter >= 96 && /[A-Za-z]{3}\\s+\\d+,\\s+\\d{4}/.test(addedAfterText);

    // Reorder URL column to the left of Name via pointer drag; its handle flips to right edge
    const urlCh = document.querySelector('#colhead .ch[data-col="url"]');
    const nameCh = document.querySelector('#colhead .ch[data-col="name"]');
    const ur = urlCh.getBoundingClientRect();
    const nr = nameCh.getBoundingClientRect();
    urlCh.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: ur.left + 20, clientY: ur.top + 10, pointerId: 3 }));
    window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: nr.left + 5, clientY: nr.top + 10, pointerId: 3 }));
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: nr.left + 5, clientY: nr.top + 10, pointerId: 3 }));
    await sleep(100);
    const reorderedCols = colsNow();
    const urlBeforeName = reorderedCols[0] === 'url' && reorderedCols[1] === 'name';
    const flippedHandle = document.querySelector('#colhead [data-resize="url"]')?.dataset.side === 'right';

    // Shared width carries over to Recent view, while Tree preset stays clean without Folder
    location.hash = '#view:recent';
    await sleep(200);
    const recentWidthKept = colsNow().includes('url') && Math.abs(colWidth('url') - urlAfter) <= 2;
    const recentDefaultArrow = document.querySelector('#colhead .ch[data-col="last"] .ch-l')?.textContent.includes('↓');

    // Return to All bookmarks and check reload persistence
    location.hash = '#folder:0';
    await sleep(200);
    return {
      treeHasFolders, inlineUrlInTree, flatNoFolders, flatHasPath, addedArrowDesc, vToTree, vToFlat,
      nameDisabled, menuStayedOpen, urlEnabled, inlineUrlHidden, urlCellPresent,
      resizedFromName, nameBefore, nameAfter, urlBefore, urlAfter,
      cancelRestored, addedBeforeText, addedAfterText, addedWidthAfter, addedExpandedDate,
      urlBeforeName, flippedHandle, recentWidthKept, recentDefaultArrow,
    };
  `);
  check('All bookmarks toggles between Tree and Flat, showing Folder column and sorting by Added',
    tbl.treeHasFolders && tbl.flatNoFolders && tbl.flatHasPath && tbl.addedArrowDesc && tbl.vToTree && tbl.vToFlat, JSON.stringify(tbl));
  check('enabling URL moves addresses out of Name into a dedicated column; Name stays locked',
    tbl.inlineUrlInTree && tbl.nameDisabled && tbl.menuStayedOpen && tbl.urlEnabled && tbl.inlineUrlHidden && tbl.urlCellPresent, JSON.stringify(tbl));
  check('resizing a column takes width from Name, Escape cancels, and double-click auto-fits dates',
    tbl.resizedFromName && tbl.cancelRestored && tbl.addedExpandedDate, JSON.stringify(tbl));
  check('dragging column headers reorders columns, flips handle side left of Name, and shares widths across views',
    tbl.urlBeforeName && tbl.flippedHandle && tbl.recentWidthKept && tbl.recentDefaultArrow, JSON.stringify(tbl));

  // Verify persistence across full page reload, Show in folder switching back to Tree, and Reset columns
  await cdp.send('Page.reload', {}, mgr);
  await sleep(1000);
  const afterReload = await evaluate(cdp, mgr, `${HELPERS}
    const colsNow = () => [...document.querySelectorAll('#colhead .ch')].map((el) => el.dataset.col);
    const colWidth = (id) => Math.round(document.querySelector('#colhead .ch[data-col="' + id + '"]').getBoundingClientRect().width);
    const persistedFlat = document.querySelectorAll('.row.is-folder').length === 0 && document.querySelectorAll('.row').length > 0;
    const persistedCols = colsNow();
    const persistedOrderAndWidth = persistedCols[0] === 'url' && persistedCols[1] === 'name' && Math.abs(colWidth('url') - ${tbl.urlAfter}) <= 2;

    // Right-click a column header and Reset columns to default
    const urlCh = document.querySelector('#colhead .ch[data-col="url"]');
    const r = urlCh.getBoundingClientRect();
    urlCh.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 10 }));
    await sleep(80);
    const resetBtn = [...document.querySelectorAll('.menu .menu-i')].find((el) => el.querySelector('.menu-l')?.textContent === 'Reset columns to default');
    resetBtn?.click();
    await sleep(100);
    const resetCols = colsNow();
    const restoredInlineUrl = !resetCols.includes('url') && !!document.querySelector('.row:not(.is-folder) .c-name .u');

    // "Show in folder" from a flat row switches back to Tree mode
    const firstRow = document.querySelector('.row');
    const rr = firstRow.getBoundingClientRect();
    firstRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rr.left + 30, clientY: rr.top + 10 }));
    await sleep(80);
    const showInFolder = [...document.querySelectorAll('.menu .menu-i')].find((el) => el.querySelector('.menu-l')?.textContent === 'Show in folder');
    showInFolder?.click();
    await sleep(150);
    const switchedToTree = document.querySelectorAll('.row.is-folder').length > 0 && !!document.querySelector('.row.cur');

    return { persistedFlat, persistedOrderAndWidth, resetCols, restoredInlineUrl, switchedToTree };
  `);
  check('flat mode, column order, visibility and widths persist across reload, reset cleanly, and Show in folder returns to Tree',
    afterReload.persistedFlat && afterReload.persistedOrderAndWidth && afterReload.restoredInlineUrl && afterReload.switchedToTree, JSON.stringify(afterReload));

  await openPage(cdp, `chrome-extension://${EXT_ID}/popup.html`);
  await sleep(800);
  check('no page errors', cdp.pageErrors.length === 0, cdp.pageErrors.join(' | '));
} catch (err) {
  check('run', false, err.stack || String(err));
} finally {
  site.close();
  await cdp?.close();
}

for (const t of results) console.log(`${t.ok ? 'ok  ' : 'FAIL'}  ${t.name}${t.detail && !t.ok ? `\n      ${t.detail}` : ''}`);
const failed = results.filter((t) => !t.ok).length;
console.log(failed ? `\n${failed} of ${results.length} checks failed` : `\nall ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
