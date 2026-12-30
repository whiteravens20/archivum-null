/**
 * A vault whose file is not whole any more. The metadata is on the disk when the visitor
 * is told that the vault was created, the file only some seconds later: a power cut in
 * between leaves a vault with a file that is empty or too short. It can never be opened,
 * and a download of it should end at once, as one of a vault without its file does.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

describe('a vault whose file was cut short on the disk', () => {
  const SIZE = 3_000_000;
  let app: FastifyInstance;
  let storageDir: string;
  let vaultId: string;
  let base: string;

  beforeEach(async () => {
    vi.resetModules();
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-shorter-on-disk-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('STORAGE_PATH', storageDir);
    vi.stubEnv('ADMIN_PASSWORD', 'strong-test-password');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { buildApp } = await import('../app.js');
    app = await buildApp();
    await app.listen({ host: '127.0.0.1', port: 0 });

    const { vaultManager } = await import('../vault/manager.js');
    const file = Readable.from([Buffer.alloc(SIZE, 7)]);
    ({ vaultId } = await vaultManager.createVault(file, 3600, 5));
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/vault`;
  });

  afterEach(async () => {
    app.server.closeAllConnections();
    await app.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  it.each([0, 1, SIZE / 2, SIZE - 1])(
    'is not to be had, and says so at once, with %i bytes left of it',
    async (left) => {
      fs.truncateSync(path.join(storageDir, vaultId, 'data.enc'), left);

      const res = await fetch(`${base}/${vaultId}/download`, {
        signal: AbortSignal.timeout(2000),
      });

      expect([res.status, await res.json()]).toEqual([
        404,
        { error: 'Vault not found or expired' },
      ]);
      expect((await fetch(`${base}/${vaultId}`)).status).toBe(404);
      expect(fs.existsSync(path.join(storageDir, vaultId))).toBe(false);
    },
    5000,
  );
});
