/**
 * What a start says in the log, what the first visitors make it say of the proxy, and what
 * there is no start with. It writes before there is an app to look at, so these tests read
 * what the process writes.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('a start', () => {
  let app: FastifyInstance;
  let storageDir: string;
  let written: string[];

  const start = async (env: Record<string, string>) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const { buildApp } = await import('../app.js');
    app = await buildApp();
    await app.ready();
  };
  /** Pino's number for a warning. */
  const WARN = 40;
  const warnings = () =>
    written
      .map((line) => JSON.parse(line) as { level: number; msg: string })
      .filter((line) => line.level === WARN)
      .map((line) => line.msg);

  beforeEach(() => {
    vi.resetModules();
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-start-log-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('STORAGE_PATH', storageDir);
    vi.stubEnv('ADMIN_PASSWORD', 'strong-test-password');
    written = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((line) => {
      written.push(String(line));
      return true;
    });
  });

  afterEach(async () => {
    await app.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  it('warns of a colour that cannot be read on the dark page, and the instance starts', async () => {
    await start({ BRAND_ACCENT_COLOR: '#1a1a40' });

    expect(warnings()).toEqual([
      expect.stringMatching(/^BRAND_ACCENT_COLOR #1a1a40 has a contrast of 1\.\d:1 /),
    ]);
    expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
  });

  it('has no warning about one that can', async () => {
    await start({ BRAND_ACCENT_COLOR: '#66ddaa' });

    expect(warnings()).toEqual([]);
  });

  it('names the proxy to trust when one that is not trusted passes visitors on, once', async () => {
    await start({ TRUST_PROXY: '10.8.0.1' });
    const visit = (remoteAddress: string) =>
      app.inject({
        url: '/api/health',
        remoteAddress,
        headers: { 'x-forwarded-for': '203.0.113.7' },
      });

    await visit('10.8.0.1');
    expect(warnings()).toEqual([]);

    await visit('10.8.0.2');
    await visit('10.8.0.2');
    expect(warnings()).toEqual([expect.stringContaining('TRUST_PROXY')]);
    expect(written.filter((line) => line.includes('"peer":"10.8.0.2"'))).toHaveLength(1);
  });

  it('names the files of the operator that are served in place of the built-in ones', async () => {
    const branding = path.join(storageDir, 'branding');
    fs.mkdirSync(branding);
    fs.writeFileSync(
      path.join(branding, 'favicon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"/>',
    );
    const told = () => written.filter((line) => line.includes("the operator's branding files"));

    await start({ BRANDING_PATH: path.join(storageDir, 'none') });
    expect(told()).toEqual([]);
    await app.close();

    vi.resetModules();
    await start({ BRANDING_PATH: branding });
    expect(told()).toHaveLength(1);
    expect(told()[0]).toContain('"files":["/favicon.svg"]');
  });

  it('leaves the lines for debugging out in production, and nowhere else', async () => {
    await start({ NODE_ENV: 'production' });
    expect(app.log.level).toBe('info');
    await app.close();

    vi.resetModules();
    await start({ NODE_ENV: 'test' });
    expect(app.log.level).toBe('debug');
  });

  it('is refused with a setting that makes no sense, which the error names', async () => {
    await start({});

    vi.resetModules();
    await expect(start({ CHUNK_SIZE: 'many' })).rejects.toThrow('CHUNK_SIZE');
  });
});
