/**
 * A request that is turned away stops there, however long its answer takes to go out.
 *
 * The answer passes through the onSend hooks first. One that waits for anything gives the
 * request time to go on to the route it was refused, unless the hook that refused it says
 * that it is done. The hook of this app waits for nothing; the one here does.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import net from 'node:net';

const VAULT = 'test-vault-abc123';
const manager = {
  hasVault: vi.fn(() => true),
  deleteVault: vi.fn(async () => true),
  consumeDownload: vi.fn(async () => null),
  initChunkedUpload: vi.fn(() => ({ uploadId: 'upload-1', expiresAt: 0 })),
  signUploadSession: vi.fn(() => 'token'),
};

describe('a request that is turned away', () => {
  let app: FastifyInstance;

  async function start(env: Record<string, string>): Promise<void> {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    vi.resetModules();
    vi.doMock('../vault/manager.js', () => ({ vaultManager: manager }));
    const { rateLimitPlugin } = await import('../middleware/rateLimit.js');
    const { adminRoutes } = await import('../routes/admin.js');
    const { vaultRoutes } = await import('../routes/vault.js');
    app = Fastify({ logger: false });
    app.addHook('onSend', async (_request, _reply, payload) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return payload;
    });
    await rateLimitPlugin(app);
    await app.register(vaultRoutes);
    await app.register(adminRoutes);
    await app.listen({ host: '127.0.0.1', port: 0 });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('ADMIN_PASSWORD', 'test-secret');
  });

  afterEach(async () => {
    await app.close();
    vi.doUnmock('../vault/manager.js');
    vi.unstubAllEnvs();
  });

  it('deletes nothing without the administrator’s password', async () => {
    await start({});

    const answer = await app.inject({ method: 'DELETE', url: `/api/admin/vaults/${VAULT}` });

    expect(answer.statusCode).toBe(401);
    expect(manager.deleteVault).not.toHaveBeenCalled();
  });

  it('deletes nothing either when its client is gone before the answer', async () => {
    await start({ RATE_LIMIT_ADMIN_MAX: '1000' });
    const { port } = app.server.address() as net.AddressInfo;

    for (let i = 0; i < 20; i++) {
      await new Promise<void>((gone) => {
        const client = net.connect(port, '127.0.0.1', () => {
          client.write(`DELETE /api/admin/vaults/${VAULT} HTTP/1.1\r\nHost: x\r\n\r\n`, () =>
            client.destroy(),
          );
        });
        client.on('close', () => gone());
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(manager.deleteVault).not.toHaveBeenCalled();
  });

  const password = {
    authorization: `Basic ${Buffer.from('admin:test-secret').toString('base64')}`,
  };
  it.each([
    [
      'no download past the limit on downloads',
      { RATE_LIMIT_DOWNLOAD_MAX: '1' },
      { method: 'GET', url: `/api/vault/${VAULT}/download` },
      manager.consumeDownload,
    ],
    [
      'no upload past the limit on uploads',
      { RATE_LIMIT_MAX: '1' },
      { method: 'POST', url: '/api/vault/upload/init', payload: { totalSize: 100 } },
      manager.initChunkedUpload,
    ],
    [
      'nothing past the limit on all requests',
      { RATE_LIMIT_API_MAX: '1' },
      { method: 'GET', url: `/api/vault/${VAULT}/download` },
      manager.consumeDownload,
    ],
    [
      'no administrator, the right password included, after too many wrong ones',
      { RATE_LIMIT_ADMIN_MAX: '1' },
      { method: 'DELETE', url: `/api/admin/vaults/${VAULT}`, headers: password },
      manager.deleteVault,
    ],
  ] as const)('lets through %s', async (_what, env, request, route) => {
    await start(env);
    // The first uses the limit up. For the administrator that is one without a password.
    await app.inject({ ...request, headers: undefined });
    route.mockClear();

    expect((await app.inject(request)).statusCode).toBe(429);
    expect(route).not.toHaveBeenCalled();
  });

  it('starts no upload without the captcha', async () => {
    await start({ TURNSTILE_SECRET: 'secret', TURNSTILE_SITE_KEY: 'site-key' });

    const answer = await app.inject({
      method: 'POST',
      url: '/api/vault/upload/init',
      payload: { totalSize: 100 },
    });

    expect(answer.statusCode).toBe(403);
    expect(manager.initChunkedUpload).not.toHaveBeenCalled();
  });
});
