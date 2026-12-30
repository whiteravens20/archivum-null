/**
 * API vault client — what the server is asked for, and when.
 *
 * The visitor's choices have to arrive, a chunk that failed is sent again after a pause
 * and not at once, and an upload that is called off encrypts and sends nothing more.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getVaultInfo, uploadVault, uploadVaultChunked } from '../api/vault.js';
import { generateKey } from '../crypto/encrypt.js';

const FILE = new File(['x'.repeat(300)], 'a private name.txt', { type: 'text/plain' });
const calledOff = new DOMException('Upload cancelled', 'AbortError');

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('an upload in one request', () => {
  let headers: Record<string, string>;
  let form: FormData | undefined;

  beforeEach(() => {
    headers = {};
    form = undefined;
    vi.stubGlobal(
      'XMLHttpRequest',
      class {
        upload = {};
        status = 201;
        responseText = '{}';
        onload?: () => void;
        open() {}
        setRequestHeader(name: string, value: string) {
          headers[name] = value;
        }
        send(sent: FormData) {
          form = sent;
          this.onload!();
        }
      },
    );
  });

  it('brings what the visitor chose, and all of it before the file', async () => {
    await uploadVault(FILE, await generateKey(), 100, 7200, 3, 'a-token');

    // The server knows only the fields that came before the file when it begins to store it.
    expect([...form!.keys()]).toEqual(['ttl', 'maxDownloads', 'chunkPlaintextSize', 'file']);
    expect(form!.get('ttl')).toBe('7200');
    expect(form!.get('maxDownloads')).toBe('3');
    expect(form!.get('chunkPlaintextSize')).toBe('100');
    expect((form!.get('file') as File).name).toBe('encrypted.bin');
    expect(headers).toEqual({ 'x-turnstile-token': 'a-token' });
  });

  it('says nothing of a CAPTCHA where there is none', async () => {
    await uploadVault(FILE, await generateKey(), 100, 7200, 3);
    expect(headers).toEqual({});
  });

  it('says how far the encryption is, which is three tenths of the way', async () => {
    const progress: number[] = [];
    await uploadVault(FILE, await generateKey(), 100, 7200, 3, undefined, (at) =>
      progress.push(at),
    );
    // 300 bytes and the name in front of them, in pieces of 100: four.
    expect(progress).toEqual([0.075, 0.15, 0.225, 0.3].map((at) => expect.closeTo(at)));
  });

  it.each([
    ['at the first piece', 1],
    ['at the last one', 4],
  ])('encrypts no further once it is called off %s, and sends nothing', async (_what, piece) => {
    const visitor = new AbortController();
    const encrypt = vi.spyOn(crypto.subtle, 'encrypt');

    const upload = uploadVault(
      FILE,
      await generateKey(),
      100,
      7200,
      3,
      undefined,
      () => encrypt.mock.calls.length === piece && visitor.abort(calledOff),
      visitor.signal,
    );

    await expect(upload).rejects.toBe(calledOff);
    expect(encrypt).toHaveBeenCalledTimes(piece);
    expect(form).toBeUndefined();
  });
});

describe('an upload in parts', () => {
  interface Asked {
    method: string;
    path: string;
    token: string | null;
    at: number;
    body: BodyInit | null | undefined;
  }
  let asked: Asked[];
  let chunkAnswer: () => Response;
  const paths = () => asked.map(({ method, path }) => `${method} ${path}`);

  beforeEach(() => {
    asked = [];
    chunkAnswer = () => Response.json({});
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, { method = 'GET', headers, body }: RequestInit) => {
        const token = new Headers(headers).get('x-session-token');
        asked.push({ method, path, token, at: Date.now(), body });
        if (path.endsWith('/init')) {
          return Response.json({ uploadId: 'up/1', chunkSize: 300, sessionToken: 'mine' });
        }
        return path.endsWith('/chunk') ? chunkAnswer() : Response.json({ vaultId: 'v' });
      }),
    );
  });

  const upload = async (signal?: AbortSignal) =>
    uploadVaultChunked(FILE, await generateKey(), 100, 7200, 3, undefined, undefined, signal);

  it('begins with what the visitor chose, and shows its token from then on', async () => {
    await upload();

    // 300 bytes and the name in front of them, in pieces of 100: four, two to a request.
    const own = '/api/vault/upload/up%2F1';
    expect(asked.map(({ path, token }) => [path, token])).toEqual([
      ['/api/vault/upload/init', null],
      [`${own}/chunk`, 'mine'],
      [`${own}/chunk`, 'mine'],
      [`${own}/complete`, 'mine'],
    ]);
    const chunks = asked.slice(1, 3).map(({ body }) => (body as FormData).get('file') as File);
    expect(chunks.every((chunk) => chunk.size <= 300)).toBe(true);
    expect(JSON.parse(asked[0].body as string)).toEqual({
      totalSize: chunks[0].size + chunks[1].size,
      ttl: 7200,
      maxDownloads: 3,
      chunkPlaintextSize: 100,
    });
  });

  it.each([
    ['nothing of it', null, [1, 2, 4]],
    ['no time at all', '0', [1, 2, 4]],
    ['a date', 'Thu, 01 Jan 2026 00:00:00 GMT', [1, 2, 4]],
    ['three seconds', '3', [3, 3, 3]],
    ['an hour', '3600', [60, 60, 60]],
  ])('waits before it tries again when the server says %s', async (_what, retryAfter, pauses) => {
    vi.useFakeTimers();
    const headers: HeadersInit = retryAfter === null ? {} : { 'Retry-After': retryAfter };
    chunkAnswer = () => new Response('{}', { status: 503, headers });

    const failed = expect(upload()).rejects.toMatchObject({ status: 503 });
    await vi.waitFor(() => expect(asked.length).toBeGreaterThan(1));
    await vi.advanceTimersByTimeAsync(200_000);
    await failed;

    const tries = asked.filter(({ path }) => path.endsWith('/chunk')).map(({ at }) => at);
    expect(tries.slice(1).map((at, n) => (at - tries[n]) / 1000)).toEqual(pauses);
  });

  it('encrypts no further once it is called off, and has the server drop what it holds', async () => {
    const visitor = new AbortController();
    const encrypt = vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async () => {
      visitor.abort(calledOff);
      return new ArrayBuffer(116);
    });

    await expect(upload(visitor.signal)).rejects.toBe(calledOff);

    expect(encrypt).toHaveBeenCalledOnce();
    expect(paths()).toEqual(['POST /api/vault/upload/init', 'DELETE /api/vault/upload/up%2F1']);
    expect(asked[1].token).toBe('mine');
  });
});

describe('a request that got no answer', () => {
  it.each([
    [new TypeError('Failed to fetch'), 'Failed to fetch'],
    ['what is no error', 'Network error'],
  ])('is told without a status: %s', async (thrown, message) => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(thrown));
    await expect(getVaultInfo('abc')).rejects.toMatchObject({
      name: 'ApiError',
      status: null,
      message,
    });
  });
});
