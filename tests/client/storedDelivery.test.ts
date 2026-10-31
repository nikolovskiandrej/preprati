// @vitest-environment jsdom
/**
 * Delivery that doesn't need the sender online: the stored copy (encrypted
 * package) against the real backend over HTTP — checksums, nothing readable
 * before the server verified it, resuming an interrupted upload with only the
 * missing chunks, riding out server hiccups and lost connectivity, catching a
 * file that doesn't reassemble to what was sent, and relay mode reusing the
 * copy instead of uploading again.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getManifest, getUploadStatus } from '../../src/client/share/api';
import {
  decodeShareSecret,
  decryptManifest,
  deriveShareKeys,
  encodeShareSecret,
  encryptChunk,
  encryptManifest,
  generateShareSecret,
} from '../../src/client/share/crypto';
import { buildManifest, cipherBytesFor, readPlainChunk } from '../../src/client/share/manifest';
import { listPendingUploads } from '../../src/client/share/pendingUploads';
import { ShareRetriever } from '../../src/client/share/retriever';
import { uploadPackage, type PackageHandle } from '../../src/client/share/upload';
import {
  createShare,
  finalizeShare,
  uploadChunk,
  uploadManifest,
} from '../../src/client/share/api';
import { HttpError } from '../../src/client/lib/http';
import { RelayStorageError, type RelayStorage } from '../../src/client/transfer/relay';
import {
  parseStoredCopyRef,
  StoredCopy,
  storedCopyRelayStorage,
} from '../../src/client/transfer/storedCopy';
import { startTestServer, type TestServer } from '../helpers/server';

const CHUNK = 64 * 1024;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function randomFile(name: string, size: number, type = 'application/octet-stream') {
  const bytes = new Uint8Array(size);
  for (let offset = 0; offset < size; offset += 65_536)
    crypto.getRandomValues(bytes.subarray(offset, Math.min(size, offset + 65_536)));
  return { file: new File([bytes], name, { type, lastModified: 1_700_000_000_000 }), bytes };
}

async function waitFor<T>(read: () => T, done: (value: T) => boolean, ms = 20_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = read();
    if (done(value)) return value;
    if (Date.now() - start > ms) throw new Error(`Timed out; last value: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Downloads a package like a recipient and returns each file's bytes. */
async function download(id: string, secret: string) {
  const retriever = new ShareRetriever(id, secret);
  await retriever.open();
  const state = retriever.getSnapshot();
  if (state.phase !== 'ready-to-download') return { error: state.error, files: [] };
  try {
    const files = await retriever.fetchFiles();
    return {
      error: null,
      files: await Promise.all(
        files.map(async (file) => ({
          name: file.name,
          type: file.type,
          bytes: new Uint8Array(await file.blob.arrayBuffer()),
        })),
      ),
    };
  } catch (error) {
    const { retrieverErrorOf } = await import('../../src/client/share/retriever');
    return { error: retrieverErrorOf(error), files: [] };
  } finally {
    retriever.dispose();
  }
}

const chunkPuts = (server: TestServer) =>
  server.requests.filter((r) => r.method === 'PUT' && /\/chunks\//.test(r.url));

let server: TestServer;
let failures: (request: { method: string; url: string }) => number | null = () => null;

beforeEach(async () => {
  failures = () => null;
  server = await startTestServer(
    { ALLOWED_ORIGINS: 'http://localhost:3000' },
    { record: true, fail: (request) => failures(request) },
  );
  vi.stubEnv('VITE_API_BASE_URL', server.url);
  Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
  localStorage.clear();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await server.close();
});

describe('the stored package', () => {
  it('carries each file’s SHA-256, and the recipient gets identical files, names and types', async () => {
    const a = randomFile('квартален-извештај.pdf', 200_000, 'application/pdf');
    const b = randomFile('empty.txt', 0, 'text/plain');
    const c = randomFile('photo.jpg', 70_000, 'image/jpeg');
    const uploaded = await uploadPackage([a.file, b.file, c.file], CHUNK, {
      signal: new AbortController().signal,
    });
    const keys = await deriveShareKeys(uploaded.secret);
    const manifest = await decryptManifest(keys.manifest, await getManifest(uploaded.id));
    expect(manifest.files.map((f) => f.sha256)).toEqual([a.bytes, b.bytes, c.bytes].map(sha));

    const result = await download(uploaded.id, encodeShareSecret(uploaded.secret));
    expect(result.error).toBeNull();
    expect(result.files.map((f) => [f.name, f.type, f.bytes.byteLength])).toEqual([
      ['квартален-извештај.pdf', 'application/pdf', 200_000],
      ['empty.txt', 'text/plain', 0],
      ['photo.jpg', 'image/jpeg', 70_000],
    ]);
    expect(result.files.map((f) => sha(f.bytes))).toEqual([a.bytes, b.bytes, c.bytes].map(sha));
  });

  it('is not readable before the server verified every piece: recipients are told "not yet"', async () => {
    const { file } = randomFile('big.bin', 5 * CHUNK);
    let release = () => undefined as void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let gateCalls = 0;
    let handle: PackageHandle | null = null;
    const upload = uploadPackage([file], CHUNK, {
      signal: new AbortController().signal,
      onCreated: (created) => (handle = created),
      // Two chunks go up, then the sender "loses power".
      gate: () => (++gateCalls > 2 ? held : Promise.resolve()),
    });
    await waitFor(
      () => chunkPuts(server).length,
      (n) => n >= 2,
    );
    const opened = await download(handle!.id, encodeShareSecret(handle!.secret));
    expect(opened.error).toBe('not-ready');
    release();
    await upload;
    expect((await download(handle!.id, encodeShareSecret(handle!.secret))).error).toBeNull();
  });

  it('resumes an interrupted upload with only the missing chunks, under the same key', async () => {
    const { file, bytes } = randomFile('movie.mp4', 6 * CHUNK + 1234, 'video/mp4');
    const controller = new AbortController();
    let handle: PackageHandle | null = null;
    let gateCalls = 0;
    let stored = 0;
    const first = uploadPackage([file], CHUNK, {
      signal: controller.signal,
      keepOnFailure: true,
      onCreated: (created) => (handle = created),
      onProgress: (bytesDone) => (stored = bytesDone),
      gate: async () => {
        if (++gateCalls > 3) {
          // The app is closed once three chunks are safely stored.
          await waitFor(
            () => stored,
            (bytesDone) => bytesDone >= 3 * CHUNK,
          );
          controller.abort();
          await new Promise(() => undefined);
        }
      },
    });
    await expect(first).rejects.toMatchObject({ code: 'aborted' });
    await new Promise((resolve) => setTimeout(resolve, 100)); // let in-flight requests land
    const status = await getUploadStatus(handle!.id, handle!.ownerToken);
    expect(status.status).toBe('uploading');
    expect(status.missing.length).toBeGreaterThan(0);
    expect(status.manifest).toBe(false);
    const before = chunkPuts(server).length;

    const progress: number[] = [];
    const resumed = await uploadPackage([file], CHUNK, {
      signal: new AbortController().signal,
      resume: handle!,
      onProgress: (bytesDone) => progress.push(bytesDone),
    });
    expect(resumed.id).toBe(handle!.id);
    // Only what was missing went up again.
    expect(chunkPuts(server).length - before).toBe(status.missing.length);
    // Progress starts from what the server already had, and never goes back.
    expect(progress[0]).toBeGreaterThan(0);
    for (let i = 1; i < progress.length; i++)
      expect(progress[i]!).toBeGreaterThanOrEqual(progress[i - 1]!);

    const result = await download(resumed.id, encodeShareSecret(resumed.secret));
    expect(result.error).toBeNull();
    expect(sha(result.files[0]!.bytes)).toBe(sha(bytes));
  });

  it('rides out server errors without starting over', async () => {
    const { file, bytes } = randomFile('scan.pdf', 4 * CHUNK);
    let failed = 0;
    failures = ({ method, url }) =>
      method === 'PUT' && url.endsWith('/chunks/1') && failed++ < 2 ? 503 : null;
    const uploaded = await uploadPackage([file], CHUNK, { signal: new AbortController().signal });
    expect(failed).toBe(3); // two refusals, then the retry that went through counted too
    const puts = chunkPuts(server).filter((r) => !r.url.endsWith('/chunks/1'));
    expect(puts.length).toBe(3); // the other chunks went up once each
    const result = await download(uploaded.id, encodeShareSecret(uploaded.secret));
    expect(sha(result.files[0]!.bytes)).toBe(sha(bytes));
  });

  it('waits for the network to come back, says so, and then finishes', async () => {
    const { file, bytes } = randomFile('notes.txt', 3 * CHUNK);
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    let dropped = 0;
    // The connection is gone: requests fail at the network level until the phone is back.
    const realOpen = XMLHttpRequest.prototype.open;
    vi.spyOn(XMLHttpRequest.prototype, 'open').mockImplementation(function (
      this: XMLHttpRequest,
      ...args: Parameters<XMLHttpRequest['open']>
    ) {
      if (String(args[1]).includes('/chunks/') && navigator.onLine === false) {
        dropped++;
        return realOpen.call(this, args[0], 'http://127.0.0.1:1/unreachable', true);
      }
      return realOpen.apply(this, args as never);
    });
    const waiting: boolean[] = [];
    const upload = uploadPackage([file], CHUNK, {
      signal: new AbortController().signal,
      onWaiting: (value) => waiting.push(value),
    });
    await waitFor(
      () => waiting,
      (list) => list.includes(true),
    );
    expect(dropped).toBeGreaterThan(0);
    online.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    const uploaded = await upload;
    expect(waiting.at(-1)).toBe(false);
    const result = await download(uploaded.id, encodeShareSecret(uploaded.secret));
    expect(sha(result.files[0]!.bytes)).toBe(sha(bytes));
  });

  it('refuses a file that doesn’t reassemble to what the sender hashed', async () => {
    // A package whose chunks are authentic but whose manifest names another checksum,
    // as a reconstruction bug would produce: the recipient must not save it.
    const { file } = randomFile('contract.pdf', 2 * CHUNK + 10);
    const secret = generateShareSecret();
    const keys = await deriveShareKeys(secret);
    const wrong = buildManifest([file], CHUNK, Date.now(), ['f'.repeat(64)]);
    const sealedManifest = await encryptManifest(keys.manifest, wrong);
    const created = await createShare({
      chunkBytes: CHUNK,
      chunkCount: wrong.chunkCount,
      cipherBytes: cipherBytesFor(wrong.totalBytes, CHUNK),
      manifestBytes: sealedManifest.byteLength,
    });
    for (let i = 0; i < wrong.chunkCount; i++) {
      const plain = await readPlainChunk([file], wrong, i);
      await uploadChunk(
        created.id,
        created.ownerToken,
        i,
        await encryptChunk(keys.content, plain, i, wrong.chunkCount),
        {},
      );
    }
    await uploadManifest(created.id, created.ownerToken, sealedManifest);
    await finalizeShare(created.id, created.ownerToken);
    const result = await download(created.id, encodeShareSecret(secret));
    expect(result.error).toBe('corrupted');
    expect(result.files).toEqual([]);
  });
});

describe('StoredCopy', () => {
  const limits = () => ({
    enabled: true as const,
    ttlSeconds: 3600,
    maxFileBytes: server.config.share.maxFileBytes,
    maxPackageBytes: server.config.share.maxPackageBytes,
    maxFiles: server.config.share.maxFiles,
    chunkBytes: server.config.share.chunkBytes,
  });

  it('becomes ready only after the upload is verified, and then works without its sender', async () => {
    const { file, bytes } = randomFile('holiday.mov', 3 * CHUNK + 5, 'video/quicktime');
    const copy = new StoredCopy();
    const phases: string[] = [];
    copy.subscribe(() => {
      const phase = copy.getSnapshot().phase;
      if (phases.at(-1) !== phase) phases.push(phase);
    });
    copy.start([file], limits());
    const ref = (
      await waitFor(
        () => copy.getSnapshot(),
        (s) => !!s.ref,
      )
    ).ref!;
    // While unfinished, the upload is remembered so it can be resumed after a restart.
    expect(listPendingUploads().map((p) => p.handle.id)).toEqual([ref.split('.')[0]]);
    const ready = await waitFor(
      () => copy.getSnapshot(),
      (s) => s.phase === 'ready',
    );
    expect(phases).toEqual(['creating', 'uploading', 'finalizing', 'ready']);
    expect(ready.uploadedBytes).toBe(file.size);
    expect(ready.expiresAt).toBeGreaterThan(Date.now());
    expect(listPendingUploads()).toEqual([]);

    // The sender leaves (page closed, phone off); the link's fragment is all a recipient needs.
    copy.dispose();
    const parsed = parseStoredCopyRef(`#${ref}`)!;
    const result = await download(parsed.id, parsed.secret);
    expect(result.error).toBeNull();
    expect(result.files[0]!.name).toBe('holiday.mov');
    expect(sha(result.files[0]!.bytes)).toBe(sha(bytes));
  });

  it('is what relay mode sends — no second upload, and not deleted after delivery', async () => {
    const { file } = randomFile('slides.pdf', 2 * CHUNK);
    const copy = new StoredCopy();
    copy.start([file], limits());
    const base: RelayStorage = {
      upload: vi.fn(async () => {
        throw new Error('must not upload again');
      }),
      download: vi.fn(),
      remove: vi.fn(async () => undefined),
    };
    const relay = storedCopyRelayStorage(copy, base);
    const progress: number[] = [];
    const pkg = await relay.upload([file], {
      signal: new AbortController().signal,
      onProgress: (bytes) => progress.push(bytes),
    });
    expect(base.upload).not.toHaveBeenCalled();
    expect(copy.getSnapshot().phase).toBe('ready');
    expect(pkg.id).toBe(copy.packageId);
    expect(progress.at(-1)).toBe(file.size);
    const puts = chunkPuts(server).length;
    await relay.remove(pkg);
    expect(base.remove).not.toHaveBeenCalled();
    expect((await download(pkg.id, pkg.secret)).error).toBeNull();
    // Other files (not the stored selection) still go the usual way.
    const other = randomFile('other.bin', 10).file;
    await expect(
      relay.upload([other], { signal: new AbortController().signal, onProgress: () => undefined }),
    ).rejects.toThrow('must not upload again');
    expect(chunkPuts(server).length).toBe(puts);
    copy.dispose();
  });

  it('says "unavailable" (live link only) for files over the limits, and stores nothing', async () => {
    const copy = new StoredCopy();
    copy.start([randomFile('huge.bin', 10).file], {
      ...limits(),
      maxPackageBytes: 5,
      maxFileBytes: 5,
    });
    expect(copy.getSnapshot()).toMatchObject({ phase: 'unavailable', error: 'file-too-large' });
    expect(server.requests.filter((r) => r.url.startsWith('/api/shares'))).toEqual([]);
    const relay = storedCopyRelayStorage(copy, {
      upload: async () => {
        throw new RelayStorageError('too-large');
      },
      download: vi.fn(),
      remove: vi.fn(),
    });
    await expect(
      relay.upload([randomFile('x', 1).file], {
        signal: new AbortController().signal,
        onProgress: () => undefined,
      }),
    ).rejects.toBeInstanceOf(RelayStorageError);
    copy.dispose();
  });

  it('can be deleted by its sender: the link stops working', async () => {
    const { file } = randomFile('draft.docx', CHUNK);
    const copy = new StoredCopy();
    copy.start([file], limits());
    const ready = await waitFor(
      () => copy.getSnapshot(),
      (s) => s.phase === 'ready',
    );
    await copy.delete();
    expect(copy.getSnapshot().phase).toBe('deleted');
    const parsed = parseStoredCopyRef(ready.ref!)!;
    expect((await download(parsed.id, parsed.secret)).error).toBe('deleted');
    copy.dispose();
  });

  it('resumes a remembered upload with the same link after a restart', async () => {
    const { file, bytes } = randomFile('podcast.mp3', 5 * CHUNK, 'audio/mpeg');
    // First page: the package is created, then the page is closed before the upload is done
    // (held at its pause gate, so it can't finish first). Closing keeps it resumable.
    const first = new StoredCopy();
    first.setPaused(true);
    first.start([file], limits());
    const { ref } = await waitFor(
      () => first.getSnapshot(),
      (s) => !!s.ref,
    );
    first.dispose();
    const [pending] = listPendingUploads();
    expect(pending?.handle.id).toBe(ref!.split('.')[0]);
    expect(decodeShareSecret(ref!.split('.')[1]!)).toEqual(pending!.handle.secret);

    // Later: the same file is chosen again.
    const second = new StoredCopy();
    second.start([file], limits(), pending);
    expect(second.getSnapshot().ref).toBe(ref);
    await waitFor(
      () => second.getSnapshot(),
      (s) => s.phase === 'ready',
    );
    const parsed = parseStoredCopyRef(ref!)!;
    const result = await download(parsed.id, parsed.secret);
    expect(sha(result.files[0]!.bytes)).toBe(sha(bytes));
    second.dispose();
  });

  it('counts an upload as done when another tab finished the same package', async () => {
    const { file, bytes } = randomFile('slides.key', 4 * CHUNK);
    const controller = new AbortController();
    let handle: PackageHandle | null = null;
    let release = () => undefined as void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let gateCalls = 0;
    // Tab 1 stops after its first chunk (held at the gate).
    const tab1 = uploadPackage([file], CHUNK, {
      signal: controller.signal,
      keepOnFailure: true,
      onCreated: (created) => (handle = created),
      gate: () => (++gateCalls > 1 ? held : Promise.resolve()),
    });
    await waitFor(
      () => chunkPuts(server).length,
      (n) => n >= 1,
    );
    // Tab 2 resumes the same package and finishes it.
    const tab2 = await uploadPackage([file], CHUNK, {
      signal: new AbortController().signal,
      resume: handle!,
    });
    // Tab 1 carries on into a package that no longer takes uploads: that's success, not an error.
    release();
    const done = await tab1;
    expect(done.id).toBe(tab2.id);
    expect(done.expiresAt).toBe(tab2.expiresAt);
    const result = await download(tab2.id, encodeShareSecret(tab2.secret));
    expect(sha(result.files[0]!.bytes)).toBe(sha(bytes));
  });
});

describe('a server that can’t store files right now', () => {
  it('leaves the link live-only within moments, instead of holding up the QR code', async () => {
    failures = ({ method, url }) => (method === 'POST' && url === '/api/shares' ? 503 : null);
    const copy = new StoredCopy();
    const started = Date.now();
    copy.start([randomFile('notes.pdf', 10_000).file], {
      enabled: true,
      ttlSeconds: 3600,
      maxFileBytes: 1e9,
      maxPackageBytes: 1e9,
      maxFiles: 100,
      chunkBytes: CHUNK,
    });
    const failed = await waitFor(
      () => copy.getSnapshot(),
      (s) => s.phase === 'failed',
    );
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(failed.ref).toBeNull(); // the link carries no stored copy
    copy.dispose();
  });
});

describe('an upload that can never finish', () => {
  it('is reported as failed (not ready), and its partial data is removed', async () => {
    const { file } = randomFile('photo.raw', 2 * CHUNK);
    failures = ({ method, url }) => (method === 'PUT' && url.includes('/chunks/') ? 413 : null);
    const copy = new StoredCopy();
    copy.start([file], {
      enabled: true,
      ttlSeconds: 3600,
      maxFileBytes: 1e9,
      maxPackageBytes: 1e9,
      maxFiles: 100,
      chunkBytes: CHUNK,
    });
    const failed = await waitFor(
      () => copy.getSnapshot(),
      (s) => s.phase === 'failed',
    );
    expect(failed.phase).not.toBe('ready');
    expect(listPendingUploads()).toEqual([]);
    await waitFor(
      () => server.requests.filter((r) => r.method === 'DELETE').length,
      (n) => n > 0,
    );
    expect(HttpError).toBeDefined();
    copy.dispose();
  });
});

describe('the stored copy in a link', () => {
  const id = 'AbCdEfGhIjKlMnOpQrStUv';
  const key = 'k'.repeat(43);
  it('is read from the fragment, also when an app appended tracking to the URL', () => {
    expect(parseStoredCopyRef(`#${id}.${key}`)).toEqual({ id, secret: key });
    expect(parseStoredCopyRef(`#${id}.${key}?igsh=MWQ1ZGUxMzBkMA%3D%3D`)).toEqual({
      id,
      secret: key,
    });
    expect(parseStoredCopyRef(`${id}.${key}&utm_source=chat`)).toEqual({ id, secret: key });
  });
  it('is absent from live-only links and ignores anything malformed', () => {
    for (const fragment of ['', '#', `#${id}`, `#${id}.${key.slice(1)}`, `#${id}.${key}x`, '#a.b'])
      expect(parseStoredCopyRef(fragment)).toBeNull();
  });
});
