/**
 * An upload in several parts belongs to whoever began it: they were given a token, and each
 * further request has to bring it. Its ID alone, or the token of another upload, is nothing.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SIZE = 1000;
const BOUNDARY = '----uploadOwnerTest';

const chunk = (index: string, size = SIZE) =>
  Buffer.concat([
    Buffer.from(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="chunkIndex"\r\n\r\n${index}\r\n` +
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="chunk.bin"\r\n` +
        'Content-Type: application/octet-stream\r\n\r\n',
    ),
    Buffer.alloc(size, 7),
    Buffer.from(`\r\n--${BOUNDARY}--\r\n`),
  ]);

describe('an upload in several parts', () => {
  let app: FastifyInstance;
  let storageDir: string;

  interface Upload {
    uploadId: string;
    sessionToken: string;
  }
  const begin = async (body: object = {}): Promise<Upload> => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/vault/upload/init',
      payload: { totalSize: SIZE, ttl: 3600, maxDownloads: 5, ...body },
    });
    expect(res.statusCode).toBe(201);
    return res.json() as Upload;
  };
  const ask = (what: 'chunk' | 'complete' | 'cancel', uploadId: string, token?: string) =>
    app.inject({
      method: what === 'cancel' ? 'DELETE' : 'POST',
      url: `/api/vault/upload/${uploadId}${what === 'cancel' ? '' : `/${what}`}`,
      headers: {
        ...(token === undefined ? {} : { 'x-session-token': token }),
        ...(what === 'chunk'
          ? { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` }
          : {}),
      },
      ...(what === 'chunk' ? { payload: chunk('0') } : {}),
    });
  const infoOf = async (upload: Upload) => {
    await ask('chunk', upload.uploadId, upload.sessionToken);
    const vault = await ask('complete', upload.uploadId, upload.sessionToken);
    expect(vault.statusCode).toBe(201);
    return (await app.inject({ method: 'GET', url: `/api/vault/${vault.json().vaultId}` })).json();
  };

  beforeEach(async () => {
    vi.resetModules();
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-upload-owner-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('STORAGE_PATH', storageDir);
    vi.stubEnv('ADMIN_PASSWORD', 'strong-test-password');
    vi.stubEnv('DEFAULT_TTL', '7200');
    vi.stubEnv('DEFAULT_MAX_DOWNLOADS', '7');
    vi.stubEnv('CRYPTO_CHUNK_SIZE', '50000');
    const { buildApp } = await import('../app.js');
    app = await buildApp();
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  describe.each([
    ['no token', () => undefined],
    ['an empty one', () => ''],
    ['a token of another upload', (_mine: Upload, other: Upload) => other.sessionToken],
    ['its ID in the place of the token', (mine: Upload) => mine.uploadId],
    ['one character of the token changed', (mine: Upload) => change(mine.sessionToken)],
    ['the token and something after it', (mine: Upload) => `${mine.sessionToken}0`],
  ])('to a stranger with %s', (_what, tokenOf) => {
    it('takes no chunk, is not finished and is not cancelled', async () => {
      const [mine, other] = [await begin(), await begin()];
      const token = tokenOf(mine, other);

      for (const what of ['chunk', 'complete', 'cancel'] as const) {
        const res = await ask(what, mine.uploadId, token);
        expect([what, res.statusCode, res.json()]).toEqual([
          what,
          403,
          { error: 'Invalid or missing session token' },
        ]);
      }

      // Whoever began it goes on as if nobody had been there.
      const sent = await ask('chunk', mine.uploadId, mine.sessionToken);
      expect([sent.statusCode, sent.json().receivedBytes]).toEqual([200, SIZE]);
      expect((await ask('complete', mine.uploadId, mine.sessionToken)).statusCode).toBe(201);
    });
  });

  it.each([
    ['nothing', undefined],
    ['zero', 0],
    ['a negative number', -1],
    ['a fraction', 1.5],
    ['a word', 'many'],
  ])('has the settings of the instance for each it says %s of', async (_what, value) => {
    const info = await infoOf(await begin({ chunkPlaintextSize: value }));
    expect(info.chunkPlaintextSize).toBe(50_000);

    // Nothing, zero and a word are no time and no number of downloads either.
    if (typeof value === 'number' && value !== 0) return;
    const other = await infoOf(await begin({ ttl: value, maxDownloads: value }));
    expect(other.expiresAt - other.createdAt).toBe(7200 * 1000);
    expect(other.remainingDownloads).toBe(7);
  });

  it.each([500, 503])('hides what the server itself failed with (%i)', async (statusCode) => {
    const { vaultManager } = await import('../vault/manager.js');
    const failure = Object.assign(new Error(`cannot write ${storageDir}`), { statusCode });
    vi.spyOn(vaultManager, 'appendChunk').mockImplementation(async (_id, _index, stream) => {
      stream.resume();
      throw failure;
    });
    const upload = await begin();

    const res = await ask('chunk', upload.uploadId, upload.sessionToken);

    expect([res.statusCode, res.json()]).toEqual([500, { error: 'Internal server error' }]);
  });
});

/** The same token but for its last character. */
function change(token: string): string {
  return token.slice(0, -1) + (token.endsWith('0') ? '1' : '0');
}
