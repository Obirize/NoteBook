// What every part of the phone app shares: the notes in memory, the open note, which folder the list shows, and
// the selection. Modules import this object and change it in place; nothing else holds app state.
import { T } from './lang.js';

export const $ = x => document.getElementById(x);
// The largest file a note takes, and the largest one this phone keeps and opens. Opening means decrypting the whole
// file into memory, so anything bigger only passes through the phone on its way to the PC.
export const MAX_FILE = 4 * 1024 * 1024 * 1024, HERE_LIMIT = 300 * 1024 * 1024;

export const S = {
  db: null, keys: null, device: null,
  notes: [], purges: [],
  version: 0,                   // goes up with every change to the notes; the list redraws only when it is behind
  pending: new Set(),            // ids of notes the PC has not acknowledged yet (mirrors the "pending" store)
  current: null,                 // the note open in the editor
  folder: 'all',                 // 'all' | 'archive' | 'trash'
  selecting: false, selected: new Set(),
};
export const inTrash = () => S.folder === 'trash';
export const inArchive = () => S.folder === 'archive';
// Which of the three lists a note belongs to: the main list, the archive, or Recently Deleted.
export const inFolder = n => inTrash() ? n.Deleted : !n.Deleted && !!n.Archived === inArchive();
export const folderTitle = () => inTrash() ? T('recentlyDeleted') : inArchive() ? T('archive') : T('notes');
export const isEmpty = n => !n.Title.trim() && !n.Text.trim() && n.Attachments.length === 0;
