import type { Readable } from 'node:stream';
import type { VaultMetadata } from '../vault/types.js';

/**
 * For what reads, lists and deletes a vault, one that is not there is an answer: null,
 * false, or not in the list. A disk that refuses is none, and rejects. Taken for the same,
 * it had vaults deleted whose files could only not be read just then.
 */
export interface StorageBackend {
  init(): Promise<void>;
  writeFile(vaultId: string, stream: Readable, maxSize?: number): Promise<number>;
  /** Null as well for a file that is not of the given size: nothing could decrypt it. */
  readFile(vaultId: string, size?: number): Promise<Readable | null>;
  writeMetadata(vaultId: string, meta: VaultMetadata): Promise<void>;
  readMetadata(vaultId: string): Promise<VaultMetadata | null>;
  deleteVault(vaultId: string): Promise<boolean>;
  listVaults(): Promise<string[]>;
  /** Whether the directory holds nothing but what this backend writes into a vault. */
  holdsOnlyVaultFiles(vaultId: string): Promise<boolean>;
  /** Append a chunk to an in-progress upload identified by uploadId. Returns total bytes written so far. */
  appendChunk(
    uploadId: string,
    stream: Readable,
    maxTotalSize: number,
    currentSize: number,
  ): Promise<number>;
  /** Move the assembled chunk file into a finalized vault directory. */
  finalizeChunkedUpload(uploadId: string, vaultId: string): Promise<void>;
  /** Remove temporary chunk directory (cleanup on abort / timeout). */
  deleteChunkedUpload(uploadId: string): Promise<void>;
  /** Remove all _uploads directories that have no matching in-memory session (orphan cleanup on restart). */
  purgeOrphanedUploads(activeUploadIds: Set<string>): Promise<void>;
}
