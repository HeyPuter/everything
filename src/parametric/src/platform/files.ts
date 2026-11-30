// Part files. Every open document has a location:
//   { type: 'cloud', path }  a .parametric file in the user's Puter storage
//   { type: 'local', id }    a file in this browser's private storage (OPFS)
// Signed-in users save to the cloud by default; anyone can work signed out
// with browser storage and import or download files at any time.
// Files never go into the key-value store.

import { cloudAvailable, isMissing, puter, toMs } from './puter';

export const EXT = '.parametric';
/** Files that open as an imported body rather than as a part document. */
export const IMPORT_EXTS = ['.step', '.stp', '.igs', '.iges', '.sldprt'];
export const isStepFile = (name: string) => /\.(step|stp)$/i.test(name);
export const isIgesFile = (name: string) => /\.(igs|iges)$/i.test(name);
export const isSolidWorksFile = (name: string) => /\.(sldprt|sldasm|slddrw)$/i.test(name);
export const CLOUD_DIR = 'Parts';
/** A part file's name, whatever the case of its extension. */
export const isPartFile = (name: string) => name.toLowerCase().endsWith(EXT);
const LOCAL_DIR = 'parametric-parts';
const LOCAL_INDEX = 'parametric:local-parts';
const RECENT_KEY = 'parametric:recent';
const NO_LOCAL_STORAGE = 'This browser cannot store parts locally. Download the part or sign in to save it to your Puter cloud.';

export type Location = { type: 'cloud'; path: string } | { type: 'local'; id: string };

export interface FileEntry {
  name: string;
  location: Location;
  modified: number;
  size?: number | null;
}

/**
 * A name usable as a file name: no path or reserved characters, no control
 * characters (tabs and line breaks become spaces), at most 120 characters,
 * counted as characters so a cut never splits an emoji in half.
 */
export const safeName = (name: string) =>
  Array.from((name || 'Untitled').replace(/\s+/g, ' ').replace(/[\x00-\x1f\x7f-\x9f]+/g, '').replace(/[\\/:*?"<>|]+/g, '-').trim()).slice(0, 120).join('').trim() || 'Untitled';

// ---- Local (OPFS) ----

async function opfsDir(): Promise<FileSystemDirectoryHandle | null> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return null;
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(LOCAL_DIR, { create: true });
  } catch {
    return null;
  }
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const nonempty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const finiteNumber = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : 0;

function readIndex(): { id: string; name: string; modified: number; size: number }[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(LOCAL_INDEX) || '[]');
    const rows: { id: string; name: string; modified: number; size: number }[] = [];
    for (const p of Array.isArray(v) ? v : []) {
      // One damaged metadata row must not hide all the user's other files or
      // make the index update throw after a successful file write.
      if (!record(p) || !nonempty(p.id) || typeof p.name !== 'string') continue;
      rows.push({ id: p.id, name: p.name, modified: finiteNumber(p.modified), size: Math.max(0, finiteNumber(p.size)) });
    }
    return rows;
  } catch {
    return [];
  }
}

function writeIndex(list: unknown[]) {
  storeLocally(LOCAL_INDEX, JSON.stringify(list));
}

/**
 * Stores a small value in localStorage. Recovery copies written by closing
 * tabs (see writeRecoveryOnUnload) only add the last seconds to the copies in
 * browser storage: when the origin's quota is reached they give way, so the
 * list of parts, the recent parts and the preferences are always written.
 */
export function storeLocally(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    try {
      for (const k of unloadKeys()) localStorage.removeItem(k);
      localStorage.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  }
}

function unloadKeys(): string[] {
  const keys: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k?.startsWith(UNLOAD_PREFIX)) keys.push(k);
  }
  return keys;
}

export const localAvailable = async () => !!(await opfsDir());

async function writeFile(dir: FileSystemDirectoryHandle, name: string, text: string) {
  const fh = await dir.getFileHandle(name, { create: true });
  if (typeof fh.createWritable !== 'function') return writeInWorker(name, text);
  const w = await fh.createWritable();
  try {
    await w.write(text);
    await w.close();
  } catch (e) {
    // The file keeps its old contents; drop the half-written copy and its storage.
    await w.abort().catch(() => {});
    throw e;
  }
}

// Safari before 26 reads browser storage from the page but writes it only
// from a worker (see opfs-writer.ts).
let writer: Worker | null = null;
let writeRequests = 0;
const pendingWrites = new Map<number, { resolve: () => void; reject: (e: Error) => void }>();

function writeInWorker(name: string, text: string): Promise<void> {
  if (typeof Worker !== 'function') return Promise.reject(new Error(NO_LOCAL_STORAGE));
  if (!writer) {
    writer = new Worker(new URL('./opfs-writer.ts', import.meta.url), { type: 'module', name: 'storage' });
    writer.onmessage = (e: MessageEvent<{ id: number; ok: boolean; name?: string; message?: string }>) => {
      const req = pendingWrites.get(e.data.id);
      pendingWrites.delete(e.data.id);
      if (!req) return;
      if (e.data.ok) req.resolve();
      else req.reject(Object.assign(new Error(e.data.name === 'TypeError' ? NO_LOCAL_STORAGE : e.data.message || NO_LOCAL_STORAGE), { name: e.data.name ?? 'Error' }));
    };
    // A worker that cannot start fails every write waiting for it.
    writer.onerror = () => {
      for (const req of pendingWrites.values()) req.reject(new Error(NO_LOCAL_STORAGE));
      pendingWrites.clear();
      writer = null;
    };
  }
  const id = ++writeRequests;
  const w = writer;
  return new Promise<void>((resolve, reject) => {
    pendingWrites.set(id, { resolve, reject });
    w.postMessage({ id, dir: LOCAL_DIR, name, text });
  });
}

async function localWrite(id: string, name: string, text: string) {
  const dir = await opfsDir();
  if (!dir) throw new Error(NO_LOCAL_STORAGE);
  await writeFile(dir, `${id}${EXT}`, text);
  const list = readIndex().filter((p) => p.id !== id);
  list.unshift({ id, name, modified: Date.now(), size: text.length });
  writeIndex(list);
  keepStorage();
}

let persistAsked = false;
/**
 * Asks once for this site's storage to be kept: otherwise the browser may
 * clear it when the device runs short of space, and the parts in it with it.
 */
function keepStorage() {
  if (persistAsked) return;
  persistAsked = true;
  const storage = typeof navigator === 'undefined' ? undefined : navigator.storage;
  if (typeof storage?.persist !== 'function') return;
  void Promise.resolve(storage.persisted?.())
    .then((kept) => (kept ? true : storage.persist()))
    .catch(() => {});
}

async function localRead(id: string): Promise<string> {
  const dir = await opfsDir();
  if (!dir) throw new Error('Browser storage is not available.');
  const fh = await dir.getFileHandle(`${id}${EXT}`);
  return (await fh.getFile()).text();
}

async function localDelete(id: string) {
  const dir = await opfsDir();
  if (!dir) throw new Error('Browser storage is not available.');
  try {
    await dir.removeEntry(`${id}${EXT}`);
  } catch (e) {
    // Only a missing file counts as already deleted. Other failures must keep
    // the part discoverable so the user can retry or download it.
    if (!isMissing(e)) throw e;
  }
  writeIndex(readIndex().filter((p) => p.id !== id));
}

// ---- Cloud (Puter FS) ----

async function cloudWrite(path: string, text: string, isNew: boolean) {
  const fs = puter()?.fs;
  if (!fs) throw new Error('Puter storage is not available.');
  // Signed out (in another tab, say): writing would open Puter's sign-in instead.
  if (!cloudAvailable()) throw new Error('Sign in to Puter to save this part to your cloud, or use Save As to keep it in this browser.');
  const data = new Blob([text], { type: 'application/json' });
  // A new part never replaces a file another tab created under the same name meanwhile.
  return fs.write(path, data, isNew ? { overwrite: false, dedupeName: true, createMissingParents: true } : { overwrite: true, createMissingParents: true });
}

/** One saved version of a cloud file: it changes whenever anyone saves the file. */
export interface FileVersion { modified: number; size: number | null }

export const versionOf = (item?: { modified?: number; size?: number | null } | null): FileVersion | null =>
  item && typeof item.modified === 'number' && Number.isFinite(item.modified) && item.modified > 0
    ? { modified: toMs(item.modified), size: typeof item.size === 'number' ? item.size : null } : null;

export const versionChanged = (now: FileVersion, then: FileVersion) =>
  now.modified !== then.modified || (now.size != null && then.size != null && now.size !== then.size);

/**
 * A cloud file's current version: null when the file no longer exists,
 * undefined when it could not be checked (offline, say), so callers go ahead.
 */
export async function cloudVersion(path: string): Promise<FileVersion | null | undefined> {
  const entry = await cloudEntry(path);
  return entry === null ? null : entry?.version ?? undefined;
}

/**
 * A cloud file's full path (a path from the home folder, ~/..., spelled out)
 * and current version; null when it no longer exists, undefined when it could not be checked.
 */
export async function cloudEntry(path: string): Promise<{ path: string; version: FileVersion | null } | null | undefined> {
  const fs = puter()?.fs;
  if (!fs?.stat || !cloudAvailable()) return undefined;
  try {
    const item = await fs.stat(path);
    return { path: typeof item?.path === 'string' && item.path.startsWith('/') ? item.path : path, version: versionOf(item) };
  } catch (e) {
    return isMissing(e) ? null : undefined;
  }
}

async function cloudRead(path: string): Promise<string> {
  const p = puter();
  if (!p?.fs) throw new Error('Puter is not available right now. Check your connection and try again.');
  if (!cloudAvailable()) throw new Error('Sign in to Puter to open parts saved in your cloud.');
  const blob = await p.fs.read(path);
  return blob.text();
}

/** A free path for a new cloud part named `name`. */
export async function uniqueCloudPath(name: string): Promise<string> {
  const fs = puter()!.fs;
  const base = safeName(name);
  let existing = new Set<string>();
  try {
    const items = await fs.readdir(CLOUD_DIR);
    existing = new Set(items.map((i) => i.name.toLowerCase()));
  } catch (err) {
    if (!isMissing(err)) throw err;
  }
  let n = 1;
  let file = `${base}${EXT}`;
  while (existing.has(file.toLowerCase())) file = `${base} (${++n})${EXT}`;
  return `${CLOUD_DIR}/${file}`;
}

// ---- Public API ----

export async function newLocation(name: string): Promise<Location> {
  if (cloudAvailable()) return { type: 'cloud', path: await uniqueCloudPath(name) };
  return newLocalLocation();
}

/** A new file in this browser's storage. */
export function newLocalLocation(): Location {
  const existing = new Set(readIndex().map((p) => p.id));
  let id: string;
  do {
    id = `part-${crypto.getRandomValues(new Uint32Array(4)).join('-')}`;
  } while (existing.has(id));
  return { type: 'local', id };
}

/** Writes a part's JSON text. Returns the (possibly updated) location. */
export async function saveText(location: Location, name: string, text: string): Promise<Location> {
  return (await savePart(location, name, text)).location;
}

/**
 * Writes a part's JSON text; `isNew` for a file that does not exist yet. Returns
 * where it was written (a new cloud file can get a free name) and, for a cloud
 * file, the version written.
 */
export async function savePart(location: Location, name: string, text: string, isNew = false): Promise<{ location: Location; version: FileVersion | null }> {
  if (location.type === 'cloud') {
    const item = await cloudWrite(location.path, text, isNew);
    const loc: Location = { type: 'cloud', path: item?.path || location.path };
    rememberRecent({ location: loc, name });
    announceSaved(loc);
    return { location: loc, version: versionOf(item) ?? (await cloudVersion(loc.path)) ?? null };
  }
  await localWrite(location.id, name, text);
  rememberRecent({ location, name });
  announceSaved(location);
  return { location, version: null };
}

// ---- Saves made in other tabs of this browser ----
// A tab that still has an older version of the same part open must not
// silently replace the newer file when it saves.

const savesChannel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('parametric-saves') : null;

// ---- The list of parts changed (a save, rename or delete here or in another tab) ----

const partsListeners = new Set<() => void>();

/** Calls `fn` after a part is saved, renamed or deleted (in this tab or another). Returns an unsubscribe. */
export function onPartsChanged(fn: () => void): () => void {
  partsListeners.add(fn);
  return () => partsListeners.delete(fn);
}

function partsChanged() {
  for (const fn of partsListeners) fn();
}

/** The parts the user can open changed as a whole (signed in or out): lists show them again. */
export const accountPartsChanged = () => partsChanged();
savesChannel?.addEventListener('message', () => partsChanged());

export function announceSaved(location: Location) {
  partsChanged();
  try {
    savesChannel?.postMessage({ type: 'saved', location });
  } catch {
    /* other tabs are not told */
  }
}

const messageLocation = (loc: unknown): Location | null =>
  !record(loc) ? null
    : loc.type === 'cloud' && nonempty(loc.path) ? { type: 'cloud', path: loc.path }
      : loc.type === 'local' && nonempty(loc.id) ? { type: 'local', id: loc.id } : null;

/** Calls `fn` when another tab of this browser saves a part. */
export function onSavedElsewhere(fn: (location: Location) => void) {
  savesChannel?.addEventListener('message', (e: MessageEvent) => {
    const loc = record(e.data) && e.data.type === 'saved' ? messageLocation(e.data.location) : null;
    if (loc) fn(loc);
  });
}

/** Calls `fn` when another tab of this browser renames a cloud part's file. */
export function onRenamedElsewhere(fn: (from: Location, to: Location, name: string) => void) {
  savesChannel?.addEventListener('message', (e: MessageEvent) => {
    if (!record(e.data) || e.data.type !== 'renamed' || !nonempty(e.data.name)) return;
    const from = messageLocation(e.data.from), to = messageLocation(e.data.to);
    if (from && to) fn(from, to, e.data.name);
  });
}

export async function loadText(location: Location): Promise<string> {
  return location.type === 'cloud' ? cloudRead(location.path) : localRead(location.id);
}

/** A part's text and, for a cloud file, the version read (null when it could not be checked). */
export async function loadPart(location: Location): Promise<{ text: string; version: FileVersion | null }> {
  if (location.type !== 'cloud') return { text: await localRead(location.id), version: null };
  // Asked first: a save landing between the two reads the safe way, as a change to confirm.
  const version = cloudVersion(location.path);
  const text = await cloudRead(location.path);
  return { text, version: (await version) ?? null };
}

/**
 * Moves a cloud part to the user's Puter Trash, where it can be restored from
 * (delete would remove it for good). Puter records where it came from.
 */
async function trashCloud(path: string) {
  const fs = puter()!.fs;
  if (typeof fs.move !== 'function') return fs.delete(path);
  // A name given skips the SDK's check of the destination. Puter gives a part
  // whose name is in the Trash already a free one ("Bracket (1).parametric")
  // and records where it came from, as for the desktop's own Delete.
  try {
    await fs.move(path, '~/Trash', { newName: path.split('/').pop(), dedupeName: true });
  } catch (e) {
    if (!isMissing(e)) throw e;
    // Gone already (deleted elsewhere): it is deleted. Otherwise the Trash is
    // missing, and the part stays rather than being deleted for good.
    const left = await cloudEntry(path);
    if (left === null) return;
    throw new Error('The part was not deleted: your Puter Trash could not be found.');
  }
}

export async function deletePart(location: Location) {
  if (location.type === 'cloud') await trashCloud(location.path);
  else await localDelete(location.id);
  forgetRecent(location);
  partsChanged();
  for (const fn of deletedListeners) fn(location);
  try {
    savesChannel?.postMessage({ type: 'deleted', location });
  } catch {
    /* other tabs are not told */
  }
}

const deletedListeners = new Set<(location: Location) => void>();

/** Calls `fn` when a part is deleted, in this tab or another tab of this browser. */
export function onPartDeleted(fn: (location: Location) => void) {
  deletedListeners.add(fn);
  savesChannel?.addEventListener('message', (e: MessageEvent) => {
    const loc = record(e.data) && e.data.type === 'deleted' ? messageLocation(e.data.location) : null;
    if (loc) fn(loc);
  });
}

export async function renameCloud(location: Location & { type: 'cloud' }, newName: string): Promise<Location> {
  return (await renameCloudPart(location, newName)).location;
}

/** Renames a cloud part's file; returns its new location and version. */
export async function renameCloudPart(location: Location & { type: 'cloud' }, newName: string): Promise<{ location: Location; version: FileVersion | null }> {
  if (!cloudAvailable()) throw new Error('Sign in to Puter to rename parts saved in your cloud.');
  const item = await puter()!.fs.rename(location.path, `${safeName(newName)}${EXT}`);
  const renamed: Location = { type: 'cloud', path: item?.path || location.path.replace(/[^/]+$/, `${safeName(newName)}${EXT}`) };
  partsChanged();
  // Another tab with the part open would otherwise save it under its old name again.
  try {
    savesChannel?.postMessage({ type: 'renamed', from: location, to: renamed, name: safeName(newName) });
  } catch {
    /* other tabs are not told */
  }
  return { location: renamed, version: versionOf(item) };
}

/**
 * Parts the user can open: cloud folder listing plus browser storage. When
 * the cloud cannot be listed (offline, say), the parts in this browser are
 * still returned and `onCloudError` is told why the cloud ones are missing.
 */
export async function listParts(onCloudError?: (err: unknown) => void): Promise<FileEntry[]> {
  const out: FileEntry[] = [];
  if (cloudAvailable()) {
    try {
      const items = await puter()!.fs.readdir(CLOUD_DIR);
      for (const it of items) {
        // Renamed on the desktop, a part's extension can be in capitals.
        if (it.is_dir || it.isDir || !isPartFile(it.name)) continue;
        out.push({ name: it.name.slice(0, -EXT.length), location: { type: 'cloud', path: it.path }, modified: toMs(it.modified), size: it.size });
      }
    } catch (err) {
      if (!isMissing(err)) onCloudError?.(err);
    }
  }
  for (const p of await localParts()) out.push({ name: p.name, location: { type: 'local', id: p.id }, modified: p.modified, size: p.size });
  out.sort((a, b) => (b.modified || 0) - (a.modified || 0));
  return out;
}

/**
 * The parts kept in this browser: its list of them, and any part file in
 * browser storage the list lacks (a list that could not be written, say), so
 * a saved part never becomes impossible to find. Those join the list.
 */
async function localParts() {
  const index = readIndex();
  const dir = await opfsDir();
  if (!dir) return index;
  const known = new Set(index.map((p) => p.id));
  const found: typeof index = [];
  try {
    for await (const [file, handle] of (dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
      const m = /^(part-[\w-]+)\.parametric$/.exec(file);
      if (!m || known.has(m[1]) || handle.kind !== 'file') continue;
      const f = await (handle as FileSystemFileHandle).getFile();
      if (!f.size) continue;
      let name = 'Untitled';
      try {
        const parsed = JSON.parse(await f.text()) as { name?: unknown };
        if (typeof parsed?.name === 'string' && parsed.name) name = parsed.name;
      } catch {
        /* listed all the same: opening it says what is wrong */
      }
      found.push({ id: m[1], name, modified: f.lastModified, size: f.size });
    }
  } catch {
    return index;
  }
  if (found.length) writeIndex([...index, ...found]);
  return [...index, ...found];
}

/** The part name a cloud file's name gives ('' for parts kept in this browser). */
export const partFileName = (loc: Location) => (loc.type === 'cloud' ? (loc.path.split('/').pop() ?? '').replace(/\.(parametric|json)$/i, '') : '');

/** The names of the parts listed in this browser. */
export const localPartNames = () => readIndex().map((p) => p.name);

/** The browser-storage listing of a part kept in this browser. */
export const readIndexEntry = (id: string) => readIndex().find((p) => p.id === id) ?? null;

export const sameLocation = (a?: Location | null, b?: Location | null) =>
  !!a && !!b && a.type === b.type && (a.type === 'cloud' ? a.path === (b as { path: string }).path : a.id === (b as { id: string }).id);

export function recentParts(): { location: Location; name: string; opened: number }[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    const rows: { location: Location; name: string; opened: number }[] = [];
    for (const p of Array.isArray(v) ? v : []) {
      if (!record(p) || typeof p.name !== 'string' || !record(p.location)) continue;
      const loc = p.location;
      const location: Location | null = loc.type === 'cloud' && nonempty(loc.path) ? { type: 'cloud', path: loc.path }
        : loc.type === 'local' && nonempty(loc.id) ? { type: 'local', id: loc.id } : null;
      if (location) rows.push({ location, name: p.name, opened: finiteNumber(p.opened) });
    }
    return rows;
  } catch {
    return [];
  }
}

export function rememberRecent({ location, name }: { location: Location; name: string }) {
  const list = recentParts().filter((r) => !sameLocation(r.location, location));
  list.unshift({ location, name, opened: Date.now() });
  storeLocally(RECENT_KEY, JSON.stringify(list.slice(0, 12)));
}

export function forgetRecent(location: Location) {
  try {
    storeLocally(RECENT_KEY, JSON.stringify(recentParts().filter((r) => !sameLocation(r.location, location))));
  } catch {
    /* storage unavailable */
  }
}

export const locationLabel = (loc?: Location | null) =>
  !loc ? 'Not saved' : loc.type === 'cloud' ? loc.path.replace(/^.*\/AppData\/[^/]+\//, '') : 'This browser';

/** Opens a file chosen from Puter storage: a part, or a STEP, IGES or SolidWorks file to import. */
export async function pickCloudFile(): Promise<{ blob: Blob; fileName: string; location: Location; name: string; version: FileVersion | null } | null> {
  const p = puter();
  if (!p?.ui?.showOpenFilePicker) return null;
  const pick = p.ui.showOpenFilePicker({ accept: [EXT, '.json', ...IMPORT_EXTS], path: `%appdata%/${CLOUD_DIR}` });
  const item = await (pick?.undefinedOnCancel ?? pick);
  if (!item) return null;
  const file = Array.isArray(item) ? item[0] : item;
  const blob = await file.read!();
  return { blob, fileName: file.name, location: { type: 'cloud', path: file.path }, name: file.name.replace(/\.(parametric|json)$/i, ''), version: versionOf(file) };
}

/** Save As into a user-chosen Puter folder. */
export async function pickCloudSave(text: string, name: string): Promise<{ location: Location & { type: 'cloud' }; version: FileVersion | null } | null> {
  const p = puter();
  if (!p?.ui?.showSaveFilePicker) return null;
  const pick = p.ui.showSaveFilePicker(new Blob([text], { type: 'application/json' }), `${safeName(name)}${EXT}`);
  const item = await (pick?.undefinedOnCancel ?? pick);
  if (!item) return null;
  const location = { type: 'cloud' as const, path: item.path };
  announceSaved(location);
  return { location, version: versionOf(item) ?? (await cloudVersion(item.path)) ?? null };
}

/** File types for a file input: the extensions, plus the media types they are known by. */
export function acceptList(exts: string[]): string {
  const types = new Set<string>(exts);
  for (const ext of exts) {
    if (ext === EXT || ext === '.json') types.add('application/json');
    if (isStepFile(`x${ext}`)) { types.add('model/step'); types.add('application/step'); }
    if (isIgesFile(`x${ext}`)) { types.add('model/iges'); types.add('application/iges'); }
  }
  // iPhone and iPad pickers grey out files of types they do not know
  // (.parametric, .sldprt): there, any file can be picked and is checked after.
  const nav = typeof navigator === 'undefined' ? null : navigator;
  if (nav && (/iPhone|iPad|iPod/.test(nav.userAgent) || (/Macintosh/.test(nav.userAgent) && nav.maxTouchPoints > 1))) types.add('application/octet-stream');
  return [...types].join(',');
}

/** Reads a file from the user's device. */
export function pickDeviceFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.addEventListener('change', () => resolve(input.files?.[0] ?? null));
    input.addEventListener('cancel', () => resolve(null));
    input.click();
  });
}

/** Saves bytes or text to the user's device through a download. */
export function download(data: BlobPart | Blob, filename: string, type = 'application/octet-stream') {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

// ---- Crash recovery: a snapshot of each open tab's unsaved work ----
// Every tab writes its own file and holds a Web Lock named after it while it
// is open, so another tab never offers (or deletes) work that is still open,
// and two tabs never overwrite each other's copy. A copy whose tab is gone
// (closed, crashed, reloaded) is offered when Parametric starts.

const RECOVERY_PREFIX = 'recovery-';
const LOCK_PREFIX = 'parametric-recovery-';
const TAB_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const ownRecovery = `${RECOVERY_PREFIX}${TAB_ID}.json`;

type Locks = {
  request(name: string, cb: (lock: unknown) => Promise<void>): Promise<void>;
  request(name: string, opts: { ifAvailable: boolean }, cb: (lock: unknown) => Promise<void>): Promise<void>;
  query(): Promise<{ held?: { name?: string }[] }>;
};
const locks = (): Locks | undefined => (typeof navigator !== 'undefined' ? (navigator as unknown as { locks?: Locks }).locks : undefined);
// Held until the tab goes away.
void locks()?.request(`${LOCK_PREFIX}${TAB_ID}`, () => new Promise<void>(() => {})).catch(() => {});

// Writes and removals run one at a time, so a removal never races a write in progress.
let recoveryQueue: Promise<unknown> = Promise.resolve();
function queued<T>(fn: () => Promise<T>): Promise<T> {
  const run = recoveryQueue.then(fn, fn);
  recoveryQueue = run.catch(() => {});
  return run;
}

/** True only once the recovery copy has been written and closed successfully. */
export function writeRecovery(text: string): Promise<boolean> {
  return queued(async () => {
    const dir = await opfsDir();
    if (!dir) return false;
    try {
      await writeFile(dir, ownRecovery, text);
      return true;
    } catch {
      return false;
    }
  });
}

/** This tab's own recovery copy, if one has been written. */
export async function readRecovery(): Promise<string | null> {
  return queued(async () => {
    const dir = await opfsDir();
    try {
      return dir ? await (await (await dir.getFileHandle(ownRecovery)).getFile()).text() : null;
    } catch {
      return null;
    }
  });
}

// A tab that is closing cannot wait for browser storage: what it has not
// written yet goes into the synchronous key-value storage instead, if it fits.
const UNLOAD_PREFIX = 'parametric:recovery-unload:';
// All such copies together, in characters: a fifth of the smallest origin
// quota (5 MB), leaving the rest to the list of parts, recent parts and preferences.
const UNLOAD_LIMIT = 1_000_000;
const unloadKey = (file: string) => `${UNLOAD_PREFIX}${file.slice(RECOVERY_PREFIX.length, -5)}`;

/** Writes this tab's recovery copy at once, while the tab is being closed; false when it does not fit. */
export function writeRecoveryOnUnload(text: string): boolean {
  if (text.length > UNLOAD_LIMIT) return false;
  const own = unloadKey(ownRecovery);
  try {
    // Older copies left by other tabs give way, oldest first, to stay within the limit.
    const others = unloadKeys().filter((k) => k !== own)
      .map((k) => { const v = localStorage.getItem(k) ?? ''; return { k, size: v.length, at: savedAtOf(v) }; })
      .sort((a, b) => a.at - b.at);
    let total = text.length + others.reduce((n, o) => n + o.size, 0);
    for (const o of others) {
      if (total <= UNLOAD_LIMIT) break;
      localStorage.removeItem(o.k);
      total -= o.size;
    }
    localStorage.setItem(own, text);
    return true;
  } catch {
    return false;
  }
}

export function clearRecovery() {
  return removeRecovery(ownRecovery);
}

export function removeRecovery(file: string) {
  if (file.startsWith(RECOVERY_PREFIX)) {
    try {
      localStorage.removeItem(unloadKey(file));
    } catch {
      /* storage unavailable */
    }
  }
  return queued(async () => {
    try {
      await (await opfsDir())?.removeEntry(file);
    } catch {
      /* nothing to clear */
    }
  });
}

const savedAtOf = (text: string) => {
  try {
    const t = (JSON.parse(text) as { savedAt?: unknown }).savedAt;
    return typeof t === 'number' && Number.isFinite(t) ? t : 0;
  } catch {
    return 0;
  }
};

/**
 * Takes a left-behind recovery copy for this tab while it is offered, so
 * tabs opened at the same time (a browser restoring its tabs) do not offer
 * it too. Resolves to the release, or null when another tab has it.
 */
export function claimRecovery(file: string): Promise<(() => void) | null> {
  const l = locks();
  const id = file === 'recovery.json' ? 'legacy' : file.slice(RECOVERY_PREFIX.length, -5);
  if (!l) return Promise.resolve(() => {});
  return new Promise((resolve) => {
    l.request(`${LOCK_PREFIX}${id}`, { ifAvailable: true }, (lock) => {
      if (!lock) { resolve(null); return Promise.resolve(); }
      return new Promise<void>((release) => resolve(release));
    }).catch(() => resolve(() => {}));
  });
}

/** Recovery copies left by tabs that are no longer open, newest first. */
export async function orphanRecoveries(): Promise<{ file: string; text: string }[]> {
  const dir = await opfsDir();
  let held: Set<string> | null = null;
  try {
    const q = await locks()?.query();
    if (q) held = new Set((q.held ?? []).map((l) => l.name ?? ''));
  } catch {
    held = null;
  }
  const out: { file: string; text: string; at: number }[] = [];
  try {
    if (dir) for await (const [name, handle] of (dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
      // recovery.json was the single copy written before there was one per tab.
      const id = name === 'recovery.json' ? '' : name.startsWith(RECOVERY_PREFIX) && name.endsWith('.json') ? name.slice(RECOVERY_PREFIX.length, -5) : null;
      if (id === null || name === ownRecovery || handle.kind !== 'file') continue;
      // Without Web Locks every other copy counts as left behind.
      if (held?.has(`${LOCK_PREFIX}${id || 'legacy'}`)) continue;
      const f = await (handle as FileSystemFileHandle).getFile();
      out.push({ file: name, text: await f.text(), at: f.lastModified });
    }
  } catch {
    /* listing failed: nothing to offer */
  }
  // Copies written while a tab closed: they replace an older copy of the same tab.
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(UNLOAD_PREFIX)) continue;
      const id = key.slice(UNLOAD_PREFIX.length);
      const file = `${RECOVERY_PREFIX}${id}.json`;
      if (!id || file === ownRecovery || held?.has(`${LOCK_PREFIX}${id}`)) continue;
      const text = localStorage.getItem(key) ?? '';
      const at = savedAtOf(text);
      const other = out.find((o) => o.file === file);
      if (!other) out.push({ file, text, at });
      else if (at > savedAtOf(other.text)) Object.assign(other, { text, at });
    }
  } catch {
    /* storage unavailable */
  }
  return out.sort((a, b) => b.at - a.at).map(({ file, text }) => ({ file, text }));
}
