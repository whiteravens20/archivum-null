/**
 * The page of a vault while something goes on: the request fails in each way it can, the
 * vault runs out while the page is open, the download is under way.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ApiError } from '../api/errors.js';
import { downloadVault, getVaultInfo, type VaultInfo } from '../api/vault.js';
import { buildMetadataHeader, encryptChunk, exportKey, generateKey } from '../crypto/encrypt.js';
import { createTranslator } from '../i18n/i18n.js';
import Vault from '../pages/Vault.js';

// The requests alone are stood in for. What is fetched is encrypted and decrypted for real.
vi.mock('../api/vault.js', () => ({ getVaultInfo: vi.fn(), downloadVault: vi.fn() }));

const { t } = createTranslator('en', 'en', () => {});
const NOW = new Date('2026-12-01T12:00:00Z').getTime();
const info = (over: Partial<VaultInfo> = {}): VaultInfo => ({
  vaultId: 'abc',
  ciphertextSize: 500,
  chunkPlaintextSize: 1000,
  createdAt: NOW,
  expiresAt: NOW + 3_600_000,
  remainingDownloads: 3,
  ...over,
});
const anyKey = 'A'.repeat(43);

async function open(hash = `#${anyKey}`, path = '/vault/abc'): Promise<void> {
  window.location.hash = hash;
  await act(async () => {
    render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/vault/:vaultId?" element={<Vault />} />
        </Routes>
      </MemoryRouter>,
    );
  });
}
const button = () => screen.getByRole('button');
const press = async () => act(async () => void fireEvent.click(button()));

/** An encrypted file and the key to it, as the server and the link would have them. */
async function encrypted(content: string, chunkSize = info().chunkPlaintextSize) {
  const key = await generateKey();
  const header = buildMetadataHeader('notes.txt', 'text/plain');
  const plaintext = new Uint8Array([...header, ...new TextEncoder().encode(content)]);
  const chunks = Math.ceil(plaintext.length / chunkSize);
  const parts = Array.from({ length: chunks }, (_, n) =>
    encryptChunk(plaintext.slice(n * chunkSize, (n + 1) * chunkSize), key, n, n === chunks - 1),
  );
  return { blob: new Blob(await Promise.all(parts)), chunks, key: await exportKey(key) };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, shouldAdvanceTime: true });
  vi.mocked(getVaultInfo).mockReset().mockResolvedValue(info());
  vi.mocked(downloadVault).mockReset();
  URL.createObjectURL = vi.fn(() => 'blob:1');
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  window.location.hash = '';
});

describe('a vault that cannot be had', () => {
  it.each([
    ['the server failed', new ApiError(500, 'x'), 'vault.serverError'],
    ['a proxy has no server behind it', new ApiError(503, 'x'), 'vault.serverError'],
    ['the request was refused some other way', new ApiError(403, 'x'), 'vault.failed'],
    [
      'the answer was not what a server sends',
      new SyntaxError('Unexpected token <'),
      'vault.failed',
    ],
  ] as const)('is said to be, and why, when %s', async (_what, failure, said) => {
    vi.mocked(getVaultInfo).mockRejectedValue(failure);

    await open();

    expect(screen.getByText(t('vault.unavailable'))).toBeInTheDocument();
    expect(screen.getByText(t(said))).toBeInTheDocument();
    expect(screen.queryByText(failure.message)).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('is not asked for when the address names none', async () => {
    await open('', '/vault');

    expect(screen.getByText(t('vault.noId'))).toBeInTheDocument();
    expect(getVaultInfo).not.toHaveBeenCalled();
  });

  it.each([
    ['went to somebody else meanwhile', 404, 'vault.notFound'],
    ['is asked for too often', 429, 'vault.rateLimited'],
  ] as const)('is said to be when its download is refused: it %s', async (_what, status, said) => {
    vi.mocked(downloadVault).mockRejectedValue(new ApiError(status, 'x'));
    await open();

    await press();

    expect(screen.getByText(t(said))).toBeInTheDocument();
    // The key was never tried, so it is not what is blamed.
    expect(screen.queryByText(t('vault.decryptFailed'))).not.toBeInTheDocument();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });
});

describe('a vault on the page', () => {
  it('runs out while it is looked at, a second at a time', async () => {
    vi.mocked(getVaultInfo).mockResolvedValue(info({ expiresAt: NOW + 61_500 }));
    await open();
    expect(screen.getByText('1m')).toBeInTheDocument();

    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(screen.getByText('0m')).toBeInTheDocument();

    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(screen.getByText(t('vault.expired'))).toBeInTheDocument();
  });

  it('is shown without a name when the one in the link is broken, and can be fetched', async () => {
    await open(`#${anyKey}.%%%`);

    expect(screen.queryByText(t('vault.file'))).not.toBeInTheDocument();
    expect(button()).toBeEnabled();
  });

  it('is shown by a name that cannot deceive, whatever the link has', async () => {
    // Read from right to left from its middle on, this ends in `exe.pdf` to the eye.
    const written = '../../report\u202Efdp.exe';
    const bytes = new TextEncoder().encode(written);
    const encoded = btoa(String.fromCharCode(...bytes))
      .replaceAll('+', '-')
      .replaceAll('/', '_');

    await open(`#${anyKey}.${encoded}`);

    const shown = screen.getByText(t('vault.file')).nextElementSibling;
    expect(shown?.textContent).toBe('_.._reportfdp.exe');
    // Nothing is decrypted yet, so there is no other name that it could differ from.
    expect(screen.queryByText(t('vault.mismatch'))).not.toBeInTheDocument();
  });

  it('cannot be fetched by a link that has kept the name and lost the key', async () => {
    await open('#.bm90ZXMudHh0');

    expect(screen.getByText('notes.txt')).toBeInTheDocument();
    expect(screen.getByText(t('vault.noKey'))).toBeInTheDocument();
    expect(button()).toBeDisabled();
  });

  it('says what it is at, from the download to the file, and can be fetched again', async () => {
    const { blob, key } = await encrypted('hello');
    let arrive!: (blob: Blob) => void;
    vi.mocked(downloadVault).mockReturnValue(new Promise((resolve) => (arrive = resolve)));
    // Decrypting a few bytes is over at once. Here it waits, so that it can be looked at.
    let decrypt!: () => void;
    const wait = new Promise<void>((resolve) => (decrypt = resolve));
    const real = crypto.subtle.decrypt.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...asked) => {
      await wait;
      return real(...asked);
    });
    /** The button and the bar above it. */
    const saying = (words: string) => screen.queryAllByText(words).length;
    await open(`#${key}`);
    expect(button()).toHaveTextContent(t('vault.decryptAndDownload'));

    await press();
    expect([saying(t('vault.downloading')), saying(t('vault.decrypting'))]).toEqual([2, 0]);
    expect(screen.getByText('5%')).toBeInTheDocument();
    expect(button()).toBeDisabled();

    await act(async () => arrive(blob));
    expect([saying(t('vault.downloading')), saying(t('vault.decrypting'))]).toEqual([0, 2]);
    expect(button()).toBeDisabled();

    await act(async () => decrypt());
    await screen.findByText(t('vault.done'));
    expect(button()).toHaveTextContent(t('vault.downloadAgain'));
    expect(button()).toBeEnabled();
    // The link had no name, which is not the same as another one.
    expect(screen.queryByText(t('vault.mismatch'))).not.toBeInTheDocument();
    // One of its downloads is gone, so the page asks how many are left.
    expect(getVaultInfo).toHaveBeenCalledTimes(2);
  });

  it('says how much of it is decrypted, from chunk to chunk', async () => {
    const { blob, chunks, key } = await encrypted('x'.repeat(100), 50);
    expect(chunks).toBe(3);
    vi.mocked(getVaultInfo).mockResolvedValue(info({ chunkPlaintextSize: 50 }));
    vi.mocked(downloadVault).mockResolvedValue(blob);
    const next: (() => void)[] = [];
    const real = crypto.subtle.decrypt.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...asked) => {
      await new Promise<void>((resolve) => next.push(resolve));
      return real(...asked);
    });
    await open(`#${key}`);
    await press();

    // The download is the first two fifths of the way, and the chunks share what follows.
    for (const [done, shown] of ['40%', '58%', '77%'].entries()) {
      await vi.waitFor(() => expect(next).toHaveLength(done + 1));
      expect(screen.getByText(shown)).toBeInTheDocument();
      await act(async () => next[done]());
    }
    expect(await screen.findByText(t('vault.done'))).toBeInTheDocument();
  });

  it('gives the file up a minute after the browser was handed it, and not before', async () => {
    const { blob, key } = await encrypted('hello');
    vi.mocked(downloadVault).mockResolvedValue(blob);
    await open(`#${key}`);
    await press();
    await screen.findByText(t('vault.done'));

    await act(() => vi.advanceTimersByTimeAsync(50_000));
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();

    await act(() => vi.advanceTimersByTimeAsync(11_000));
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:1');
  });
});
