/**
 * A vault whose files are there and that the disk does not give: they belong to somebody
 * else, as after a backup that was restored by root, or too many files are open.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { symbols } from 'pino';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { vaultManager } from '../vault/manager.js';

describe('a vault that cannot be read', () => {
  let app: FastifyInstance;
  let manager: typeof vaultManager;
  let storageDir: string;

  const start = async () => {
    vi.resetModules();
    const { buildApp } = await import('../app.js');
    app = await buildApp();
    await app.ready();
    ({ vaultManager: manager } = await import('../vault/manager.js'));
  };
  const restart = async () => {
    await app.close();
    await manager.shutdown();
    await start();
  };
  const store = async (downloads: number) =>
    (await manager.createVault(Readable.from([Buffer.alloc(100, 7)]), 3600, downloads)).vaultId;
  const download = (vaultId: string) =>
    app.inject({ method: 'GET', url: `/api/vault/${vaultId}/download` });
  /** The error of Node for a file it may not open, with the path in it. */
  const denied = (file: string, code = 'EACCES') =>
    Object.assign(new Error(`${code}: permission denied, open '${file}'`), { code, path: file });
  const fileOf = (vaultId: string, name: string) => path.join(storageDir, vaultId, name);

  beforeEach(async () => {
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-unreadable-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('STORAGE_PATH', storageDir);
    vi.stubEnv('ADMIN_PASSWORD', 'strong-test-password');
    await start();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    await manager.shutdown();
    vi.unstubAllEnvs();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  it('is left alone by a start, and found by the next that can read it', async () => {
    const unreadable = await store(5);
    const readable = await store(5);
    const readFile = fsp.readFile.bind(fsp);
    const refused = vi
      .spyOn(fsp, 'readFile')
      .mockImplementation(((file: string, how: 'utf-8') =>
        file === fileOf(unreadable, 'meta.json')
          ? Promise.reject(denied(file))
          : readFile(file, how)) as unknown as typeof fsp.readFile);
    const told = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await restart();

    expect(manager.listVaults().map((vault) => vault.vaultId)).toEqual([readable]);
    const warning = told.mock.calls.map(([text]) => String(text)).find((t) => t.includes('EACCES'));
    expect(warning).toContain('left as they are: 1 (EACCES)');
    expect(warning).not.toContain(unreadable);

    refused.mockRestore();
    await restart();
    expect(manager.getVault(unreadable)?.remainingDownloads).toBe(5);
  });

  it('is not taken for somebody else’s directory when its files cannot be listed', async () => {
    const vaultId = await store(5);
    fs.rmSync(fileOf(vaultId, 'meta.json'));
    const readdir = fsp.readdir.bind(fsp);
    vi.spyOn(fsp, 'readdir').mockImplementation(((dir: string, how: { withFileTypes: true }) =>
      dir === path.join(storageDir, vaultId)
        ? Promise.reject(denied(dir))
        : readdir(dir, how)) as unknown as typeof fsp.readdir);
    const told = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await restart();

    const warnings = told.mock.calls.map(([text]) => String(text)).join('\n');
    expect(warnings).toContain('left as they are: 1 (EACCES)');
    expect(warnings).not.toContain(vaultId);
    expect(fs.existsSync(fileOf(vaultId, 'data.enc'))).toBe(true);
  });

  it('keeps its last download when the file cannot be opened', async () => {
    const vaultId = await store(1);
    vi.spyOn(fsp, 'open').mockRejectedValueOnce(denied(fileOf(vaultId, 'data.enc'), 'EMFILE'));

    expect((await download(vaultId)).statusCode).toBe(500);

    // On the disk as well: a start deletes a vault that has none left.
    await restart();
    const answer = await download(vaultId);
    expect(answer.statusCode).toBe(200);
    expect(answer.rawPayload).toEqual(Buffer.alloc(100, 7));
    expect((await download(vaultId)).statusCode).toBe(404);
  });

  it('is not named to the client or in the log, and neither is the storage path', async () => {
    const vaultId = await store(5);
    vi.spyOn(fsp, 'open').mockRejectedValueOnce(denied(fileOf(vaultId, 'data.enc')));
    const lines: string[] = [];
    const log = (app.log as unknown as Record<symbol, { write(line: string): void }>)[
      symbols.streamSym
    ];
    vi.spyOn(log, 'write').mockImplementation((line) => void lines.push(line));

    const answer = await download(vaultId);

    expect(answer.json()).toEqual({ error: 'Internal server error' });
    const failure = lines.map((line) => JSON.parse(line)).find((line) => line.level === 50);
    expect(failure.err).toMatchObject({
      code: 'EACCES',
      path: path.join(storageDir, '<id>', 'data.enc'),
    });
    expect(lines.join('')).not.toContain(vaultId);
  });

  it('stops the start when it is the whole storage directory', async () => {
    await store(5);
    await app.close();
    await manager.shutdown();
    vi.spyOn(fsp, 'readdir').mockRejectedValueOnce(denied(storageDir));

    vi.resetModules();
    const { buildApp } = await import('../app.js');
    await expect(buildApp()).rejects.toThrow('EACCES');
  });

  it('is not put back by a download that failed while it was being deleted', async () => {
    const vaultId = await store(5);
    let refuse = () => {};
    vi.spyOn(fsp, 'writeFile').mockImplementationOnce(
      (file) =>
        new Promise((_resolve, reject) => {
          refuse = () => reject(denied(String(file)));
        }),
    );

    const failed = download(vaultId);
    await vi.waitFor(() => expect(fsp.writeFile).toHaveBeenCalled());
    const deleted = manager.deleteVault(vaultId);
    // A write that is asked for from here on gets to the disk when the directory is gone.
    const mkdir = fsp.mkdir.bind(fsp);
    vi.spyOn(fsp, 'mkdir').mockImplementation((async (dir: string, how: object) => {
      await deleted;
      return mkdir(dir, how);
    }) as unknown as typeof fsp.mkdir);
    refuse();

    expect((await failed).statusCode).toBe(500);
    expect(await deleted).toBe(true);
    expect(fs.existsSync(path.join(storageDir, vaultId))).toBe(false);
    expect(manager.hasVault(vaultId)).toBe(false);
  });
});
