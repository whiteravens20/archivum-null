/**
 * Upload requests that are not as the page sends them: too large while the rest is still to
 * come, without a file, for an upload that is over, or with a chunk size that is no number.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

const CHUNK_SIZE = 200_000;
/** The size limit of one request's file part: a chunk and the 64 KiB on top, as app.ts sets it. */
const LIMIT = CHUNK_SIZE + 64 * 1024;
const CRYPTO_CHUNK_SIZE = 50_000;
const SESSION_TTL_MS = 3600 * 1000;
const BOUNDARY = '----uploadRequestsTest';

function multipart(fields: Record<string, string>, file?: Buffer): Buffer {
  const head = Object.entries(fields)
    .map(
      ([name, value]) =>
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
    )
    .join('');
  if (!file) return Buffer.from(`${head}--${BOUNDARY}--\r\n`);
  return Buffer.concat([
    Buffer.from(
      `${head}--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="encrypted.bin"\r\n` +
        'Content-Type: application/octet-stream\r\n\r\n',
    ),
    file,
    Buffer.from(`\r\n--${BOUNDARY}--\r\n`),
  ]);
}

describe('an upload request', () => {
  let app: FastifyInstance;
  let storageDir: string;
  const headers = { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` };

  const start = async (env: Record<string, string> = {}) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const { buildApp } = await import('../app.js');
    app = await buildApp();
    await app.ready();
  };
  const begin = (totalSize: number) =>
    app.inject({
      method: 'POST',
      url: '/api/vault/upload/init',
      payload: { totalSize, ttl: 3600, maxDownloads: 1 },
    });
  const session = async (totalSize: number) => {
    const res = await begin(totalSize);
    expect(res.statusCode).toBe(201);
    return res.json() as { uploadId: string; sessionToken: string };
  };
  type Session = Awaited<ReturnType<typeof session>>;
  const send = ({ uploadId, sessionToken }: Session, payload: Buffer) =>
    app.inject({
      method: 'POST',
      url: `/api/vault/upload/${uploadId}/chunk`,
      headers: { ...headers, 'x-session-token': sessionToken },
      payload,
    });
  const cancel = ({ uploadId, sessionToken }: Session) =>
    app.inject({
      method: 'DELETE',
      url: `/api/vault/upload/${uploadId}`,
      headers: { 'x-session-token': sessionToken },
    });
  const finish = ({ uploadId, sessionToken }: Session) =>
    app.inject({
      method: 'POST',
      url: `/api/vault/upload/${uploadId}/complete`,
      headers: { 'x-session-token': sessionToken },
    });
  /** A connection of its own, for a request that is never sent to its end. */
  const connect = async () => {
    if (!app.server.listening) await app.listen({ host: '127.0.0.1', port: 0 });
    const socket = net.connect((app.server.address() as AddressInfo).port, '127.0.0.1');
    let answer = '';
    socket.setEncoding('utf8');
    socket.on('data', (data) => (answer += data));
    socket.on('error', () => {});
    await new Promise((resolve) => socket.once('connect', resolve));
    return { socket, answer: () => answer };
  };
  const vaultsOnDisk = () => fs.readdirSync(storageDir).filter((name) => name !== '_uploads');
  const staged = () => {
    const dir = path.join(storageDir, '_uploads');
    return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  };

  beforeEach(() => {
    vi.resetModules();
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-upload-requests-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('STORAGE_PATH', storageDir);
    vi.stubEnv('ADMIN_PASSWORD', 'strong-test-password');
    vi.stubEnv('CHUNK_SIZE', String(CHUNK_SIZE));
    vi.stubEnv('CRYPTO_CHUNK_SIZE', String(CRYPTO_CHUNK_SIZE));
    vi.stubEnv('UPLOAD_SESSION_TTL', String(SESSION_TTL_MS / 1000));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.useRealTimers();
    // What a test left open of a request is not waited for.
    app.server.closeAllConnections();
    await app.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  it('is refused as soon as its file goes over the limit, however much is still to come', async () => {
    await start();
    const { socket, answer } = await connect();
    const payload = multipart({ ttl: '3600' }, Buffer.alloc(4 * LIMIT, 7));
    socket.write(
      `POST /api/vault HTTP/1.1\r\nhost: test\r\n` +
        `content-type: ${headers['content-type']}\r\ncontent-length: ${payload.length}\r\n\r\n`,
    );
    socket.write(payload.subarray(0, LIMIT / 2));
    // Being written, so the handler has the file before the limit is reached.
    await vi.waitFor(() => expect(vaultsOnDisk()).toHaveLength(1));

    socket.write(payload.subarray(LIMIT / 2, 2 * LIMIT));

    // Half of the request has not been sent, and never is.
    await vi.waitFor(() => expect(answer()).toContain('413'));
    expect(answer()).toContain('File exceeds maximum allowed size');
    await vi.waitFor(() => expect(vaultsOnDisk()).toEqual([]));
    socket.destroy();
  });

  it.each([
    ['40000', 40_000],
    ['0', CRYPTO_CHUNK_SIZE],
    ['-1', CRYPTO_CHUNK_SIZE],
    ['1.5', CRYPTO_CHUNK_SIZE],
    ['Infinity', CRYPTO_CHUNK_SIZE],
    ['many', CRYPTO_CHUNK_SIZE],
    ['', CRYPTO_CHUNK_SIZE],
  ])('with the chunk size %j makes a vault of chunks of %i bytes', async (given, kept) => {
    await start();

    const res = await app.inject({
      method: 'POST',
      url: '/api/vault',
      headers,
      payload: multipart({ ttl: '3600', chunkPlaintextSize: given }, Buffer.alloc(1000, 7)),
    });
    expect(res.statusCode).toBe(201);

    // Whoever downloads it cuts it up by this number.
    const info = await app.inject({ method: 'GET', url: `/api/vault/${res.json().vaultId}` });
    expect(info.json().chunkPlaintextSize).toBe(kept);
  });

  it('is read for ten fields and no more, so that they are no way to fill the memory', async () => {
    await start();
    const allowed = async (others: number) => {
      const fields = Object.fromEntries(Array.from({ length: others }, (_, n) => [`f${n}`, 'x']));
      const res = await app.inject({
        method: 'POST',
        url: '/api/vault',
        headers,
        payload: multipart({ ...fields, maxDownloads: '3' }, Buffer.alloc(1000, 7)),
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { maxDownloads: number }).maxDownloads;
    };

    expect(await allowed(9)).toBe(3);
    // The eleventh is not looked at: the vault gets what the instance gives by default.
    expect(await allowed(10)).toBe(10);
  });

  it('is refused for a file larger than one may be, though the request may be that large', async () => {
    // The largest file is as large as a chunk here, and a request has 64 KiB more.
    await start({ MAX_FILE_SIZE: String(CHUNK_SIZE) });

    const res = await app.inject({
      method: 'POST',
      url: '/api/vault',
      headers,
      payload: multipart({ ttl: '3600' }, Buffer.alloc(CHUNK_SIZE + 30_000, 7)),
    });

    expect([res.statusCode, res.json()]).toEqual([
      413,
      { error: 'File exceeds maximum allowed size' },
    ]);
    expect(vaultsOnDisk()).toEqual([]);
  });

  it('is refused before its file is sent when the room that is left is too small for it', async () => {
    await start({ MAX_TOTAL_STORAGE: '10000' });
    const stored = await app.inject({
      method: 'POST',
      url: '/api/vault',
      headers,
      payload: multipart({ ttl: '3600' }, Buffer.alloc(2000, 7)),
    });
    expect(stored.statusCode).toBe(201);
    await session(5000);

    // 2000 bytes are taken, 5000 are promised to the upload under way, and 3000 are left.
    const { socket, answer } = await connect();
    const payload = multipart({ ttl: '3600' }, Buffer.alloc(3500, 7));
    socket.write(
      `POST /api/vault HTTP/1.1\r\nhost: test\r\n` +
        `content-type: ${headers['content-type']}\r\ncontent-length: ${payload.length}\r\n\r\n`,
    );
    socket.write(payload.subarray(0, 1000));

    await vi.waitFor(() => expect(answer()).toContain('507'));
    expect(vaultsOnDisk()).toEqual([stored.json().vaultId]);
    socket.destroy();
  });

  it('that does not say how long it is holds no more of the room than its file takes', async () => {
    await start({ MAX_TOTAL_STORAGE: '1000' });
    const stored = await app.inject({
      method: 'POST',
      url: '/api/vault',
      headers,
      payload: Readable.from([multipart({ ttl: '3600' }, Buffer.alloc(600, 7))]),
    });
    expect(stored.statusCode).toBe(201);

    expect((await begin(401)).statusCode).toBe(507);
    expect((await begin(400)).statusCode).toBe(201);
  });

  it('that finishes an upload leaves the vault on the disk, and nothing of the upload', async () => {
    await start();
    const upload = await session(1000);
    await send(upload, multipart({ chunkIndex: '0' }, Buffer.alloc(1000, 7)));
    expect(staged()).toEqual([upload.uploadId]);

    const res = await finish(upload);

    expect(res.statusCode).toBe(201);
    expect(vaultsOnDisk()).toEqual([res.json().vaultId]);
    expect(staged()).toEqual([]);
    // It is over, and not busy for as long as a session lives.
    expect((await finish(upload)).statusCode).toBe(404);
  });

  it('that finishes an upload nothing came for is refused, and gives back what that held', async () => {
    await start({ MAX_TOTAL_STORAGE: '1000', MAX_UPLOAD_SESSIONS_PER_IP: '1' });
    const upload = await session(1000);
    expect((await send(upload, multipart({ chunkIndex: '0' }, Buffer.alloc(0)))).statusCode).toBe(
      200,
    );
    expect(staged()).toEqual([upload.uploadId]);

    const res = await finish(upload);

    expect([res.statusCode, res.json()]).toEqual([400, { error: 'No chunks received' }]);
    expect(staged()).toEqual([]);
    // Its room is free for another one, so there is no chunk to be had for it any more.
    const late = await send(upload, multipart({ chunkIndex: '1' }, Buffer.alloc(1000, 7)));
    expect(late.statusCode).toBe(404);
    expect((await begin(1000)).statusCode).toBe(201);
  });

  it('for a chunk that broke off leaves nothing of it in what is stored', async () => {
    await start();
    const file = Buffer.concat([Buffer.alloc(CHUNK_SIZE / 2, 1), Buffer.alloc(CHUNK_SIZE / 2, 2)]);
    const upload = await session(file.length);
    const chunk = multipart({ chunkIndex: '0' }, file);

    // The connection goes once a part of the chunk is on the disk.
    const { socket } = await connect();
    socket.write(
      `POST /api/vault/upload/${upload.uploadId}/chunk HTTP/1.1\r\nhost: test\r\n` +
        `x-session-token: ${upload.sessionToken}\r\ncontent-length: ${chunk.length}\r\n` +
        `content-type: ${headers['content-type']}\r\n\r\n`,
    );
    socket.write(chunk.subarray(0, 0.8 * chunk.length));
    const partial = path.join(storageDir, '_uploads', upload.uploadId, 'data.enc');
    await vi.waitFor(() => expect(fs.statSync(partial).size).toBeGreaterThan(0));
    socket.destroy();

    // Busy until the server has seen that nobody is there any more.
    await vi.waitFor(async () => expect((await send(upload, chunk)).statusCode).toBe(200));
    const { vaultId } = (await finish(upload)).json() as { vaultId: string };
    expect(fs.readFileSync(path.join(storageDir, vaultId, 'data.enc')).equals(file)).toBe(true);
  });

  it('for a chunk without a file is refused, and the chunk can be sent after it', async () => {
    await start();
    const upload = await session(1000);

    const empty = await send(upload, multipart({ chunkIndex: '0' }));
    expect([empty.statusCode, empty.json()]).toEqual([400, { error: 'No chunk data provided' }]);

    const chunk = await send(upload, multipart({ chunkIndex: '0' }, Buffer.alloc(1000, 7)));
    expect([chunk.statusCode, chunk.json().receivedBytes]).toEqual([200, 1000]);
  });

  it('for a session past its time is refused, and what the session held is given back', async () => {
    // The clean-up looks every minute. Here the chunk comes first, so no interval runs.
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    await start({ MAX_TOTAL_STORAGE: '1000', MAX_UPLOAD_SESSIONS_PER_IP: '1' });
    const upload = await session(1000);
    expect(
      (await send(upload, multipart({ chunkIndex: '0' }, Buffer.alloc(400, 7)))).statusCode,
    ).toBe(200);
    expect(staged()).toEqual([upload.uploadId]);
    expect((await begin(1000)).statusCode).toBe(429);

    vi.setSystemTime(Date.now() + SESSION_TTL_MS);
    const late = await send(upload, multipart({ chunkIndex: '1' }, Buffer.alloc(600, 7)));

    expect([late.statusCode, late.json()]).toEqual([
      404,
      { error: 'Upload session not found or expired' },
    ]);
    expect(staged()).toEqual([]);
    // The slot of the client, and the whole of the quota.
    expect((await begin(1000)).statusCode).toBe(201);
  });

  it('that no other follows leaves nothing on the disk, once a quarter of an hour is over', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    await start({ MAX_TOTAL_STORAGE: '1000', MAX_UPLOAD_SESSIONS_PER_IP: '1' });
    const upload = await session(1000);
    await send(upload, multipart({ chunkIndex: '0' }, Buffer.alloc(400, 7)));

    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect(staged()).toEqual([upload.uploadId]);

    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await vi.waitFor(() => expect(staged()).toEqual([]));
    expect((await begin(1000)).statusCode).toBe(201);
  });

  it('to begin one of no possible size is refused as wrong, and not as anything else', async () => {
    await start({ MAX_FILE_SIZE: String(CHUNK_SIZE) });

    // Less than an empty file takes, and more than the largest with the longest name.
    for (const size of [31, CHUNK_SIZE + 2000]) {
      const res = await begin(size);
      expect([res.statusCode, res.json()]).toEqual([400, { error: 'Invalid total size' }]);
    }
  });

  it('to cancel an upload can come twice, and gives back only what that upload held', async () => {
    await start({ MAX_TOTAL_STORAGE: '1000', MAX_UPLOAD_SESSIONS_PER_IP: '2' });
    const [first, second] = [await session(400), await session(600)];
    await send(first, multipart({ chunkIndex: '0' }, Buffer.alloc(100, 7)));
    expect(staged()).toEqual([first.uploadId]);

    expect((await cancel(first)).statusCode).toBe(204);
    expect(staged()).toEqual([]);
    expect((await cancel(first)).statusCode).toBe(204);
    // It is over: a chunk that was on its way still finds nothing to go to.
    const late = await send(first, multipart({ chunkIndex: '1' }, Buffer.alloc(300, 7)));
    expect(late.statusCode).toBe(404);
    expect(staged()).toEqual([]);

    // The other one holds its 600 bytes and its slot still.
    expect((await begin(401)).statusCode).toBe(507);
    expect((await begin(400)).statusCode).toBe(201);
    expect((await begin(100)).statusCode).toBe(429);
    expect((await cancel(second)).statusCode).toBe(204);
  });
});
