import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type * as NodeFs from 'node:fs';
import Fastify from 'fastify';

describe('GET /api/config', () => {
  it('should return public runtime config with correct shape', async () => {
    vi.resetModules();
    const app = Fastify({ logger: false });
    const { healthRoutes } = await import('../routes/health.js');
    await app.register(healthRoutes);
    await app.ready();

    const res = await app.inject({ method: 'GET', url: '/api/config' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toHaveProperty('maxFileSize');
    expect(body).toHaveProperty('chunkSize');
    expect(body).toHaveProperty('cryptoChunkSize');
    expect(body).toHaveProperty('defaultTtl');
    expect(body).toHaveProperty('maxTtl', 604800);
    expect(body).toHaveProperty('defaultMaxDownloads');
    expect(body).toHaveProperty('turnstileSiteKey');
    expect(body).toHaveProperty('turnstileEnabled');
    expect(typeof body.maxFileSize).toBe('number');
    expect(typeof body.turnstileEnabled).toBe('boolean');

    await app.close();
  });
});

describe('healthRoutes', () => {
  let app: ReturnType<typeof Fastify>;

  beforeEach(async () => {
    vi.resetModules();
    app = Fastify({ logger: false });
    const { healthRoutes } = await import('../routes/health.js');
    await app.register(healthRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('should return status ok', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/health',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  // `uptime` dated the last deploy to the second, which pins the running build to
  // whichever release was current then — a version oracle on an unauthenticated
  // route. It now lives behind basic auth on /api/admin/version.
  it('should not leak process uptime or a server clock to unauthenticated callers', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health' });

    const body = res.json();
    expect(body).not.toHaveProperty('uptime');
    expect(body).not.toHaveProperty('timestamp');
  });
});

describe('GET /api/tos', () => {
  afterEach(() => {
    vi.doUnmock('node:fs');
    vi.resetModules();
  });

  it('should return the TOS as HTML, converted from the Markdown file', async () => {
    // TOS.md exists in the repo — load the real file, no mocking needed.
    vi.resetModules();
    const app = Fastify({ logger: false });
    const { healthRoutes } = await import('../routes/health.js');
    await app.register(healthRoutes);
    await app.ready();

    const res = await app.inject({ method: 'GET', url: '/api/tos' });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    const { terms, translations } = res.json();
    expect(terms).toMatch(/^<h1>Terms of Service/);
    expect(terms).toContain('<h2>1. Service Description</h2>');
    expect(terms).toContain('<li>');
    // Formatting is in the markup now, not in the text
    expect(terms).not.toContain('## ');
    expect(terms).not.toContain('**');
    // The repository has no translation of its own
    expect(translations).toEqual({});

    await app.close();
  });

  it('should return 404 when TOS file is missing', async () => {
    // Use vi.doMock (NOT hoisted) so the mock is active when the module loads.
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof NodeFs>();
      return {
        default: {
          ...actual,
          readFileSync: vi.fn().mockImplementation(() => {
            throw new Error('ENOENT: no such file or directory');
          }),
        },
      };
    });

    vi.resetModules();
    const app = Fastify({ logger: false });
    const { healthRoutes } = await import('../routes/health.js');
    await app.register(healthRoutes);
    await app.ready();

    const res = await app.inject({ method: 'GET', url: '/api/tos' });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: 'TOS not found' });

    await app.close();
  });
});
