/**
 * A connection can be over before the server gets to it, and then it has no address to keep.
 */

import { describe, it, expect } from 'vitest';
import net from 'node:net';
import { pinPeerAddress } from '../middleware/peerAddress.js';

describe('a connection that is over before it is accepted', () => {
  it('is left as it is: without an address, and not with one that says there is none', () => {
    const socket = new net.Socket();

    pinPeerAddress(socket);

    expect(socket.remoteAddress).toBeUndefined();
    // Still the getter of the socket, not a value of its own that hides it.
    expect(Object.hasOwn(socket, 'remoteAddress')).toBe(false);
  });
});
