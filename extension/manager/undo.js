// Undo: every operation that can be reversed records how to take it back. The Undo button in
// its toast and Ctrl+Z run the same entry, newest first.

import { toast } from '../lib/ui.js';
import { withBusy } from './state.js';

const LIMIT = 50;
const stack = [];

// Restoring a deleted item gives it a new id, while older entries still name the old one.
const renamed = new Map();

export function live(id) {
  while (renamed.has(id)) id = renamed.get(id);
  return id;
}

export function remember(idMap) {
  for (const [from, to] of idMap) if (from !== to) renamed.set(from, to);
}

// `run` reverses the operation; it may throw to say it could not. With `quiet`, no toast.
export function undoable(label, run, { quiet = false } = {}) {
  const entry = { label, run };
  stack.push(entry);
  if (stack.length > LIMIT) stack.shift();
  if (!quiet) toast(label, { action: 'Undo', run: () => undo(entry) });
}

async function undo(entry) {
  const i = stack.indexOf(entry);
  if (i < 0) return false;
  stack.splice(i, 1);
  let ok = true;
  await withBusy(async () => {
    try { await entry.run(); } catch (err) { ok = false; throw err; }
  });
  return ok;
}

export async function undoLast() {
  const entry = stack.at(-1);
  if (!entry) { toast('Nothing to undo'); return; }
  if (await undo(entry)) toast(`Undone: ${entry.label}`);
}
