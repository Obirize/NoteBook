// The link to the PC: a WebSocket to the notebook's server (see SyncService.cs / SyncSession.cs for the protocol).
// Notes travel sealed with the shared key; attachments as their encrypted files. Everything is saved locally first,
// so the app works offline and catches up when the PC is back.
import { random, b64, un64, derive, mac, verifyMac, seal, open, decryptFile, sealedSize } from './crypto.js';
import { T } from './lang.js';
import { S, $, MAX_FILE, HERE_LIMIT } from './state.js';
import { run, toast, show, setStatus, fmt, awake } from './ui.js';
import { request, get, put, same, persist, savePurges, forget, together, storedIds, storedFile, piecesOf, dropPieces, pieceWriter, dropFile, room } from './store.js';
import { renderList, render } from './list.js';
import { openNote, closeEditor } from './editor.js';
import { renderAttachments, markSending, sendingStopped } from './attachments.js';
import { createLink } from './link.js';

const SEND_DELAY = 400, STALL_WAIT = 30000;
let receiving = null, uploading = false, serverNonce, clientNonce, lastSynced = null, link = null;
let fileQueue = Promise.resolve(), uploads = Promise.resolve();
const inFiles = fn => { fileQueue = fileQueue.then(fn).catch(e => { receiving = null; console.error(e); toast(e.message || T('failed')); }); };
const sendTimers = new Map(), asked = new Set();   // files requested on this connection and not here yet
const refused = new Set();                          // files this phone had no room for: not asked for again this run

export const isReady = () => !!link?.isReady();
export const send = m => { link?.send(JSON.stringify(m)); };
// What goes wrong on the phone can only be read on the PC: a few short lines travel to its sync log (never a file's
// name or a note's text). They wait on the phone until the PC is there.
export function report(text) {
  try { const lines = JSON.parse(localStorage.getItem('reports') || '[]'); lines.push(new Date().toTimeString().slice(0, 8) + ' ' + String(text).slice(0, 200)); localStorage.setItem('reports', JSON.stringify(lines.slice(-20))); } catch { }
  sendReports();
}
function sendReports() { try { const lines = JSON.parse(localStorage.getItem('reports') || '[]'); if (!isReady() || !lines.length) return; send({ t: 'log', lines }); localStorage.removeItem('reports'); } catch { } }
const offlineText = () => lastSynced ? T('offlineLast', fmt.time.format(lastSynced)) : T('offlineLocal');
// The socket's life (timeouts, probes, retries, which host to try) lives in link.js; this file speaks the protocol.
async function ensureLink() {
  if (link) return link;
  const meta = await get('meta', 'link') || {};
  link = createLink({
    now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: id => clearTimeout(id), setInterval: (f, ms) => setInterval(f, ms), clearInterval: id => clearInterval(id),
    makeSocket: url => { const ws = new WebSocket(url); ws.binaryType = 'arraybuffer'; return ws; },
    name: location.host, port: location.port || 443, meta,
    saveMeta: m => put('meta', 'link', m).catch(() => {}),
    visible: () => !document.hidden, online: () => navigator.onLine !== false, busy: () => receiving != null || uploading,
    onOpen: ws => ws.send(JSON.stringify({ t: 'hello', protocol: 1, device: S.device, name: T('device'), hb: true, diag: link.diag() })),
    onFrame: (ws, data) => {
      let m = null; if (typeof data === 'string') try { m = JSON.parse(data); } catch { m = { t: 'unreadable' }; }
      // Files the PC asks for go out beside everything else, one request after another: a photo is already on its
      // way while the next one picked is still being encrypted.
      if (m?.t === 'want-files') { if (link.owns(ws) && Array.isArray(m.ids)) upload(m.ids, m.have || {}); return; }
      // A file from the PC has a queue of its own: a long download must never keep a tap waiting (taps use run()).
      const queue = !m || m.t === 'file' || m.t === 'file-end' ? inFiles : run;
      queue(async () => { if (!link.owns(ws)) return; try { await (m ? handle(ws, m) : receive(null, data)); } catch (error) { link.drop('error'); link.retry(); throw error; } });
    },
    onStatus: (kind, host) => { if (kind === 'connecting') setStatus(T('connecting'), 'busy'); else if (kind === 'ready') setStatus(T('syncing'), 'busy'); else setStatus(offlineText(), 'offline'); },
    onDrop: () => { receiving = null; asked.clear(); sendingStopped(); },
    onHidden: () => run(flushAll),
    catchUp: () => run(async () => { await flushAll(); send(await manifest()); }),
  });
  return link;
}

// ---------- local edits ----------
// Saved at once; sent to the PC after a short pause so a burst of keystrokes travels as one revision.
export async function localSave(n, immediate = false) {
  await persist(n); await put('pending', n.Id, true); S.pending.add(n.Id);
  clearTimeout(sendTimers.get(n.Id));
  if (immediate) await flushNote(n); else sendTimers.set(n.Id, setTimeout(() => run(() => flushNote(n)), SEND_DELAY));
}
async function flushNote(n) { sendTimers.delete(n.Id); if (!isReady()) return; send({ t: 'note', id: n.Id, rev: n.Revision, blob: b64(await seal(S.keys, n)), base: await get('base', n.Id) }); send({ t: 'flush' }); }
// Which notes wait for the PC is kept in memory: asking storage note by note made leaving a note slower with every note.
export async function flushAll() { for (const n of S.notes) if (S.pending.has(n.Id)) await flushNote(n); }
export function cancelPendingSends() { for (const t of sendTimers.values()) clearTimeout(t); }
export async function announcePurge(n) { S.purges.push({ id: n.Id, rev: n.Revision }); await savePurges(); send({ t: 'purge', id: n.Id, rev: n.Revision }); send({ t: 'flush' }); }
export async function syncNow() { setStatus(T('syncing'), 'busy'); (await ensureLink()).decide('manual'); }

// ---------- messages ----------
export async function manifest() { const files = await request('files', 'readonly', s => s.getAllKeys()); return { t: 'manifest', notes: S.notes.map(n => ({ id: n.Id, rev: n.Revision, updated: Date.parse(n.Updated) })), purged: S.purges, files }; }
// Each missing file is asked for once per connection: a note typed while a download runs brings another 'flush',
// and asking again would make the PC send the same files a second time.
async function wantFiles() {
  // Only what this phone can open and has room for; the rest stays on the PC.
  const have = await storedIds(), missing = new Set(); let free = await room() - 33554432;
  for (const a of S.notes.flatMap(n => n.Attachments)) if (!have.has(a.Id) && !asked.has(a.Id) && !refused.has(a.Id) && !missing.has(a.Id) && a.Size <= HERE_LIMIT && a.Size <= free) { missing.add(a.Id); free -= a.Size; }
  for (const aid of missing) asked.add(aid);
  if (missing.size) send({ t: 'want-files', ids: [...missing] });
}
async function receiveNote(m) {
  const n = await open(S.keys, m.id, m.rev, un64(m.blob));
  if (S.purges.some(p => p.id === n.Id && p.rev >= n.Revision)) return;
  const old = S.notes.find(x => x.Id === n.Id);
  if (m.replyRev != null) {
    // The PC's answer to something we sent: remember it as the base; keep our newer local edits if any.
    await put('base', n.Id, { rev: m.rev, blob: m.blob });
    if (old && old.Revision > m.replyRev && S.pending.has(old.Id)) return;
  } else {
    if (old && old.Revision > n.Revision) return;
    if (old && S.pending.has(old.Id) && !same(old, n)) return;
  }
  if (old) S.notes[S.notes.indexOf(old)] = n; else S.notes.push(n);
  // The PC sealed it exactly as this phone stores notes, so it is kept as it came: no second encryption, one write.
  await together(['notes', 'base', 'pending'], s => { s('notes').put({ id: n.Id, rev: n.Revision, blob: un64(m.blob) }, n.Id); s('base').put({ rev: m.rev, blob: m.blob }, n.Id); s('pending').delete(n.Id); });
  S.pending.delete(n.Id);
  if (S.current?.Id === n.Id) { S.current = n; if (!$('editor').hidden && document.activeElement !== $('title') && document.activeElement !== $('body')) await openNote(n); }
  render();
}
// A read that fails midway (a phone short of memory refuses one now and then) must not leave a large file standing:
// the link is made anew, the PC says how much it has, and the file carries on. Five failures with no file finished in
// between, and it waits for the next time the app is opened.
let stumbles = 0;
function upload(ids, have) {
  markSending(ids, true);
  uploads = uploads.then(() => transfer(ids, have)).catch(e => { console.error(e); report('upload stopped: ' + (e?.message || e)); if (++stumbles <= 5) { link.drop('upload'); link.retry(); } });
}
// `have` says how much of a file the PC already holds from a link that dropped: the file carries on from there.
async function transfer(ids, have) {
  uploading = true; awake(true); let failed = null;
  try {
    for (const aid of ids) {
      const b = await storedFile(aid);
      // A file this phone does not have either: saying so lets the PC stop showing it as on its way.
      if (!b) { send({ t: 'file-missing', id: aid }); markSending([aid], false); continue; }
      const before = failed, from = have[aid] > 0 && have[aid] < b.size ? have[aid] : 0;
      if (from) report(`carrying on at ${Math.floor(from * 100 / b.size)}% of ${(b.size / 1048576).toFixed(0)} MB`);
      send(from ? { t: 'file', id: aid, size: b.size, from } : { t: 'file', id: aid, size: b.size });
      let lastDrain = Date.now(), lastBuffered = Infinity, shown = -1;
      for (let at = from; at < b.size; at += 262144) {
        const percent = Math.floor(at * 100 / b.size); if (percent !== shown && b.size > 20971520) markSending([aid], true, shown = percent);
        // A buffer that stops draining for 30 s means nobody is reading any more.
        while (isReady() && link.buffered() > 1048576) {
          if (link.buffered() < lastBuffered) lastDrain = Date.now();
          lastBuffered = link.buffered();
          if (Date.now() - lastDrain > STALL_WAIT) { link.drop('stall'); link.retry(); return; }
          await new Promise(r => setTimeout(r, 30));
        }
        // Each piece is let go of the moment it is sent. Left to the browser, the pieces of a 1.5 GB video piled up to
        // half a gigabyte of memory before they were collected, and iOS closes an app that grows like that.
        let piece; try { piece = await b.slice(at, at + 262144).arrayBuffer(); } catch (e) { failed = e; break; }
        const sent = link.sendBinary(piece); piece.transfer?.(0);
        if (!sent) return;
      }
      if (failed !== before) { markSending([aid], false); continue; }   // the files behind it still go
      send({ t: 'file-end', id: aid }); markSending([aid], false); stumbles = 0;
    }
    if (failed) throw failed;
  } finally { uploading = false; awake(false); markSending(ids, false); }
}
// A file from the PC, frame by frame: every 4 MB is written to storage as it comes, and at the end each piece is
// decrypted once to prove the file whole, without keeping the result. Only then does the phone count it as its own.
async function receive(m, data) {
  if (!m) {
    const r = receiving; if (!r) throw Error(T('unexpectedFile'));
    r.have += data.byteLength; if (r.have > r.size) throw Error(T('sizeExceeded'));
    if (r.skip) return;
    // A phone that runs out of room lets the rest of this file go by; dropping the link would only bring it again.
    try { await r.writer.write(data); } catch (e) { r.skip = true; refused.add(r.id); await dropPieces(r.id).catch(() => { }); toast(T('noRoom')); report('no room for a file from the PC: ' + (e?.name || e)); }
    return;
  }
  if (m.t === 'file') {
    if (m.size < 24 || m.size > sealedSize(MAX_FILE) || !/^[a-f0-9]{32}$/.test(m.id)) throw Error(T('invalidFile'));
    // A file this phone never asked for because it could not open it is let go by as well.
    receiving = { id: m.id, size: m.size, have: 0, writer: pieceWriter(m.id), skip: m.size > sealedSize(HERE_LIMIT) };
    await dropPieces(m.id);
    return;
  }
  const r = receiving; receiving = null;
  if (!r || r.id !== m.id || r.have !== r.size) throw Error(T('incompleteFile'));
  if (r.skip) return;
  const count = await r.writer.end();
  const a = S.notes.flatMap(n => n.Attachments).find(a => a.Id === r.id);
  try { if (!a) throw Error(T('invalidFile')); await decryptFile(await piecesOf(r.id), a, false); }
  catch (error) { await dropPieces(r.id); if (a) throw error; return; }
  await put('files', a.Id, { parts: count }); asked.delete(a.Id);
  run(async () => { if (S.current?.Attachments.some(x => x.Id === a.Id)) await renderAttachments(S.current); else render(); });
}
// A file too large to open here has no business staying once the PC has it: its space goes back to the phone.
async function release(ids) {
  const have = await storedIds(), gone = S.notes.flatMap(n => n.Attachments).filter(a => a.Size > HERE_LIMIT && have.has(a.Id) && ids.includes(a.Id));
  for (const a of gone) await dropFile(a.Id);
  if (gone.length && S.current?.Attachments.some(a => gone.includes(a))) await renderAttachments(S.current);
}
async function handle(ws, m) {
  switch (m.t) {
    case 'pong': break;
    case 'challenge': serverNonce = un64(m.nonce); clientNonce = random(32); ws.send(JSON.stringify({ t: 'auth', nonce: b64(clientNonce), mac: b64(new Uint8Array(await mac(S.keys, 'client', serverNonce, clientNonce))) })); break;
    case 'welcome':
      if (!await verifyMac(S.keys, un64(m.mac), 'server', clientNonce, serverNonce)) { link.drop('bad-mac'); link.retry(); throw Error(T('pcNotVerified')); }
      link.welcomed(ws, m); send(await manifest()); sendReports(); break;
    case 'manifest': {
      if (Array.isArray(m.files)) await release(m.files);
      for (const n of S.notes) {
        const peer = m.notes.find(x => x.id === n.Id);
        if (!m.purged.some(p => p.id === n.Id && p.rev >= n.Revision) && (!peer || n.Revision > peer.rev || (n.Revision === peer.rev && (Date.parse(n.Updated) !== peer.updated || S.pending.has(n.Id)))))
          send({ t: 'note', id: n.Id, rev: n.Revision, blob: b64(await seal(S.keys, n)), base: await get('base', n.Id) });
      }
      for (const p of S.purges) send({ t: 'purge', ...p });
      send({ t: 'done' }); break;
    }
    case 'note': await receiveNote(m); break;
    case 'purge': {
      const n = S.notes.find(x => x.Id === m.id);
      if (n && n.Revision <= m.rev) { await forget(n); if (S.current?.Id === n.Id) closeEditor(); }
      if (!S.purges.some(p => p.id === m.id && p.rev >= m.rev)) { S.purges = S.purges.filter(p => p.id !== m.id); S.purges.push({ id: m.id, rev: m.rev }); await savePurges(); }
      render(); break;
    }
    case 'flush': case 'done': await wantFiles(); lastSynced = new Date(); setStatus(T('updated')); break;
    case 'file': case 'file-end': await receive(m); break;
    case 'file-ok': await release([m.id]); break;
    case 'rejected': link.drop('rejected'); link.retry(); throw Error(T('rejected'));
  }
}
export async function connect() { if (!S.keys) return; (await ensureLink()).connect(); }
export function reconnectSoon() { link?.decide('online'); }

// ---------- pairing ----------
async function applyKey(raw) {
  if (raw.length !== 32) throw Error(T('pairInvalid'));
  if (S.keys && !confirm(T('pairAgain'))) return;
  S.keys = await derive(raw); raw.fill(0);
  await put('meta', 'keys', S.keys); for (const n of S.notes) await persist(n);
  history.replaceState(null, '', '/'); $('pairLink').value = ''; $('pairCode').value = '';
  show('list'); renderList(); if (link) { link.drop('rekey'); link.forget(); } await connect();
  if (!navigator.standalone) toast(T('pairedNext'));
}
export async function pair(link) { const u = new URL(link, location.href); if (u.origin !== location.origin) throw Error(T('otherPc')); await applyKey(un64(new URLSearchParams(u.hash.slice(1)).get('k') || '')); }
// The code shown on the PC fetches the sync key over TLS; wrong or stale codes are refused there.
export async function pairWithCode(code) {
  code = code.replace(/\D/g, ''); if (code.length !== 6) throw Error(T('codeHint'));
  let r; try { r = await fetch('/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) }); }
  catch { throw Error(T('pcUnreachable', location.host)); }
  if (!r.ok) throw Error(T('codeRefused'));
  const { k } = await r.json(); await applyKey(un64(k));
}

// Coming back to the app, or back online, is the moment to ask whether the link is still alive.
document.addEventListener('visibilitychange', () => { if (!link) return; if (document.hidden) link.pause(); else link.decide('visible'); });
for (const ev of ['pageshow', 'focus', 'online']) window.addEventListener(ev, () => link?.decide(ev));
window.addEventListener('offline', () => { if (link?.isReady()) { link.drop('offline'); link.retry(); } });
window.addEventListener('pagehide', cancelPendingSends);
