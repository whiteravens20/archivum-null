/**
 * Where a reverse proxy can be, and where only a client can. The address of the first may go
 * into the log, to tell the operator which one to trust. That of a client never does, so the
 * edges of each range are what is looked at here.
 */

import { describe, it, expect, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { buildProxyHint } from '../middleware/proxyHint.js';

/** Whether an address that passes a visitor on, and is not trusted, is named in the log. */
async function isNamed(peer: string): Promise<boolean> {
  const warn = vi.fn();
  await buildProxyHint()({
    headers: { 'x-forwarded-for': '203.0.113.7' },
    socket: { remoteAddress: peer },
    ip: peer,
    log: { warn },
  } as unknown as FastifyRequest);
  return warn.mock.calls.length > 0;
}

describe('the address of a peer that passes visitors on', () => {
  it.each([
    ['this machine', '127.0.0.1', '127.255.255.254'],
    ['a large private network', '10.0.0.1', '10.255.255.254'],
    ['the networks of Docker', '172.16.0.1', '172.31.255.254'],
    ['a network at home', '192.168.0.1', '192.168.255.254'],
    ['a tunnel such as Tailscale', '100.64.0.1', '100.127.255.254'],
    ['a link without a server for addresses', '169.254.0.1', '169.254.255.254'],
    ['this machine, over IPv6', '::1', '0:0:0:0:0:0:0:1'],
    ['a private network, over IPv6', 'fc00::1', 'fdff:ffff::1'],
    ['a link, over IPv6', 'fe80::1', 'febf:ffff::1'],
  ])('is named when it is from %s', async (_where, first, last) => {
    expect([await isNamed(first), await isNamed(last)]).toEqual([true, true]);
  });

  it.each([
    '9.255.255.255',
    '11.0.0.0',
    '100.63.255.255',
    '100.128.0.0',
    '126.255.255.255',
    '128.0.0.0',
    '169.253.255.255',
    '169.255.0.0',
    '172.15.255.255',
    '172.32.0.0',
    '192.167.255.255',
    '192.169.0.0',
    '::2',
    'fbff:ffff::1',
    'fe00::1',
    'fec0::1',
    '2001:db8::1',
    '::ffff:203.0.113.9',
  ])('is not named when it is %s, which can be that of a client', async (peer) => {
    expect(await isNamed(peer)).toBe(false);
  });
});
