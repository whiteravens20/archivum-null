/**
 * The page after the last download a vault allowed. The vault is gone from the server then,
 * and the page asks for it once more to say how many downloads are left.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ApiError } from '../api/errors.js';
import { downloadVault, getVaultInfo } from '../api/vault.js';
import { buildMetadataHeader, encryptChunk, exportKey, generateKey } from '../crypto/encrypt.js';
import { createTranslator } from '../i18n/i18n.js';
import Vault from '../pages/Vault.js';

vi.mock('../api/vault.js', () => ({ getVaultInfo: vi.fn(), downloadVault: vi.fn() }));

const { t } = createTranslator('en', 'en', () => {});

afterEach(() => {
  window.location.hash = '';
});

describe('the last download of a vault', () => {
  it('leaves none, which the page says, and it offers no other', async () => {
    const key = await generateKey();
    const plaintext = new Uint8Array([...buildMetadataHeader('a.txt', 'text/plain'), 1, 2, 3]);
    const chunk = await encryptChunk(plaintext as Uint8Array<ArrayBuffer>, key, 0, true);
    vi.mocked(downloadVault).mockResolvedValue(new Blob([chunk]));
    vi.mocked(getVaultInfo)
      .mockResolvedValueOnce({
        vaultId: 'abc',
        ciphertextSize: 100,
        chunkPlaintextSize: 1000,
        createdAt: 0,
        expiresAt: Date.now() + 60_000,
        remainingDownloads: 1,
      })
      .mockRejectedValue(new ApiError(404, 'Vault not found or expired'));
    URL.createObjectURL = vi.fn(() => 'blob:1');
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    window.location.hash = `#${await exportKey(key)}`;
    render(
      <MemoryRouter initialEntries={['/vault/abc']}>
        <Routes>
          <Route path="/vault/:vaultId" element={<Vault />} />
        </Routes>
      </MemoryRouter>,
    );
    const download = await screen.findByRole('button', { name: t('vault.decryptAndDownload') });
    const left = screen.getByText(t('vault.downloadsLeft')).nextElementSibling;
    await act(async () => void fireEvent.click(download));
    await screen.findByText(t('vault.done'));

    expect(left).toHaveTextContent('0');
    expect(download).toBeDisabled();
  });
});
