// Photos and videos on a note: a compact grid of square tiles (a tap opens the full-screen viewer, where saving,
// sharing and removing live) and a select mode for saving or removing several at once. Adding lives in adding.js.
// Files are encrypted before they touch storage. A tile shows a small picture kept for it (thumbs.js); the file
// itself is decrypted, into memory, only while the viewer shows it or the share sheet is about to take it. A file
// too large for that (HERE_LIMIT) is not kept on the phone at all once the PC has it.
import { decryptFile } from './crypto.js';
import { ICON, thumbUrl, run, toast, sheet, fmt } from './ui.js';
import { T } from './lang.js';
import { S, $, HERE_LIMIT } from './state.js';
import { touch, persist, storedIds, storedFile, sweep } from './store.js';
import { localSave } from './sync.js';
import { shareText } from './editor.js';
import { photoThumb, thumbNow } from './thumbs.js';

const picked = new Set();            // attachment ids checked in select mode
const prepared = new Map();          // of those, the ones already decrypted: id -> File, ready for the share sheet
const sending = new Map();           // attachment id -> percent done (null before the first piece) on its way to the PC
export const waiting = new Set();    // { note, tile }: files picked and still being encrypted (adding.js)
export const thumbTried = new Set(); // videos this run has already tried to make a picture for
let selecting = false, stored = new Set(), drawing = 0, viewing = 0, line = Promise.resolve();
const THUMB_LIMIT = 100 * 1048576, SHARE_LIMIT = 200 * 1048576;
// The attachments of a note this phone can open: here, and small enough to decrypt.
export const storedOf = n => n.Attachments.filter(a => stored.has(a.Id) && a.Size <= HERE_LIMIT);
const quietly = p => p.catch(e => { console.error(e); toast(e.message || T('failed')); });
const picture = src => { const img = document.createElement('img'); img.alt = ''; img.decoding = 'async'; img.src = src; return img; };

// The spinner on a tile while its file goes to the PC, with how far it is; the link clears them all when it drops.
function paintBusy(tile, id) {
  const pct = sending.get(id); tile.classList.toggle('busy', sending.has(id));
  if (pct != null) tile.dataset.progress = fmt.percent.format(pct / 100); else delete tile.dataset.progress;
}
export function markSending(ids, on, percent = null) {
  for (const id of ids) {
    if (on) sending.set(id, percent); else sending.delete(id);
    const tile = $('attachments').querySelector(`[data-id="${id}"]`); if (tile) paintBusy(tile, id);
  }
}
export const sendingStopped = () => markSending([...sending.keys()], false);

// Which files are on this phone, asked for ahead of a draw that must happen at once (opening a note).
export async function knowStored() { stored = await storedIds(); }
export async function renderAttachments(n, known = false) {
  if (!known) await knowStored();
  const turn = ++drawing;
  for (const id of [...picked]) if (!n.Attachments.some(a => a.Id === id)) { picked.delete(id); prepared.delete(id); }
  const box = $('attachments'); box.replaceChildren(); box.classList.toggle('selecting', selecting);
  const later = [];                  // pictures still to be made, one at a time once the grid is drawn
  n.Attachments.forEach((a, index) => {
    const image = a.MediaType.startsWith('image/'), video = a.MediaType.startsWith('video/');
    const tile = document.createElement('button'); tile.className = 'tile' + (picked.has(a.Id) ? ' picked' : ''); tile.type = 'button'; tile.dataset.id = a.Id; tile.setAttribute('aria-label', a.Name);
    paintBusy(tile, a.Id);
    const badge = document.createElement('span'); badge.className = 'tile-badge';
    badge.innerHTML = video ? '<svg viewBox="0 0 24 24"><path d="M8 5l11 7-11 7z"/></svg>' : image ? '' : '<svg viewBox="0 0 24 24"><path d="M6 3h8l5 5v13H6z"/><path d="M14 3v5h5"/></svg>';
    const check = document.createElement('span'); check.className = 'tile-check'; check.innerHTML = '<svg viewBox="0 0 24 24"><path d="M5 12l5 5 9-10"/></svg>';
    const pending = document.createElement('span'); pending.className = 'tile-pending';
    tile.append(pending, badge, check);
    // A video's picture is in the note itself, so the tile shows it even before the file has come over from the PC;
    // a photo's small picture is on hand if this phone has shown the photo before.
    const ready = a.Thumb ? thumbUrl(a.Id, a.Thumb) : image ? thumbNow(a.Id) : null;
    if (ready) tile.prepend(picture(ready));
    tile.addEventListener('click', () => { if (selecting) { pick(a, !picked.has(a.Id)); tile.classList.toggle('picked', picked.has(a.Id)); updateBar(); } else openViewer(n, index); });
    box.append(tile);
    if (!stored.has(a.Id)) { pending.textContent = T(a.Size > HERE_LIMIT ? 'onPc' : 'fromPc'); return; }
    pending.remove(); if (ready) return;
    const named = () => { const name = document.createElement('span'); name.className = 'tile-name'; name.textContent = a.Name; tile.prepend(name); };
    if (image) later.push(async () => { const url = await photoThumb(a); if (turn !== drawing) return; if (url) tile.prepend(picture(url)); else named(); });
    // Videos added on this phone get their picture as they are added, and the PC makes one for its own; this is for
    // a video that came without one. It means reading the whole video once, so very long ones keep a name.
    else if (video && !thumbTried.has(a.Id) && a.Size <= THUMB_LIMIT) later.push(async () => {
      thumbTried.add(a.Id);
      // The picture is kept on this phone only; the PC gets it with the note's next change.
      const own = URL.createObjectURL(await decryptFile(await storedFile(a.Id), a)); let jpeg = null;
      try { jpeg = await videoFrame(own); } catch { } finally { URL.revokeObjectURL(own); }
      if (!jpeg || !n.Attachments.includes(a)) { if (turn === drawing) named(); return; }
      a.Thumb = jpeg;
      if (turn === drawing) tile.prepend(picture(thumbUrl(a.Id, jpeg)));
      if (!n.draft) await persist(n);
    });
    else named();
  });
  for (const w of waiting) if (w.note.Id === n.Id) box.append(w.tile);
  updateBar();
  (async () => { for (const job of later) { if (turn !== drawing) return; try { await job(); } catch { } } })();
}
// One frame of a video as a small JPEG (base64), drawn through a canvas; the PC shows the same picture. Every wait
// is bounded, and the element is emptied whatever happens: a video left with its source holds the clip in memory.
export async function videoFrame(url) {
  const v = document.createElement('video'), wait = ms => new Promise(ok => setTimeout(ok, ms)); v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
  try {
    await new Promise((ok, no) => { v.onloadedmetadata = ok; v.onerror = no; setTimeout(no, 8000); });
    await Promise.race([v.play().catch(() => { }), wait(3000)]);
    await new Promise(ok => { v.onseeked = ok; v.currentTime = Math.min(0.3, (v.duration || 1) / 2); setTimeout(ok, 3000); });
    v.pause();
    const scale = 320 / (v.videoWidth || 320), canvas = document.createElement('canvas');
    canvas.width = 320; canvas.height = Math.max(1, Math.round((v.videoHeight || 180) * scale));
    canvas.getContext('2d').drawImage(v, 0, 0, canvas.width, canvas.height);
    const data = canvas.toDataURL('image/jpeg', 0.7);
    return data.length > 2000 ? data.slice(data.indexOf(',') + 1) : null;
  }
  finally { v.removeAttribute('src'); v.load(); }
}
// An attachment as a file to hand over, decrypted now.
async function fileOf(a) {
  if (a.Size > HERE_LIMIT) throw Error(T('tooBigHere'));
  const encrypted = await storedFile(a.Id); if (!encrypted) throw Error(T('fromPc'));
  return new File([await decryptFile(encrypted, a)], a.Name, { type: a.MediaType });
}
export function shareFiles(files) {
  if (files.length && navigator.canShare?.({ files })) navigator.share({ files }).catch(() => {});
  else for (const f of files) { const link = document.createElement('a'); link.href = URL.createObjectURL(f); link.download = f.name; link.click(); }
}
// Save or share attachments (with the note's text when a note is given): the phone's share sheet, where "Save N
// Images" puts them in the camera roll. The sheet only opens straight from a tap, so files not decrypted yet are
// made ready first and then offered with a second tap. In select mode they are made ready as they are picked.
export async function shareAttachments(list, note = null) {
  const go = files => note ? shareText(note, files) : shareFiles(files);
  if (list.every(a => prepared.has(a.Id))) return go(list.map(a => prepared.get(a.Id)));
  if (list.length > 1 && list.reduce((sum, a) => sum + a.Size, 0) > SHARE_LIMIT) { toast(T('tooMuchAtOnce')); return; }
  toast(T('preparing'));
  const files = []; for (const a of list) files.push(prepared.get(a.Id) ?? await fileOf(a));
  sheet(T('readyToShare', files.length), [{ label: T('saveShare'), run: () => go(files) }]);
}
async function removeFiles(n, ids) { n.Attachments = n.Attachments.filter(x => !ids.includes(x.Id)); touch(n); await localSave(n, true); await sweep(); await renderAttachments(n); }

// ---------- select mode: pick tiles, then save or remove them together ----------
export function selectAttachments(on) {
  selecting = on; picked.clear(); prepared.clear();
  $('attachBar').hidden = !on; $('editorBar').hidden = on || !!S.current?.Deleted; $('share').hidden = $('noteMore').hidden = on || !!S.current?.Deleted; $('attachDone').hidden = !on;
  $('attachments').classList.toggle('selecting', on);
  paintPicked(); updateBar();
}
// A picked file is decrypted there and then (one after another, up to what the share sheet takes at once), so that
// "Save" can open the share sheet with the very tap that asks for it.
function pick(a, on) {
  if (!on) { picked.delete(a.Id); prepared.delete(a.Id); return; }
  picked.add(a.Id); if (!stored.has(a.Id) || a.Size > HERE_LIMIT) return;
  line = line.then(async () => {
    if (!picked.has(a.Id) || prepared.has(a.Id)) return;
    if ([...prepared.values()].reduce((sum, f) => sum + f.size, 0) + a.Size > SHARE_LIMIT) return;
    const file = await fileOf(a); if (picked.has(a.Id)) prepared.set(a.Id, file);
  }).catch(() => { });
}
function paintPicked() { [...$('attachments').children].forEach((tile, i) => tile.classList.toggle('picked', picked.has(S.current?.Attachments[i]?.Id))); }
const here = () => S.current ? storedOf(S.current) : [];
function updateBar() {
  const n = S.current, all = here(), ready = all.filter(a => picked.has(a.Id));
  $('attachHead').hidden = selecting || !n || n.Deleted || all.length === 0; $('attachCount').textContent = n ? T('attachmentsCount', n.Attachments.length) : '';
  $('attachAll').textContent = ready.length === all.length && all.length > 0 ? T('deselectAll') : T('selectAll');
  $('attachShare').textContent = T('saveSelected', ready.length); $('attachShare').disabled = ready.length === 0;
  $('attachRemove').textContent = T('removeSelected', picked.size); $('attachRemove').disabled = picked.size === 0;
}
$('attachSelect').addEventListener('click', () => { document.activeElement?.blur(); selectAttachments(true); });
$('attachAll').addEventListener('click', () => { const all = here(); if (all.every(a => picked.has(a.Id))) { picked.clear(); prepared.clear(); } else for (const a of all) pick(a, true); paintPicked(); updateBar(); });
$('attachShare').addEventListener('click', () => quietly(shareAttachments(here().filter(a => picked.has(a.Id)))));
$('attachRemove').addEventListener('click', () => { const n = S.current, ids = [...picked]; sheet(T('removeManyConfirm', ids.length), [{ label: T('removeSelected', ids.length), danger: true, run: () => run(async () => { selectAttachments(false); await removeFiles(n, ids); }) }]); });
$('attachDone').addEventListener('click', () => selectAttachments(false));

// ---------- full-screen viewer: the media, a close button, and save/share and remove actions in the bar ----------
// The file is decrypted when the viewer opens and let go when it closes; a photo's small picture stands in meanwhile.
// That happens beside the work queue, so a long video being opened never keeps a tap waiting.
function openViewer(n, index) {
  const a = n.Attachments[index], turn = ++viewing;
  let file = null, own = null;
  const l = $('lightbox'); l.replaceChildren();
  const bar = document.createElement('div'); bar.className = 'viewer-bar';
  const shut = () => { l.hidden = true; l.replaceChildren(); viewing++; if (own) URL.revokeObjectURL(own); own = file = null; };
  const close = document.createElement('button'); close.className = 'icon-button'; close.setAttribute('aria-label', T('done')); close.innerHTML = ICON.close; close.addEventListener('click', shut);
  const name = document.createElement('span'); name.className = 'viewer-name'; name.textContent = a.Name;
  const share = document.createElement('button'); share.className = 'icon-button'; share.setAttribute('aria-label', T('saveShare')); share.innerHTML = ICON.share; share.disabled = true;
  share.addEventListener('click', () => { if (file) shareFiles([file]); });
  bar.append(close, name, share);
  if (!n.Deleted) {
    const remove = document.createElement('button'); remove.className = 'icon-button danger'; remove.setAttribute('aria-label', T('removeAttachment')); remove.innerHTML = ICON.trash;
    remove.addEventListener('click', () => sheet(a.Name, [{ label: T('removeAttachmentConfirm'), danger: true, run: () => run(async () => { shut(); await removeFiles(n, [a.Id]); }) }]));
    bar.append(remove);
  }
  const stage = document.createElement('div'); stage.className = 'viewer-stage';
  const say = text => { const w = document.createElement('p'); w.className = 'fine'; w.textContent = text; stage.replaceChildren(w); };
  const showMedia = url => {
    if (a.MediaType.startsWith('image/')) { const img = document.createElement('img'); img.src = url; img.alt = a.Name; stage.replaceChildren(img); }
    else if (a.MediaType.startsWith('video/')) { const v = document.createElement('video'); v.src = url; v.controls = true; v.playsInline = true; v.autoplay = true; stage.replaceChildren(v); }
    else say(T('noPreview'));
  };
  if (a.Size > HERE_LIMIT) say(T('tooBigHere'));
  else if (!stored.has(a.Id)) say(T('fromPc'));
  else {
    const small = thumbNow(a.Id);
    if (small) { const img = picture(small); img.className = 'standin'; stage.replaceChildren(img); } else say(T('preparing'));
    fileOf(a).then(f => { if (turn !== viewing) return; file = f; own = URL.createObjectURL(f); share.disabled = false; showMedia(own); }).catch(() => { if (turn === viewing) say(T('cantOpen')); });
  }
  l.append(bar, stage); l.hidden = false;
}
