// Small pictures of photos, for the tiles of a note and the rows of the list. A photo straight from the camera is
// some twelve megapixels; drawn full size into a square the width of a thumb it costs the phone about 50 MB each, and
// a note with a handful of them was enough for iOS to close the app. So each photo is opened once, one at a time,
// drawn small, and that small picture is kept on the phone ("thumbs"); from then on nothing else is read for a tile.
import { decryptFile } from './crypto.js';
import { get, put, storedFile } from './store.js';

const SIDE = 330, TOO_BIG = 80 * 1048576;   // the short side in pixels (a tile at 3x); photos above this keep their name
const urls = new Map(), failed = new Set();
let line = Promise.resolve();               // one photo at a time

// A photo (Blob or File) as a small JPEG, or null when this phone cannot draw it. Never waits longer than 15 s.
export const shrink = blob => redraw(blob, (w, h) => Math.min(1, SIDE / Math.min(w, h), SIDE * 4 / Math.max(w, h)), 0.8);   // the short side fills a tile; a panorama's long side is held to four
// A photo as a JPEG File of the same size in pixels; null when it cannot be drawn that large.
export async function toJpeg(file) { const b = await redraw(file, () => 1, 0.92); return b && new File([b], file.name.replace(/\.hei[cf]$/i, '') + '.jpg', { type: 'image/jpeg' }); }
async function redraw(blob, scaleOf, quality) {
  const url = URL.createObjectURL(blob), img = new Image(), canvas = document.createElement('canvas');
  try {
    await new Promise((ok, no) => { img.onload = ok; img.onerror = no; setTimeout(no, 15000); img.src = url; });
    const w = img.naturalWidth, h = img.naturalHeight; if (!w || !h) return null;
    const scale = scaleOf(w, h);
    canvas.width = Math.max(1, Math.round(w * scale)); canvas.height = Math.max(1, Math.round(h * scale));
    const g = canvas.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, canvas.width, canvas.height); g.drawImage(img, 0, 0, canvas.width, canvas.height);
    // A canvas larger than the phone allows stays empty without a word.
    if (g.getImageData(canvas.width - 1, canvas.height - 1, 1, 1).data[3] !== 255) return null;
    return await new Promise(ok => canvas.toBlob(ok, 'image/jpeg', quality));
  } catch { return null; }
  finally { img.onload = img.onerror = null; img.removeAttribute('src'); URL.revokeObjectURL(url); canvas.width = canvas.height = 0; }
}
// The small picture of a photo this phone has just been given, kept before the photo itself is even encrypted.
export async function keepThumb(id, small) { await put('thumbs', id, small); urls.set(id, URL.createObjectURL(small)); }
export const thumbNow = id => urls.get(id);
// The address of an attachment's small picture: at once if it was shown before, otherwise made (once) from the photo.
// null while the photo is not on this phone, or when it cannot be drawn.
export function photoThumb(a) {
  if (urls.has(a.Id) || failed.has(a.Id)) return Promise.resolve(urls.get(a.Id) ?? null);
  const job = line.then(async () => {
    if (urls.has(a.Id)) return urls.get(a.Id);
    let small = await get('thumbs', a.Id);
    if (!small) {
      const encrypted = a.Size <= TOO_BIG ? await storedFile(a.Id) : null; if (!encrypted) return null;
      small = await shrink(await decryptFile(encrypted, a));
      if (!small) { failed.add(a.Id); return null; }
      await put('thumbs', a.Id, small);
    }
    urls.set(a.Id, URL.createObjectURL(small)); return urls.get(a.Id);
  }).catch(() => null);
  line = job; return job;
}
