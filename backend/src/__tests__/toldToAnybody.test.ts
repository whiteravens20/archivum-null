/**
 * What an answer says beside what was asked for, held to SECURITY.md: the headers a
 * browser goes by, no cookie, nothing that names the version, the settings the page needs
 * and no other, nothing of whose a vault is, and of a failure of the server only that
 * there was one.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

const VERSION = '9.8.7';
const SECRET = 'the-secret-of-the-captcha';
const authorization = `Basic ${Buffer.from('admin:strong-test-password').toString('base64')}`;

/** A header such as `default-src 'self'; img-src 'self' data:` as a table. */
function directives(header: unknown): Record<string, string[]> {
  const parts = String(header)
    .split(';')
    .map((part) => part.trim().split(/\s+/));
  return Object.fromEntries(parts.map(([name, ...sources]) => [name, sources]));
}

describe('an answer', () => {
  let app: FastifyInstance;
  let storageDir: string;

  beforeEach(async () => {
    vi.resetModules();
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-told-to-anybody-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('STORAGE_PATH', storageDir);
    vi.stubEnv('ADMIN_PASSWORD', 'strong-test-password');
    vi.stubEnv('APP_VERSION', VERSION);
    vi.stubEnv('TURNSTILE_SECRET', SECRET);
    vi.stubEnv('TURNSTILE_SITE_KEY', 'the-public-key');
    const { buildApp } = await import('../app.js');
    app = await buildApp();
    app.get('/api/fails/:status', (request) => {
      const { status } = request.params as { status: string };
      const err = new Error(`EACCES: permission denied, open '${storageDir}/meta.json'`);
      throw Object.assign(err, status === 'none' ? {} : { statusCode: Number(status) });
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllEnvs();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  describe.each([
    ['the page', 'GET', '/', 200],
    ['the page of a vault', 'GET', '/vault/V1StGXR8_Z5jdHi6B-myTabc', 200],
    ['a file that is not there', 'GET', '/assets/nothing.js', 404],
    ['the public settings', 'GET', '/api/config', 200],
    ['a vault that is not there', 'GET', '/api/vault/V1StGXR8_Z5jdHi6B-myTabc', 404],
    ['the panel without a password', 'GET', '/api/admin/stats', 401],
    ['a request that nothing answers', 'POST', '/nothing', 404],
    ['a failure of the server', 'GET', '/api/fails/none', 500],
  ] as const)('with %s', (_what, method, url, status) => {
    it('has the headers the browser goes by', async () => {
      const res = await app.inject({ method, url });
      expect(res.statusCode).toBe(status);

      expect(directives(res.headers['content-security-policy'])).toEqual({
        // Nothing from another origin but the CAPTCHA, and no script that is in the page.
        'default-src': ["'self'"],
        'script-src': ["'self'", 'https://challenges.cloudflare.com'],
        'frame-src': ['https://challenges.cloudflare.com'],
        'style-src': ["'self'", "'unsafe-inline'"],
        'img-src': ["'self'", 'data:'],
        'font-src': ["'self'"],
        // Where a script that got in all the same could send the key.
        'connect-src': ["'self'"],
        'form-action': ["'self'"],
        'object-src': ["'none'"],
        'base-uri': ["'none'"],
        'frame-ancestors': ["'none'"],
      });
      expect(res.headers).toMatchObject({
        'x-frame-options': 'DENY',
        'x-content-type-options': 'nosniff',
        // The address of a vault is not for the site a link leads to.
        'referrer-policy': 'no-referrer',
        'permissions-policy': 'camera=(), microphone=(), geolocation=()',
      });
      const transport = directives(res.headers['strict-transport-security']);
      const [age] = Object.keys(transport).filter((name) => name.startsWith('max-age='));
      expect(Number(age.slice('max-age='.length))).toBeGreaterThanOrEqual(365 * 24 * 60 * 60);
      expect(transport).toHaveProperty('includeSubDomains');
    });

    it('sets no cookie and does not name the version', async () => {
      const res = await app.inject({ method, url });

      expect(res.headers).not.toHaveProperty('set-cookie');
      expect(JSON.stringify(res.headers) + res.body).not.toContain(VERSION);
    });
  });

  it('with the public settings has those the page needs, and no other', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/config' });

    expect(Object.keys(res.json()).sort()).toEqual([
      'chunkSize',
      'cryptoChunkSize',
      'defaultMaxDownloads',
      'defaultTtl',
      'maxFileSize',
      'maxTtl',
      'turnstileEnabled',
      'turnstileSiteKey',
    ]);
    expect(res.headers['cache-control']).toBe('public, max-age=60');
    expect(res.body).not.toContain(SECRET);
  });

  it('to the administrator says how much is stored, in megabytes to the hundredth as well', async () => {
    const { vaultManager } = await import('../vault/manager.js');
    await vaultManager.createVault(Readable.from([Buffer.alloc(1_600_000)]), 3600, 5);

    const res = await app.inject({ url: '/api/admin/stats', headers: { authorization } });

    expect(res.json()).toEqual({
      totalVaults: 1,
      activeVaults: 1,
      totalStorageBytes: 1_600_000,
      totalStorageMB: 1.53,
      storageQuotaBytes: 0,
    });
  });

  it('about a vault has what the pages show of it, and nothing of whose it is', async () => {
    const { vaultManager } = await import('../vault/manager.js');
    const from = '203.0.113.7';
    const file = Readable.from([Buffer.alloc(1000, 7)]);
    const { vaultId } = await vaultManager.createVault(file, 3600, 5, 972, 1000, from, null);

    const visitor = await app.inject({ url: `/api/vault/${vaultId}` });
    const panel = await app.inject({ url: '/api/admin/vaults', headers: { authorization } });

    const shown = ['ciphertextSize', 'createdAt', 'expiresAt', 'remainingDownloads', 'vaultId'];
    expect(Object.keys(visitor.json()).sort()).toEqual(['chunkPlaintextSize', ...shown].sort());
    expect(Object.keys(panel.json()[0]).sort()).toEqual(['maxDownloads', ...shown].sort());
    expect(visitor.body + panel.body).not.toContain(from);
  });

  it.each(['none', '500', '503'])(
    'to what failed in the server with the status %s says only that',
    async (status) => {
      const res = await app.inject({ method: 'GET', url: `/api/fails/${status}` });

      expect([res.statusCode, res.json()]).toEqual([500, { error: 'Internal server error' }]);
    },
  );
});
