/**
 * What a client is told about its limit, in the headers of every answer and when it is
 * refused, and how long its address is remembered. The clock is the test's own, so that the
 * numbers can be held to what they should be.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { clientKey } from '../middleware/clientKey.js';

const WINDOW_SECONDS = 60;
const LIMIT = 3;
// Not a whole second, so that rounding shows.
const START = Date.UTC(2026, 0, 1) + 400;

describe('the answers of the rate limiter', () => {
  let app: FastifyInstance;
  let recordAdminAuthFailure: (client: string) => boolean;
  const warn = vi.fn();

  const ask = (remoteAddress = '203.0.113.7', url = '/api/health', forwarded?: string) =>
    app.inject({
      method: 'GET',
      url,
      remoteAddress,
      headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded },
    });
  type Answer = Awaited<ReturnType<typeof ask>>;
  const told = (res: Answer) =>
    ['limit', 'remaining', 'reset'].map((name) => Number(res.headers[`x-ratelimit-${name}`]));
  const later = (seconds: number) => vi.advanceTimersByTime(seconds * 1000);

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: START });
    vi.stubEnv('RATE_LIMIT_WINDOW', String(WINDOW_SECONDS));
    vi.stubEnv('RATE_LIMIT_API_MAX', String(LIMIT));
    vi.stubEnv('RATE_LIMIT_ADMIN_MAX', '2');
    warn.mockReset();
    const logger = {
      warn,
      info: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      fatal: vi.fn(),
      trace: vi.fn(),
      level: 'info',
      child: () => logger,
    };
    const rateLimit = await import('../middleware/rateLimit.js');
    recordAdminAuthFailure = rateLimit.recordAdminAuthFailure;
    app = Fastify({ loggerInstance: logger as never, trustProxy: true });
    // Not through app.register: the hook has to be in the scope of the routes below.
    await rateLimit.rateLimitPlugin(app);
    app.get('/api/health', async () => ({ status: 'ok' }));
    app.get('/api/admin/stats', async () => ({ totalVaults: 0 }));
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('count down what is left, and never below nothing', async () => {
    // The window ends at a full minute and 400 ms: the next whole second is told.
    const reset = Date.UTC(2026, 0, 1) / 1000 + WINDOW_SECONDS + 1;
    const answers: unknown[] = [];
    for (let i = 0; i < LIMIT + 2; i++) {
      const res = await ask();
      answers.push([res.statusCode, ...told(res)]);
      later(1);
    }
    expect(answers).toEqual([
      [200, LIMIT, 2, reset],
      [200, LIMIT, 1, reset],
      [200, LIMIT, 0, reset],
      [429, LIMIT, 0, reset],
      [429, LIMIT, 0, reset],
    ]);
  });

  it('say how long to wait, which is until the window ends and no longer', async () => {
    for (let i = 0; i < LIMIT; i++) await ask();

    for (const [passed, left] of [
      [0, 60],
      [20, 40],
      [39.5, 1],
    ]) {
      later(passed);
      const res = await ask();
      expect([res.statusCode, res.headers['retry-after'], res.json()]).toEqual([
        429,
        String(left),
        { error: 'Too many requests. Try again later.', retryAfter: left },
      ]);
    }

    later(0.5);
    expect((await ask()).statusCode).toBe(200);
  });

  it('say it of the failed logins too', async () => {
    recordAdminAuthFailure('203.0.113.7');
    later(15);
    recordAdminAuthFailure('203.0.113.7');

    const res = await ask('203.0.113.7', '/api/admin/stats');

    expect([res.statusCode, res.headers['retry-after'], res.json().retryAfter]).toEqual([
      429,
      '45',
      45,
    ]);
    later(45);
    expect((await ask('203.0.113.7', '/api/admin/stats')).statusCode).toBe(200);
  });

  it('leave nothing over to a client whose /48 has used up what it shares', async () => {
    // Ten times the limit of one, from as many /64s as it takes.
    for (let i = 0; i < 10 * LIMIT; i++) {
      expect((await ask(`2001:db8:7:${i.toString(16)}::1`)).statusCode).toBe(200);
    }
    later(10);

    const res = await ask('2001:db8:7:ffff::1');

    expect([res.statusCode, res.headers['retry-after'], ...told(res).slice(0, 2)]).toEqual([
      429,
      '50',
      LIMIT,
      0,
    ]);
  });

  it('tell the operator of an address that is none, and of no other client', async () => {
    await ask('198.51.100.1');
    await ask('2001:db8::1');
    expect(warn).not.toHaveBeenCalled();

    await ask('127.0.0.1', '/api/health', '203.0.113.7:51234');
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe('the address of a client', () => {
  it('is an IPv4 one in IPv6 form only when nothing stands before it', () => {
    expect(clientKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    // Counted as 203.0.113.7, it could use up what that client may do.
    expect(clientKey('2001::ffff:203.0.113.7')).toBe('2001:0:0:0::/64');
    expect(clientKey('::1:ffff:203.0.113.7')).toBe('0:0:0:0::/64');
  });

  it('is forgotten within a minute of the end of its window', async () => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: START });
    vi.stubEnv('RATE_LIMIT_WINDOW', String(WINDOW_SECONDS));
    const { rateLimitPlugin, recordAdminAuthFailure } = await import('../middleware/rateLimit.js');
    const app = Fastify({ logger: false });
    await rateLimitPlugin(app);
    app.get('/api/health', async () => ({ status: 'ok' }));
    app.post('/api/vault', async () => ({ created: true }));
    app.get('/api/vault/some-id/download', async () => ({ data: 'ok' }));
    try {
      vi.advanceTimersByTime(30_000);
      const remoteAddress = '203.0.113.9';
      await app.inject({ method: 'GET', url: '/api/health', remoteAddress });
      await app.inject({ method: 'POST', url: '/api/vault', remoteAddress });
      await app.inject({ method: 'GET', url: '/api/vault/some-id/download', remoteAddress });
      recordAdminAuthFailure(remoteAddress);

      // The counts are the module's own. What takes one out of them is a Map's `delete`.
      const forgotten = vi.spyOn(Map.prototype, 'delete');
      const times = () => forgotten.mock.calls.filter(([key]) => key === remoteAddress).length;
      vi.advanceTimersByTime(WINDOW_SECONDS * 1000 - 1);
      expect(times()).toBe(0);

      // One count for every tier: all requests, uploads, downloads, failed logins.
      vi.advanceTimersByTime(60_001);
      expect(times()).toBe(4);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
      vi.unstubAllEnvs();
      await app.close();
    }
  });
});
