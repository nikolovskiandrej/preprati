/**
 * Uploads that started in this browser and haven't finished: enough to
 * continue one after the page was closed or the phone lost power mid-upload
 * (the person picks the same files again; only the missing chunks go up, and
 * a link already sent starts working once it's done).
 *
 * This is the one place that keeps a package key outside the URL: the key and
 * the file names stay in this browser's localStorage while the upload is
 * unfinished — on the device that holds the files anyway — and are removed as
 * soon as it finishes, is cancelled, or its upload window closes.
 * localStorage may be unavailable (private mode); every access is guarded.
 */
import { SECRET_PATTERN } from '../../shared/constants';
import { decodeShareSecret, encodeShareSecret } from './crypto';
import type { PackageHandle } from './upload';

const STORAGE_KEY = 'preprati.pendingUploads.v1';
const MAX_ENTRIES = 10;

export interface PendingFile {
  name: string;
  size: number;
  lastModified: number;
}

export interface PendingUpload {
  handle: PackageHandle;
  files: PendingFile[];
  /** The link recipients were given (it works once the upload is finished). */
  link: string;
  startedAt: number;
}

interface StoredEntry {
  id: string;
  ownerToken: string;
  secret: string;
  chunkBytes: number;
  createdAt: number;
  uploadDeadline: number;
  files: PendingFile[];
  link: string;
  startedAt: number;
}

function read(): StoredEntry[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is StoredEntry =>
        typeof entry === 'object' &&
        entry !== null &&
        typeof (entry as StoredEntry).id === 'string' &&
        typeof (entry as StoredEntry).ownerToken === 'string' &&
        SECRET_PATTERN.test(String((entry as StoredEntry).secret)) &&
        typeof (entry as StoredEntry).uploadDeadline === 'number' &&
        Array.isArray((entry as StoredEntry).files),
    );
  } catch {
    return [];
  }
}

function write(entries: StoredEntry[]): void {
  try {
    if (entries.length === 0) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // Storage unavailable: the upload can only finish while this page stays open.
  }
}

export const fingerprint = (file: Pick<File, 'name' | 'size' | 'lastModified'>): PendingFile => ({
  name: file.name,
  size: file.size,
  lastModified: Number.isFinite(file.lastModified) ? Math.floor(file.lastModified) : 0,
});

/** Unfinished uploads whose upload window is still open, newest first (closed ones are pruned). */
export function listPendingUploads(now = Date.now()): PendingUpload[] {
  const all = read();
  const open = all.filter((entry) => entry.uploadDeadline > now);
  if (open.length !== all.length) write(open);
  return open
    .sort((a, b) => b.startedAt - a.startedAt)
    .flatMap((entry) => {
      const secret = decodeShareSecret(entry.secret);
      if (!secret) return [];
      return [
        {
          handle: {
            id: entry.id,
            ownerToken: entry.ownerToken,
            secret,
            chunkBytes: entry.chunkBytes,
            createdAt: entry.createdAt,
            uploadDeadline: entry.uploadDeadline,
          },
          files: entry.files,
          link: entry.link,
          startedAt: entry.startedAt,
        },
      ];
    });
}

export function rememberPendingUpload(upload: PendingUpload): void {
  const { handle } = upload;
  const entry: StoredEntry = {
    id: handle.id,
    ownerToken: handle.ownerToken,
    secret: encodeShareSecret(handle.secret),
    chunkBytes: handle.chunkBytes,
    createdAt: handle.createdAt,
    uploadDeadline: handle.uploadDeadline,
    files: upload.files,
    link: upload.link,
    startedAt: upload.startedAt,
  };
  write([entry, ...read().filter((e) => e.id !== handle.id)].slice(0, MAX_ENTRIES));
}

export function forgetPendingUpload(id: string): void {
  write(read().filter((entry) => entry.id !== id));
}

/** Whether `files` are the files of `upload`, in the same order (name, size, date). */
export function matchesPendingFiles(upload: PendingUpload, files: readonly File[]): boolean {
  return (
    files.length === upload.files.length &&
    files.every((file, i) => {
      const expected = upload.files[i]!;
      const actual = fingerprint(file);
      return (
        actual.name === expected.name &&
        actual.size === expected.size &&
        actual.lastModified === expected.lastModified
      );
    })
  );
}
