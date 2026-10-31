/// <reference lib="webworker" />
/**
 * Hashes package bytes off the main thread (see packageHasher.ts): SHA-256 in
 * JavaScript costs a few milliseconds per MiB, which on a phone would make
 * the page stutter during every upload and download.
 *
 *   ← {type:'start', files}        → {type:'ready'}
 *   ← {type:'update', id, start, bytes}  → {type:'ack', id}
 *   ← {type:'digests', id}         → {type:'digests', id, digests} | {type:'error', id}
 */
import { PackageHasher } from './packageHasher';

declare const self: DedicatedWorkerGlobalScope;

let hasher: PackageHasher | null = null;

self.onmessage = (event: MessageEvent) => {
  const message = event.data as
    | { type: 'start'; files: Array<{ offset: number; size: number }> }
    | { type: 'update'; id: number; start: number; bytes: ArrayBuffer }
    | { type: 'digests'; id: number };
  try {
    switch (message.type) {
      case 'start':
        hasher = new PackageHasher(message.files);
        self.postMessage({ type: 'ready' });
        return;
      case 'update':
        hasher!.update(message.start, new Uint8Array(message.bytes));
        self.postMessage({ type: 'ack', id: message.id });
        return;
      case 'digests':
        self.postMessage({ type: 'digests', id: message.id, digests: hasher!.digests() });
        return;
    }
  } catch {
    self.postMessage({ type: 'error', id: 'id' in message ? message.id : -1 });
  }
};
