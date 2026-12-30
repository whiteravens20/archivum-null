import type { StorageBackend } from './index.js';
import type { VaultMetadata } from '../vault/types.js';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

/**
 * Staging area for chunked uploads. It sits beside the vault directories and its name
 * passes the id pattern, so it has to be refused wherever a vault id is accepted.
 */
const UPLOADS_DIR = '_uploads';

const DATA_FILE = 'data.enc';
const META_FILE = 'meta.json';
/** Metadata is written here first, then renamed onto META_FILE. A crash can leave one. */
const META_DRAFT = 'meta.json.tmp';
const VAULT_FILES: readonly string[] = [DATA_FILE, META_FILE, META_DRAFT];

/**
 * A file opened with this is on the disk when its write returns. fsync would do the same, but
 * Node refuses it under the permission model that the image and the LXC unit start it with.
 */
const { O_WRONLY, O_CREAT, O_TRUNC, O_SYNC } = fs.constants;
const WRITE_THROUGH = O_WRONLY | O_CREAT | O_TRUNC | O_SYNC;

/** The disk saying that nothing has that name. Any other error leaves open what is there. */
function isMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === 'ENOENT';
}

export class LocalStorage implements StorageBackend {
  /** The last metadata write of a vault, while it is under way. */
  private readonly metadataWrites = new Map<string, Promise<void>>();

  constructor(private basePath: string) {}

  async init(): Promise<void> {
    await fsp.mkdir(this.basePath, { recursive: true });
  }

  /**
   * The name of a vault's directory, or null when no vault could be called that. One beside
   * the vaults can have any name.
   */
  private dirName(vaultId: string): string | null {
    // Sanitize vaultId to prevent path traversal
    const safe = vaultId.replace(/[^a-zA-Z0-9_-]/g, '');
    return safe && safe === vaultId && safe !== UPLOADS_DIR ? safe : null;
  }

  private vaultDir(vaultId: string): string {
    const safe = this.dirName(vaultId);
    if (!safe) throw new Error('Invalid vault ID');
    return path.join(this.basePath, safe);
  }

  private dataPath(vaultId: string): string {
    return path.join(this.vaultDir(vaultId), DATA_FILE);
  }

  private metaPath(vaultId: string): string {
    return path.join(this.vaultDir(vaultId), META_FILE);
  }

  async writeFile(vaultId: string, stream: Readable, maxSize?: number): Promise<number> {
    const dir = this.vaultDir(vaultId);
    await fsp.mkdir(dir, { recursive: true });

    const filePath = this.dataPath(vaultId);
    const writeStream = fs.createWriteStream(filePath);

    let size = 0;
    const counter = new Transform({
      transform(chunk, _encoding, callback) {
        size += chunk.length;
        if (maxSize !== undefined && size > maxSize) {
          // Abort immediately — avoid buffering excess data on disk
          callback(Object.assign(new Error('File too large'), { statusCode: 413 }));
          return;
        }
        this.push(chunk);
        callback();
      },
    });

    try {
      await pipeline(stream, counter, writeStream);
    } catch (err) {
      // Clean up partial file so no orphan data remains on disk
      await fsp.rm(filePath, { force: true }).catch(() => {});
      throw err;
    }
    return size;
  }

  async readFile(vaultId: string, size?: number): Promise<Readable | null> {
    const filePath = this.dataPath(vaultId);
    try {
      // The metadata is on the disk when its write returns, the file only some seconds
      // later. A power cut in between leaves one that is empty or too short, and a client
      // that was promised more bytes would wait for the rest until the connection ends.
      if (size !== undefined && (await fsp.stat(filePath)).size !== size) return null;
      // Opened here. A stream made from a path opens it later, and would fail on its way
      // to the client, with the download taken.
      const file = await fsp.open(filePath);
      return file.createReadStream();
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
  }

  /**
   * The writes of one vault follow one another, so the last one asked for is the one that
   * stays. Each replaces the file as a whole: a crash or a full disk in the middle of one
   * leaves the metadata from before it, not half a file that the next start would take
   * for an orphaned vault.
   */
  async writeMetadata(vaultId: string, meta: VaultMetadata): Promise<void> {
    const dir = this.vaultDir(vaultId);
    const draft = path.join(dir, META_DRAFT);
    // As it is now: the caller goes on counting downloads in the same object.
    const body = JSON.stringify(meta);
    const write = this.metadataWritten(vaultId).then(async () => {
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(draft, body, { encoding: 'utf-8', flag: WRITE_THROUGH });
      await fsp.rename(draft, this.metaPath(vaultId));
    });
    this.metadataWrites.set(vaultId, write);
    try {
      await write;
    } finally {
      if (this.metadataWrites.get(vaultId) === write) this.metadataWrites.delete(vaultId);
    }
  }

  /** Waits for the metadata write of a vault that is under way, however it ends. */
  private async metadataWritten(vaultId: string): Promise<void> {
    await this.metadataWrites.get(vaultId)?.catch(() => {});
  }

  async readMetadata(vaultId: string): Promise<VaultMetadata | null> {
    if (!this.dirName(vaultId)) return null; // `lost+found`, where the path is a volume
    let raw: string;
    try {
      raw = await fsp.readFile(this.metaPath(vaultId), 'utf-8');
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
    try {
      return JSON.parse(raw) as VaultMetadata;
    } catch {
      return null; // no metadata either: nothing this app has written whole
    }
  }

  async deleteVault(vaultId: string): Promise<boolean> {
    if (!this.dirName(vaultId)) return false;
    const dir = this.vaultDir(vaultId);
    // A write still under way would put the directory back.
    await this.metadataWritten(vaultId);
    try {
      // No `force`: a missing directory must reject so the caller can tell it apart
      // from a vault that was actually removed.
      await fsp.rm(dir, { recursive: true });
      return true;
    } catch (err) {
      if (isMissing(err)) return false;
      throw err;
    }
  }

  async listVaults(): Promise<string[]> {
    try {
      const entries = await fsp.readdir(this.basePath, { withFileTypes: true });
      return entries.filter((e) => e.isDirectory() && e.name !== UPLOADS_DIR).map((e) => e.name);
    } catch (err) {
      if (isMissing(err)) return [];
      throw err;
    }
  }

  async holdsOnlyVaultFiles(vaultId: string): Promise<boolean> {
    if (!this.dirName(vaultId)) return false;
    try {
      const entries = await fsp.readdir(this.vaultDir(vaultId), { withFileTypes: true });
      return entries.every((e) => e.isFile() && VAULT_FILES.includes(e.name));
    } catch (err) {
      if (isMissing(err)) return false;
      throw err;
    }
  }

  // ── Chunked upload helpers ─────────────────────────────────────────────────

  private uploadDir(uploadId: string): string {
    const safe = uploadId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safe || safe !== uploadId) throw new Error('Invalid upload ID');
    return path.join(this.basePath, UPLOADS_DIR, safe);
  }

  private uploadDataPath(uploadId: string): string {
    return path.join(this.uploadDir(uploadId), DATA_FILE);
  }

  async appendChunk(
    uploadId: string,
    stream: Readable,
    maxTotalSize: number,
    currentSize: number,
  ): Promise<number> {
    const dir = this.uploadDir(uploadId);
    await fsp.mkdir(dir, { recursive: true });

    const filePath = this.uploadDataPath(uploadId);
    // flags: 'a' = append; creates the file if it doesn't exist
    const writeStream = fs.createWriteStream(filePath, { flags: 'a' });

    let chunkBytes = 0;
    const counter = new Transform({
      transform(chunk, _encoding, callback) {
        chunkBytes += chunk.length;
        if (currentSize + chunkBytes > maxTotalSize) {
          callback(Object.assign(new Error('File too large'), { statusCode: 413 }));
          return;
        }
        this.push(chunk);
        callback();
      },
    });

    try {
      await pipeline(stream, counter, writeStream);
    } catch (err) {
      // On size overflow, clean up the partial chunk data that was appended.
      // We truncate back to the size before this chunk started.
      const filePath = this.uploadDataPath(uploadId);
      await fsp.truncate(filePath, currentSize).catch(() => {});
      throw err;
    }
    return chunkBytes;
  }

  async finalizeChunkedUpload(uploadId: string, vaultId: string): Promise<void> {
    const src = this.uploadDataPath(uploadId);
    const destDir = this.vaultDir(vaultId);
    await fsp.mkdir(destDir, { recursive: true });
    await fsp.rename(src, this.dataPath(vaultId));
    // Remove now-empty upload directory
    await fsp.rm(this.uploadDir(uploadId), { recursive: true, force: true }).catch(() => {});
  }

  async deleteChunkedUpload(uploadId: string): Promise<void> {
    await fsp.rm(this.uploadDir(uploadId), { recursive: true, force: true }).catch(() => {});
  }

  async purgeOrphanedUploads(activeUploadIds: Set<string>): Promise<void> {
    const uploadsDir = path.join(this.basePath, UPLOADS_DIR);
    try {
      const entries = await fsp.readdir(uploadsDir, { withFileTypes: true });
      const orphans = entries
        .filter((e) => e.isDirectory() && !activeUploadIds.has(e.name))
        .map((e) =>
          fsp.rm(path.join(uploadsDir, e.name), { recursive: true, force: true }).catch(() => {}),
        );
      await Promise.allSettled(orphans);
    } catch {
      // _uploads dir doesn't exist yet — nothing to purge
    }
  }
}
