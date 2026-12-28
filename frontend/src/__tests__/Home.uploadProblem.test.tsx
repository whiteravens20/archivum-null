import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import I18nProvider from '../i18n/I18nProvider.js';
import Home from '../pages/Home.js';
import { uploadVault } from '../api/vault.js';
import { ApiError } from '../api/errors.js';
import { createTranslator } from '../i18n/i18n.js';

vi.mock('../crypto/encrypt.js', () => ({
  generateKey: vi.fn(async () => ({})),
  exportKey: vi.fn(async () => 'K'.repeat(43)),
  buildMetadataHeader: vi.fn(() => new Uint8Array(8)),
  calculateTotalEncryptedSize: vi.fn(() => 100),
}));

vi.mock('../api/vault.js', () => ({
  uploadVault: vi.fn(),
  uploadVaultChunked: vi.fn(),
}));

const config = {
  maxFileSize: 104857600,
  chunkSize: 10485760,
  cryptoChunkSize: 5242860,
  defaultTtl: 86400,
  defaultMaxDownloads: 10,
  turnstileSiteKey: '0x0000000000000000000000',
  turnstileEnabled: false,
};

const { t: translate } = createTranslator('en', 'en', () => {});

async function failUploadWith(status: number) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(config) }),
  );
  vi.mocked(uploadVault).mockRejectedValue(new ApiError(status, 'server said no'));
  const view = render(
    <I18nProvider>
      <MemoryRouter>
        <Home />
      </MemoryRouter>
    </I18nProvider>,
  );
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    fireEvent.change(view.container.querySelector('input[type="file"]')!, {
      target: { files: [new File(['x'], 'report.pdf')] },
    });
  });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Encrypt & Upload' }));
  });
}

describe('the message after a failed upload, by HTTP status', () => {
  beforeEach(() => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-US']);
    vi.mocked(uploadVault).mockReset();
  });

  it('should show upload.rejected for 400', async () => {
    await failUploadWith(400);
    expect(await screen.findByText(translate('upload.rejected'))).toBeInTheDocument();
  });

  it('should show upload.forbidden for 403', async () => {
    await failUploadWith(403);
    expect(await screen.findByText(translate('upload.forbidden'))).toBeInTheDocument();
  });

  it('should show upload.expired for 404', async () => {
    await failUploadWith(404);
    expect(await screen.findByText(translate('upload.expired'))).toBeInTheDocument();
  });

  it('should show upload.tooLarge for 413', async () => {
    await failUploadWith(413);
    expect(await screen.findByText(translate('upload.tooLarge'))).toBeInTheDocument();
  });

  it('should show upload.rateLimited for 429', async () => {
    await failUploadWith(429);
    expect(await screen.findByText(translate('upload.rateLimited'))).toBeInTheDocument();
  });

  it('should show upload.serverError for 409, a chunk the server was still busy with', async () => {
    await failUploadWith(409);
    expect(await screen.findByText(translate('upload.serverError'))).toBeInTheDocument();
  });

  it.each([500, 503])('should show upload.serverError for %i', async (status) => {
    await failUploadWith(status);
    expect(await screen.findByText(translate('upload.serverError'))).toBeInTheDocument();
  });

  it.each([499, 408, 410])('should show upload.failed for %i', async (status) => {
    await failUploadWith(status);
    expect(await screen.findByText(translate('upload.failed'))).toBeInTheDocument();
  });
});
