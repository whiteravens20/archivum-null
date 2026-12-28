/**
 * @vitest-environment node
 *
 * Uses Node environment instead of jsdom because jsdom's ArrayBuffer
 * is from a different realm, causing WebCrypto to reject it.
 * Node 20+ has native File, Blob, and crypto.subtle support.
 */
import { describe, it, expect } from 'vitest';
import { parseMetadataHeader } from '../crypto/encrypt.js';

describe('parseMetadataHeader', () => {
  it('should reject payload when name length exceeds remaining bytes by one', () => {
    // nameLen = 5, 5 name bytes, only 1 of the 2 mimeLen bytes (pos + nameLen + 2 = 9 > 8)
    const plaintext = new Uint8Array([0, 5, 97, 98, 99, 100, 101, 0]);
    expect(() => parseMetadataHeader(plaintext)).toThrow('Corrupt payload: name out of bounds');
  });

  it('should accept payload when name ends at the exact boundary before the MIME length', () => {
    // nameLen = 1 ('a'), mimeLen = 0 (pos + nameLen + 2 = 5 === 5)
    const plaintext = new Uint8Array([0, 1, 97, 0, 0]);
    expect(parseMetadataHeader(plaintext)).toEqual({
      filename: 'a',
      mimeType: 'application/octet-stream',
      contentOffset: 5,
    });
  });

  it('should reject payload when MIME length exceeds remaining bytes by one', () => {
    // nameLen = 1 ('a'), mimeLen = 5, only 4 mime bytes ('text') (pos + mimeLen = 10 > 9)
    const plaintext = new Uint8Array([0, 1, 97, 0, 5, 116, 101, 120, 116]);
    expect(() => parseMetadataHeader(plaintext)).toThrow('Corrupt payload: mime out of bounds');
  });

  it('should accept payload when MIME ends at the exact end of the buffer', () => {
    // nameLen = 1 ('a'), mimeLen = 4 ('text') (pos + mimeLen = 9 === 9)
    const plaintext = new Uint8Array([0, 1, 97, 0, 4, 116, 101, 120, 116]);
    expect(parseMetadataHeader(plaintext)).toEqual({
      filename: 'a',
      mimeType: 'text',
      contentOffset: 9,
    });
  });

  it('should fall back to application/octet-stream when raw MIME length is zero', () => {
    // nameLen = 4 ('test'), mimeLen = 0 (raw empty MIME field)
    const plaintext = new Uint8Array([0, 4, 116, 101, 115, 116, 0, 0]);
    expect(parseMetadataHeader(plaintext)).toEqual({
      filename: 'test',
      mimeType: 'application/octet-stream',
      contentOffset: 8,
    });
  });

  it('should respect byteOffset when given a subarray view', () => {
    const backing = new Uint8Array([0xff, 0xff, 0xff, 0, 1, 97, 0, 4, 116, 101, 120, 116]);
    const view = backing.subarray(3);
    expect(parseMetadataHeader(view)).toEqual({
      filename: 'a',
      mimeType: 'text',
      contentOffset: 9,
    });
  });
});
