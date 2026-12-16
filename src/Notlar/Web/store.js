// IndexedDB: notes are stored sealed with the sync key (store "notes"), attachments as the encrypted files the
// PC also keeps ("files"); "pending" marks notes not yet acknowledged by the PC, "base" remembers the version
// the PC last sent so it can tell an edit from a conflict, and "meta" holds the key, the device id and purges.
// A file that came from the PC is kept as numbered pieces in "parts" (it is written as it arrives, so a large video
// never has to fit in memory); its "files" entry then says how many pieces there are. A large file added on this phone
// is kept the same way. "thumbs" holds a small picture of each photo, so a tile never needs the photo itself.
import { seal, open, id } from './crypto.js';
import { T } from './lang.js';
import { S } from './state.js';

export function request(store, mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = S.db.transaction(store, mode), r = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(r?.result); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error || Error(T('storage')));
  });
}
export const get = (s, k) => request(s, 'readonly', t => t.get(k));
// Several stores changed in one transaction: one trip to storage instead of one per store.
export function together(stores, fn) {
  return new Promise((resolve, reject) => {
    const tx = S.db.transaction(stores, 'readwrite'); fn(name => tx.objectStore(name));
    tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error || Error(T('storage')));
  });
}
export const put = (s, k, v) => request(s, 'readwrite', t => t.put(v, k));

// An attachment's encrypted file as one Blob, whichever way it was stored; null if this phone does not have it.
// The pieces stay on disk: the Blob only points at them until something reads a slice.
const pieces = aid => IDBKeyRange.bound(aid + '/', aid + '0', false, true);   // '0' is the character after '/'
export const pieceKey = (aid, i) => aid + '/' + String(i).padStart(6, '0');
export async function storedFile(aid) {
  const v = await get('files', aid);
  if (!v || v instanceof Blob) return v || null;
  const whole = await piecesOf(aid);
  return whole.count === v.parts ? whole : null;
}
export async function piecesOf(aid) { const parts = await request('parts', 'readonly', s => s.getAll(pieces(aid))); return Object.assign(new Blob(parts), { count: parts.length }); }
export const storedIds = async () => new Set(await request('files', 'readonly', s => s.getAllKeys()));
export const dropPieces = aid => request('parts', 'readwrite', s => s.delete(pieces(aid)));
// Takes a file as it comes, in any sizes, and writes it out 4 MB at a time; end() says how many pieces it became.
export function pieceWriter(aid) {
  let held = [], size = 0, count = 0;
  const flush = async () => { const piece = new Blob(held); held = []; size = 0; await put('parts', pieceKey(aid, count++), piece); };
  return { async write(data) { held.push(data); size += data.byteLength; if (size >= 4194304) await flush(); }, async end() { if (size) await flush(); return count; } };
}
// How much more this phone lets the app store; unknown (older iOS) counts as plenty, and the write itself decides.
export async function room() { try { const e = await navigator.storage.estimate(), free = e.quota - e.usage; return free >= 0 ? free : Infinity; } catch { return Infinity; } }
export const dropFile = aid => together(['files', 'parts', 'thumbs'], s => { s('files').delete(aid); s('parts').delete(pieces(aid)); s('thumbs').delete(aid); });
// Files no note mentions any more (their attachment was removed, their note deleted for good) give their space back.
// A file being added is not in its note yet; `keep` holds its id until it is.
export const keep = new Set();
export async function sweep() {
  if (!S.keys) return;
  const used = new Set(S.notes.flatMap(n => n.Attachments).map(a => a.Id));
  const have = new Set([...await storedIds(), ...await request('thumbs', 'readonly', s => s.getAllKeys())]);
  for (const aid of have) if (!used.has(aid) && !keep.has(aid)) await dropFile(aid);
}

export function touch(n) { n.Revision++; n.Updated = new Date().toISOString(); }
export const same = (a, b) => a.Title === b.Title && a.Text === b.Text && a.Pinned === b.Pinned && !!a.Archived === !!b.Archived && a.Deleted === b.Deleted && JSON.stringify(a.Attachments) === JSON.stringify(b.Attachments);
export const persist = async n => { S.version++; await put('notes', n.Id, { id: n.Id, rev: n.Revision, blob: await seal(S.keys, n) }); };
export const savePurges = () => put('meta', 'purges', S.purges);
export async function forget(n) { S.version++; await together(['notes', 'pending'], s => { s('notes').delete(n.Id); s('pending').delete(n.Id); }); S.pending.delete(n.Id); S.notes = S.notes.filter(x => x !== n); await sweep(); }

export async function openDatabase() {
  S.db = await new Promise((resolve, reject) => {
    const r = indexedDB.open('notebook', 4);
    r.onupgradeneeded = () => { for (const name of ['meta', 'notes', 'files', 'pending', 'base', 'parts', 'thumbs']) if (!r.result.objectStoreNames.contains(name)) r.result.createObjectStore(name); };
    r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error);
  });
  S.keys = await get('meta', 'keys'); S.device = await get('meta', 'device');
  if (!S.device) { S.device = id(); await put('meta', 'device', S.device); }
  S.purges = await get('meta', 'purges') || [];
  S.pending = new Set(await request('pending', 'readonly', s => s.getAllKeys()));
  // Pieces of a download that was cut off are useless: the file is asked for again from the start.
  const have = await storedIds();
  for (const aid of new Set((await request('parts', 'readonly', s => s.getAllKeys())).map(k => k.slice(0, k.indexOf('/'))))) if (!have.has(aid)) await dropPieces(aid);
  if (S.keys) for (const row of await request('notes', 'readonly', s => s.getAll())) S.notes.push(await open(S.keys, row.id, row.rev, row.blob));
  await sweep();
}
