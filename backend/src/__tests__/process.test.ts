/**
 * The server as a process of its own: how it ends is what a container goes by, and what a
 * visitor goes through whose download is under way just then. A development run is here as
 * well, for its log is written by a worker thread, which the other tests may not start.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http, { type IncomingMessage } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
/** Node's permission model, as the image has it. tsx, which compiles the sources, needs the last two. */
const PERMISSIONS = [
  '--permission',
  '--allow-fs-read=*',
  '--allow-fs-write=*',
  '--allow-worker',
  '--allow-child-process',
];

describe('the server as a process', () => {
  let storageDir: string;
  let server: ChildProcess;
  let log: string;

  const start = (env: Record<string, string> = {}) => {
    server = spawn(process.execPath, [...PERMISSIONS, '--import', 'tsx', 'src/index.ts'], {
      cwd: BACKEND,
      env: {
        PATH: process.env.PATH,
        TMPDIR: os.tmpdir(),
        NODE_ENV: 'production',
        BIND_ADDRESS: '127.0.0.1',
        PORT: '0',
        STORAGE_PATH: storageDir,
        ADMIN_PASSWORD: 'strong-test-password',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    log = '';
    for (const output of [server.stdout!, server.stderr!]) {
      output.setEncoding('utf8').on('data', (data: string) => (log += data));
    }
    return once(server, 'exit') as Promise<[code: number | null, signal: string | null]>;
  };
  const logged = (what: RegExp) =>
    vi.waitFor(() => expect(log).toMatch(what), { timeout: 8_000, interval: 20 });
  /** Where it listens, once it does. */
  const address = async () => {
    await logged(/listening at/);
    return /http:\/\/127\.0\.0\.1:\d+/.exec(log)![0];
  };

  beforeEach(() => {
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-process-'));
  });

  afterEach(() => {
    server.kill('SIGKILL');
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  it.each(['SIGTERM', 'SIGINT'] as const)('answers until %s, and ends well', async (signal) => {
    const ended = start();
    const url = `${await address()}/api/health`;
    expect((await fetch(url)).status).toBe(200);
    // There, and under no other address of the machine.
    expect(log.match(/listening at/g)).toHaveLength(1);

    server.kill(signal);

    expect(await ended).toEqual([0, null]);
    expect(log).toContain(`Received ${signal}, shutting down...`);
    await expect(fetch(url)).rejects.toThrow();
  });

  it('ends at once, and not well, when somebody else has its port', async () => {
    const other = net.createServer().listen(0, '127.0.0.1');
    await once(other, 'listening');

    const { port } = other.address() as AddressInfo;
    expect(await start({ PORT: String(port) })).toEqual([1, null]);

    expect(log).toContain('EADDRINUSE');
    other.close();
  });

  it('lets a download that is under way come to its end before it stops', async () => {
    // More than the two ends of a connection keep between them, so the rest is still to be sent.
    const size = 24 * 1024 * 1024;
    const vaultId = 'V'.repeat(24);
    const now = Date.now();
    fs.mkdirSync(path.join(storageDir, vaultId));
    fs.writeFileSync(path.join(storageDir, vaultId, 'data.enc'), Buffer.alloc(size, 7));
    fs.writeFileSync(
      path.join(storageDir, vaultId, 'meta.json'),
      JSON.stringify({
        vaultId,
        ciphertextSize: size,
        chunkPlaintextSize: 1024 * 1024,
        createdAt: now,
        expiresAt: now + 3_600_000,
        remainingDownloads: 5,
        maxDownloads: 5,
      }),
    );
    const ended = start();
    const request = http.get(`${await address()}/api/vault/${vaultId}/download`);
    const [download] = (await once(request, 'response')) as [IncomingMessage];

    server.kill('SIGTERM');
    await logged(/shutting down/);

    let received = 0;
    for await (const part of download) received += (part as Buffer).length;
    expect(received).toBe(size);
    expect(await ended).toEqual([0, null]);
  });

  it('lets a frontend on a port of its own read it in development, without credentials', async () => {
    void start({ NODE_ENV: 'development' });
    const origin = 'http://localhost:5173';

    const res = await fetch(`${await address()}/api/config`, { headers: { origin } });

    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe(origin);
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    // Written for a person to read, and not as JSON.
    expect(log).toMatch(/INFO.*listening at/);
  });
});
