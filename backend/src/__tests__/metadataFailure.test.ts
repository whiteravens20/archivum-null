import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Readable } from 'node:stream';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { VaultManager as VaultManagerType } from '../vault/manager.js';
import type { LocalStorage as LocalStorageType } from '../storage/local.js';

function makeStream(data: string): Readable {
  return Readable.from(Buffer.from(data));
}

/** A disk that is full, or a volume that went away, when the metadata of a vault is written. */
describe('VaultManager — metadata that cannot be written', () => {
  let tempDir: string;
  let manager: VaultManagerType;
  let LocalStorageClass: typeof LocalStorageType;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'arch-manager-test-'));

    vi.stubEnv('STORAGE_PATH', tempDir);
    vi.stubEnv('MAX_FILE_SIZE', String(10 * 1024 * 1024));
    vi.stubEnv('MAX_TTL', '604800');

    vi.resetModules();
    const localMod = await import('../storage/local.js');
    LocalStorageClass = localMod.LocalStorage;
    const mod = await import('../vault/manager.js');
    manager = new mod.VaultManager();
    await manager.init();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await manager.shutdown();
    vi.unstubAllEnvs();
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it('deletes the vault directory when writing metadata fails in createVault', async () => {
    const writeErr = new Error('Simulated disk full during writeMetadata');
    vi.spyOn(LocalStorageClass.prototype, 'writeMetadata').mockRejectedValueOnce(writeErr);

    await expect(
      manager.createVault(makeStream('secret-payload-'.repeat(4)), 3600, 1),
    ).rejects.toBe(writeErr);

    const entries = await fsp.readdir(tempDir);
    expect(entries).toEqual([]);
  });

  it('creates the vault and keeps its directory when writing metadata succeeds', async () => {
    const meta = await manager.createVault(makeStream('secret-payload-'.repeat(4)), 3600, 1);

    expect(manager.getVault(meta.vaultId)).toEqual(meta);
    const entries = await fsp.readdir(tempDir);
    expect(entries).toEqual([meta.vaultId]);
  });

  it('deletes the vault directory of a chunked upload too', async () => {
    const data = 'c'.repeat(64);
    const session = manager.initChunkedUpload(data.length, 3600, 1);
    await manager.appendChunk(session.uploadId, 0, makeStream(data));
    vi.spyOn(LocalStorageClass.prototype, 'writeMetadata').mockRejectedValueOnce(
      new Error('disk full'),
    );

    await expect(manager.completeChunkedUpload(session.uploadId)).rejects.toThrow('disk full');

    const entries = (await fsp.readdir(tempDir)).filter((name) => name !== '_uploads');
    expect(entries).toEqual([]);
    expect(manager.getStats().totalVaults).toBe(0);
  });

  it('gives the download back when its count cannot be written', async () => {
    const vault = await manager.createVault(makeStream('secret-payload-'.repeat(4)), 3600, 1);
    vi.spyOn(LocalStorageClass.prototype, 'writeMetadata').mockRejectedValueOnce(
      new Error('disk full'),
    );

    await expect(manager.consumeDownload(vault.vaultId)).rejects.toThrow('disk full');

    // Memory says what the disk still says, and the next try gets the file.
    expect(manager.getVault(vault.vaultId)?.remainingDownloads).toBe(1);
    const result = await manager.consumeDownload(vault.vaultId);
    expect(result!.meta.remainingDownloads).toBe(0);
    for await (const _ of result!.stream) {
      /* drain */
    }
    expect(manager.hasVault(vault.vaultId)).toBe(false);
  });
});
