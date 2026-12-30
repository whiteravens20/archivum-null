/**
 * The ID of an upload becomes a directory below the storage path. The routes let through only
 * an ID the server signed; the storage refuses any other shape on its own as well.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { LocalStorage } from '../storage/local.js';

describe('an upload ID that is no name of a directory', () => {
  let scratch: string;
  let storage: LocalStorage;

  /** Every file and directory below the scratch directory, the storage path among them. */
  const everything = () => (fs.readdirSync(scratch, { recursive: true }) as string[]).sort();

  beforeEach(async () => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-upload-paths-'));
    storage = new LocalStorage(path.join(scratch, 'vaults'));
    await storage.init();
    fs.mkdirSync(path.join(scratch, 'vaults', 'a-vault'));
    fs.writeFileSync(path.join(scratch, 'outside'), 'not the app’s');
  });

  afterEach(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  it.each([
    '',
    '.',
    '..',
    '../a-vault',
    '../../outside',
    'up/load',
    'up\\load',
    'up.load',
    'up\0load',
  ])('should write, move and delete nothing: %j', async (uploadId) => {
    const before = everything();
    const chunk = Readable.from([Buffer.from('data')]);

    await expect(storage.appendChunk(uploadId, chunk, 100, 0)).rejects.toThrow('Invalid upload ID');
    await expect(storage.finalizeChunkedUpload(uploadId, 'new-vault')).rejects.toThrow(
      'Invalid upload ID',
    );
    await expect(storage.deleteChunkedUpload(uploadId)).rejects.toThrow('Invalid upload ID');

    expect(everything()).toEqual(before);
  });
});
