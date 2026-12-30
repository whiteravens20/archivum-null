/**
 * Another website cannot read what this one answers. Only a development run, whose frontend
 * is on a port of its own, gives one leave to.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe.each(['production', 'test', 'staging', 'Development'])('an instance run as %s', (mode) => {
  let app: FastifyInstance;
  let storageDir: string;
  const origin = 'https://other.example';

  beforeEach(async () => {
    vi.resetModules();
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-other-sites-'));
    vi.stubEnv('NODE_ENV', mode);
    vi.stubEnv('STORAGE_PATH', storageDir);
    vi.stubEnv('ADMIN_PASSWORD', 'strong-test-password');
    const { buildApp } = await import('../app.js');
    app = await buildApp();
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllEnvs();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  /** The headers of an answer that give a site leave to anything. */
  const leave = (headers: object) =>
    Object.keys(headers).filter((name) => name.startsWith('access-control-'));

  it('gives another site no leave to read its answers', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/config', headers: { origin } });

    expect(res.statusCode).toBe(200);
    expect(leave(res.headers)).toEqual([]);
  });

  it('gives none when a browser asks before it sends a password or deletes', async () => {
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/api/admin/vaults/abc',
      headers: {
        origin,
        'access-control-request-method': 'DELETE',
        'access-control-request-headers': 'authorization',
      },
    });

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(leave(res.headers)).toEqual([]);
  });
});
