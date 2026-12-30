/**
 * Whether a visitor solved the challenge is asked of Cloudflare: with what, and what happens
 * when there is no answer, because the way out is closed or it takes too long. The upload is
 * refused then before it begins, and not as the visitor's doing.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SECRET = 'the-secret-of-the-instance';
const TOKEN = 'the-token-of-the-visitor';

describe('the check of a captcha', () => {
  let app: FastifyInstance;
  let storageDir: string;
  let written: string[];

  beforeEach(async () => {
    vi.resetModules();
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-captcha-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('STORAGE_PATH', storageDir);
    vi.stubEnv('ADMIN_PASSWORD', 'strong-test-password');
    vi.stubEnv('TURNSTILE_SECRET', SECRET);
    vi.stubEnv('TURNSTILE_SITE_KEY', 'a-site-key');
    vi.stubEnv('MAX_UPLOAD_SESSIONS_PER_IP', '1');
    // Before there is a log: it is written to what the process writes to, as it is then.
    written = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((line) => {
      written.push(String(line));
      return true;
    });
    const { buildApp } = await import('../app.js');
    app = await buildApp();
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  const begin = () =>
    app.inject({
      method: 'POST',
      url: '/api/vault/upload/init',
      headers: { 'x-turnstile-token': TOKEN },
      payload: { totalSize: 1000, ttl: 3600, maxDownloads: 1 },
    });

  it('tells Cloudflare the secret, the token and the address it came from, and no more', async () => {
    const ask = vi.fn().mockResolvedValueOnce(Response.json({ success: true }));
    vi.stubGlobal('fetch', ask);

    expect((await begin()).statusCode).toBe(201);

    const [url, { method, headers, body }] = ask.mock.calls[0];
    expect([method, url]).toEqual([
      'POST',
      'https://challenges.cloudflare.com/turnstile/v0/siteverify',
    ]);
    expect(headers).toEqual({ 'Content-Type': 'application/x-www-form-urlencoded' });
    expect(Object.fromEntries(new URLSearchParams(body as string))).toEqual({
      secret: SECRET,
      response: TOKEN,
      remoteip: '127.0.0.1',
    });
  });

  it.each([
    [
      'in ten seconds',
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      504,
      'Turnstile API call timed out',
    ],
    ['at all', new TypeError('fetch failed'), 500, 'Turnstile API call failed'],
    [
      'since something else ended the request',
      new DOMException('This operation was aborted', 'AbortError'),
      500,
      'Turnstile API call failed',
    ],
  ])('with no answer %s refuses the upload', async (_how, failure, status, said) => {
    const limit = vi.spyOn(AbortSignal, 'timeout');
    const ask = vi.fn().mockRejectedValueOnce(failure);
    vi.stubGlobal('fetch', ask);

    const res = await begin();

    expect(res.statusCode).toBe(status);
    expect(res.json()).toEqual({ error: 'Captcha service unavailable' });
    expect(limit).toHaveBeenCalledExactlyOnceWith(10_000);
    expect(ask.mock.calls[0][1].signal).toBe(limit.mock.results[0].value);
    // The operator is told which of them it was, with neither the secret nor the token.
    const log = written.join('');
    expect(log).toContain(`"msg":"${said}"`);
    expect(log).not.toContain(SECRET);
    expect(log).not.toContain(TOKEN);

    // Nothing was begun: the one upload this client may have running is still to be had.
    ask.mockResolvedValueOnce(Response.json({ success: true }));
    expect((await begin()).statusCode).toBe(201);
  });
});
