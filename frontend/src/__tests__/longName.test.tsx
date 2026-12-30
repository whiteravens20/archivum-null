/**
 * The name of a file travels twice: in the link, for the page to show before the download,
 * and encrypted with the file. A name is cut to a length in both, and the two are compared,
 * so they have to be cut in the same place.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { downloadVault, getVaultInfo, uploadVault } from '../api/vault.js';
import { buildMetadataHeader, encryptChunk, exportKey } from '../crypto/encrypt.js';
import { createTranslator } from '../i18n/i18n.js';
import Home from '../pages/Home.js';
import Vault from '../pages/Vault.js';

// The requests alone are stood in for: the file is encrypted here as uploadVault does it.
vi.mock('../api/vault.js', () => ({
  getVaultInfo: vi.fn(),
  downloadVault: vi.fn(),
  uploadVault: vi.fn(),
  uploadVaultChunked: vi.fn(),
}));

const { t } = createTranslator('en', 'en', () => {});

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('the built-in limits do')));
  URL.createObjectURL = vi.fn(() => 'blob:1');
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.location.hash = '';
});

describe('a long name', () => {
  it.each([
    ['in letters of one byte', `${'a'.repeat(240)}.pdf`],
    ['in Japanese', `${'漢'.repeat(200)}.pdf`],
    ['of emoji', `${'🎄'.repeat(127)}`],
  ])(
    '%s comes back whole, and is not reported as another than the one in the link',
    async (_how, name) => {
      let encrypted!: Blob;
      vi.mocked(uploadVault).mockImplementation(async (file, key) => {
        const plaintext = new Uint8Array([...buildMetadataHeader(file.name, file.type), 1, 2, 3]);
        encrypted = new Blob([
          await encryptChunk(plaintext as Uint8Array<ArrayBuffer>, key, 0, true),
        ]);
        expect(await exportKey(key)).toHaveLength(43);
        return { vaultId: 'abc', expiresAt: 0, maxDownloads: 1, ciphertextSize: encrypted.size };
      });
      const { container } = render(
        <MemoryRouter>
          <Home />
        </MemoryRouter>,
      );
      await act(async () => {
        fireEvent.change(container.querySelector('input[type="file"]')!, {
          target: { files: [new File(['x'], name, { type: 'application/pdf' })] },
        });
      });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: t('home.encryptAndUpload') }));
      });
      const link = (await screen.findByRole<HTMLInputElement>('textbox')).value;
      cleanup();

      vi.mocked(getVaultInfo).mockResolvedValue({
        vaultId: 'abc',
        ciphertextSize: encrypted.size,
        chunkPlaintextSize: 100_000,
        createdAt: 0,
        expiresAt: Date.now() + 60_000,
        remainingDownloads: 1,
      });
      vi.mocked(downloadVault).mockResolvedValue(encrypted);
      window.location.hash = new URL(link).hash;
      render(
        <MemoryRouter initialEntries={['/vault/abc']}>
          <Routes>
            <Route path="/vault/:vaultId" element={<Vault />} />
          </Routes>
        </MemoryRouter>,
      );
      fireEvent.click(await screen.findByRole('button', { name: t('vault.decryptAndDownload') }));
      await screen.findByText(t('vault.done'));

      expect(screen.queryByText(t('vault.mismatch'))).not.toBeInTheDocument();
      // Cut short it has no `.pdf` any more, and the visitor's system does not know what it is.
      const [saved] = vi.mocked(URL.createObjectURL).mock.lastCall as [File];
      expect(saved.name).toBe(name);
    },
  );
});
