/**
 * How long a comparison takes says nothing of how much of a guess was right.
 *
 * Time itself is too coarse to test. What is held to here is what makes it so: the name and
 * the password are both compared whatever was sent, each over the whole of the configured
 * value, by the function of Node that has no early exit. The token of an upload as well.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type * as Crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The lengths of what was compared, in order. */
const compared = vi.hoisted(() => [] as number[][]);

vi.mock('node:crypto', async (original) => {
  const crypto = await original<typeof Crypto>();
  return {
    ...crypto,
    // The comparison is the real one; it is only written down that it was made.
    timingSafeEqual: (a: Buffer, b: Buffer) => {
      compared.push([a.length, b.length]);
      return crypto.timingSafeEqual(a, b);
    },
  };
});

const NAME = 'keeper';
const PASSWORD = 'correct horse battery';

describe('what is compared', () => {
  let app: FastifyInstance;
  let storageDir: string;

  beforeEach(async () => {
    vi.resetModules();
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-whole-comparison-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('STORAGE_PATH', storageDir);
    vi.stubEnv('ADMIN_USER', NAME);
    vi.stubEnv('ADMIN_PASSWORD', PASSWORD);
    const { buildApp } = await import('../app.js');
    app = await buildApp();
    await app.ready();
    compared.length = 0;
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllEnvs();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  it.each([
    ['nothing right', 'nobody', 'x', 401],
    ['an empty name and password', '', '', 401],
    ['the right name', NAME, 'x', 401],
    ['the right password', 'nobody', PASSWORD, 401],
    ['the beginning of the password', NAME, PASSWORD.slice(0, -1), 401],
    ['more than the password', NAME, `${PASSWORD}!`, 401],
    ['a password of its length', NAME, 'x'.repeat(PASSWORD.length), 401],
    ['both of them', NAME, PASSWORD, 200],
  ])('at a login with %s is all of both', async (_what, name, password, status) => {
    const authorization = `Basic ${Buffer.from(`${name}:${password}`).toString('base64')}`;
    const res = await app.inject({ url: '/api/admin/stats', headers: { authorization } });

    expect(res.statusCode).toBe(status);
    expect(compared).toEqual([
      [NAME.length, NAME.length],
      [PASSWORD.length, PASSWORD.length],
    ]);
  });

  it('of the token of an upload is all of it', async () => {
    const init = await app.inject({
      method: 'POST',
      url: '/api/vault/upload/init',
      payload: { totalSize: 1000, ttl: 3600, maxDownloads: 1 },
    });
    const { uploadId, sessionToken } = init.json() as { uploadId: string; sessionToken: string };

    const complete = (token: string) =>
      app.inject({
        method: 'POST',
        url: `/api/vault/upload/${uploadId}/complete`,
        headers: { 'x-session-token': token },
      });
    expect((await complete('0'.repeat(sessionToken.length))).statusCode).toBe(403);
    expect((await complete(sessionToken)).statusCode).not.toBe(403);

    expect(compared).toEqual([
      [sessionToken.length, sessionToken.length],
      [sessionToken.length, sessionToken.length],
    ]);
  });
});
