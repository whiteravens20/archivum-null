/**
 * A download says beforehand how long it is. Without that a file whose connection broke
 * off in the middle would look to a browser like one that is over.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

describe('a download', () => {
  /** More than is sent at once. */
  const SIZE = 3_000_000;
  let app: FastifyInstance;
  let storageDir: string;
  let url: string;

  beforeEach(async () => {
    vi.resetModules();
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-download-length-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('STORAGE_PATH', storageDir);
    vi.stubEnv('ADMIN_PASSWORD', 'strong-test-password');
    const { buildApp } = await import('../app.js');
    app = await buildApp();
    await app.listen({ host: '127.0.0.1', port: 0 });

    const { vaultManager } = await import('../vault/manager.js');
    const file = Readable.from([Buffer.alloc(SIZE, 7)]);
    const { vaultId } = await vaultManager.createVault(file, 3600, 5);
    const { port } = app.server.address() as AddressInfo;
    url = `http://127.0.0.1:${port}/api/vault/${vaultId}/download`;
  });

  afterEach(async () => {
    app.server.closeAllConnections();
    await app.close();
    vi.unstubAllEnvs();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  it('says how long it is, and is as long', async () => {
    const res = await fetch(url);

    expect(res.headers.get('content-length')).toBe(String(SIZE));
    expect((await res.arrayBuffer()).byteLength).toBe(SIZE);
  });
});
