/**
 * A deletion the disk refuses: a read-only volume, or a file that belongs to somebody else.
 * The vault is there still, so nobody may be told that it is gone.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { vaultManager } from '../vault/manager.js';

describe('a vault that cannot be deleted', () => {
  let app: FastifyInstance;
  let manager: typeof vaultManager;
  let storageDir: string;
  const authorization = `Basic ${Buffer.from('admin:strong-test-password').toString('base64')}`;

  const start = async () => {
    vi.resetModules();
    const { buildApp } = await import('../app.js');
    app = await buildApp();
    await app.ready();
    ({ vaultManager: manager } = await import('../vault/manager.js'));
  };
  const store = async (downloads: number) =>
    (await manager.createVault(Readable.from([Buffer.alloc(100)]), 3600, downloads)).vaultId;
  const remove = (vaultId: string) =>
    app.inject({
      method: 'DELETE',
      url: `/api/admin/vaults/${vaultId}`,
      headers: { authorization },
    });
  /** Until the function it gives back is called. */
  const refuse = () => {
    const refused = vi
      .spyOn(fsp, 'rm')
      .mockRejectedValue(
        Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' }),
      );
    return () => refused.mockRestore();
  };
  /** A minute goes by, and the clean-up of that minute is over, however long the disk takes. */
  const minute = async () => {
    const cleanUp = vi.spyOn(
      manager as unknown as { purgeExpired(): Promise<void> },
      'purgeExpired',
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cleanUp).toHaveBeenCalledOnce();
    await cleanUp.mock.results[0].value;
    cleanUp.mockRestore();
  };
  const isOnTheDisk = (vaultId: string) => fs.existsSync(path.join(storageDir, vaultId));

  beforeEach(async () => {
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-deletion-refused-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('STORAGE_PATH', storageDir);
    vi.stubEnv('ADMIN_PASSWORD', 'strong-test-password');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await start();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await app.close();
    await manager.shutdown();
    vi.unstubAllEnvs();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  it('is not called missing in the answer to the administrator, who can try again', async () => {
    const vaultId = await store(5);
    const allow = refuse();

    expect((await remove(vaultId)).statusCode).toBe(500);
    expect(manager.listVaults().map((vault) => vault.vaultId)).toEqual([vaultId]);

    allow();
    expect((await remove(vaultId)).statusCode).toBe(200);
    expect(manager.listVaults()).toEqual([]);
    expect(isOnTheDisk(vaultId)).toBe(false);
  });

  it('is tried again by the clean-up when its last download is over', async () => {
    const vaultId = await store(1);
    const allow = refuse();
    const { stream } = (await manager.consumeDownload(vaultId))!;
    stream.resume();
    await once(stream, 'close');
    await minute();
    expect(isOnTheDisk(vaultId)).toBe(true);

    allow();
    await minute();

    expect(isOnTheDisk(vaultId)).toBe(false);
  });

  it('is told in the log once, by a number and never by its ID', async () => {
    const told = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const vaultId = await store(5);
    manager.getVault(vaultId)!.expiresAt = Date.now() - 1;
    refuse();

    await minute();
    await minute();

    expect(told).toHaveBeenCalledOnce();
    expect(told.mock.calls[0][0]).toContain('could not be deleted from STORAGE_PATH: 1 (EROFS)');
    expect(told.mock.calls[0][0]).not.toContain(vaultId);
  });

  it('is not found by a visitor when its file is missing already', async () => {
    const vaultId = await store(5);
    fs.rmSync(path.join(storageDir, vaultId, 'data.enc'));
    refuse();

    const answer = await app.inject({ method: 'GET', url: `/api/vault/${vaultId}/download` });

    expect(answer.statusCode).toBe(404);
  });

  it('does not keep the others from being found after a start', async () => {
    const ids = [await store(1), await store(1), await store(5)];
    for (const vaultId of ids.slice(0, 2)) {
      const file = path.join(storageDir, vaultId, 'meta.json');
      const meta = JSON.parse(fs.readFileSync(file, 'utf-8')) as object;
      fs.writeFileSync(file, JSON.stringify({ ...meta, remainingDownloads: 0 }));
    }
    const allow = refuse();

    await app.close();
    await start();

    expect(manager.listVaults().map((vault) => vault.vaultId)).toEqual([ids[2]]);

    // And those two go as soon as the disk lets them.
    allow();
    await minute();
    expect(ids.map(isOnTheDisk)).toEqual([false, false, true]);
  });
});
