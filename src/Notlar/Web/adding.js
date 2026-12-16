// Adding photos and videos from the camera roll. Each picked file shows at once as a tile turning a spinner, and is
// then encrypted a megabyte at a time straight into storage: a two-hour video takes no more memory than a photo.
// This runs beside the work queue (taps keep working through a long video); only the last step, putting the file
// into its note, takes its turn there. One file that fails does not stop the others, and what failed stays on
// screen until dismissed. What happened is also told to the PC's sync log, the only place it can be read later.
import { encryptTo, id } from './crypto.js';
import { T } from './lang.js';
import { S, $, MAX_FILE, HERE_LIMIT } from './state.js';
import { run, toast, sheet, awake, fmt } from './ui.js';
import { put, touch, pieceWriter, dropPieces, room, keep } from './store.js';
import { localSave, isReady, report } from './sync.js';
import { commitDraft } from './editor.js';
import { renderAttachments, waiting, thumbTried, videoFrame, markSending } from './attachments.js';
import { shrink, toJpeg, keepThumb } from './thumbs.js';

const MB = 1048576, LONG = 100 * MB, mb = n => (n / MB).toFixed(1);
const about = file => `${file.type || file.name.match(/\.[a-z0-9]+$/i)?.[0] || '?'} ${mb(file.size)} MB`;
let line = Promise.resolve();

async function add(n, w) {
  const { tile } = w, aid = id(); let { file } = w;
  if (file.size > MAX_FILE) throw Error(T('tooLarge'));
  if (!/^(image|video)\//.test(file.type) && !/\.(heic|heif|mov|mp4|m4v|jpe?g|png|gif|webp)$/i.test(file.name)) throw Error(T('pickMedia'));
  if (file.size + 16 * MB > await room()) throw Error(T('noRoom'));
  if (file.size > 20 * MB) toast(T('encrypting', mb(file.size)));
  keep.add(aid);
  try {
    // With that setting photos come as HEIC too, which Windows shows only with a paid add-on: those become JPEG here.
    if (/^image\/hei[cf]/.test(file.type) || /\.hei[cf]$/i.test(file.name)) file = await toJpeg(file) ?? file;
    // A photo's small picture comes first: it is what the tile shows from here on.
    const small = /^video\//.test(file.type) || /\.(mov|mp4|m4v)$/i.test(file.name) ? null : await shrink(file);
    if (small) { const img = document.createElement('img'); img.alt = ''; img.src = URL.createObjectURL(small); img.onload = () => URL.revokeObjectURL(img.src); tile.prepend(img); }
    const writer = pieceWriter(aid); let meta;
    try {
      meta = await encryptTo(file, aid, piece => writer.write(piece), done => { if (file.size > 20 * MB) tile.dataset.progress = fmt.percent.format(done / file.size); });
      await put('files', aid, { parts: await writer.end() });
    } catch (e) { await dropPieces(aid).catch(() => { }); throw e?.name === 'QuotaExceededError' ? Error(T('noRoom')) : e?.name === 'NotReadableError' || e?.name === 'NotFoundError' ? Error(T('cantOpen')) : e; }
    // The picture of a video is made here, while the file itself is at hand: no decryption needed for it later.
    // A video too large to stay on the phone is left alone (playing from so large a file has closed the app on
    // iOS); the PC makes its picture once the video is there.
    if (meta.MediaType.startsWith('video/') && file.size <= HERE_LIMIT) {
      const url = URL.createObjectURL(file);
      try { meta.Thumb = await videoFrame(url); } catch { } finally { URL.revokeObjectURL(url); }
      thumbTried.add(aid);
    }
    if (small) await keepThumb(aid, small);
    let saved = false;
    await run(async () => {
      // With the PC there, the file goes to it right away (it asks for it along with the note): the spinner stays.
      // The PC's answer to an earlier file may have replaced the note's object meanwhile: the one in use now gets it.
      const note = S.notes.find(x => x.Id === n.Id) ?? n;
      if (note.Deleted || (!note.draft && !S.notes.includes(note))) return;
      if (isReady()) markSending([aid], true);
      await commitDraft(note); note.Attachments.push(meta); touch(note);
      waiting.delete(w); tile.remove();
      if (S.current === note) await renderAttachments(note);
      await localSave(note, true); saved = true;
    });
    if (!saved) throw Error(T('storage'));
  } finally { keep.delete(aid); }
}

// Whether the page was closed by iOS while the photo picker was open is worth knowing: nothing else explains a pick
// after which nothing happens. The mark is set on the way into the picker and cleared by whatever follows it.
const picking = on => { try { if (on) localStorage.setItem('picking', Date.now()); else localStorage.removeItem('picking'); } catch { } };
let restarted = false;
try { const since = +localStorage.getItem('picking'); restarted = !!since && Date.now() - since < 600000; if (restarted) report('the app restarted while the photo picker was open'); } catch { }
picking(false);

// Photos hands a video over only after re-encoding it, which takes minutes for a large one, shows nothing but a small
// circle, and often ends with iOS closing the app. Its own setting "Format: Current" turns that off, and the phone
// remembers it. A page cannot set it, so the way there is shown once, and again after a pick that ended badly.
const APPLE = /iPhone|iPad|iPod/.test(navigator.userAgent);
const hinted = on => { try { if (on == null) return !!localStorage.getItem('formatHint'); if (on) localStorage.setItem('formatHint', '1'); else localStorage.removeItem('formatHint'); } catch { return true; } };
let opened = 0;
if (restarted) hinted(false);
function choose() {
  picking(true); setTimeout(() => document.addEventListener('touchstart', () => picking(false), { once: true, passive: true }), 1000);
  opened = Date.now(); report('picker opened'); $('files').click();
}
$('attach').addEventListener('click', () => {
  if (!S.current || S.current.Deleted) return;
  if (APPLE && !hinted()) sheet(T('videoHint'), [{ label: T('goOn'), run: () => { hinted(true); choose(); } }]); else choose();
});
$('files').addEventListener('cancel', () => { picking(false); const s = Math.round((Date.now() - opened) / 1000); report('picker closed without a file after ' + s + ' s'); if (s > 40) hinted(false); });
$('files').addEventListener('change', () => {
  const files = [...$('files').files], n = S.current; $('files').value = ''; picking(false);
  report(`picked ${files.length}: ${files.slice(0, 6).map(about).join(', ')}`);
  if (!n || n.Deleted || !files.length) return;
  const mine = files.map(file => { const tile = document.createElement('div'); tile.className = 'tile busy'; const w = { note: n, tile, file }; waiting.add(w); $('attachments').append(tile); return w; });
  awake(true);
  line = line.then(async () => {
    const failed = []; let long = false;
    for (const w of mine) {
      const started = Date.now();
      try { await add(n, w); long ||= w.file.size > LONG; if (w.file.size > LONG) report(`added ${about(w.file)} in ${Math.round((Date.now() - started) / 1000)} s`); }
      catch (e) { console.error(e); const why = e?.message || T('failed'); failed.push(w.file.name + ' — ' + why); report(`not added: ${about(w.file)}: ${e?.name || ''} ${why}`); }
      finally { waiting.delete(w); w.tile.remove(); }
    }
    if (failed.length) sheet(T('notAdded') + '\n\n' + failed.join('\n'), []);
    else toast(T(long ? 'keepOpen' : 'attachmentSaved'));
  }).finally(() => awake(false));
});
