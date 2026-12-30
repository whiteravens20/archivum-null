/**
 * What the administrator is told of the running version: the stamp of the image, written the
 * way the releases are, and never kept by a cache.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('GET /api/admin/version', () => {
  let app: FastifyInstance;
  let storageDir: string;

  afterEach(async () => {
    await app.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  it.each([
    ['2.0.0', 'v2.0.0'],
    ['v2.0.0', 'v2.0.0'],
    [' 2.0.0\n', 'v2.0.0'],
    ['2.0.0-rc.1', 'v2.0.0-rc.1'],
    ['edge-1a2b3c4', 'edge-1a2b3c4'],
    ['  ', 'unknown'],
  ])('should answer for the stamp %j with %s, and ask nobody', async (stamp, version) => {
    vi.resetModules();
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-version-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('STORAGE_PATH', storageDir);
    vi.stubEnv('ADMIN_PASSWORD', 'strong-test-password');
    vi.stubEnv('APP_VERSION', stamp);
    const ask = vi.fn();
    vi.stubGlobal('fetch', ask);
    const { buildApp } = await import('../app.js');
    app = await buildApp();

    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/version',
      headers: {
        authorization: `Basic ${Buffer.from('admin:strong-test-password').toString('base64')}`,
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const answer = res.json();
    expect(answer).toMatchObject({ current: version, latest: null, enabled: false, error: null });
    expect(Number.isInteger(answer.uptime)).toBe(true);
    // The check for a newer release is off unless the operator turns it on.
    expect(ask).not.toHaveBeenCalled();
  });
});
