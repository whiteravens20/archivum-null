/**
 * What a browser gets beside the page: a file that is not under /assets, an asset that
 * names another one, and nothing at all from an instance without the frontend.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type * as AssetCloak from '../static/assetCloak.js';

/** Where buildApp looks for the frontend. standInBundle.ts puts one there for the whole run. */
const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../frontend/dist');

describe('the files of the frontend', () => {
  let app: FastifyInstance;
  let scratch: string;

  const start = async () => {
    const { buildApp } = await import('../app.js');
    app = await buildApp();
    await app.ready();
  };
  const get = (url: string) => app.inject({ method: 'GET', url });

  beforeEach(() => {
    vi.resetModules();
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-served-files-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('STORAGE_PATH', path.join(scratch, 'vaults'));
    vi.stubEnv('ADMIN_PASSWORD', 'strong-test-password');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.doUnmock('../static/assetCloak.js');
    await app.close();
    vi.unstubAllEnvs();
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  it('are asked for again each time when they are not under /assets, and do not say their age', async () => {
    // A name nobody else has: other test files are served from the same directory.
    const name = `served-${randomBytes(8).toString('hex')}.svg`;
    fs.writeFileSync(path.join(DIST, name), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    try {
      await start();
      const res = await get(`/${name}`);

      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('image/svg+xml');
      expect(res.headers['cache-control']).toBe('public, max-age=0, must-revalidate');
      expect(res.headers).not.toHaveProperty('last-modified');
      expect(res.headers).not.toHaveProperty('etag');
    } finally {
      fs.rmSync(path.join(DIST, name));
    }
  });

  it('are not to be had by the name they were built with, in a directory of their own either', async () => {
    const dir = `built-${randomBytes(8).toString('hex')}`;
    fs.mkdirSync(path.join(DIST, 'assets', dir));
    try {
      fs.writeFileSync(path.join(DIST, 'assets', dir, 'part-B4x9Qw2k.js'), 'the built name');
      await start();

      for (const way of ['assets', './assets', '%61ssets']) {
        const res = await get(`/${way}/${dir}/part-B4x9Qw2k.js`);
        expect([way, res.body.includes('the built name')]).toEqual([way, false]);
      }
    } finally {
      fs.rmSync(path.join(DIST, 'assets', dir), { recursive: true });
    }
  });

  it('name each other as they have been called since the start', async () => {
    const bundle = path.join(scratch, 'dist');
    const put = (name: string, content: string) =>
      fs.writeFileSync(path.join(bundle, name), content);
    const font = `inter-${randomBytes(8).toString('hex')}.woff2`;
    fs.mkdirSync(path.join(bundle, 'assets'), { recursive: true });
    put('index.html', '<link rel="stylesheet" href="/assets/index-Da10O7nR.css">');
    put('assets/index-Da10O7nR.css', `@font-face{src:url(/assets/${font})}`);
    put(`assets/${font}`, 'a font');
    // The cloak itself, over a bundle in which one file names another: in the stand-in none does.
    vi.doMock('../static/assetCloak.js', async (original) => {
      const real = await original<typeof AssetCloak>();
      return { ...real, buildAssetCloak: () => real.buildAssetCloak(bundle) };
    });
    // What names no other file is sent from the disk, and there from the frontend's directory.
    fs.copyFileSync(path.join(bundle, 'assets', font), path.join(DIST, 'assets', font));
    try {
      await start();
      const [css] = /\/assets\/[0-9a-f]{16}\.css/.exec((await get('/')).body)!;

      const res = await get(css);
      expect([res.statusCode, res.headers['content-type']]).toEqual([
        200,
        expect.stringContaining('text/css'),
      ]);
      expect(res.headers['cache-control']).toContain('immutable');
      expect(res.body).toMatch(/^@font-face\{src:url\(\/assets\/[0-9a-f]{16}\.woff2\)\}$/);

      const named = await get(/\/assets\/[0-9a-f]{16}\.woff2/.exec(res.body)![0]);
      expect([named.statusCode, named.headers['content-type'], named.body]).toEqual([
        200,
        'font/woff2',
        'a font',
      ]);
      expect(named.headers['cache-control']).toContain('immutable');
    } finally {
      fs.rmSync(path.join(DIST, 'assets', font));
    }
  });

  it('are none in an instance without them, which answers for the API alone', async () => {
    const exists = fs.existsSync.bind(fs);
    vi.spyOn(fs, 'existsSync').mockImplementation((file) => file !== DIST && exists(file));
    await start();

    expect((await get('/api/health')).statusCode).toBe(200);
    for (const url of ['/', '/vault/abc', '/index.html', '/assets/index.js']) {
      const res = await get(url);
      expect([url, res.statusCode, res.json()]).toEqual([url, 404, { error: 'Not found' }]);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
    }
  });
});
