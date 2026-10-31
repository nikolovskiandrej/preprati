/**
 * StoredCopy — the part of sending that lets the other person get the files
 * after this device has gone (page closed, phone switched off).
 *
 * As soon as files are chosen, they are encrypted in this browser and
 * uploaded as a temporary share package; the session link carries the
 * package's id and key in its fragment (`#<id>.<key>`, never sent to the
 * server). `ready` is reached only after the server verified every object —
 * from then on the files no longer depend on this device. Until then the
 * page says so, and the upload carries on by itself through network drops.
 *
 *   idle → creating → uploading → finalizing → ready  (→ deleted | expired)
 *   unavailable: this server/browser can't store files, or they're over its limits
 *   failed: the upload could not finish (the live connection still works)
 *
 * The same package also serves relay mode (see storedCopyRelayStorage), so
 * when the devices can't connect directly nothing is uploaded twice.
 */
import type { PublicConfig } from '../../shared/shareApi';
import { isSecureContextAvailable } from '../lib/env';
import { HttpError, withRetry } from '../lib/http';
import { RateMeter, type RateEstimate } from '../lib/rateMeter';
import { deleteShare } from '../share/api';
import { toCreatorError, type CreatorErrorCode } from '../share/creator';
import { encodeShareSecret } from '../share/crypto';
import { forgetOwnedShare, rememberOwnedShare } from '../share/ownedShares';
import {
  fingerprint,
  forgetPendingUpload,
  rememberPendingUpload,
  type PendingUpload,
} from '../share/pendingUploads';
import { FileReadFailure, uploadPackage, type PackageHandle } from '../share/upload';
import {
  relayLimitProblem,
  RelayStorageError,
  type RelayPackage,
  type RelayStorage,
} from './relay';

export type StoredCopyPhase =
  | 'idle'
  | 'unavailable'
  | 'creating'
  | 'uploading'
  | 'finalizing'
  | 'ready'
  | 'failed'
  | 'deleted'
  | 'expired';

export type ShareLimits = Extract<PublicConfig['share'], { enabled: true }>;

export interface StoredCopyState {
  phase: StoredCopyPhase;
  /** What a link's fragment carries to reach the copy: `<id>.<key>` (from `creating` on). */
  ref: string | null;
  uploadedBytes: number;
  totalBytes: number;
  rate: RateEstimate | null;
  /** Requests wait for the network to come back (the upload continues by itself). */
  waitingForNetwork: boolean;
  /** Held back while a direct transfer uses the connection. */
  paused: boolean;
  expiresAt: number | null;
  /** Why the copy is `unavailable` or `failed`. */
  error: CreatorErrorCode | null;
}

const INITIAL: StoredCopyState = {
  phase: 'idle',
  ref: null,
  uploadedBytes: 0,
  totalBytes: 0,
  rate: null,
  waitingForNetwork: false,
  paused: false,
  expiresAt: null,
  error: null,
};

/**
 * `#<package id>.<key>` in a session link: the stored copy behind it. Apps
 * that tack tracking parameters onto the end of a URL put them after the
 * fragment (`#<ref>?igsh=…`); those are ignored.
 */
export const STORED_COPY_REF_PATTERN = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})(?:[?&].*)?$/;

export function parseStoredCopyRef(fragment: string): { id: string; secret: string } | null {
  const match = STORED_COPY_REF_PATTERN.exec(fragment.replace(/^#/, ''));
  return match ? { id: match[1]!, secret: match[2]! } : null;
}

export class StoredCopy {
  private state: StoredCopyState = INITIAL;
  private readonly listeners = new Set<() => void>();
  private controller: AbortController | null = null;
  private handle: PackageHandle | null = null;
  private files: File[] = [];
  private link: string | null = null;
  private readonly meter = new RateMeter();
  private resumeGate: { promise: Promise<void>; release: () => void } | null = null;
  private readonly readyWaiters = new Set<{
    resolve: (pkg: RelayPackage) => void;
    reject: (error: unknown) => void;
    onProgress?: (bytes: number) => void;
  }>();
  private disposed = false;
  private run = 0;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): StoredCopyState => this.state;

  /**
   * Starts storing `files` (replacing any earlier copy, which is deleted).
   * `limits` null: this server doesn't store files. `resume`: continue an
   * upload of the same files that was interrupted earlier (same key and link).
   */
  start(files: File[], limits: ShareLimits | null, resume?: PendingUpload): void {
    if (this.disposed) return;
    this.discard();
    this.files = files;
    const run = ++this.run;
    if (files.length === 0) {
      this.update({ ...INITIAL });
      return;
    }
    if (!limits || !isSecureContextAvailable()) {
      this.update({ ...INITIAL, phase: 'unavailable', error: 'share-disabled' });
      return;
    }
    const problem = relayLimitProblem(files, limits);
    if (problem) {
      this.update({ ...INITIAL, phase: 'unavailable', error: problem });
      return;
    }
    const controller = new AbortController();
    this.controller = controller;
    this.meter.reset();
    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
    this.update({ ...INITIAL, phase: 'creating', totalBytes });
    if (resume) this.adopt(resume.handle, resume.link);

    void uploadPackage(files, limits.chunkBytes, {
      signal: controller.signal,
      resume: resume?.handle,
      keepOnFailure: true,
      gate: () => this.resumeGate?.promise ?? Promise.resolve(),
      onCreated: (handle) => {
        if (run !== this.run) return;
        this.adopt(handle, null);
      },
      onUploading: () => {
        if (run === this.run) this.update({ phase: 'uploading' });
      },
      onProgress: (uploadedBytes, total) => {
        if (run !== this.run) return;
        const rate = this.meter.push(uploadedBytes, total);
        this.update({ uploadedBytes, totalBytes: total, rate });
        for (const waiter of this.readyWaiters) waiter.onProgress?.(uploadedBytes);
      },
      onWaiting: (waiting) => {
        if (run === this.run) this.update({ waitingForNetwork: waiting });
      },
      onFinalizing: () => {
        if (run === this.run) this.update({ phase: 'finalizing', rate: null });
      },
    }).then(
      (uploaded) => {
        if (run !== this.run) return;
        this.controller = null;
        forgetPendingUpload(uploaded.id);
        rememberOwnedShare({
          id: uploaded.id,
          ownerToken: uploaded.ownerToken,
          createdAt: Date.now(),
          expiresAt: uploaded.expiresAt,
          fileCount: files.length,
          totalBytes: uploaded.totalBytes,
        });
        this.update({
          phase: 'ready',
          uploadedBytes: uploaded.totalBytes,
          totalBytes: uploaded.totalBytes,
          rate: null,
          waitingForNetwork: false,
          expiresAt: uploaded.expiresAt,
        });
        const pkg = this.relayPackage();
        for (const waiter of this.readyWaiters) waiter.resolve(pkg!);
        this.readyWaiters.clear();
      },
      (error: unknown) => {
        if (run !== this.run) return;
        this.controller = null;
        const aborted = error instanceof HttpError && error.code === 'aborted';
        if (aborted) return; // replaced or disposed; nothing to report
        const code = error instanceof FileReadFailure ? 'file-read-failed' : toCreatorError(error);
        // Developer diagnostics only (no names, keys or tokens); the page shows `code`.
        console.warn('[preprati] stored copy failed:', code, String(error));
        // Retryable failures were retried until the upload window closed; this one is final.
        if (this.handle) {
          forgetPendingUpload(this.handle.id);
          void deleteShare(this.handle.id, this.handle.ownerToken).catch(() => undefined);
        }
        this.update({ phase: 'failed', error: code, rate: null, waitingForNetwork: false });
        this.rejectWaiters(error);
      },
    );
  }

  /** The link recipients get, so an interrupted upload can be resumed under the same link. */
  setLink(link: string): void {
    this.link = link;
    if (this.handle && this.state.phase !== 'ready') this.persist();
  }

  /** Holds the upload back (a direct transfer is using the connection), or lets it go on. */
  setPaused(paused: boolean): void {
    if (paused === !!this.resumeGate) return;
    if (paused) {
      let release = () => undefined as void;
      const promise = new Promise<void>((resolve) => (release = resolve));
      this.resumeGate = { promise, release };
    } else {
      this.resumeGate?.release();
      this.resumeGate = null;
    }
    this.update({ paused });
  }

  /** The copy is of exactly these files (the same File objects, in order). */
  covers(files: readonly File[]): boolean {
    return (
      files.length === this.files.length &&
      files.every((file, i) => file === this.files[i]) &&
      this.state.phase !== 'failed' &&
      this.state.phase !== 'unavailable' &&
      this.state.phase !== 'deleted' &&
      this.state.phase !== 'expired' &&
      this.state.phase !== 'idle'
    );
  }

  /** Resolves with the package once it is stored and verified (relay mode waits on this). */
  whenReady(signal: AbortSignal, onProgress?: (bytes: number) => void): Promise<RelayPackage> {
    if (this.state.phase === 'ready') {
      onProgress?.(this.state.totalBytes);
      return Promise.resolve(this.relayPackage()!);
    }
    if (!this.covers(this.files)) return Promise.reject(new RelayStorageError('unavailable'));
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, onProgress };
      this.readyWaiters.add(waiter);
      onProgress?.(this.state.uploadedBytes);
      signal.addEventListener(
        'abort',
        () => {
          this.readyWaiters.delete(waiter);
          reject(new RelayStorageError('aborted'));
        },
        { once: true },
      );
    });
  }

  /** Removes the stored files now: the link stops working. */
  async delete(): Promise<void> {
    const handle = this.handle;
    this.discard(false);
    this.files = [];
    if (handle) await withRetry(() => deleteShare(handle.id, handle.ownerToken), { attempts: 3 });
    this.update({ ...INITIAL, phase: handle ? 'deleted' : 'idle' });
  }

  /**
   * Leaves the page. A finished copy stays (that's the point); an unfinished
   * one is kept on the server, and remembered here, so it can be resumed.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.run++;
    this.controller?.abort();
    this.controller = null;
    this.resumeGate?.release();
    this.rejectWaiters(new RelayStorageError('aborted'));
    this.listeners.clear();
  }

  /** Being stored or stored: relay mode can use it without uploading anything else. */
  get alive(): boolean {
    const phase = this.state.phase;
    return (
      phase === 'creating' || phase === 'uploading' || phase === 'finalizing' || phase === 'ready'
    );
  }

  get packageId(): string | null {
    return this.handle?.id ?? null;
  }

  private adopt(handle: PackageHandle, link: string | null): void {
    this.handle = handle;
    if (link) this.link = link;
    this.update({ ref: `${handle.id}.${encodeShareSecret(handle.secret)}` });
    this.persist();
  }

  private persist(): void {
    if (!this.handle) return;
    rememberPendingUpload({
      handle: this.handle,
      files: this.files.map(fingerprint),
      link: this.link ?? '',
      startedAt: Date.now(),
    });
  }

  /**
   * Stops this copy (a new selection replaces it). An unfinished upload is
   * deleted — nobody can open it. A finished one stays until it expires: its
   * link may already be with someone (it can be deleted from Share Files).
   */
  private discard(deleteUnfinished = true): void {
    this.run++;
    this.controller?.abort();
    this.controller = null;
    this.rejectWaiters(new RelayStorageError('aborted'));
    const handle = this.handle;
    this.handle = null;
    this.link = null;
    if (!handle) return;
    if (this.state.phase === 'ready') {
      if (!deleteUnfinished) forgetOwnedShare(handle.id);
      return;
    }
    forgetPendingUpload(handle.id);
    if (deleteUnfinished) void deleteShare(handle.id, handle.ownerToken).catch(() => undefined);
  }

  private relayPackage(): RelayPackage | null {
    const handle = this.handle;
    if (!handle) return null;
    return {
      id: handle.id,
      ownerToken: handle.ownerToken,
      secret: encodeShareSecret(handle.secret),
    };
  }

  private rejectWaiters(error: unknown): void {
    const reason =
      error instanceof RelayStorageError
        ? error
        : new RelayStorageError(
            error instanceof FileReadFailure
              ? 'file-read-failed'
              : error instanceof HttpError && (error.code === 'network' || error.code === 'timeout')
                ? 'network'
                : 'unavailable',
          );
    for (const waiter of this.readyWaiters) waiter.reject(reason);
    this.readyWaiters.clear();
  }

  private update(patch: Partial<StoredCopyState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    for (const listener of [...this.listeners]) listener();
  }
}

/**
 * Relay mode's storage for a sender with a stored copy: the copy *is* the
 * relay package (no second upload; its progress is the relay's upload
 * progress), and it isn't deleted after delivery — the link keeps working
 * until it expires or the sender deletes it. Other selections use `base`.
 */
export function storedCopyRelayStorage(
  copy: StoredCopy | (() => StoredCopy | null),
  base: RelayStorage,
): RelayStorage {
  const current = typeof copy === 'function' ? copy : () => copy;
  return {
    upload(files, options) {
      const stored = current();
      if (stored?.covers(files)) return stored.whenReady(options.signal, options.onProgress);
      return base.upload(files, options);
    },
    download: (pkg, options) => base.download(pkg, options),
    async remove(pkg) {
      if (pkg.id === current()?.packageId) return;
      await base.remove(pkg);
    },
  };
}
