/**
 * VaultManager.consumeDownload tests — ensures concurrent downloads do not
 * delete the vault before all in-flight downloads have finished.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { VaultManager as VaultManagerType } from '../vault/manager.js';
import type { LocalStorage as LocalStorageType } from '../storage/local.js';

function makeStream(data: string): Readable {
  return Readable.from(Buffer.from(data));
}

function drainStream(stream: Readable): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}

describe('VaultManager — concurrent consumeDownload cleanup', () => {
  let tempDir: string;
  let manager: VaultManagerType;
  let LocalStorageClass: typeof LocalStorageType;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'arch-consume-test-'));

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

  it('keeps vault alive until all concurrent downloads finish', async () => {
    const payload = 'secret-payload-'.repeat(4);
    const vault = await manager.createVault(makeStream(payload), 3600, 2);

    let firstEntered!: () => void;
    const firstEnteredPromise = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });
    let releaseFirst!: () => void;
    const releaseFirstPromise = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const origReadFile = LocalStorageClass.prototype.readFile;
    let callCount = 0;
    vi.spyOn(LocalStorageClass.prototype, 'readFile').mockImplementation(async function (
      this: LocalStorageType,
      vaultId: string,
    ) {
      callCount += 1;
      if (callCount === 1) {
        firstEntered();
        await releaseFirstPromise;
      }
      return origReadFile.call(this, vaultId);
    });

    const d1Promise = manager.consumeDownload(vault.vaultId);
    try {
      await firstEnteredPromise;

      // Second concurrent download consumes the last slot and finishes first
      const d2 = await manager.consumeDownload(vault.vaultId);
      expect(d2).not.toBeNull();
      expect(await drainStream(d2!.stream)).toBe(payload);

      // The first download is still in flight, so the vault must not be deleted yet
      expect(manager.hasVault(vault.vaultId)).toBe(true);
    } finally {
      releaseFirst();
    }

    const d1 = await d1Promise;
    expect(d1).not.toBeNull();
    expect(await drainStream(d1!.stream)).toBe(payload);

    // Once all concurrent downloads finish and remainingDownloads <= 0, the vault is deleted
    expect(manager.hasVault(vault.vaultId)).toBe(false);
  });

  /** What the timer runs every minute. */
  const purge = () => (manager as unknown as { purgeExpired(): Promise<void> }).purgeExpired();

  it('deletes the vault when the client gives the last download up', async () => {
    const vault = await manager.createVault(makeStream('secret-payload-'.repeat(4)), 3600, 1);
    const download = await manager.consumeDownload(vault.vaultId);

    download!.stream.destroy();
    await new Promise((resolve) => download!.stream.once('close', resolve));

    expect(manager.hasVault(vault.vaultId)).toBe(false);
  });

  it('counts a download once, although its stream both ends and closes', async () => {
    const vault = await manager.createVault(makeStream('secret-payload-'.repeat(4)), 3600, 3);
    const downloads = [];
    for (let i = 0; i < 3; i++) downloads.push((await manager.consumeDownload(vault.vaultId))!);

    for (const { stream } of downloads) {
      expect(manager.hasVault(vault.vaultId)).toBe(true);
      stream.resume();
      await once(stream, 'close');
    }

    expect(manager.hasVault(vault.vaultId)).toBe(false);
  });

  it('leaves a vault to the last download that is still running', async () => {
    const payload = 'secret-payload-'.repeat(4);
    const vault = await manager.createVault(makeStream(payload), 3600, 1);
    const download = await manager.consumeDownload(vault.vaultId);

    await purge();

    expect(manager.hasVault(vault.vaultId)).toBe(true);
    expect(await drainStream(download!.stream)).toBe(payload);
    expect(manager.hasVault(vault.vaultId)).toBe(false);
  });

  it('deletes a vault whose time is up although a download is running', async () => {
    const vault = await manager.createVault(makeStream('secret-payload-'.repeat(4)), 3600, 2);
    const download = await manager.consumeDownload(vault.vaultId);
    download!.meta.expiresAt = Date.now() - 1;

    await purge();

    expect(manager.hasVault(vault.vaultId)).toBe(false);
    download!.stream.destroy();
  });
});
