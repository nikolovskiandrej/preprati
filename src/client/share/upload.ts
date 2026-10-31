/**
 * Encrypts files into a share package and uploads it — for Share Files, for
 * Quick Transfer's stored copy (the link that works after the sender has
 * gone) and for relay mode.
 *
 * Pipeline: one reader goes through the files in order — so every file's
 * SHA-256 is computed on the way, and nothing is read twice — and hands
 * plaintext chunks to a few workers through a small queue (memory stays at a
 * handful of chunks). Each worker encrypts its chunk in the browser and
 * uploads it; retries resend the same encrypted bytes. The encrypted
 * manifest, which carries the checksums, goes last, and the package only
 * becomes readable after the server verified every object (`finalize`).
 *
 * Interruptions: a request that fails for a reason that can pass (network,
 * timeout, server busy) is retried — after waiting for the browser to be
 * online again — for as long as the server keeps the upload open, so a phone
 * that loses its signal for a while carries on where it was. A package can
 * also be continued later from its handle (`resume`): the server says which
 * chunks it already holds, and only the rest is uploaded.
 */
import { HttpError, sleep } from '../lib/http';
import {
  createShare,
  deleteShare,
  finalizeShare,
  getUploadStatus,
  uploadChunk,
  uploadManifest,
} from './api';
import { deriveShareKeys, encryptChunk, encryptManifest, generateShareSecret } from './crypto';
import { startPackageHasher, type AsyncPackageHasher } from './fileHashes';
import {
  buildManifest,
  cipherBytesFor,
  PENDING_SHA256,
  plainChunkLength,
  readPlainChunk,
} from './manifest';

/** What it takes to continue (or delete) a package whose upload started. */
export interface PackageHandle {
  id: string;
  /** Authorizes uploads, status checks and deletion. */
  ownerToken: string;
  /** The package key (what a share link carries in its fragment). */
  secret: Uint8Array<ArrayBuffer>;
  chunkBytes: number;
  /** Part of the manifest; a resumed upload must rebuild it identically. */
  createdAt: number;
  /** The server removes the package if it isn't finalized by then. */
  uploadDeadline: number;
}

export interface UploadedPackage extends PackageHandle {
  expiresAt: number;
  totalBytes: number;
}

export interface UploadOptions {
  signal: AbortSignal;
  /** The package exists on the server (before any file data moves). */
  onCreated?: (handle: PackageHandle) => void;
  /** File data starts moving. */
  onUploading?: (totalBytes: number) => void;
  /**
   * Plaintext bytes stored on the server so far (about ten times per second,
   * and after every chunk), counting chunks a resumed upload found there.
   */
  onProgress?: (uploadedBytes: number, totalBytes: number) => void;
  /** True while requests wait for the network to come back; false once they move again. */
  onWaiting?: (waiting: boolean) => void;
  /** Every chunk is stored; the manifest goes up and the package is being verified. */
  onFinalizing?: () => void;
  /** Resolves when the upload may continue (e.g. paused while a direct transfer runs). */
  gate?: () => Promise<void>;
  /** Continue this package (same files, same key) instead of creating a new one. */
  resume?: PackageHandle;
  /**
   * Keep what was uploaded when the upload fails or is aborted, so it can be
   * resumed (the server removes it at its deadline otherwise). Default: delete.
   */
  keepOnFailure?: boolean;
}

/** A selected file could not be read (moved, deleted, or access was revoked). */
export class FileReadFailure extends Error {}

/** Parallel chunk uploads: enough to keep a mobile uplink busy across request latency. */
export const UPLOAD_CONCURRENCY = 4;
/** Longest pause between two tries of the same request (unless the server asks for longer). */
const MAX_BACKOFF_MS = 15_000;
/**
 * A server that asks to come back later than this (storage full, the monthly
 * allowance used up) means "not today": the upload ends instead of waiting.
 */
const MAX_RETRY_AFTER_MS = 5 * 60_000;

/**
 * Uploads `files` as one encrypted package (or finishes `options.resume`).
 * On failure or abort, whatever was uploaded is deleted unless
 * `keepOnFailure`, and the error is rethrown: an HttpError (code `aborted`
 * after `signal` fired) or a FileReadFailure.
 */
export async function uploadPackage(
  files: File[],
  chunkBytes: number,
  options: UploadOptions,
): Promise<UploadedPackage> {
  // A failing chunk stops the others too (they would only upload into a doomed package).
  const controller = new AbortController();
  const stop = () => controller.abort();
  if (options.signal.aborted) stop();
  options.signal.addEventListener('abort', stop, { once: true });
  const { signal } = controller;
  let handle: PackageHandle | null = options.resume ?? null;
  let starting: Promise<AsyncPackageHasher> | null = null;
  try {
    const resume = options.resume ?? null;
    if (resume && resume.chunkBytes !== chunkBytes)
      throw new HttpError('invalid-request', 0, 'The package was created with another layout');
    const createdAt = resume?.createdAt ?? Date.now();
    const secret = resume?.secret ?? generateShareSecret();
    const keys = await deriveShareKeys(secret);
    // Sized with placeholder checksums; the real ones have the same length.
    const layout = buildManifest(files, chunkBytes, createdAt);
    const declaredManifestBytes = (await encryptManifest(keys.manifest, layout)).byteLength;
    const total = layout.totalBytes;
    const retrying = resilient(signal, options.onWaiting, () => handle?.uploadDeadline ?? null);
    // Checksums are computed off the page's main thread; it starts up meanwhile.
    starting = startPackageHasher(layout.files);
    starting.catch(() => undefined);

    let stored: Set<number> = new Set();
    if (resume) {
      const status = await retrying(() => getUploadStatus(resume.id, resume.ownerToken, signal));
      if (status.status === 'ready' && status.expiresAt !== null) {
        options.onProgress?.(total, total);
        return { ...resume, expiresAt: status.expiresAt, totalBytes: total };
      }
      if (status.status !== 'uploading' || status.chunkCount !== layout.chunkCount)
        throw new HttpError('upload-expired', 410, 'This upload can no longer be continued');
      const missing = new Set(status.missing);
      stored = new Set(
        Array.from({ length: layout.chunkCount }, (_, i) => i).filter((i) => !missing.has(i)),
      );
    } else {
      const created = await retrying(
        () =>
          createShare(
            {
              chunkBytes,
              chunkCount: layout.chunkCount,
              cipherBytes: cipherBytesFor(total, chunkBytes),
              manifestBytes: declaredManifestBytes,
            },
            signal,
          ),
        // Twice at most, without long waits: the link (and its QR code) waits for this step,
        // and a page that can't store files right now still has its live link.
        2,
        3_000,
      );
      handle = {
        id: created.id,
        ownerToken: created.ownerToken,
        secret,
        chunkBytes,
        createdAt,
        uploadDeadline: created.uploadDeadline,
      };
      options.onCreated?.(handle);
    }
    const { id, ownerToken } = handle!;
    options.onUploading?.(total);

    // Progress: stored chunks, plus the part of chunks in flight that has been sent.
    let completedBytes = 0;
    for (const index of stored) completedBytes += plainChunkLength(layout, index);
    const inFlight = new Map<number, number>();
    let lastEmit = 0;
    const report = (force = false) => {
      const now = Date.now();
      if (!force && now - lastEmit < 100) return;
      lastEmit = now;
      let partial = 0;
      for (const value of inFlight.values()) partial += value;
      options.onProgress?.(Math.min(total, completedBytes + partial), total);
    };
    report(true);

    const checksums = await starting;
    // One chunk of read-ahead: reading is fast, and every chunk held costs memory.
    const queue = new BoundedQueue<{ index: number; plain: Uint8Array<ArrayBuffer> }>(1);

    // Reader: in order, so the checksums see the stream as the recipient will.
    const reader = (async () => {
      try {
        for (let index = 0; index < layout.chunkCount; index++) {
          if (options.gate) await untilAborted(signal, options.gate());
          if (signal.aborted) return;
          let plain: Uint8Array<ArrayBuffer>;
          try {
            plain = await readPlainChunk(files, layout, index);
          } catch {
            throw new FileReadFailure();
          }
          await checksums.update(index * chunkBytes, plain);
          if (stored.has(index)) continue; // already on the server (resumed upload)
          await queue.put({ index, plain }, signal);
        }
      } finally {
        queue.close();
      }
    })();

    const worker = async () => {
      for (;;) {
        let item = await queue.take(signal);
        if (!item || signal.aborted) return;
        const index = item.index;
        const plainLength = item.plain.byteLength;
        // Encrypt before anything leaves the browser; retries resend these exact bytes. As a
        // Blob, the upload doesn't copy them on the page's main thread (see apiUpload).
        const sealed = new Blob([
          await encryptChunk(keys.content, item.plain, index, layout.chunkCount),
        ]);
        item = null; // the plaintext isn't needed while the ciphertext travels
        await retrying(() =>
          uploadChunk(id, ownerToken, index, sealed, {
            signal,
            onProgress: (sent) => {
              inFlight.set(index, Math.min(plainLength, (sent / sealed.size) * plainLength));
              report();
            },
          }),
        );
        inFlight.delete(index);
        completedBytes += plainLength;
        report(true);
      }
    };
    const workers = Array.from({ length: UPLOAD_CONCURRENCY }, worker);
    // The reader's failure (an unreadable file) must stop the workers waiting on the queue.
    await Promise.all([reader, ...workers]).catch((error) => {
      controller.abort();
      throw error;
    });
    if (signal.aborted) throw new HttpError('aborted', 0, 'Upload cancelled');

    options.onFinalizing?.();
    const manifest = buildManifest(files, chunkBytes, createdAt, await checksums.digests());
    if (manifest.files.some((file) => file.sha256 === PENDING_SHA256))
      throw new Error('A checksum is missing');
    const sealedManifest = await encryptManifest(keys.manifest, manifest);
    if (sealedManifest.byteLength !== declaredManifestBytes)
      throw new Error('The manifest changed size');
    await retrying(() => uploadManifest(id, ownerToken, sealedManifest, signal));
    const finalized = await retrying(() => finalizeShare(id, ownerToken, signal));
    return { ...handle!, expiresAt: finalized.expiresAt, totalBytes: total };
  } catch (error) {
    controller.abort();
    // "No longer accepting uploads": the same package was finished elsewhere (another tab
    // resumed it). The server has verified it, so this upload is done too.
    if (handle && error instanceof HttpError && error.code === 'conflict') {
      const status = await getUploadStatus(handle.id, handle.ownerToken).catch(() => null);
      if (status?.status === 'ready' && status.expiresAt !== null)
        return {
          ...handle,
          expiresAt: status.expiresAt,
          totalBytes: files.reduce((sum, file) => sum + file.size, 0),
        };
    }
    if (handle && !options.keepOnFailure) {
      const { id, ownerToken } = handle;
      void deleteShare(id, ownerToken).catch(() => undefined);
    }
    if (options.signal.aborted) throw new HttpError('aborted', 0, 'Upload cancelled');
    throw error;
  } finally {
    // Also when it ended before hashing began (a finished resume, a failed creation).
    void starting?.then(
      (hasher) => hasher.close(),
      () => undefined,
    );
    options.signal.removeEventListener('abort', stop);
  }
}

/**
 * Runs requests that may fail for a while: a retryable failure waits (for
 * the network to come back when the browser is offline, with backoff
 * otherwise) and tries again, until the upload's deadline. A server that asks
 * to come back much later (storage full, monthly allowance used up), or any
 * other error, ends it.
 */
function resilient(
  signal: AbortSignal,
  onWaiting: ((waiting: boolean) => void) | undefined,
  deadline: () => number | null,
) {
  let waitingFor = 0;
  const setWaiting = (delta: number) => {
    const before = waitingFor > 0;
    waitingFor += delta;
    if (before !== waitingFor > 0) onWaiting?.(waitingFor > 0);
  };
  return async function retrying<T>(
    operation: () => Promise<T>,
    attempts = Infinity,
    maxRetryAfterMs = MAX_RETRY_AFTER_MS,
  ): Promise<T> {
    let failures = 0;
    let waiting = false;
    try {
      for (;;) {
        try {
          const result = await operation();
          return result;
        } catch (error) {
          failures++;
          if (!(error instanceof HttpError) || !error.retryable || failures >= attempts)
            throw error;
          const retryAfterMs = (error.retryAfterSeconds ?? 0) * 1000;
          if (retryAfterMs > maxRetryAfterMs) throw error;
          const end = deadline();
          if (end !== null && Date.now() > end) throw error;
          if (signal.aborted) throw new HttpError('aborted', 0, 'Upload cancelled');
          if (error.code === 'network' || error.code === 'timeout') {
            if (!waiting) {
              waiting = true;
              setWaiting(1);
            }
            await whenOnline(signal);
          }
          const backoff = Math.min(MAX_BACKOFF_MS, 500 * 2 ** Math.min(failures - 1, 5));
          await sleep(Math.max(backoff, retryAfterMs) + Math.random() * 250, signal);
        }
      }
    } finally {
      if (waiting) setWaiting(-1);
    }
  };
}

/** Waits for `promise`, or less: until `signal` aborts. */
function untilAborted(signal: AbortSignal, promise: Promise<void>): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const done = () => resolve();
    signal.addEventListener('abort', done, { once: true });
    promise.then(
      () => {
        signal.removeEventListener('abort', done);
        resolve();
      },
      (error: unknown) => {
        signal.removeEventListener('abort', done);
        reject(error);
      },
    );
  });
}

/** Resolves once the browser reports a network connection (right away when it does). */
function whenOnline(signal: AbortSignal): Promise<void> {
  if (
    typeof navigator === 'undefined' ||
    navigator.onLine !== false ||
    typeof window === 'undefined'
  )
    return Promise.resolve();
  return new Promise((resolve, reject) => {
    const done = () => {
      window.removeEventListener('online', done);
      signal.removeEventListener('abort', aborted);
      resolve();
    };
    const aborted = () => {
      window.removeEventListener('online', done);
      reject(new HttpError('aborted', 0, 'Upload cancelled'));
    };
    window.addEventListener('online', done);
    signal.addEventListener('abort', aborted, { once: true });
  });
}

/** A first-in-first-out hand-over with room for `capacity` items (backpressure for the reader). */
class BoundedQueue<T> {
  private readonly items: T[] = [];
  private closed = false;
  private readonly takers: Array<(item: T | null) => void> = [];
  private readonly putters: Array<() => void> = [];

  constructor(private readonly capacity: number) {}

  async put(item: T, signal: AbortSignal): Promise<void> {
    while (this.items.length >= this.capacity && !signal.aborted)
      await new Promise<void>((resolve) => {
        this.putters.push(resolve);
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    if (signal.aborted) return;
    const taker = this.takers.shift();
    if (taker) taker(item);
    else this.items.push(item);
  }

  async take(signal: AbortSignal): Promise<T | null> {
    const item = this.items.shift();
    if (item !== undefined) {
      this.putters.shift()?.();
      return item;
    }
    if (this.closed || signal.aborted) return null;
    return new Promise((resolve) => {
      this.takers.push(resolve);
      signal.addEventListener('abort', () => resolve(null), { once: true });
    });
  }

  close(): void {
    this.closed = true;
    for (const taker of this.takers.splice(0)) taker(null);
  }
}
