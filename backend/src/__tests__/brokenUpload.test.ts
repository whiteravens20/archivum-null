/**
 * An upload that breaks off, or is no valid form, is the client's mistake: it is told so,
 * and the log has no error to look into. People close the page while they upload, and
 * anyone can send half a form.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { Readable, Writable } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const BOUNDARY = 'brokenUploadTest';
const FORM = { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` };
const field = (name: string, value: string) =>
  `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}`;
const FILE =
  `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="encrypted.bin"\r\n` +
  `Content-Type: application/octet-stream\r\n\r\n${'x'.repeat(5000)}`;

describe('an upload that breaks off or is no valid form', () => {
  let app: FastifyInstance;
  let storageDir: string;
  let lines: { level: number; msg: string }[];

  const errors = () => lines.filter((line) => line.level >= 50);
  const messages = () => lines.map((line) => line.msg);
  const vaultsOnDisk = () => fs.readdirSync(storageDir).filter((name) => name !== '_uploads');
  const open = async (totalSize: number) =>
    (
      await app.inject({
        method: 'POST',
        url: '/api/vault/upload/init',
        payload: { totalSize, ttl: 3600, maxDownloads: 1 },
      })
    ).json() as { uploadId: string; sessionToken: string };

  beforeEach(async () => {
    vi.resetModules();
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-broken-upload-test-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('STORAGE_PATH', storageDir);

    const { buildApp } = await import('../app.js');
    app = await buildApp();
    await app.ready();
    lines = [];
    const log = (app.log as unknown as Record<symbol, { write(line: string): void }>)[
      Object.getOwnPropertySymbols(app.log).find(
        (symbol) => String(symbol) === 'Symbol(pino.stream)',
      )!
    ];
    vi.spyOn(log, 'write').mockImplementation((line) => void lines.push(JSON.parse(line)));
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllEnvs();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  it.each([
    ['in the file', `${field('ttl', '3600')}\r\n${FILE}`],
    ['after the file, before the closing boundary', `${FILE}\r\n`],
    ['in a field before the file', field('ttl', '36')],
    ['in the first boundary', `--${BOUNDARY}`],
  ])('is refused when it ends %s', async (_where, payload) => {
    const answer = await app.inject({ method: 'POST', url: '/api/vault', headers: FORM, payload });

    expect(answer.statusCode).toBe(400);
    expect(errors()).toEqual([]);
    expect(vaultsOnDisk()).toEqual([]);
  });

  it('is refused when it names no boundary', async () => {
    const answer = await app.inject({
      method: 'POST',
      url: '/api/vault',
      headers: { 'content-type': 'multipart/form-data' },
      payload: FILE,
    });

    expect(answer.statusCode).toBe(400);
    expect(errors()).toEqual([]);
  });

  it('keeps the status that the parser has for one that is no form at all', async () => {
    const answer = await app.inject({ method: 'POST', url: '/api/vault', payload: { ttl: 60 } });

    expect(answer.statusCode).toBe(406);
    expect(errors()).toEqual([]);
  });

  // The next two bodies never get past the parser, so its version in the lockfile decides.
  it('is answered when a boundary cuts off the headers of a part', async () => {
    const answer = await app.inject({
      method: 'POST',
      url: '/api/vault',
      headers: FORM,
      payload: `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"\r\n--${BOUNDARY}--\r\n`,
    });

    expect(answer.statusCode).toBe(400);
  });

  it('does not stop the server when it ends in a part past the limit on parts', async () => {
    // An error that nobody catches ends the server. A test run outlives it, so ask for it.
    const uncaught = vi.fn();
    process.on('uncaughtException', uncaught);
    const part = `--${BOUNDARY}\r\nContent-Type: text/plain\r\n\r\n`;

    const answer = await app.inject({
      method: 'POST',
      url: '/api/vault',
      headers: FORM,
      payload: `${`${part}x\r\n`.repeat(1001)}${part}cut off he`,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    process.off('uncaughtException', uncaught);

    expect(answer.statusCode).toBe(413);
    expect(uncaught).not.toHaveBeenCalled();
  });

  it('is refused as a chunk, and the chunk can be sent again', async () => {
    const { uploadId, sessionToken } = await open(5000);
    const send = (payload: string) =>
      app.inject({
        method: 'POST',
        url: `/api/vault/upload/${uploadId}/chunk`,
        headers: { ...FORM, 'x-session-token': sessionToken },
        payload,
      });
    const chunk = `${field('chunkIndex', '0')}\r\n${FILE}`;

    expect((await send(chunk)).statusCode).toBe(400);
    expect(errors()).toEqual([]);

    const again = await send(`${chunk}\r\n--${BOUNDARY}--\r\n`);
    expect(again.json()).toMatchObject({ receivedBytes: 5000, nextChunkIndex: 1 });
  });

  describe('leaves no error in the log when its client goes', () => {
    /** Sends the start of an upload that promises more. */
    async function begin(body: string): Promise<net.Socket> {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const client = net.connect((app.server.address() as AddressInfo).port, '127.0.0.1');
      client.write(
        `POST /api/vault HTTP/1.1\r\nHost: x\r\nContent-Type: ${FORM['content-type']}\r\n` +
          `Content-Length: ${body.length + 5000}\r\n\r\n${body}`,
      );
      return client;
    }

    it('in the file', async () => {
      const { vaultManager } = await import('../vault/manager.js');
      const create = vi.spyOn(vaultManager, 'createVault');
      const client = await begin(`${field('ttl', '3600')}\r\n${FILE}`);
      await vi.waitFor(() => expect(create).toHaveBeenCalled());

      client.destroy();

      await vi.waitFor(() => expect(create.mock.settledResults[0].type).toBe('rejected'));
      expect(errors()).toEqual([]);
      expect(vaultsOnDisk()).toEqual([]);
    });

    it('in a field before the file', async () => {
      const client = await begin(field('ttl', '36'));
      await vi.waitFor(() => expect(messages()).toContain('incoming request'));

      client.destroy();

      await vi.waitFor(() => expect(messages()).toContain('aborted'));
      expect(errors()).toEqual([]);
    });
  });

  it('stays a failure of the server when it is the disk that fails', async () => {
    const full = Object.assign(new Error('ENOSPC: no space left on device, write'), {
      code: 'ENOSPC',
    });
    vi.spyOn(fs, 'createWriteStream').mockImplementation(
      () => new Writable({ write: (_chunk, _encoding, done) => done(full) }) as fs.WriteStream,
    );
    // Many pieces, so that the disk fails while the client still has some to send.
    const pieces = Array.from({ length: 50 }, () => Buffer.alloc(64 * 1024, 7));
    const { uploadId, sessionToken } = await open(4_000_000);
    const payload = () =>
      Readable.from([
        Buffer.from(`${field('chunkIndex', '0')}\r\n${FILE}`),
        ...pieces,
        Buffer.from(`\r\n--${BOUNDARY}--\r\n`),
      ]);

    for (const [url, headers] of [
      ['/api/vault', FORM],
      [`/api/vault/upload/${uploadId}/chunk`, { ...FORM, 'x-session-token': sessionToken }],
    ] as const) {
      lines = [];
      const answer = await app.inject({ method: 'POST', url, headers, payload: payload() });

      expect(answer.statusCode).toBe(500);
      expect(answer.json()).toEqual({ error: 'Internal server error' });
      expect(errors()).toMatchObject([{ err: { code: 'ENOSPC' } }]);
    }
  });
});
