/**
 * How long a vault lives, and how often it can be fetched: what was asked for, inside what
 * the instance allows, whichever way the file came in.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { VaultMetadata } from '../vault/types.js';
import type { VaultManager } from '../vault/manager.js';

const HOUR = 3600;
const DAY = 24 * HOUR;
const NOW = new Date('2026-12-01T12:00:00Z').getTime();
const MAX_FILE_SIZE = 100_000;

describe('the lifetime of a vault', () => {
  let manager: VaultManager;
  let storageDir: string;
  let warn: ReturnType<typeof vi.spyOn>;

  const start = async () => {
    vi.resetModules();
    const module = await import('../vault/manager.js');
    manager = new module.VaultManager();
    await manager.init();
  };
  const content = (size: number) => Readable.from([Buffer.alloc(size, 7)]);
  const onDisk = () => fs.readdirSync(storageDir).filter((name) => name !== '_uploads');

  /** The two ways a file comes in. Both end in a vault that is held to the same rules. */
  const WAYS = {
    'in one request': (ttl: number, downloads: number): Promise<VaultMetadata> =>
      manager.createVault(content(100), ttl, downloads),
    'in chunks': async (ttl: number, downloads: number): Promise<VaultMetadata> => {
      const { uploadId } = manager.initChunkedUpload(100, ttl, downloads);
      await manager.appendChunk(uploadId, 0, content(100));
      return manager.completeChunkedUpload(uploadId);
    },
  };

  beforeEach(async () => {
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-lifetime-'));
    vi.stubEnv('STORAGE_PATH', storageDir);
    vi.stubEnv('MAX_TTL', String(7 * DAY));
    vi.stubEnv('MAX_FILE_SIZE', String(MAX_FILE_SIZE));
    vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setInterval', 'clearInterval'] });
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await start();
  });

  afterEach(async () => {
    await manager.shutdown();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  describe.each(Object.keys(WAYS) as (keyof typeof WAYS)[])('that came %s', (way) => {
    it.each([
      ['what was asked for', HOUR, HOUR],
      ['a minute at least', 1, 60],
      ['no longer than the instance allows', 30 * DAY, 7 * DAY],
    ])('is %s, to the millisecond', async (_what, asked, seconds) => {
      const vault = await WAYS[way](asked, 5);
      const end = NOW + seconds * 1000;
      expect([vault.createdAt, vault.expiresAt]).toEqual([NOW, end]);

      vi.setSystemTime(end - 1);
      expect(manager.getVault(vault.vaultId)).toBeDefined();
      expect(manager.listVaults()).toHaveLength(1);

      vi.setSystemTime(end);
      expect(manager.getVault(vault.vaultId)).toBeUndefined();
      await expect(manager.consumeDownload(vault.vaultId)).resolves.toBeNull();
      expect(manager.listVaults()).toEqual([]);
    });

    it.each([
      [3, 3],
      [0, 1],
      [-5, 1],
      [1_000_000, 1000],
    ])('is over with its downloads: %i asked for are %i', async (asked, downloads) => {
      const vault = await WAYS[way](HOUR, asked);

      expect([vault.maxDownloads, vault.remainingDownloads]).toEqual([downloads, downloads]);
    });
  });

  it('ends on the disk within a minute, in silence, and no other vault with it', async () => {
    // The other one can be fetched once more. That is not the same as being over.
    const [short, long] = [await WAYS['in one request'](60, 5), await WAYS['in chunks'](HOUR, 1)];

    await vi.advanceTimersByTimeAsync(59_000);
    expect(onDisk().sort()).toEqual([short.vaultId, long.vaultId].sort());

    await vi.advanceTimersByTimeAsync(61_000);
    await vi.waitFor(() => expect(onDisk()).toEqual([long.vaultId]));
    expect(warn).not.toHaveBeenCalled();
  });

  it('that the disk does not let end is told of once, and again when that comes back', async () => {
    const erofs = Object.assign(new Error('read-only file system'), { code: 'EROFS' });
    const cleanUp = vi.spyOn(
      manager as unknown as { purgeExpired(): Promise<void> },
      'purgeExpired',
    );
    /** So many minutes go by, and their clean-ups are over, however long the disk takes. */
    const minutes = async (count: number) => {
      await vi.advanceTimersByTimeAsync(count * 60_000);
      await Promise.all(cleanUp.mock.results.map((result) => result.value as Promise<void>));
    };
    const endRefused = async () => {
      const refused = vi.spyOn(fsp, 'rm').mockRejectedValue(erofs);
      await WAYS['in one request'](60, 5);
      await minutes(3);
      refused.mockRestore();
    };
    // Clean-ups with nothing to do come first, as in any instance.
    await minutes(2);

    await endRefused();
    expect(warn).toHaveBeenCalledTimes(1);

    await minutes(1);
    expect(onDisk()).toEqual([]);
    await endRefused();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('1 (EROFS)'));
  });

  it('ends at the start when the instance was off as it ran out', async () => {
    const [over, still] = [await WAYS['in one request'](60, 5), await WAYS['in chunks'](HOUR, 1)];
    // And one whose last download was under way as the instance went off.
    const fetched = await WAYS['in one request'](HOUR, 1);
    const { stream } = (await manager.consumeDownload(fetched.vaultId))!;
    await manager.shutdown();
    vi.setSystemTime(NOW + 60_000);

    await start();

    // Before the first minute is over: nothing of it is kept longer than was promised.
    expect(onDisk()).toEqual([still.vaultId]);
    expect(manager.hasVault(over.vaultId)).toBe(false);
    stream.destroy();
  });

  it('begins for the largest file there may be, with room for its name, and for none above', async () => {
    // The name and the type of a file go before it, and 28 bytes come with each chunk.
    const largest = MAX_FILE_SIZE + 1023 + 28;
    const tooLarge = largest + 1;
    const inOneRequest = (size: number) => manager.createVault(content(size), HOUR, 1);

    expect(manager.initChunkedUpload(largest, HOUR, 1).totalSize).toBe(largest);
    expect(() => manager.initChunkedUpload(tooLarge, HOUR, 1)).toThrow('Invalid total size');

    const { vaultId, ciphertextSize } = await inOneRequest(largest);
    expect(ciphertextSize).toBe(largest);
    await expect(inOneRequest(tooLarge)).rejects.toMatchObject({ statusCode: 413 });
    expect(onDisk()).toEqual([vaultId]);
  });
});
