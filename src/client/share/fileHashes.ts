/**
 * Per-file SHA-256 of share packages — see packageHasher.ts. This module runs
 * the hashing in a Web Worker (hashWorker.ts) so a phone's page stays
 * responsive while it uploads or downloads, and on the page itself where a
 * worker isn't available.
 */
import { PackageHasher } from './packageHasher';

export { createSha256, PackageHasher, SHA256_HEX_PATTERN, toHex } from './packageHasher';

/** A PackageHasher that may run elsewhere: feed in order, await the digests at the end. */
export interface AsyncPackageHasher {
  /** Feeds `bytes` (starting at stream offset `start`); resolves when more may be fed. */
  update(start: number, bytes: Uint8Array): Promise<void>;
  digests(): Promise<string[]>;
  close(): void;
}

/** Batches handed to the worker before the caller waits (backpressure; each is one chunk). */
const HASH_IN_FLIGHT = 2;

/**
 * Hashes in a Web Worker, so the page stays responsive; on the page itself
 * where workers aren't available (or the worker doesn't start).
 */
export async function startPackageHasher(
  files: ReadonlyArray<{ offset: number; size: number }>,
): Promise<AsyncPackageHasher> {
  const total = files.reduce((sum, file) => sum + file.size, 0);
  // Small packages hash in moments; a worker's start-up would cost more than it saves.
  if (total < INLINE_BELOW_BYTES) return inlineHasher(files);
  return (await startWorkerHasher(files)) ?? inlineHasher(files);
}

const INLINE_BELOW_BYTES = 8 * 1024 * 1024;

function inlineHasher(files: ReadonlyArray<{ offset: number; size: number }>): AsyncPackageHasher {
  const hasher = new PackageHasher(files);
  return {
    update: async (start, bytes) => hasher.update(start, bytes),
    digests: async () => hasher.digests(),
    close: () => undefined,
  };
}

async function startWorkerHasher(
  files: ReadonlyArray<{ offset: number; size: number }>,
): Promise<AsyncPackageHasher | null> {
  if (typeof Worker === 'undefined') return null;
  let worker: Worker;
  try {
    worker = new Worker(new URL('./hashWorker.ts', import.meta.url), { type: 'module' });
  } catch {
    return null;
  }
  const started = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 3_000);
    worker.onmessage = (event: MessageEvent) => {
      if ((event.data as { type?: string })?.type !== 'ready') return;
      clearTimeout(timer);
      resolve(true);
    };
    worker.onerror = () => {
      clearTimeout(timer);
      resolve(false);
    };
    worker.postMessage({
      type: 'start',
      files: files.map(({ offset, size }) => ({ offset, size })),
    });
  });
  if (!started) {
    worker.terminate();
    return null;
  }

  type Reply = { type: 'ack' | 'digests' | 'error'; id: number; digests?: string[] };
  const waiting = new Map<
    number,
    { resolve: (reply: Reply) => void; reject: (e: Error) => void }
  >();
  let failure: Error | null = null;
  let nextId = 0;
  const fail = (error: Error) => {
    failure ??= error;
    for (const waiter of waiting.values()) waiter.reject(failure);
    waiting.clear();
  };
  worker.onmessage = (event: MessageEvent) => {
    const reply = event.data as Reply;
    const waiter = waiting.get(reply.id);
    if (!waiter) return;
    waiting.delete(reply.id);
    if (reply.type === 'error') waiter.reject(new Error('Hashing failed'));
    else waiter.resolve(reply);
  };
  worker.onerror = () => fail(new Error('The hashing worker stopped'));
  const request = (message: object, transfer: Transferable[] = []) =>
    new Promise<Reply>((resolve, reject) => {
      if (failure) {
        reject(failure);
        return;
      }
      const id = nextId++;
      waiting.set(id, { resolve, reject });
      worker.postMessage({ ...message, id }, transfer);
    });

  const inFlight: Array<Promise<unknown>> = [];
  return {
    async update(start, bytes) {
      // A copy goes to the worker: the caller still needs its bytes (to encrypt or save them).
      const copy = bytes.slice();
      const done = request({ type: 'update', start, bytes: copy.buffer }, [copy.buffer]);
      done.catch(() => undefined);
      inFlight.push(done);
      while (inFlight.length > HASH_IN_FLIGHT) await inFlight.shift();
    },
    async digests() {
      await Promise.all(inFlight);
      const reply = await request({ type: 'digests' });
      return reply.digests!;
    },
    close() {
      worker.terminate();
      fail(new Error('Closed'));
    },
  };
}
