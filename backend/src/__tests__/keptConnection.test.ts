/**
 * A browser sends its next request over the connection it has. What the server does not
 * take of an upload, because it refuses it or because there is more than it asks for, is
 * still read to its end then, or that request would never be heard.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/** More than the server reads at once. */
const SIZE = 3_000_000;
const BOUNDARY = '----keptConnectionTest';

describe('the connection of an upload that is not taken whole', () => {
  let app: FastifyInstance;
  let storageDir: string;
  let socket: net.Socket;
  let heard: string;

  const start = async (env: Record<string, string>) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const { buildApp } = await import('../app.js');
    app = await buildApp();
    await app.listen({ host: '127.0.0.1', port: 0 });
    socket = net.connect((app.server.address() as AddressInfo).port, '127.0.0.1');
    heard = '';
    socket.setEncoding('utf8');
    socket.on('data', (data) => (heard += data));
    await new Promise((resolve) => socket.once('connect', resolve));
  };
  const FILE = Buffer.concat([
    Buffer.from(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="f"\r\n` +
        'Content-Type: application/octet-stream\r\n\r\n',
    ),
    Buffer.alloc(SIZE, 7),
    Buffer.from('\r\n'),
  ]);
  const post = (url: string, chunkIndex: string, headers = '', files = 1) => {
    const payload = Buffer.concat([
      Buffer.from(
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="chunkIndex"\r\n\r\n${chunkIndex}\r\n`,
      ),
      ...Array<Buffer>(files).fill(FILE),
      Buffer.from(`--${BOUNDARY}--\r\n`),
    ]);
    socket.write(
      `POST ${url} HTTP/1.1\r\nhost: test\r\n${headers}content-length: ${payload.length}\r\n` +
        `content-type: multipart/form-data; boundary=${BOUNDARY}\r\n\r\n`,
    );
    socket.write(payload);
  };
  /** The status of the next answer that comes over the connection. */
  const answer = async () => {
    await vi.waitFor(() => expect(heard).toMatch(/^HTTP\/1\.1 \d+/), { timeout: 3000 });
    const status = Number(heard.split(' ')[1]);
    heard = '';
    return status;
  };

  beforeEach(() => {
    vi.resetModules();
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-kept-connection-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('STORAGE_PATH', storageDir);
    vi.stubEnv('ADMIN_PASSWORD', 'strong-test-password');
  });

  afterEach(async () => {
    socket.destroy();
    app.server.closeAllConnections();
    await app.close();
    vi.unstubAllEnvs();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  it('takes the next request after one the quota has no room for', async () => {
    await start({ MAX_TOTAL_STORAGE: '1000' });
    post('/api/vault', '0');
    expect(await answer()).toBe(507);

    socket.write('GET /api/health HTTP/1.1\r\nhost: test\r\n\r\n');

    expect(await answer()).toBe(200);
  });

  it('takes the next request after one with two files, of which the first is stored', async () => {
    await start({});
    post('/api/vault', '0', '', 2);
    expect(await answer()).toBe(201);

    socket.write('GET /api/health HTTP/1.1\r\nhost: test\r\n\r\n');

    expect(await answer()).toBe(200);
    const [vault, ...others] = fs.readdirSync(storageDir).filter((name) => name !== '_uploads');
    expect(others).toEqual([]);
    const stored = fs.readdirSync(path.join(storageDir, vault));
    const sizes = stored.map((name) => fs.statSync(path.join(storageDir, vault, name)).size);
    expect(Math.max(...sizes)).toBe(SIZE);
  });

  it.each([
    ['that says no place', 'first'],
    ['that is out of step', '5'],
  ])('takes the next request after a chunk %s', async (_what, index) => {
    await start({});
    const init = await app.inject({
      method: 'POST',
      url: '/api/vault/upload/init',
      payload: { totalSize: 2 * SIZE, ttl: 3600, maxDownloads: 1 },
    });
    const { uploadId, sessionToken } = init.json();
    post(`/api/vault/upload/${uploadId}/chunk`, index, `x-session-token: ${sessionToken}\r\n`);
    expect(await answer()).toBe(400);

    socket.write('GET /api/health HTTP/1.1\r\nhost: test\r\n\r\n');

    expect(await answer()).toBe(200);
  });
});
