import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  normalizeLeaderboardNoteColor, parseLeaderboardNote, validLeaderboardNote, validLeaderboardNoteColor
} from '../src/leaderboard_stats.mjs';

export const MAX_STORED_NOTES = 10_000;

const validAccountId = value => Number.isSafeInteger(value) && value > 0;

function parseStoredEntry(value) {
  if (typeof value === 'string') {
    return validLeaderboardNote(value) ? { text: value, color: '' } : null;
  }
  if (value && typeof value === 'object' && !Array.isArray(value) && validLeaderboardNote(value.text)) {
    const color = value.color === undefined || value.color === '' ? ''
      : (validLeaderboardNoteColor(value.color) ? value.color : '');
    return { text: value.text, color };
  }
  return null;
}

function serializeNotes(notes) {
  const out = {};
  for (const [id, entry] of notes) {
    out[id] = entry.color ? { text: entry.text, color: entry.color } : entry.text;
  }
  return out;
}

function parseNotesState(raw, defaultEnabled, maxNotes) {
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    throw new Error('Invalid leaderboard notes state');
  }
  if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 ||
      (parsed.enabled !== undefined && typeof parsed.enabled !== 'boolean') ||
      (parsed.notes !== undefined && (typeof parsed.notes !== 'object' || parsed.notes === null || Array.isArray(parsed.notes)))) {
    throw new Error('Invalid leaderboard notes state');
  }
  const enabled = typeof parsed.enabled === 'boolean' ? parsed.enabled : defaultEnabled;
  const entries = Object.entries(parsed.notes ?? {});
  const notes = new Map();
  for (const [key, value] of entries) {
    if (!/^[1-9]\d*$/.test(key)) continue;
    const id = Number(key);
    const entry = validAccountId(id) ? parseStoredEntry(value) : null;
    if (!entry) continue;
    notes.set(id, entry);
  }
  // JSON objects with numeric keys enumerate by account ID. Restore edit order on restart.
  if (Array.isArray(parsed.order)) {
    for (const id of parsed.order) {
      const entry = notes.get(id);
      if (!entry) continue;
      notes.delete(id);
      notes.set(id, entry);
    }
  }
  while (notes.size > maxNotes) notes.delete(notes.keys().next().value);
  return { enabled, notes };
}

async function writeNotesAtomically(filename, enabled, notes) {
  await mkdir(dirname(filename), { recursive: true, mode: 0o700 });
  const payload = Buffer.from(JSON.stringify({
    version: 1,
    enabled,
    notes: serializeNotes(notes),
    order: [...notes.keys()]
  }), 'utf8');
  const temporary = `${filename}.${randomUUID()}.next`;
  let handle;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(payload);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, filename);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await unlink(temporary).catch(() => {});
  }
}

export function openNotesStore(filename = null, { defaultEnabled = true, maxNotes = MAX_STORED_NOTES } = {}) {
  if (!Number.isSafeInteger(maxNotes) || maxNotes < 1) throw new RangeError('Invalid note limit');
  let enabled = Boolean(defaultEnabled);
  let notes = new Map();
  if (filename) {
    let bytes;
    try {
      bytes = readFileSync(filename);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    }
    if (bytes) ({ enabled, notes } = parseNotesState(bytes, enabled, maxNotes));
  }

  let writeQueue = Promise.resolve();
  function enqueue(operation) {
    const run = writeQueue.then(operation, operation);
    writeQueue = run.catch(() => {});
    return run;
  }

  return {
    isEnabled: () => enabled,
    get: accountId => notes.get(accountId)?.text ?? '',
    getEntry: accountId => {
      const entry = notes.get(accountId);
      return entry ? { note: entry.text, noteColor: entry.color } : { note: '', noteColor: '' };
    },
    snapshotMap: () => new Map([...notes].map(([id, entry]) => [id, { ...entry }])),
    setEnabled(nextEnabled) {
      const target = Boolean(nextEnabled);
      return enqueue(async () => {
        if (target === enabled) return { changed: false, enabled };
        if (filename) await writeNotesAtomically(filename, target, notes);
        enabled = target;
        return { changed: true, enabled };
      });
    },
    setNote(accountId, rawNote, { requireEnabled = false, color: rawColor = '' } = {}) {
      if (!validAccountId(accountId)) return Promise.resolve({ ok: false, reason: 'invalid' });
      const parsed = parseLeaderboardNote(rawNote);
      if (!parsed.ok) return Promise.resolve(parsed);
      const color = normalizeLeaderboardNoteColor(rawColor);
      if (color === null) return Promise.resolve({ ok: false, reason: 'invalid' });
      const nextColor = parsed.note ? color : '';
      return enqueue(async () => {
        if (requireEnabled && !enabled) return { ok: false, reason: 'disabled' };
        const previous = notes.get(accountId);
        if ((previous?.text ?? '') === parsed.note && (previous?.color ?? '') === nextColor) {
          return { ok: true, changed: false, note: parsed.note, noteColor: nextColor };
        }
        const next = new Map(notes);
        next.delete(accountId);
        if (parsed.note) next.set(accountId, { text: parsed.note, color: nextColor });
        const evictedAccountId = next.size > maxNotes ? next.keys().next().value : undefined;
        if (evictedAccountId !== undefined) next.delete(evictedAccountId);
        if (filename) await writeNotesAtomically(filename, enabled, next);
        notes = next;
        return { ok: true, changed: true, note: parsed.note, noteColor: nextColor, evictedAccountId };
      });
    },
    deleteNote(accountId) {
      if (!validAccountId(accountId)) return Promise.resolve({ changed: false });
      return enqueue(async () => {
        if (!notes.has(accountId)) return { changed: false };
        const next = new Map(notes);
        next.delete(accountId);
        if (filename) await writeNotesAtomically(filename, enabled, next);
        notes = next;
        return { changed: true };
      });
    },
    close: () => writeQueue.catch(() => {})
  };
}
