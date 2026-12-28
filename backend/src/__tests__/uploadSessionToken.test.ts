import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { VaultManager as VaultManagerType } from '../vault/manager.js';

describe('VaultManager — verifyUploadSession', () => {
  let tempDir: string;
  let manager: VaultManagerType;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'arch-manager-verify-test-'));

    vi.stubEnv('STORAGE_PATH', tempDir);
    vi.stubEnv('MAX_FILE_SIZE', String(10 * 1024 * 1024));
    vi.stubEnv('MAX_TTL', '604800');

    vi.resetModules();
    const mod = await import('../vault/manager.js');
    manager = new mod.VaultManager();
    await manager.init();
  });

  afterEach(async () => {
    await manager.shutdown();
    vi.unstubAllEnvs();
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it('returns false for a multi-byte token with the same character length', () => {
    const uploadId = 'test-upload-id-123456789';
    const expected = manager.signUploadSession(uploadId);
    const multiByteToken = 'é'.repeat(expected.length);

    expect(multiByteToken.length).toBe(expected.length);
    expect(manager.verifyUploadSession(uploadId, multiByteToken)).toBe(false);
  });

  it('returns false for the token of another upload', () => {
    const token = manager.signUploadSession('test-upload-id-987654321');

    expect(manager.verifyUploadSession('test-upload-id-123456789', token)).toBe(false);
  });

  it('returns true for a valid token from signUploadSession', () => {
    const uploadId = 'test-upload-id-123456789';
    const token = manager.signUploadSession(uploadId);

    expect(manager.verifyUploadSession(uploadId, token)).toBe(true);
  });
});
