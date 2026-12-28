/** The bytes of a chunked upload count until its vault does, also while its metadata is written. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { VaultManager as VaultManagerType } from '../vault/manager.js';

describe('the quota while a chunked upload is completed', () => {
  let storageDir: string;
  let manager: VaultManagerType;

  beforeEach(async () => {
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-quota-completing-'));
    vi.stubEnv('STORAGE_PATH', storageDir);
    vi.stubEnv('MAX_TOTAL_STORAGE', '1000');
    vi.resetModules();
    const mod = await import('../vault/manager.js');
    manager = new mod.VaultManager();
    await manager.init();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await manager.shutdown();
    vi.unstubAllEnvs();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  it('has no room for another upload that would go past it', async () => {
    const { uploadId } = manager.initChunkedUpload(600, 3600, 1);
    await manager.appendChunk(uploadId, 0, Readable.from([Buffer.alloc(600)]));

    let written = () => {};
    const held = new Promise<void>((resolve) => (written = resolve));
    const rename = fsp.rename.bind(fsp);
    const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (String(to).endsWith('meta.json')) await held;
      return rename(from, to);
    });
    const completed = manager.completeChunkedUpload(uploadId);
    await vi.waitFor(() =>
      expect(spy.mock.calls.some(([, to]) => String(to).endsWith('meta.json'))).toBe(true),
    );

    expect(() => manager.initChunkedUpload(600, 3600, 1)).toThrow(/quota/);

    written();
    await completed;
    expect(manager.getStats().totalStorageBytes).toBe(600);
    // And once it is a vault it counts once.
    expect(() => manager.initChunkedUpload(400, 3600, 1)).not.toThrow();
  });
});
