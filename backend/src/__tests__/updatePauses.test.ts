/**
 * How often GitHub is asked for the newest release: once in the interval the operator set, a
 * quarter of an hour after it failed, and never for more than an answer can be long.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const HOUR = 3600;
const RELEASE = { tag_name: 'v2.0.0' };

describe('the check for a new release', () => {
  let ask: ReturnType<typeof vi.fn>;

  const load = async () => (await import('../updateCheck.js')).getUpdateStatus;
  const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('APP_VERSION', 'v1.0.0');
    vi.stubEnv('UPDATE_CHECK_ENABLED', 'true');
    vi.stubEnv('UPDATE_CHECK_INTERVAL', String(HOUR));
    vi.useFakeTimers({ toFake: ['Date'] });
    ask = vi.fn(async () => Response.json(RELEASE));
    vi.stubGlobal('fetch', ask);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('is made again when the interval is over, and not a moment before', async () => {
    const getUpdateStatus = await load();
    const first = await getUpdateStatus();
    expect(first.latest).toBe('v2.0.0');

    pass(HOUR * 1000 - 1);
    expect(await getUpdateStatus()).toBe(first);
    expect(ask).toHaveBeenCalledTimes(1);

    pass(1);
    ask.mockResolvedValueOnce(Response.json({ tag_name: 'v2.1.0' }));
    expect((await getUpdateStatus()).latest).toBe('v2.1.0');
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('is made again a quarter of an hour after it failed, whatever the interval is', async () => {
    const getUpdateStatus = await load();
    ask.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect((await getUpdateStatus()).error).toContain('Could not reach api.github.com');

    pass(15 * 60_000 - 1);
    expect((await getUpdateStatus()).latest).toBeNull();
    expect(ask).toHaveBeenCalledTimes(1);

    pass(1);
    expect((await getUpdateStatus()).latest).toBe('v2.0.0');
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('stops reading an answer that goes on for longer than one can be', async () => {
    let [sent, stopped] = [0, false];
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        controller.enqueue(new Uint8Array(64 * 1024));
      },
      cancel() {
        stopped = true;
      },
    });
    ask.mockResolvedValueOnce(new Response(endless));

    expect((await (await load())()).error).toContain('larger than expected');
    expect(stopped).toBe(true);
    // Four pieces are as much as there may be. One more is asked for, and one is on its way.
    expect(sent).toBeLessThanOrEqual(6);
  });
});
