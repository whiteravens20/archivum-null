import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Readable } from 'node:stream';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { VaultManager as VaultManagerType } from '../vault/manager.js';
import type { LocalStorage as LocalStorageType } from '../storage/local.js';

function makeStream(data: string | Buffer): Readable {
  return Readable.from(Buffer.isBuffer(data) ? data : Buffer.from(data));
}

describe('VaultManager.completeChunkedUpload', () => {
  let tempDir: string;
  let manager: VaultManagerType;
  let LocalStorage: typeof LocalStorageType;

  async function initManager(extraEnv: Record<string, string> = {}): Promise<VaultManagerType> {
    if (manager) {
      await manager.shutdown();
    }
    vi.stubEnv('STORAGE_PATH', tempDir);
    vi.stubEnv('MAX_FILE_SIZE', String(10 * 1024 * 1024));
    vi.stubEnv('MAX_TTL', '604800');
    for (const [k, v] of Object.entries(extraEnv)) {
      vi.stubEnv(k, v);
    }

    vi.resetModules();
    const storageMod = await import('../storage/local.js');
    LocalStorage = storageMod.LocalStorage;
    const mod = await import('../vault/manager.js');
    manager = new mod.VaultManager();
    await manager.init();
    return manager;
  }

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'arch-complete-chunked-'));
    await initManager();
  });

  afterEach(async () => {
    await manager.shutdown();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it('throws 404 when the upload session does not exist', async () => {
    const deleteSpy = vi.spyOn(LocalStorage.prototype, 'deleteChunkedUpload');

    await expect(manager.completeChunkedUpload('nonexistent-upload-id-01')).rejects.toMatchObject({
      statusCode: 404,
      message: 'Upload session not found or expired',
    });

    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it('throws 404 and releases the session, its files, and its accounting when the session has expired', async () => {
    vi.useFakeTimers();
    const start = Date.UTC(2025, 0, 1, 0, 0, 0);
    vi.setSystemTime(start);

    await initManager({ MAX_TOTAL_STORAGE: '100' });
    const deleteSpy = vi.spyOn(LocalStorage.prototype, 'deleteChunkedUpload');

    const { uploadId } = manager.initChunkedUpload(100, 3600, 1);
    await manager.appendChunk(uploadId, 0, makeStream('a'.repeat(50)));

    // Move well past the upload session expiry window
    vi.setSystemTime(start + 24 * 60 * 60 * 1000);

    await expect(manager.completeChunkedUpload(uploadId)).rejects.toMatchObject({
      statusCode: 404,
      message: 'Upload session not found or expired',
    });

    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).toHaveBeenCalledWith(uploadId);

    // Calling again treats the session as gone (deleted from uploadSessions)
    await expect(manager.completeChunkedUpload(uploadId)).rejects.toMatchObject({
      statusCode: 404,
      message: 'Upload session not found or expired',
    });
    expect(deleteSpy).toHaveBeenCalledTimes(1);

    // Quota reservation was released, so a new full-quota upload can start
    const replacement = manager.initChunkedUpload(100, 3600, 1);
    expect(replacement.uploadId).toHaveLength(24);
  });

  it('throws 400 with exact byte counts when receivedBytes does not equal totalSize', async () => {
    const { uploadId } = manager.initChunkedUpload(100, 3600, 1);
    await manager.appendChunk(uploadId, 0, makeStream('x'.repeat(40)));

    await expect(manager.completeChunkedUpload(uploadId)).rejects.toMatchObject({
      statusCode: 400,
      message: 'Upload incomplete: expected 100 bytes, got 40',
    });

    // Session must remain intact so the remaining bytes can still be appended and completed
    await manager.appendChunk(uploadId, 1, makeStream('y'.repeat(60)));
    const meta = await manager.completeChunkedUpload(uploadId);
    expect(meta.ciphertextSize).toBe(100);
  });

  it('resets session.writing and rethrows when storage.finalizeChunkedUpload fails', async () => {
    const { uploadId } = manager.initChunkedUpload(100, 3600, 1);
    await manager.appendChunk(uploadId, 0, makeStream('z'.repeat(100)));

    const boom = new Error('rename failed');
    vi.spyOn(LocalStorage.prototype, 'finalizeChunkedUpload').mockRejectedValueOnce(boom);

    await expect(manager.completeChunkedUpload(uploadId)).rejects.toBe(boom);

    // Retry must succeed rather than failing with 409 sessionBusy
    const meta = await manager.completeChunkedUpload(uploadId);
    expect(meta.ciphertextSize).toBe(100);
  });

  it('finalizes a complete upload and stores exact VaultMetadata', async () => {
    vi.useFakeTimers();
    const now = Date.UTC(2025, 5, 15, 12, 0, 0);
    vi.setSystemTime(now);

    const { uploadId } = manager.initChunkedUpload(100, 3600, 3, 65536);
    await manager.appendChunk(uploadId, 0, makeStream('a'.repeat(100)));

    const meta = await manager.completeChunkedUpload(uploadId);

    expect(meta).toEqual({
      vaultId: expect.stringMatching(/^[a-zA-Z0-9_-]{24}$/),
      ciphertextSize: 100,
      chunkPlaintextSize: 65536,
      createdAt: now,
      expiresAt: now + 3600 * 1000,
      remainingDownloads: 3,
      maxDownloads: 3,
    });
    expect(manager.getVault(meta.vaultId)).toEqual(meta);
  });
});
