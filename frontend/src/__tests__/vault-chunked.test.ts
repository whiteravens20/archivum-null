/**
 * API vault client — unit tests for uploadVaultChunked.
 *
 * Covers the turnstile header, init and completion failure error mapping,
 * session abort cleanup, batching with per-chunk overhead, chunk payload
 * slicing, and progress reporting.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const MOCK_HEADER = new Uint8Array([0, 4, 116, 101, 115, 116, 0, 0]);

vi.mock('../crypto/encrypt.js', () => ({
  buildMetadataHeader: () => MOCK_HEADER,
  encryptChunk: async (plaintext: Uint8Array) => plaintext,
  calculateTotalEncryptedSize: (size: number) => size,
  countChunks: (size: number, chunkSize: number) => {
    if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0)
      throw new Error('Invalid crypto chunk size');
    return Math.max(1, Math.ceil(size / chunkSize));
  },
  PER_CHUNK_OVERHEAD: 28,
}));

const INIT_RESPONSE = {
  uploadId: 'up/1',
  chunkSize: 1024,
  expiresAt: 9999,
  sessionToken: 'sess-1',
};

const CREATE_RESPONSE = {
  vaultId: 'vault-1',
  expiresAt: 9999,
  maxDownloads: 5,
  ciphertextSize: 12,
};

describe('uploadVaultChunked', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sends x-turnstile-token header on init when turnstileToken is provided', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(INIT_RESPONSE) })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(CREATE_RESPONSE) });
    vi.stubGlobal('fetch', fetchMock);

    const { uploadVaultChunked } = await import('../api/vault.js');
    const file = new File(['data'], 'test.txt', { type: 'text/plain' });
    const mockKey = {} as CryptoKey;

    const result = await uploadVaultChunked(file, mockKey, 1024, 3600, 5, 'turnstile-tok');

    expect(result).toEqual(CREATE_RESPONSE);
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/vault/upload/init', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-turnstile-token': 'turnstile-tok',
      },
      body: JSON.stringify({ totalSize: 12, ttl: 3600, maxDownloads: 5, chunkPlaintextSize: 1024 }),
      signal: undefined,
    });
  });

  it('omits x-turnstile-token header on init when turnstileToken is not provided', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(INIT_RESPONSE) })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(CREATE_RESPONSE) });
    vi.stubGlobal('fetch', fetchMock);

    const { uploadVaultChunked } = await import('../api/vault.js');
    const file = new File(['data'], 'test.txt', { type: 'text/plain' });
    const mockKey = {} as CryptoKey;

    await uploadVaultChunked(file, mockKey, 1024, 3600, 5);

    expect(fetchMock.mock.calls[0][1].headers).toEqual({
      'Content-Type': 'application/json',
    });
  });

  it('throws ApiError with server message when init fails with JSON error', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 429,
      json: () => Promise.resolve({ error: 'Rate limit exceeded' }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const { uploadVaultChunked } = await import('../api/vault.js');
    const file = new File(['data'], 'test.txt', { type: 'text/plain' });
    const mockKey = {} as CryptoKey;

    const err = await uploadVaultChunked(file, mockKey, 1024, 3600, 5).catch((e: unknown) => e);

    expect(err).toMatchObject({
      name: 'ApiError',
      status: 429,
      message: 'Rate limit exceeded',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('throws ApiError with fallback message when init fails with non-JSON body', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 502,
      json: () => Promise.reject(new Error('invalid json')),
    });
    vi.stubGlobal('fetch', fetchMock);

    const { uploadVaultChunked } = await import('../api/vault.js');
    const file = new File(['data'], 'test.txt', { type: 'text/plain' });
    const mockKey = {} as CryptoKey;

    const err = await uploadVaultChunked(file, mockKey, 1024, 3600, 5).catch((e: unknown) => e);

    expect(err).toMatchObject({
      name: 'ApiError',
      status: 502,
      message: 'Upload init failed',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('throws ApiError with status message when init fails with empty error field', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 503,
      json: () => Promise.resolve({}),
    });
    vi.stubGlobal('fetch', fetchMock);

    const { uploadVaultChunked } = await import('../api/vault.js');
    const file = new File(['data'], 'test.txt', { type: 'text/plain' });
    const mockKey = {} as CryptoKey;

    const err = await uploadVaultChunked(file, mockKey, 1024, 3600, 5).catch((e: unknown) => e);

    expect(err).toMatchObject({
      name: 'ApiError',
      status: 503,
      message: 'Upload init failed (503)',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('throws ApiError with status message and aborts session when complete fails with empty error field', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(INIT_RESPONSE) })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, status: 500, json: () => Promise.resolve({}) })
      .mockResolvedValueOnce({ ok: true });
    vi.stubGlobal('fetch', fetchMock);

    const { uploadVaultChunked } = await import('../api/vault.js');
    const file = new File(['data'], 'test.txt', { type: 'text/plain' });
    const mockKey = {} as CryptoKey;

    const err = await uploadVaultChunked(file, mockKey, 1024, 3600, 5).catch((e: unknown) => e);

    expect(err).toMatchObject({
      name: 'ApiError',
      status: 500,
      message: 'Upload finalization failed (500)',
    });
    expect(fetchMock).toHaveBeenNthCalledWith(4, '/api/vault/upload/up%2F1', {
      method: 'DELETE',
      headers: { 'x-session-token': 'sess-1' },
    });
  });

  it('throws ApiError with fallback message and aborts session when complete fails with non-JSON body', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(INIT_RESPONSE) })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({
        ok: false,
        status: 502,
        json: () => Promise.reject(new Error('invalid json')),
      })
      .mockResolvedValueOnce({ ok: true });
    vi.stubGlobal('fetch', fetchMock);

    const { uploadVaultChunked } = await import('../api/vault.js');
    const file = new File(['data'], 'test.txt', { type: 'text/plain' });
    const mockKey = {} as CryptoKey;

    const err = await uploadVaultChunked(file, mockKey, 1024, 3600, 5).catch((e: unknown) => e);

    expect(err).toMatchObject({
      name: 'ApiError',
      status: 502,
      message: 'Upload finalization failed',
    });
    expect(fetchMock).toHaveBeenNthCalledWith(4, '/api/vault/upload/up%2F1', {
      method: 'DELETE',
      headers: { 'x-session-token': 'sess-1' },
    });
  });

  it('batches crypto chunks using per-chunk overhead and reports progress', async () => {
    // With chunkPlaintextSize = 100 and PER_CHUNK_OVERHEAD = 28:
    // encryptedChunkSize = 128 -> floor(200 / 128) = 1 crypto chunk per HTTP chunk.
    // (If overhead were subtracted: encryptedChunkSize = 72 -> floor(200 / 72) = 2.)
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ ...INIT_RESPONSE, chunkSize: 200 }),
      })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(CREATE_RESPONSE) });
    vi.stubGlobal('fetch', fetchMock);

    const { uploadVaultChunked } = await import('../api/vault.js');
    const file = new File([new Uint8Array(192)], 'multi.bin', {
      type: 'application/octet-stream',
    });
    const mockKey = {} as CryptoKey;
    const onProgress = vi.fn();

    await uploadVaultChunked(file, mockKey, 100, 3600, 5, undefined, onProgress);

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect((fetchMock.mock.calls[1][1].body as FormData).get('chunkIndex')).toBe('0');
    expect((fetchMock.mock.calls[2][1].body as FormData).get('chunkIndex')).toBe('1');
    expect(onProgress).toHaveBeenCalledTimes(2);
    expect(onProgress).toHaveBeenNthCalledWith(1, 0.5);
    expect(onProgress).toHaveBeenNthCalledWith(2, 1);
  });

  it('uploads exact plaintext bytes for each crypto chunk range', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ ...INIT_RESPONSE, chunkSize: 200 }),
      })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(CREATE_RESPONSE) });
    vi.stubGlobal('fetch', fetchMock);

    const { uploadVaultChunked } = await import('../api/vault.js');
    const firstPart = new Uint8Array(92).fill(65);
    const secondPart = new Uint8Array(100).fill(66);
    const file = new File([firstPart, secondPart], 'multi.bin', {
      type: 'application/octet-stream',
    });
    const mockKey = {} as CryptoKey;

    await uploadVaultChunked(file, mockKey, 100, 3600, 5);

    const chunk0Blob = (fetchMock.mock.calls[1][1].body as FormData).get('file') as File;
    const chunk1Blob = (fetchMock.mock.calls[2][1].body as FormData).get('file') as File;

    const expectedChunk0 = new Uint8Array(100);
    expectedChunk0.set(MOCK_HEADER, 0);
    expectedChunk0.set(firstPart, MOCK_HEADER.length);

    expect(new Uint8Array(await chunk0Blob.arrayBuffer())).toEqual(expectedChunk0);
    expect(new Uint8Array(await chunk1Blob.arrayBuffer())).toEqual(secondPart);
  });
});
