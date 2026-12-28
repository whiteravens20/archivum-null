/**
 * VaultManager.listVaults tests — verifies filtering by expiry time
 * and remaining download count, including exact boundary conditions.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Readable } from 'node:stream';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { VaultManager as VaultManagerType } from '../vault/manager.js';

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

function makeStream(data: string): Readable {
  return Readable.from(Buffer.from(data));
}

// ------------------------------------------------------------------
// Tests
// ------------------------------------------------------------------

describe('VaultManager.listVaults', () => {
  const BASE_TIME = 1_700_000_000_000;
  let tempDir: string;
  let manager: VaultManagerType;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(BASE_TIME);

    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'arch-list-vaults-test-'));

    vi.stubEnv('STORAGE_PATH', tempDir);
    vi.stubEnv('MAX_FILE_SIZE', String(10 * 1024 * 1024));
    vi.stubEnv('MAX_TTL', '604800');

    vi.resetModules();
    const mod = await import('../vault/manager.js');
    manager = new mod.VaultManager();
    await manager.init();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await manager.shutdown();
    vi.unstubAllEnvs();
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it('returns an empty array when no vaults exist', () => {
    expect(manager.listVaults()).toEqual([]);
  });

  it('includes an active vault with remaining downloads and future expiry', async () => {
    const vault = await manager.createVault(makeStream('active-payload-'.repeat(4)), 3600, 2);

    expect(manager.listVaults()).toEqual([vault]);
  });

  it('excludes an expired vault', async () => {
    const vault = await manager.createVault(makeStream('expired-payload-'.repeat(4)), 3600, 2);

    vi.setSystemTime(vault.expiresAt + 1);

    expect(manager.listVaults()).toEqual([]);
  });

  it('excludes a vault whose expiresAt equals the current time', async () => {
    const vault = await manager.createVault(makeStream('boundary-expired-'.repeat(4)), 3600, 2);

    vi.setSystemTime(vault.expiresAt);

    expect(manager.listVaults()).toEqual([]);
  });

  it('includes a vault with 1ms remaining before expiry', async () => {
    const vault = await manager.createVault(makeStream('boundary-active-'.repeat(4)), 3600, 2);

    vi.setSystemTime(vault.expiresAt - 1);

    expect(manager.listVaults()).toEqual([vault]);
  });

  it('excludes a vault with zero remaining downloads even when not expired', async () => {
    await manager.createVault(makeStream('exhausted-payload-'.repeat(4)), 3600, 2);
    const [entry] = manager.listVaults();
    entry.remainingDownloads = 0;

    expect(manager.listVaults()).toEqual([]);
  });

  it('includes a vault with exactly one remaining download', async () => {
    const vault = await manager.createVault(makeStream('single-download-'.repeat(4)), 3600, 1);

    expect(manager.listVaults()).toEqual([vault]);
  });

  it('returns only active vaults when active, expired, and exhausted vaults exist', async () => {
    const expired = await manager.createVault(makeStream('expired-one-'.repeat(4)), 3600, 2);
    const exhausted = await manager.createVault(makeStream('exhausted-one-'.repeat(4)), 3600, 2);
    const active = await manager.createVault(makeStream('active-one-'.repeat(4)), 3600, 2);

    const listed = manager.listVaults();
    const expiredEntry = listed.find((v) => v.vaultId === expired.vaultId)!;
    const exhaustedEntry = listed.find((v) => v.vaultId === exhausted.vaultId)!;

    expiredEntry.expiresAt = Date.now() - 1;
    exhaustedEntry.remainingDownloads = 0;

    expect(manager.listVaults()).toEqual([active]);
  });
});
