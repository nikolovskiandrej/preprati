/**
 * SHA-256 of every file in a share package, computed while the package's
 * concatenated byte stream passes through once, in order — the sender while
 * reading files for upload, the recipient while decrypting them. Neither side
 * ever holds a whole file in memory for it (Web Crypto can only hash a
 * complete buffer, hence the incremental implementation).
 */
import { sha256 } from '@noble/hashes/sha2.js';

/** A hex SHA-256 digest: what the manifest carries for each file. */
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

/** Incremental SHA-256 of one byte stream. */
export function createSha256() {
  const hash = sha256.create();
  return {
    update(bytes: Uint8Array) {
      hash.update(bytes);
    },
    hex(): string {
      return toHex(hash.digest());
    },
  };
}

/**
 * Hashes the files of a package from its concatenated stream. Bytes must be
 * fed contiguously from offset 0; each file's digest covers exactly its range.
 */
export class PackageHasher {
  private readonly hashes;
  private position = 0;

  constructor(private readonly files: ReadonlyArray<{ offset: number; size: number }>) {
    this.hashes = files.map(() => createSha256());
  }

  /** Feeds `bytes`, which start at stream offset `start`. */
  update(start: number, bytes: Uint8Array): void {
    if (start !== this.position) throw new Error('Package bytes must be hashed in order');
    const end = start + bytes.byteLength;
    this.files.forEach((file, i) => {
      const from = Math.max(start, file.offset);
      const to = Math.min(end, file.offset + file.size);
      if (to > from) this.hashes[i]!.update(bytes.subarray(from - start, to - start));
    });
    this.position = end;
  }

  get hashedBytes(): number {
    return this.position;
  }

  /** Hex digests, one per file, once every byte went through. */
  digests(): string[] {
    const total = this.files.reduce((sum, file) => sum + file.size, 0);
    if (this.position !== total) throw new Error('Not every byte of the package was hashed');
    return this.hashes.map((hash) => hash.hex());
  }
}
