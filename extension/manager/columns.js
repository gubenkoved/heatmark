// Customizable table columns: definitions, per-view presets, resizing, reordering and menus.

import { shortPath } from '../lib/bm.js';
import { ago, esc, favHTML, fullDate, lsGet, lsSet, shortDate, sparkSVG } from '../lib/ui.js';
import { E, S } from './state.js';

const STORAGE_KEY = 'cols';
const NAME_MIN = 120;
const GAP = 12;
const PAD_X = 48; // 16px left + 32px right (clears overlay scrollbar and column button)

const DATE_SHORT_MIN = 96;
const DATE_FULL_MIN = 150;
const PATH_FULL_MIN = 185;

const RA_OPEN = '<button class="ra" data-ra="open" type="button" data-tip="Open in new tab"><i class="ico-open"></i></button>';
const RA_MENU = '<button class="ra" data-ra="menu" type="button" data-tip="More actions · Shift F10"><i class="ico-more"></i></button>';
const ROW_ACTS_LINK = `<span class="row-acts">${RA_OPEN}${RA_MENU}</span>`;
const ROW_ACTS_FOLDER = `<span class="row-acts">${RA_MENU}</span>`;

export const COLUMNS = {
  name: { id: 'name', label: 'Name', fixed: true, flex: true, min: NAME_MIN, width: NAME_MIN, max: Infinity, align: 'left', sortKey: 'name', defaultDir: 1 },
  url: { id: 'url', label: 'URL', min: 80, width: 180, max: 900, align: 'left', sortKey: 'url', defaultDir: 1 },
  path: { id: 'path', label: 'Folder', min: 70, width: 135, max: 600, align: 'left', sortKey: 'path', defaultDir: 1 },
  spark: { id: 'spark', label: '90 days', tip: 'Daily visits, last 90 days', min: 44, width: 64, max: 240, align: 'left', sortKey: 'v90', defaultDir: -1 },
  v30: { id: 'v30', label: '30d', tip: 'Visits in the last 30 days', min: 30, width: 38, max: 140, align: 'right', sortKey: 'v30', defaultDir: -1 },
  v90: { id: 'v90', label: '90d', tip: 'Visits in the last 90 days', min: 30, width: 38, max: 140, align: 'right', sortKey: 'v90', defaultDir: -1 },
  total: { id: 'total', label: 'Total', tip: 'All-time recorded visits', min: 34, width: 44, max: 140, align: 'right', sortKey: 'total', defaultDir: -1 },
  last: { id: 'last', label: 'Visited', tip: 'Last recorded visit', min: 40, width: 52, max: 220, align: 'right', sortKey: 'last', defaultDir: -1 },
  added: { id: 'added', label: 'Added', tip: 'Date bookmarked', min: 40, width: 52, max: 220, align: 'right', sortKey: 'added', defaultDir: -1 },
  shelves: { id: 'shelves', label: 'Shelves', tip: 'Pinned shelves', min: 56, width: 100, max: 320, align: 'left', sortKey: 'shelves', defaultDir: 1 },
};

export const COL_IDS = Object.keys(COLUMNS);

const PRESETS = {
  tree: ['name', 'spark', 'v30', 'last', 'added'],
  flat: ['name', 'path', 'spark', 'v30', 'last', 'added'],
  'flat-unvisited': ['name', 'path', 'v30', 'last', 'added'],
  empty: ['name', 'path', 'added'],
};

function defaultKindState(kind) {
  const vis = new Set(PRESETS[kind] || PRESETS.flat);
  return {
    order: [...COL_IDS],
    hidden: COL_IDS.filter((id) => !vis.has(id) && !COLUMNS[id].fixed),
  };
}

function sanitizeKind(raw, kind) {
  const def = defaultKindState(kind);
  if (!raw || typeof raw !== 'object') return def;
  const order = [];
  const seen = new Set();
  if (Array.isArray(raw.order)) {
    for (const id of raw.order) {
      if (COLUMNS[id] && !seen.has(id)) { order.push(id); seen.add(id); }
    }
  }
  for (const id of COL_IDS) if (!seen.has(id)) order.push(id);
  const hidden = Array.isArray(raw.hidden)
    ? [...new Set(raw.hidden.filter((id) => COLUMNS[id] && !COLUMNS[id].fixed))]
    : def.hidden;
  return { order, hidden };
}

function loadConfig() {
  const raw = lsGet(STORAGE_KEY, null);
  const widths = {};
  if (raw?.widths && typeof raw.widths === 'object') {
    for (const [id, w] of Object.entries(raw.widths)) {
      const c = COLUMNS[id];
      if (c && !c.flex && typeof w === 'number' && Number.isFinite(w)) {
        widths[id] = Math.round(Math.max(c.min, Math.min(c.max, w)));
      }
    }
  }
  const kinds = {};
  for (const kind of Object.keys(PRESETS)) {
    kinds[kind] = sanitizeKind(raw?.kinds?.[kind], kind);
  }
  return { v: 1, widths, kinds };
}

let cfg = loadConfig();
let onRenderCb = null;
let lastLayout = null;
let suppressClickUntil = 0;

function saveConfig() {
  lsSet(STORAGE_KEY, cfg);
}

export function resetColumnCache() {
  cfg = loadConfig();
}

export function wasHeaderInteraction() {
  return Date.now() < suppressClickUntil;
}

export function tableKind(route = S.route, mode = S.mode) {
  if (mode === 'tree') return 'tree';
  if (route.kind === 'view' && route.id === 'empty') return 'empty';
  if (route.kind === 'view' && (route.id === 'unvisited' || route.id === 'stale')) return 'flat-unvisited';
  return 'flat';
}

function kindState(kind) {
  if (!cfg.kinds[kind]) cfg.kinds[kind] = defaultKindState(kind);
  return cfg.kinds[kind];
}

export function visibleColumnIds(kind) {
  const ks = kindState(kind);
  const hid = new Set(ks.hidden);
  return ks.order.filter((id) => COLUMNS[id]?.fixed || !hid.has(id));
}

function desiredWidth(id) {
  return cfg.widths[id] ?? COLUMNS[id].width;
}

export function formatTier(id, w) {
  if (id === 'last' || id === 'added') return w >= DATE_FULL_MIN ? 2 : w >= DATE_SHORT_MIN ? 1 : 0;
  if (id === 'path') return w >= PATH_FULL_MIN ? 1 : 0;
  return 0;
}

function availableTrackWidth(containerWidth, colCount) {
  if (!containerWidth || containerWidth <= 0) return 0;
  return Math.max(0, containerWidth - PAD_X - GAP * Math.max(0, colCount - 1));
}

export function computeLayout(kind = tableKind(), containerWidth = E.colhead?.clientWidth || 0) {
  const ids = visibleColumnIds(kind);
  const cols = ids.map((id) => COLUMNS[id]);
  const visibleSet = new Set(ids);
  const fixedCols = cols.filter((c) => !c.flex);
  const widths = {};
  for (const c of fixedCols) widths[c.id] = desiredWidth(c.id);

  const avail = availableTrackWidth(containerWidth, cols.length);
  if (avail > 0 && fixedCols.length) {
    const fixedSum = fixedCols.reduce((s, c) => s + widths[c.id], 0);
    const budget = Math.max(0, avail - NAME_MIN);
    if (fixedSum > budget) {
      const minSum = fixedCols.reduce((s, c) => s + c.min, 0);
      if (budget >= minSum && fixedSum > minSum) {
        const ratio = (budget - minSum) / (fixedSum - minSum);
        for (const c of fixedCols) widths[c.id] = Math.round(c.min + (widths[c.id] - c.min) * ratio);
      } else if (minSum > 0) {
        const ratio = budget / minSum;
        for (const c of fixedCols) widths[c.id] = Math.max(24, Math.round(c.min * ratio));
      }
    }
  }

  const template = cols.map((c) => (c.flex ? `minmax(${NAME_MIN}px, 1fr)` : `${widths[c.id]}px`)).join(' ');
  const layout = { kind, cols, widths, visibleSet, template };
  lastLayout = layout;
  return layout;
}

export function applyGridTemplate(layout) {
  const host = E.colhead?.parentElement;
  if (host) host.style.setProperty('--cols', layout.template);
}

export function colheadHTML(layout, activeSort) {
  const { cols, visibleSet } = layout;
  const nameIdx = cols.findIndex((c) => c.id === 'name');
  let sortColId = null;
  if (activeSort && activeSort.key !== 'manual') {
    const matches = cols.filter((c) => c.sortKey === activeSort.key);
    if (matches.length === 1) sortColId = matches[0].id;
    else if (matches.length > 1) sortColId = (visibleSet.has('v90') && activeSort.key === 'v90') ? 'v90' : matches[0].id;
  }

  const cells = cols.map((c, idx) => {
    const isOn = c.id === sortColId;
    const arrow = isOn ? (activeSort.dir > 0 ? ' ↑' : ' ↓') : '';
    let resizer = '';
    if (!c.flex) {
      const side = idx > nameIdx ? 'left' : 'right';
      resizer = `<span class="col-resizer ${side}" data-resize="${c.id}" data-side="${side}" title="Drag to resize · Double-click to fit"></span>`;
    }
    return `<div class="ch ch-${c.id}${c.align === 'right' ? ' r' : ''}${isOn ? ' on' : ''}" data-col="${c.id}" data-sort="${c.sortKey}"${c.tip ? ` title="${esc(c.tip)}"` : ''}>`
      + resizer
      + `<button class="ch-btn" type="button"><span class="ch-l">${esc(c.label)}${arrow}</span></button></div>`;
  }).join('');

  return cells + `<button class="col-cfg" type="button" data-col-cfg data-tip="Customize columns" aria-label="Customize columns"><i class="ico-cols"></i></button>`;
}

function fmtDateText(ms, now, w, isFolder) {
  if (!ms) return isFolder ? '' : '<i class="never">—</i>';
  if (w >= DATE_FULL_MIN) return esc(fullDate(ms));
  if (w >= DATE_SHORT_MIN) return esc(shortDate(ms));
  return esc(ago(ms, now));
}

export function rowCellsHTML(r, mode, layout) {
  const m = S.m;
  const showInlineUrl = !layout.visibleSet.has('url');
  const parts = r.e ? r.e.path : r.f.path.slice(0, -1);
  const fullPath = parts.join(' / ');

  return layout.cols.map((c) => {
    const w = layout.widths[c.id] || c.width;
    switch (c.id) {
      case 'name': {
        if (r.folder) {
          return `<span class="c-name">${mode === 'tree' ? `<span class="chev${r.open ? ' open' : ''}" data-chev></span>` : ''}<span class="ico-folder"></span>`
            + `<span class="t">${esc(r.f.node.title || '(untitled)')}</span><span class="cnt">${r.f.agg.count}</span>${ROW_ACTS_FOLDER}</span>`;
        }
        const e = r.e, n = e.node;
        const pins = m.pinnedIn.get(n.id);
        return `<span class="c-name">${mode === 'tree' ? '<span class="chev none"></span>' : ''}${favHTML(n.url)}`
          + `<span class="t">${esc(n.title || e.durl)}</span>`
          + `${showInlineUrl ? `<span class="u">${n.title ? esc(e.durl) : ''}</span>` : ''}`
          + `${m.dupKey.has(n.id) ? '<span class="tag">dup</span>' : ''}`
          + `${pins ? `<i class="pin-dot" title="${esc(pins.map((s) => s.name).join(', '))}"></i>` : ''}${ROW_ACTS_LINK}</span>`;
      }
      case 'url':
        if (r.folder) return '<span class="c-url"></span>';
        return `<span class="c-url" title="${esc(r.e.node.url)}">${esc(r.e.durl)}</span>`;
      case 'path':
        return `<span class="c-path" title="${esc(fullPath)}">${esc(w >= PATH_FULL_MIN ? fullPath : shortPath(parts))}</span>`;
      case 'spark':
        if (r.folder) return `<span class="c-spark">${r.f.agg.v90 ? sparkSVG(r.f.agg.days) : ''}</span>`;
        return `<span class="c-spark">${sparkSVG(r.e.days)}</span>`;
      case 'v30': {
        const val = r.folder ? r.f.agg.v30 : r.e.v30;
        return `<span class="c-num">${val || ''}</span>`;
      }
      case 'v90': {
        const val = r.folder ? r.f.agg.v90 : r.e.v90;
        return `<span class="c-num">${val || ''}</span>`;
      }
      case 'total': {
        const val = r.folder ? r.f.agg.total : r.e.total;
        return `<span class="c-num">${val || ''}</span>`;
      }
      case 'last': {
        const ms = r.folder ? r.f.agg.last : r.e.last;
        const tip = r.folder ? fullDate(ms) : (ms ? fullDate(ms) : 'No recorded visit');
        return `<span class="c-date" title="${esc(tip)}">${fmtDateText(ms, m.now, w, r.folder)}</span>`;
      }
      case 'added': {
        const ms = r.folder ? r.f.node.dateAdded : r.e.added;
        return `<span class="c-date" title="${esc(fullDate(ms))}">${fmtDateText(ms, m.now, w, r.folder)}</span>`;
      }
      case 'shelves': {
        if (r.folder) return '<span class="c-shelves"></span>';
        const names = (m.pinnedIn.get(r.e.node.id) || []).map((s) => s.name).join(', ');
        return `<span class="c-shelves" title="${esc(names)}">${esc(names)}</span>`;
      }
      default:
        return '';
    }
  }).join('');
}

export function toggleColumn(colId, kind = tableKind()) {
  const c = COLUMNS[colId];
  if (!c || c.fixed) return true;
  const ks = kindState(kind);
  const i = ks.hidden.indexOf(colId);
  let visible;
  if (i >= 0) { ks.hidden.splice(i, 1); visible = true; }
  else { ks.hidden.push(colId); visible = false; }
  saveConfig();
  onRenderCb?.();
  return visible;
}

export function moveColumn(colId, dir, kind = tableKind()) {
  const ks = kindState(kind);
  const vis = visibleColumnIds(kind);
  const vi = vis.indexOf(colId);
  const targetVi = vi + dir;
  if (vi < 0 || targetVi < 0 || targetVi >= vis.length) return;
  const targetId = vis[targetVi];
  const from = ks.order.indexOf(colId);
  ks.order.splice(from, 1);
  const at = ks.order.indexOf(targetId);
  ks.order.splice(dir > 0 ? at + 1 : at, 0, colId);
  saveConfig();
  onRenderCb?.();
}

function moveColumnToVisibleIndex(colId, targetVisibleIdx, kind = tableKind()) {
  const ks = kindState(kind);
  const vis = visibleColumnIds(kind);
  const fromVi = vis.indexOf(colId);
  if (fromVi < 0 || targetVisibleIdx < 0 || targetVisibleIdx > vis.length) return false;
  let dest = targetVisibleIdx;
  if (fromVi < dest) dest--;
  if (dest === fromVi) return false;
  const remaining = vis.filter((id) => id !== colId);
  const from = ks.order.indexOf(colId);
  ks.order.splice(from, 1);
  if (dest >= remaining.length) {
    const afterId = remaining[remaining.length - 1];
    const at = ks.order.indexOf(afterId);
    ks.order.splice(at + 1, 0, colId);
  } else {
    const beforeId = remaining[dest];
    const at = ks.order.indexOf(beforeId);
    ks.order.splice(at, 0, colId);
  }
  saveConfig();
  onRenderCb?.();
  return true;
}

export function resetColumnWidth(colId) {
  if (!(colId in cfg.widths)) return;
  delete cfg.widths[colId];
  saveConfig();
  onRenderCb?.();
}

export function resetColumns(kind = tableKind()) {
  const vis = new Set([...visibleColumnIds(kind), ...(PRESETS[kind] || PRESETS.flat)]);
  cfg.kinds[kind] = defaultKindState(kind);
  for (const id of vis) delete cfg.widths[id];
  saveConfig();
  onRenderCb?.();
}

let measureCtx = null;
function measureText(text, font) {
  if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
  measureCtx.font = font;
  return measureCtx.measureText(text).width;
}

function maxWidthFor(colId, layout = computeLayout()) {
  const col = COLUMNS[colId];
  if (!col || col.flex) return col?.max ?? Infinity;
  const avail = availableTrackWidth(E.colhead?.clientWidth || 0, layout.cols.length);
  if (avail <= 0) return col.max;
  const otherDesired = layout.cols.filter((c) => !c.flex && c.id !== colId).reduce((s, c) => s + desiredWidth(c.id), 0);
  return Math.min(col.max, Math.max(col.min, Math.floor(avail - NAME_MIN - otherDesired)));
}

export function autoFitColumn(colId) {
  const col = COLUMNS[colId];
  if (!col || col.flex) return;
  const layout = computeLayout();
  const maxW = maxWidthFor(colId, layout);
  const cs = getComputedStyle(document.body);
  const cellFont = `12px ${cs.fontFamily}`;
  const headFont = `11.5px ${cs.fontFamily}`;

  let want = Math.ceil(measureText(`${col.label} ↓`, headFont)) + 8;

  if (colId === 'spark') {
    const cur = desiredWidth('spark');
    want = cur < 96 ? 110 : col.width;
  } else {
    const rows = S.rows.slice(0, 250);
    const m = S.m;
    let hasDate = false;
    for (const r of rows) {
      let text = '';
      switch (colId) {
        case 'url': text = r.e ? r.e.durl : ''; break;
        case 'path': text = (r.e ? r.e.path : r.f.path.slice(0, -1)).join(' / '); break;
        case 'shelves': text = r.e ? (m.pinnedIn.get(r.e.node.id) || []).map((s) => s.name).join(', ') : ''; break;
        case 'v30': text = String((r.folder ? r.f.agg.v30 : r.e.v30) || ''); break;
        case 'v90': text = String((r.folder ? r.f.agg.v90 : r.e.v90) || ''); break;
        case 'total': text = String((r.folder ? r.f.agg.total : r.e.total) || ''); break;
        case 'last': {
          const ms = r.folder ? r.f.agg.last : r.e.last;
          if (ms) { hasDate = true; text = shortDate(ms); }
          break;
        }
        case 'added': {
          const ms = r.folder ? r.f.node.dateAdded : r.e.added;
          if (ms) { hasDate = true; text = shortDate(ms); }
          break;
        }
      }
      if (text) want = Math.max(want, Math.ceil(measureText(text, cellFont)) + 10);
    }
    if ((colId === 'last' || colId === 'added') && hasDate) {
      want = Math.max(want, DATE_SHORT_MIN + 2);
    }
  }

  cfg.widths[colId] = Math.round(Math.max(col.min, Math.min(maxW, want)));
  saveConfig();
  onRenderCb?.();
}

export function columnMenu(colId = null, kind = tableKind()) {
  const vis = visibleColumnIds(kind);
  const visSet = new Set(vis);
  const items = [];

  if (colId && COLUMNS[colId]) {
    const col = COLUMNS[colId];
    const vi = vis.indexOf(colId);
    items.push({ header: col.label });
    if (!col.fixed) items.push({ label: `Hide ${col.label}`, run: () => toggleColumn(colId, kind) });
    if (vi > 0) items.push({ label: 'Move left', run: () => moveColumn(colId, -1, kind) });
    if (vi >= 0 && vi < vis.length - 1) items.push({ label: 'Move right', run: () => moveColumn(colId, 1, kind) });
    if (!col.flex) {
      items.push({ label: 'Auto-fit width', run: () => autoFitColumn(colId) });
      if (colId in cfg.widths) items.push({ label: 'Reset width', run: () => resetColumnWidth(colId) });
    }
    items.push('-');
  }

  items.push({ header: 'Columns' });
  for (const id of COL_IDS) {
    const col = COLUMNS[id];
    items.push({
      label: col.label,
      checked: visSet.has(id),
      disabled: !!col.fixed,
      keepOpen: true,
      run: () => toggleColumn(id, kind),
    });
  }
  items.push('-');
  items.push({ label: 'Reset columns to default', run: () => resetColumns(kind) });
  return items;
}

export function initColumns({ onRender }) {
  onRenderCb = onRender;

  // Live narrow-window compression when the table width changes.
  if (typeof ResizeObserver !== 'undefined') {
    let lastW = 0;
    const ro = new ResizeObserver(() => {
      if (E.colhead.hidden || S.route.kind === 'activity') return;
      const w = E.colhead.clientWidth;
      if (!w || w === lastW) return;
      lastW = w;
      const prev = lastLayout;
      const next = computeLayout(tableKind(), w);
      applyGridTemplate(next);
      if (prev && prev.kind === next.kind) {
        const tierChanged = next.cols.some((c) => !c.flex && formatTier(c.id, prev.widths[c.id] || c.width) !== formatTier(c.id, next.widths[c.id] || c.width));
        if (tierChanged) onRenderCb?.();
      }
    });
    ro.observe(E.colhead);
  }

  // Column divider resize (pointer drag + Escape cancel) and double-click auto-fit.
  E.colhead.addEventListener('dblclick', (ev) => {
    const handle = ev.target.closest('[data-resize]');
    if (!handle) return;
    ev.preventDefault();
    ev.stopPropagation();
    suppressClickUntil = Date.now() + 250;
    autoFitColumn(handle.dataset.resize);
  });

  E.colhead.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    const handle = ev.target.closest('[data-resize]');
    if (handle) {
      startResize(ev, handle);
      return;
    }
    const ch = ev.target.closest('.ch[data-col]');
    if (ch) startReorder(ev, ch);
  });
}

function startResize(ev, handle) {
  ev.preventDefault();
  ev.stopPropagation();
  const colId = handle.dataset.resize;
  const side = handle.dataset.side;
  const col = COLUMNS[colId];
  if (!col || col.flex) return;

  const layout0 = computeLayout();
  const startX = ev.clientX;
  const startWidth = layout0.widths[colId] ?? desiredWidth(colId);
  const hadSaved = colId in cfg.widths;
  const prevSaved = cfg.widths[colId];
  const sign = side === 'left' ? -1 : 1;
  const maxW = maxWidthFor(colId, layout0);
  let lastTier = formatTier(colId, startWidth);
  let moved = false;

  handle.classList.add('active');
  document.body.classList.add('col-resizing');
  try { handle.setPointerCapture?.(ev.pointerId); } catch { /* synthetic or ended pointer */ }

  const onMove = (e) => {
    const dx = e.clientX - startX;
    if (Math.abs(dx) > 1) moved = true;
    const nextW = Math.round(Math.max(col.min, Math.min(maxW, startWidth + sign * dx)));
    cfg.widths[colId] = nextW;
    const nextLayout = computeLayout(layout0.kind);
    applyGridTemplate(nextLayout);
    const tier = formatTier(colId, nextLayout.widths[colId] ?? nextW);
    if (tier !== lastTier) {
      lastTier = tier;
      onRenderCb?.({ keepHead: true });
    }
  };

  const cleanup = () => {
    handle.classList.remove('active');
    document.body.classList.remove('col-resizing');
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    window.removeEventListener('keydown', onKey, true);
  };

  const onUp = () => {
    cleanup();
    if (moved) {
      suppressClickUntil = Date.now() + 250;
      saveConfig();
    }
  };

  const onCancel = () => {
    cleanup();
    if (hadSaved) cfg.widths[colId] = prevSaved;
    else delete cfg.widths[colId];
    const restored = computeLayout(layout0.kind);
    applyGridTemplate(restored);
    if (formatTier(colId, restored.widths[colId] ?? col.width) !== lastTier) onRenderCb?.({ keepHead: true });
    suppressClickUntil = Date.now() + 250;
  };

  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    }
  };

  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onCancel);
  window.addEventListener('keydown', onKey, true);
}

function startReorder(ev, ch) {
  const colId = ch.dataset.col;
  const startX = ev.clientX;
  const kind = tableKind();
  let dragging = false;
  let dropIdx = -1;

  const clearHints = () => {
    E.colhead.querySelectorAll('.col-drop-before, .col-drop-after, .col-dragging')
      .forEach((el) => el.classList.remove('col-drop-before', 'col-drop-after', 'col-dragging'));
  };

  const onMove = (e) => {
    if (!dragging) {
      if (Math.abs(e.clientX - startX) < 5) return;
      dragging = true;
      document.body.classList.add('col-reordering');
      ch.classList.add('col-dragging');
    }
    const headers = [...E.colhead.querySelectorAll('.ch[data-col]')];
    const fromIdx = headers.findIndex((el) => el.dataset.col === colId);
    let idx = headers.length;
    for (let i = 0; i < headers.length; i++) {
      const r = headers[i].getBoundingClientRect();
      if (e.clientX < r.left + r.width / 2) { idx = i; break; }
    }
    dropIdx = idx;
    clearHints();
    ch.classList.add('col-dragging');
    if (idx === fromIdx || idx === fromIdx + 1) return;
    if (idx < headers.length) headers[idx].classList.add('col-drop-before');
    else headers[headers.length - 1]?.classList.add('col-drop-after');
  };

  const cleanup = () => {
    clearHints();
    document.body.classList.remove('col-reordering');
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    window.removeEventListener('keydown', onKey, true);
  };

  const onUp = () => {
    const wasDragging = dragging;
    const target = dropIdx;
    cleanup();
    if (wasDragging) {
      suppressClickUntil = Date.now() + 250;
      if (target >= 0) moveColumnToVisibleIndex(colId, target, kind);
    }
  };

  const onCancel = () => {
    const wasDragging = dragging;
    cleanup();
    if (wasDragging) suppressClickUntil = Date.now() + 250;
  };

  const onKey = (e) => {
    if (dragging && e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    }
  };

  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onCancel);
  window.addEventListener('keydown', onKey, true);
}
