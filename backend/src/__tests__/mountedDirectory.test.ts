/**
 * A storage path that is the root of a volume. docs/HARDENING.md puts the vaults one level
 * down, but not everybody does: ext4 has a directory `lost+found` there, a Synology share
 * `@eaDir`. Neither is a vault that has gone wrong.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { VaultManager } from '../vault/manager.js';

describe('a storage path with a directory that no vault could be called', () => {
  let storageDir: string;

  beforeEach(() => {
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-mounted-'));
    vi.resetModules();
    vi.stubEnv('STORAGE_PATH', storageDir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  it.each(['lost+found', '@eaDir', '.Trash-1000', 'my files'])(
    'says of %s that it is none of its own, and not that a vault cannot be read',
    async (name) => {
      fs.mkdirSync(path.join(storageDir, name));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const module = await import('../vault/manager.js');
      const manager: VaultManager = new module.VaultManager();

      await manager.init();
      await manager.shutdown();

      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0][0]).toContain(`were left alone: ${name}.`);
      expect(fs.existsSync(path.join(storageDir, name))).toBe(true);
    },
  );
});
