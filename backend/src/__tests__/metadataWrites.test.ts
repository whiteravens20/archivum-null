/**
 * Two downloads of one vault that begin close together, on a disk that takes its time.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Readable } from 'node:stream';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { VaultManager as VaultManagerType } from '../vault/manager.js';

describe('a vault that two people download at once', () => {
  let tempDir: string;
  let manager: VaultManagerType;

  /** The app as it starts, over whatever is in the storage directory. */
  async function start(): Promise<VaultManagerType> {
    vi.resetModules();
    const mod = await import('../vault/manager.js');
    const started = new mod.VaultManager();
    await started.init();
    return started;
  }

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'arch-metadata-test-'));
    vi.stubEnv('STORAGE_PATH', tempDir);
    manager = await start();
  });

  afterEach(async () => {
    await manager.shutdown();
    vi.unstubAllEnvs();
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it('outlives a restart with the downloads it has left', async () => {
    const payload = Readable.from(Buffer.from('secret-payload-'.repeat(4)));
    const { vaultId } = await manager.createVault(payload, 3600, 11);

    // What the real writeFile does, one step at a time: the file is opened and emptied,
    // and filled when the disk gets to it, in the order in which the files were opened.
    let diskGetsToIt = () => {};
    let disk = new Promise<void>((resolve) => (diskGetsToIt = resolve));
    let firstIsOpen = () => {};
    const opened = new Promise<void>((resolve) => (firstIsOpen = resolve));
    const slow = vi.spyOn(fsp, 'writeFile').mockImplementation((async (
      file: string,
      data: string,
    ) => {
      const handle = await fsp.open(file, 'w');
      disk = disk.then(() => handle.writeFile(data)).then(() => handle.close());
      firstIsOpen();
      await disk;
    }) as unknown as typeof fsp.writeFile);

    const first = manager.consumeDownload(vaultId);
    await opened;
    const second = manager.consumeDownload(vaultId);
    // As many rounds to the disk as the second download needs to get to its own write.
    for (let round = 0; round < 20; round++) await fsp.stat(tempDir);
    diskGetsToIt();
    for (const download of await Promise.all([first, second])) {
      for await (const _ of download!.stream) {
        /* drain */
      }
    }
    slow.mockRestore();

    await manager.shutdown();
    manager = await start();

    expect(manager.getVault(vaultId)?.remainingDownloads).toBe(9);
  });

  it('is as it was before a write that stopped in the middle', async () => {
    const payload = Readable.from(Buffer.from('secret-payload-'.repeat(4)));
    const { vaultId } = await manager.createVault(payload, 3600, 5);

    // The disk is full after half of the text.
    const writeFile = fsp.writeFile.bind(fsp);
    const full = vi.spyOn(fsp, 'writeFile').mockImplementation((async (
      file: string,
      data: string,
    ) => {
      await writeFile(file, data.slice(0, data.length / 2));
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    }) as unknown as typeof fsp.writeFile);
    await expect(manager.consumeDownload(vaultId)).rejects.toThrow('no space left');
    full.mockRestore();

    await manager.shutdown();
    manager = await start();

    expect(manager.getVault(vaultId)?.remainingDownloads).toBe(5);
  });

  it('is not put back by a write that was still under way when it was deleted', async () => {
    const payload = Readable.from(Buffer.from('secret-payload-'.repeat(4)));
    const { vaultId } = await manager.createVault(payload, 3600, 5);

    const download = manager.consumeDownload(vaultId);
    expect(await manager.deleteVault(vaultId)).toBe(true);
    await download;

    await expect(fsp.stat(path.join(tempDir, vaultId))).rejects.toThrow('ENOENT');
  });
});
