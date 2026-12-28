import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { LocalStorage } from '../storage/local.js';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { VaultMetadata } from '../vault/types.js';

function createTestStream(data: string): Readable {
  return Readable.from(Buffer.from(data));
}

function makeMeta(partial?: Partial<VaultMetadata>): VaultMetadata {
  return {
    vaultId: 'test-vault-id',
    ciphertextSize: 100,
    createdAt: Date.now(),
    expiresAt: Date.now() + 86400_000,
    remainingDownloads: 5,
    maxDownloads: 5,
    ...partial,
  };
}

describe('LocalStorage', () => {
  let storage: LocalStorage;
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'archivum-test-'));
    storage = new LocalStorage(tempDir);
    await storage.init();
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  describe('init', () => {
    it('should create base directory', async () => {
      const newDir = path.join(tempDir, 'sub', 'dir');
      const s = new LocalStorage(newDir);
      await s.init();
      const stat = await fsp.stat(newDir);
      expect(stat.isDirectory()).toBe(true);
    });
  });

  describe('writeFile / readFile', () => {
    it('should write and read file data', async () => {
      const data = 'encrypted-payload-bytes';
      const size = await storage.writeFile('vault-1', createTestStream(data));
      expect(size).toBe(data.length);

      const stream = await storage.readFile('vault-1');
      expect(stream).not.toBeNull();

      const chunks: Buffer[] = [];
      for await (const chunk of stream!) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      expect(Buffer.concat(chunks).toString()).toBe(data);
    });

    it('should return correct byte count', async () => {
      const buf = Buffer.alloc(1024, 0xff);
      const size = await storage.writeFile('vault-size', Readable.from(buf));
      expect(size).toBe(1024);
    });

    it('should return null for non-existent file', async () => {
      const result = await storage.readFile('nonexistent');
      expect(result).toBeNull();
    });
  });

  describe('metadata', () => {
    it('should write and read metadata', async () => {
      const meta = makeMeta({ vaultId: 'meta-test' });
      await storage.writeMetadata('meta-test', meta);

      const loaded = await storage.readMetadata('meta-test');
      expect(loaded).toEqual(meta);
    });

    it('should return null for missing metadata', async () => {
      const result = await storage.readMetadata('no-such-vault');
      expect(result).toBeNull();
    });

    it('should write what the metadata was when it was asked to', async () => {
      const meta = makeMeta({ vaultId: 'counted', remainingDownloads: 5 });
      const write = storage.writeMetadata('counted', meta);
      meta.remainingDownloads = 4;
      await write;

      expect((await storage.readMetadata('counted'))?.remainingDownloads).toBe(5);
    });

    it('should have the new metadata on the disk before it takes the place of the old', async () => {
      const write = vi.spyOn(fsp, 'writeFile');
      await storage.writeMetadata('written-through', makeMeta());

      const { flag } = write.mock.calls[0][2] as { flag: number };
      expect(flag & fs.constants.O_SYNC).toBe(fs.constants.O_SYNC);
    });

    it('should write after a write that failed', async () => {
      const full = vi.spyOn(fsp, 'writeFile').mockRejectedValueOnce(new Error('disk full'));
      const first = storage.writeMetadata('retried', makeMeta({ remainingDownloads: 5 }));
      const second = storage.writeMetadata('retried', makeMeta({ remainingDownloads: 4 }));

      await expect(first).rejects.toThrow('disk full');
      await second;
      full.mockRestore();

      expect((await storage.readMetadata('retried'))?.remainingDownloads).toBe(4);
    });
  });

  describe('deleteVault', () => {
    it('should remove vault directory', async () => {
      await storage.writeFile('to-delete', createTestStream('data'));
      const deleted = await storage.deleteVault('to-delete');
      expect(deleted).toBe(true);

      const stream = await storage.readFile('to-delete');
      expect(stream).toBeNull();
    });

    it('should return false for a non-existent vault', async () => {
      const deleted = await storage.deleteVault('already-gone');
      expect(deleted).toBe(false);
    });
  });

  describe('writeFile — maxSize enforcement', () => {
    it('throws when stream exceeds maxSize', async () => {
      const bigData = 'a'.repeat(200);
      await expect(storage.writeFile('too-big', createTestStream(bigData), 100)).rejects.toThrow();
    });

    it('does NOT leave a partial data file after size-exceeded error', async () => {
      const bigData = 'b'.repeat(200);
      await storage.writeFile('size-partial', createTestStream('seed'), 1000);
      // Replace with an oversized write
      await storage.writeFile('size-partial', createTestStream(bigData), 10).catch(() => {});

      // The data.enc file must have been cleaned up by writeFile's catch block
      const { default: fspInner } = await import('node:fs/promises');
      const dataPath = path.join(tempDir, 'size-partial', 'data.enc');
      await expect(fspInner.access(dataPath)).rejects.toThrow();
    });

    it('succeeds for data exactly at the limit', async () => {
      const data = 'x'.repeat(50);
      const size = await storage.writeFile('exact-limit', createTestStream(data), 50);
      expect(size).toBe(50);
    });

    it('succeeds for data within the limit', async () => {
      const data = 'hello';
      const size = await storage.writeFile('within-limit', createTestStream(data), 100);
      expect(size).toBe(data.length);
    });
  });

  describe('listVaults', () => {
    it('should list vault directories', async () => {
      await storage.writeFile('vault-a', createTestStream('a'));
      await storage.writeFile('vault-b', createTestStream('b'));

      const list = await storage.listVaults();
      expect(list).toContain('vault-a');
      expect(list).toContain('vault-b');
      expect(list).toHaveLength(2);
    });

    it('should return empty array when no vaults exist', async () => {
      const list = await storage.listVaults();
      expect(list).toEqual([]);
    });

    it('should include vaults whose ID starts with underscore', async () => {
      await storage.writeFile('_abc123', createTestStream('data'));
      await storage.writeFile('normal-id', createTestStream('data'));

      const list = await storage.listVaults();
      expect(list).toContain('_abc123');
      expect(list).toContain('normal-id');
      expect(list).not.toContain('_uploads');
    });
  });

  describe('holdsOnlyVaultFiles', () => {
    it('should accept a directory with the vault files, some of them, or none', async () => {
      await storage.writeFile('full', createTestStream('data'));
      await storage.writeMetadata('full', makeMeta({ vaultId: 'full' }));
      await storage.writeFile('data-only', createTestStream('data'));
      await fsp.mkdir(path.join(tempDir, 'empty'));
      // A crash during the first write of the metadata
      await storage.writeFile('half-written', createTestStream('data'));
      await fsp.writeFile(path.join(tempDir, 'half-written', 'meta.json.tmp'), '{"vaultId":');

      expect(await storage.holdsOnlyVaultFiles('full')).toBe(true);
      expect(await storage.holdsOnlyVaultFiles('half-written')).toBe(true);
      expect(await storage.holdsOnlyVaultFiles('data-only')).toBe(true);
      expect(await storage.holdsOnlyVaultFiles('empty')).toBe(true);
    });

    it('should refuse a directory that holds anything else', async () => {
      await storage.writeFile('extra-file', createTestStream('data'));
      await fsp.writeFile(path.join(tempDir, 'extra-file', 'notes.txt'), 'x');
      await fsp.mkdir(path.join(tempDir, 'nested', 'data.enc'), { recursive: true });

      expect(await storage.holdsOnlyVaultFiles('extra-file')).toBe(false);
      expect(await storage.holdsOnlyVaultFiles('nested')).toBe(false);
      expect(await storage.holdsOnlyVaultFiles('missing')).toBe(false);
    });
  });

  describe('path traversal protection', () => {
    it('should reject vault IDs with path separators', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(() => (storage as any).vaultDir('../etc/passwd')).toThrow('Invalid vault ID');
    });

    it('should reject vault IDs with dots', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(() => (storage as any).vaultDir('..foo')).toThrow('Invalid vault ID');
    });

    it('should refuse the upload staging directory as a vault ID', async () => {
      // A chunk in progress creates the directory...
      await storage.appendChunk('upload-1', createTestStream('partial'), 100, 0);
      const stagingDir = path.join(tempDir, '_uploads');

      // ...and no vault operation may reach it by name
      expect(await storage.deleteVault('_uploads')).toBe(false);
      await expect(storage.writeFile('_uploads', createTestStream('x'))).rejects.toThrow(
        'Invalid vault ID',
      );
      await expect(
        fsp.readFile(path.join(stagingDir, 'upload-1', 'data.enc'), 'utf-8'),
      ).resolves.toBe('partial');
    });

    it('should allow valid nanoid-style IDs', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(() => (storage as any).vaultDir('abc123DEF-_xyz')).not.toThrow();
    });
  });

  describe('chunked upload', () => {
    it('should append chunks and finalize into a vault', async () => {
      const uploadId = 'test-upload-id';
      const vaultId = 'test-vault-id';

      // Chunk 1
      const bytes1 = await storage.appendChunk(uploadId, createTestStream('hello'), 100, 0);
      expect(bytes1).toBe(5);

      // Chunk 2 (append)
      const bytes2 = await storage.appendChunk(uploadId, createTestStream(' world'), 100, 5);
      expect(bytes2).toBe(6);

      // Finalize — moves file into vault directory
      await storage.finalizeChunkedUpload(uploadId, vaultId);

      // Verify the vault file is readable
      const stream = await storage.readFile(vaultId);
      expect(stream).not.toBeNull();
      const chunks: Buffer[] = [];
      for await (const chunk of stream!) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      expect(Buffer.concat(chunks).toString()).toBe('hello world');
    });

    it('should reject chunk that would exceed maxTotalSize', async () => {
      await expect(
        storage.appendChunk('oversized', createTestStream('a'.repeat(200)), 100, 0),
      ).rejects.toThrow();
    });

    it('should clean up upload directory on deleteChunkedUpload', async () => {
      await storage.appendChunk('cleanup-test', createTestStream('data'), 100, 0);
      await storage.deleteChunkedUpload('cleanup-test');
      // Verify _uploads/cleanup-test is gone
      const { default: fspInner } = await import('node:fs/promises');
      await expect(
        fspInner.access(path.join(tempDir, '_uploads', 'cleanup-test')),
      ).rejects.toThrow();
    });

    it('should purge orphaned uploads not in active set', async () => {
      // Create two upload dirs
      await storage.appendChunk('active-upload', createTestStream('data'), 100, 0);
      await storage.appendChunk('orphan-upload', createTestStream('data'), 100, 0);

      // Purge with only active-upload in the active set
      await storage.purgeOrphanedUploads(new Set(['active-upload']));

      const { default: fspInner } = await import('node:fs/promises');
      // active-upload should still exist
      await expect(
        fspInner.access(path.join(tempDir, '_uploads', 'active-upload')),
      ).resolves.toBeUndefined();
      // orphan-upload should be gone
      await expect(
        fspInner.access(path.join(tempDir, '_uploads', 'orphan-upload')),
      ).rejects.toThrow();
    });

    it('should handle purgeOrphanedUploads when _uploads dir does not exist', async () => {
      // Should not throw even if _uploads directory doesn't exist
      await expect(storage.purgeOrphanedUploads(new Set())).resolves.toBeUndefined();
    });
  });
});
