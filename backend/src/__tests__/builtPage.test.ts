/**
 * The page as it was built names the assets by the hash of what is in them, and those
 * names give away which release is running. It has to stay on the disk.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** What Vite calls a bundle: `index-Qld3srqp.js`. */
const BUILT_NAME = /index-[A-Za-z0-9_-]{8}\.(js|css)/;

describe('the page as it was built', () => {
  let app: FastifyInstance;
  let storageDir: string;

  beforeEach(async () => {
    vi.resetModules();
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-built-page-'));
    vi.stubEnv('NODE_ENV', 'test');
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

  it.each(['/index.html', '/index.html?', '/%69ndex.html'])(
    'is not to be had by the name of its file either',
    async (url) => {
      const res = await app.inject({ method: 'GET', url });

      expect(res.body).not.toMatch(BUILT_NAME);
    },
  );

  it('is answered with the page that every other path gets', async () => {
    const page = await app.inject({ method: 'GET', url: '/' });
    const res = await app.inject({ method: 'GET', url: '/index.html' });

    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toBe(page.body);
    expect(res.body).toContain('<div id="root">');
  });
});
