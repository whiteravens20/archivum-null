/**
 * An upload that is given up while it is read leaves its connection as it found it. A
 * browser sends the next try over the connection it has, so what nobody reads of the first
 * one keeps the second from being heard.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/** More than the server reads at once: it is about what is still to come when it gives up. */
const CHUNK_SIZE = 4_000_000;
/** The size limit of one request's file part: a chunk and the 64 KiB on top, as app.ts sets it. */
const LIMIT = CHUNK_SIZE + 64 * 1024;
const BOUNDARY = '----connectionTest';

const form = (size: number) =>
  Buffer.concat([
    Buffer.from(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="encrypted.bin"\r\n` +
        'Content-Type: application/octet-stream\r\n\r\n',
    ),
    Buffer.alloc(size, 7),
    Buffer.from(`\r\n--${BOUNDARY}--\r\n`),
  ]);

describe('the connection of an upload that is given up while it is read', () => {
  let app: FastifyInstance;
  let storageDir: string;
  let socket: net.Socket;
  let heard: string;

  /** Send the beginning of an upload, and the rest once the server has begun to store it. */
  async function upload(size: number): Promise<void> {
    const payload = form(size);
    socket.write(
      `POST /api/vault HTTP/1.1\r\nhost: test\r\n` +
        `content-type: multipart/form-data; boundary=${BOUNDARY}\r\ncontent-length: ${payload.length}\r\n\r\n`,
    );
    socket.write(payload.subarray(0, 50_000));
    await vi.waitFor(() => expect(fs.readdirSync(storageDir)).toHaveLength(1));
    socket.write(payload.subarray(50_000));
  }

  beforeEach(async () => {
    vi.resetModules();
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-connection-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('STORAGE_PATH', storageDir);
    vi.stubEnv('ADMIN_PASSWORD', 'strong-test-password');
    vi.stubEnv('CHUNK_SIZE', String(CHUNK_SIZE));
    vi.stubEnv('CRYPTO_CHUNK_SIZE', '1000000');
    const { buildApp } = await import('../app.js');
    app = await buildApp();
    await app.listen({ host: '127.0.0.1', port: 0 });
    socket = net.connect((app.server.address() as AddressInfo).port, '127.0.0.1');
    heard = '';
    socket.setEncoding('utf8');
    socket.on('data', (data) => (heard += data));
    socket.on('error', () => {});
    await new Promise((resolve) => socket.once('connect', resolve));
  });

  afterEach(async () => {
    socket.destroy();
    app.server.closeAllConnections();
    await app.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  /** A disk that takes 100,000 bytes and then no more. */
  const fillUp = () => {
    const createWriteStream = fs.createWriteStream.bind(fs);
    let room = 100_000;
    vi.spyOn(fs, 'createWriteStream').mockImplementation((...asked) => {
      const file = createWriteStream(...asked);
      const write = file._write.bind(file);
      file._write = (chunk: Buffer, encoding, callback) => {
        room -= chunk.length;
        if (room >= 0) write(chunk, encoding, callback);
        else callback(Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' }));
      };
      file._writev = undefined;
      return file;
    });
  };

  it.each([
    ['is over the limit', 413, 4 * LIMIT, () => {}],
    ['fills up the disk', 500, CHUNK_SIZE, fillUp],
  ])('takes the next request after one that %s', async (_what, status, size, before) => {
    before();
    await upload(size);
    await vi.waitFor(() => expect(heard).toContain(`HTTP/1.1 ${status} `));
    heard = '';

    socket.write('GET /api/health HTTP/1.1\r\nhost: test\r\n\r\n');

    await vi.waitFor(() => expect(heard).toContain('HTTP/1.1 200 '), { timeout: 3000 });
  });

  it('is over for the server when the client leaves, which a shutdown waits for', async () => {
    await upload(4 * LIMIT);
    await vi.waitFor(() => expect(heard).toContain('HTTP/1.1 413 '));

    socket.destroy();

    await vi.waitFor(
      async () => {
        const open = await new Promise((resolve) =>
          app.server.getConnections((_err, count) => resolve(count)),
        );
        expect(open).toBe(0);
      },
      { timeout: 3000 },
    );
  });
});
