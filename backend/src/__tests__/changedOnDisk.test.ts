/**
 * A storage directory that somebody has been at, or a crash: a vault that is gone from it
 * and still in the list, metadata cut short, a directory that is not there.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { LocalStorage } from '../storage/local.js';
import type { vaultManager } from '../vault/manager.js';

describe('a storage directory that was changed from outside', () => {
  let app: FastifyInstance;
  let manager: typeof vaultManager;
  let storageDir: string;

  const start = async () => {
    vi.resetModules();
    const { buildApp } = await import('../app.js');
    app = await buildApp();
    await app.ready();
    ({ vaultManager: manager } = await import('../vault/manager.js'));
  };
  const stop = async () => {
    await app.close();
    await manager.shutdown();
  };
  const store = async () =>
    (await manager.createVault(Readable.from([Buffer.alloc(100)]), 3600, 5)).vaultId;
  const kept = () => manager.listVaults().map((vault) => vault.vaultId);

  beforeEach(async () => {
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-changed-on-disk-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('STORAGE_PATH', storageDir);
    vi.stubEnv('ADMIN_PASSWORD', 'strong-test-password');
    await start();
  });

  afterEach(async () => {
    await stop();
    vi.unstubAllEnvs();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  it('has a vault leave the list when the administrator deletes it and it is gone already', async () => {
    const [gone, other] = [await store(), await store()];
    fs.rmSync(path.join(storageDir, gone), { recursive: true });

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/admin/vaults/${gone}`,
      headers: {
        authorization: `Basic ${Buffer.from('admin:strong-test-password').toString('base64')}`,
      },
    });

    expect([res.statusCode, res.json()]).toEqual([404, { error: 'Vault not found' }]);
    expect(kept()).toEqual([other]);
  });

  it('loses a vault whose metadata was cut short at the next start, and no other', async () => {
    const [cut, other] = [await store(), await store()];
    const file = path.join(storageDir, cut, 'meta.json');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').slice(0, 40));

    await stop();
    await start();

    expect(kept()).toEqual([other]);
    // Without its metadata nobody could ever fetch it, and it would take up the disk for good.
    expect(fs.existsSync(path.join(storageDir, cut))).toBe(false);
  });

  it.each(['ciphertextSize', 'expiresAt', 'remainingDownloads'])(
    'loses a vault whose metadata has no number for %s, which nothing could hold it to',
    async (field) => {
      const [broken, other] = [await store(), await store()];
      const file = path.join(storageDir, broken, 'meta.json');
      const meta = JSON.parse(fs.readFileSync(file, 'utf-8')) as object;
      fs.writeFileSync(file, JSON.stringify({ ...meta, [field]: 'soon' }));

      await stop();
      await start();

      expect(kept()).toEqual([other]);
      expect(fs.existsSync(path.join(storageDir, broken))).toBe(false);
    },
  );

  it('has no vaults where it is not there', async () => {
    const storage = new LocalStorage(path.join(storageDir, 'removed'));

    await expect(storage.listVaults()).resolves.toEqual([]);
  });
});
