/**
 * What the vault manager counts and says about the vaults it has: those that are over and
 * not deleted yet, directories that are none of its own, errors of the disk without a code.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { VaultManager } from '../vault/manager.js';

describe('VaultManager — what it counts and says', () => {
  let manager: VaultManager;
  let storageDir: string;
  let warn: ReturnType<typeof vi.spyOn>;

  const start = async () => {
    vi.resetModules();
    const module = await import('../vault/manager.js');
    manager = new module.VaultManager();
    await manager.init();
  };
  const store = (size: number, downloads = 5) =>
    manager.createVault(Readable.from([Buffer.alloc(size)]), 3600, downloads);

  beforeEach(async () => {
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-vault-counts-'));
    vi.stubEnv('STORAGE_PATH', storageDir);
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await start();
  });

  afterEach(async () => {
    await manager.shutdown();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  it('counts a vault that is over among all of them, and not among those that can be fetched', async () => {
    const [expired, usedUp] = [await store(100), await store(200)];
    await store(400, 1);
    expired.expiresAt = Date.now() - 1;
    usedUp.remainingDownloads = 0;

    expect(manager.getStats()).toEqual({
      totalVaults: 3,
      activeVaults: 1,
      totalStorageBytes: 400,
    });
  });

  it.each([
    [1, /left alone: aa\. Give/],
    [5, /left alone: \w\w(, \w\w){4}\. Give/],
    [6, /left alone: \w\w(, \w\w){4} and 1 more\. Give/],
  ])(
    'names five at most of %i directories that are not its own, and counts the rest',
    async (many, said) => {
      await manager.shutdown();
      const foreign = ['aa', 'bb', 'cc', 'dd', 'ee', 'ff'].slice(0, many);
      for (const name of foreign) fs.mkdirSync(path.join(storageDir, name));

      await start();

      expect(warn.mock.calls).toEqual([[expect.stringMatching(said)]]);
      expect(foreign.every((name) => fs.existsSync(path.join(storageDir, name)))).toBe(true);
    },
  );

  it('says nothing of a file beside the vaults or of its own directory for unfinished uploads', async () => {
    await manager.shutdown();
    fs.writeFileSync(path.join(storageDir, 'README'), 'not a vault');
    fs.mkdirSync(path.join(storageDir, '_uploads', 'left-over'), { recursive: true });

    await start();

    expect(warn).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(storageDir, 'README'))).toBe(true);
    // Nobody can go on with an upload from before the start.
    expect(fs.readdirSync(path.join(storageDir, '_uploads'))).toEqual([]);
  });

  it('says of an error without a code that it is unknown, and not what it was about', async () => {
    const { vaultId } = await store(100);
    await manager.shutdown();
    vi.spyOn(fsp, 'readFile').mockRejectedValue(new Error(`odd: ${storageDir}/${vaultId}`));

    await start();

    expect(warn).toHaveBeenCalledOnce();
    const [said] = warn.mock.calls[0] as [string];
    expect(said).toContain('left as they are: 1 (unknown error)');
    expect(said).not.toContain(vaultId);
  });

  it('does not take up a vault it never had because the disk refused to delete it', async () => {
    vi.spyOn(fsp, 'rm').mockRejectedValueOnce(
      Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' }),
    );

    await expect(manager.deleteVault('never-had')).rejects.toThrow('EROFS');

    expect(manager.hasVault('never-had')).toBe(false);
    expect(manager.getStats().totalVaults).toBe(0);
  });

  it('forgets the address of a client, and its network, once its last upload is over', async () => {
    const [address, network] = ['2001:db8:1:2::/64', '2001:db8:1::/48'];
    const begin = () => manager.initChunkedUpload(100, 3600, 1, 972, address, network).uploadId;
    const [first, second] = [begin(), begin()];
    // The counts are the module's own. What takes one out of them is a Map's `delete`.
    const forgotten = vi.spyOn(Map.prototype, 'delete');
    const times = () =>
      [address, network].map((key) => forgotten.mock.calls.filter(([one]) => one === key).length);

    await manager.abortChunkedUpload(first);
    expect(times()).toEqual([0, 0]);

    await manager.abortChunkedUpload(second);
    expect(times()).toEqual([1, 1]);
  });

  it('looks for vaults to delete no more once it is shut down, which can come twice', async () => {
    await manager.shutdown();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      // Before it was started there is nothing to end.
      const { VaultManager: Manager } = await import('../vault/manager.js');
      await new Manager().shutdown();

      await start();
      expect(vi.getTimerCount()).toBe(1);

      await manager.shutdown();
      expect(vi.getTimerCount()).toBe(0);
      await manager.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });
});
