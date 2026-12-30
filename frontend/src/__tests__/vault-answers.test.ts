/**
 * API vault client — answers that are not what this server sends.
 *
 * A proxy in front of it answers with a page of its own, a connection ends halfway, the
 * visitor calls an upload off at the worst moment. The status has to get through, since the
 * pages say from it what went wrong.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ApiError } from '../api/errors.js';
import { downloadVault, getVaultInfo, uploadVault, uploadVaultChunked } from '../api/vault.js';
import { decryptChunk, generateKey, parseMetadataHeader } from '../crypto/encrypt.js';

const PAGE_OF_A_PROXY = '<html><h1>502 Bad Gateway</h1></html>';
const failure = (request: Promise<unknown>) =>
  request.then(
    () => expect.unreachable('it went through'),
    (err: unknown) => err as ApiError,
  );

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe.each([
  ['getVaultInfo', getVaultInfo, 'Request failed', 'Failed to get vault info (502)'],
  ['downloadVault', downloadVault, 'Download failed', 'Download failed (502)'],
] as const)('%s', (_name, ask, unreadable, without) => {
  it.each([
    ['a page that is no JSON', PAGE_OF_A_PROXY, unreadable],
    ['JSON without a reason', '{}', without],
    ['an empty reason', '{"error":""}', without],
  ])('should keep the status of an answer with %s', async (_what, body, message) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status: 502 })));

    const err = await failure(ask('abc'));

    expect(err).toBeInstanceOf(ApiError);
    expect([err.status, err.message]).toEqual([502, message]);
  });
});

describe('uploadVault', () => {
  /** What the browser would do with the request, by what is sent to it. */
  let answer: (request: XMLHttpRequest & { sent: FormData }) => void;

  beforeEach(() => {
    vi.stubGlobal(
      'XMLHttpRequest',
      class {
        upload = {};
        sent?: FormData;
        open() {}
        setRequestHeader() {}
        abort() {}
        send(form: FormData) {
          this.sent = form;
          answer(this as unknown as XMLHttpRequest & { sent: FormData });
        }
      },
    );
  });

  const answered = (status: number, responseText: string) => {
    answer = (request) => {
      Object.assign(request, { status, responseText });
      request.onload!({} as ProgressEvent);
    };
  };
  const file = new File(['hello'], 'test.txt', { type: 'text/plain' });
  const upload = async (onProgress?: (progress: number) => void) =>
    uploadVault(file, await generateKey(), 100, 3600, 5, undefined, onProgress);

  it.each([
    [201, PAGE_OF_A_PROXY, 'Invalid response from server after upload'],
    [502, PAGE_OF_A_PROXY, 'Upload failed (502) – backend unreachable'],
    [500, '{}', 'Upload failed (500)'],
  ])(
    'should keep the status %i of an answer that says nothing: %s',
    async (status, body, message) => {
      answered(status, body);

      const err = await failure(upload());

      expect(err).toBeInstanceOf(ApiError);
      expect([err.status, err.message]).toEqual([status, message]);
    },
  );

  it('should not say how far it is when the browser does not know the whole', async () => {
    const progress: number[] = [];
    answer = (request) => {
      const tell = (event: object) =>
        request.upload.onprogress!.call(request, event as ProgressEvent);
      tell({ lengthComputable: false, loaded: 10, total: 0 });
      tell({ lengthComputable: true, loaded: 50, total: 100 });
      Object.assign(request, { status: 201, responseText: '{}' });
      request.onload!({} as ProgressEvent);
    };

    await upload((at) => progress.push(at));

    // The first is the encryption, which takes the first three tenths.
    expect(progress).toEqual([expect.closeTo(0.3), expect.closeTo(0.65)]);
  });

  it('should cut up a header longer than a chunk like the rest of the file', async () => {
    const name = `${'a long name '.repeat(8)}.txt`;
    const key = await generateKey();
    let sent!: Blob;
    answer = (request) => {
      sent = request.sent.get('file') as Blob;
      Object.assign(request, { status: 201, responseText: '{}' });
      request.onload!({} as ProgressEvent);
    };

    await uploadVault(new File(['the content'], name, { type: 'text/plain' }), key, 16, 3600, 5);

    const encrypted = new Uint8Array(await sent.arrayBuffer());
    const size = 16 + 28;
    const count = Math.ceil(encrypted.length / size);
    const plain: number[] = [];
    for (let i = 0; i < count; i++) {
      const chunk = encrypted.slice(i * size, (i + 1) * size);
      plain.push(...(await decryptChunk(chunk, key, i, i === count - 1)));
    }
    const { filename, contentOffset } = parseMetadataHeader(new Uint8Array(plain));
    expect(filename).toBe(name);
    expect(new TextDecoder().decode(new Uint8Array(plain.slice(contentOffset)))).toBe(
      'the content',
    );
  });
});

describe('uploadVaultChunked', () => {
  /** What was asked of the server, in order. */
  let asked: string[];
  /** The answer to each chunk that is sent. */
  let chunkAnswer: (init: RequestInit) => Response | Promise<Response>;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    asked = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        asked.push(init.method === 'DELETE' ? 'abort' : url.split('/').at(-1)!);
        if (url.endsWith('/init'))
          return Response.json(
            { uploadId: 'u', chunkSize: 128, sessionToken: 's' },
            { status: 201 },
          );
        if (url.endsWith('/chunk')) return chunkAnswer(init);
        return Response.json({});
      }),
    );
  });

  const upload = async (signal?: AbortSignal) =>
    uploadVaultChunked(
      new File(['x'.repeat(300)], 'test.txt'),
      await generateKey(),
      100,
      3600,
      5,
      undefined,
      undefined,
      signal,
    );
  const cancelled = new DOMException('Upload cancelled', 'AbortError');

  it.each([
    ['a page that is no JSON', PAGE_OF_A_PROXY],
    ['JSON without a reason', '{}'],
  ])('should not send a chunk again that is refused with %s', async (_what, body) => {
    chunkAnswer = () => new Response(body, { status: 400 });

    const err = await failure(upload());

    expect([err.status, err.message]).toEqual([400, 'Chunk 0 upload failed (400)']);
    expect(asked).toEqual(['init', 'chunk', 'abort']);
  });

  it.each([
    ['a page that is no JSON', PAGE_OF_A_PROXY, 'Chunk upload failed'],
    ['JSON without a reason', '{}', 'Chunk 0 upload failed (503)'],
  ])('should keep the status after the last try that ends in %s', async (_what, body, message) => {
    chunkAnswer = () => new Response(body, { status: 503 });

    const failed = failure(upload());
    await vi.waitFor(() => expect(asked).toContain('chunk'));
    await vi.advanceTimersByTimeAsync(10_000);
    const err = await failed;

    expect([err.status, err.message]).toEqual([503, message]);
    expect(asked).toEqual(['init', 'chunk', 'chunk', 'chunk', 'chunk', 'abort']);
  });

  it('should end at once when it is called off while a chunk is on its way', async () => {
    const visitor = new AbortController();
    chunkAnswer = ({ signal }) =>
      new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(signal!.reason));
        visitor.abort(cancelled);
      });

    await expect(upload(visitor.signal)).rejects.toBe(cancelled);

    expect(asked).toEqual(['init', 'chunk', 'abort']);
  });

  it('should not wait for a next try when it is called off as the answer comes', async () => {
    const visitor = new AbortController();
    chunkAnswer = () => {
      visitor.abort(cancelled);
      return new Response('', { status: 503, headers: { 'Retry-After': '60' } });
    };

    // No timer is moved on: whatever waited here would wait for a minute.
    await expect(upload(visitor.signal)).rejects.toBe(cancelled);

    expect(asked).toEqual(['init', 'chunk', 'abort']);
  });
});
