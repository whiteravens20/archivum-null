/**
 * @vitest-environment node
 *
 * The format of what is stored and linked. A vault outlives an update of the instance, and
 * so does its link, while the page that opens them is the new one. Two ends that change
 * together still understand each other, so the tests of the pair do not notice: this holds
 * the format to a file stored before, and to the words it is written down in.
 */

import { describe, it, expect } from 'vitest';
import {
  buildMetadataHeader,
  decryptChunk,
  encryptChunk,
  exportKey,
  generateKey,
  importKey,
  parseMetadataHeader,
} from '../crypto/encrypt.js';

const fromBase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
const fromBase64Url = (text: string) =>
  fromBase64(text.replaceAll('-', '+').replaceAll('_', '/') + '=');
const utf8 = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const CONTENT = new TextEncoder().encode('content');

/** A vault of two chunks as version 3.3.3 stored it, and the key as its link had it. */
const STORED = {
  key: 'v0DqMnoi_F_Nge0xEHz59AZCTkFh9ch8qxSd2ztNj9M',
  chunks: [
    'UH0qjx5xp/AUbMET90bgwDJaqvwnG4cgs+7HwJq6E+ucYcMgGIeTXQui3ELNuQrMQWGmnvM5W+3jUDamZSHdQrebcPcP+WUKlXYHfnSW',
    'bsqVAyoPeT2AtYESpzD7/vMhkCAoj5coeQCJF7lXP3g9awozFFCbyoCpE+fLFqXA0EQd5tkipf5lULwSoeODMJrJ74OibUXtZw==',
  ].map(fromBase64),
};

/**
 * The format as it is written down in crypto/encrypt.ts, and nothing of that file: a chunk
 * is 12 bytes of IV, the content and 16 bytes of tag, and the tag covers the place of the
 * chunk in four bytes and whether it is the last in one.
 */
const described = (index: number, isLast: boolean, iv: Uint8Array<ArrayBuffer>) => ({
  name: 'AES-GCM',
  iv,
  tagLength: 128,
  additionalData: new Uint8Array([
    (index >>> 24) & 255,
    (index >>> 16) & 255,
    (index >>> 8) & 255,
    index & 255,
    isLast ? 1 : 0,
  ]),
});

describe('the format of a vault', () => {
  it('is still read as an earlier version wrote it', async () => {
    const key = await importKey(STORED.key);

    const plain = [
      ...(await decryptChunk(STORED.chunks[0], key, 0, false)),
      ...(await decryptChunk(STORED.chunks[1], key, 1, true)),
    ];

    const { filename, mimeType, contentOffset } = parseMetadataHeader(new Uint8Array(plain));
    expect([filename, mimeType]).toEqual(['notes.txt', 'text/plain']);
    expect(utf8(new Uint8Array(plain.slice(contentOffset)))).toBe(
      'Every vault of an instance outlives its updates, and so does every link.',
    );
  });

  it.each([
    [0, false],
    [1, true],
    [70_000, false],
  ])('is as it is written down, for the place %i and the end %s', async (index, isLast) => {
    const key = await generateKey();
    const raw = await crypto.subtle.importKey(
      'raw',
      fromBase64Url(await exportKey(key)),
      'AES-GCM',
      false,
      ['encrypt', 'decrypt'],
    );

    const written = await encryptChunk(CONTENT, key, index, isLast);
    expect(written).toHaveLength(12 + CONTENT.length + 16);
    const read = await crypto.subtle.decrypt(
      described(index, isLast, written.slice(0, 12)),
      raw,
      written.slice(12),
    );
    expect(utf8(new Uint8Array(read))).toBe('content');

    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt(described(index, isLast, iv), raw, CONTENT);
    const chunk = new Uint8Array([...iv, ...new Uint8Array(sealed)]);
    expect(utf8(await decryptChunk(chunk, key, index, isLast))).toBe('content');
  });

  it('begins with the name and the type of the file, each after its length', () => {
    const header = buildMetadataHeader('né.txt', 'text/plain');

    expect([...header.slice(0, 2)]).toEqual([0, 7]);
    expect(utf8(header.slice(2, 9))).toBe('né.txt');
    expect([...header.slice(9, 11)]).toEqual([0, 10]);
    expect(utf8(header.slice(11))).toBe('text/plain');
  });

  it('may leave both of them out', () => {
    expect(parseMetadataHeader(new Uint8Array(4))).toEqual({
      filename: 'file',
      mimeType: 'application/octet-stream',
      contentOffset: 4,
    });
  });
});

describe('the key of a link', () => {
  it('is 32 bytes in 43 characters that an address takes as they are', async () => {
    for (let i = 0; i < 20; i++) {
      const key = await exportKey(await generateKey());
      expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(fromBase64Url(key)).toHaveLength(32);
    }
  });

  it('cannot be read out of the page again once it is taken from the link', async () => {
    const key = await importKey(STORED.key);

    expect([key.extractable, key.usages]).toEqual([false, ['decrypt']]);
    await expect(crypto.subtle.exportKey('raw', key)).rejects.toThrow();
  });
});
