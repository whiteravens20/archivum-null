import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import I18nProvider from '../i18n/I18nProvider.js';
import Home from '../pages/Home.js';
import { uploadVault } from '../api/vault.js';

vi.mock('../crypto/encrypt.js', () => ({
  generateKey: vi.fn(async () => ({})),
  exportKey: vi.fn(async () => 'K'.repeat(43)),
  buildMetadataHeader: vi.fn(() => new Uint8Array(8)),
  calculateTotalEncryptedSize: vi.fn(() => 100),
}));

vi.mock('../api/vault.js', () => ({
  uploadVault: vi.fn(async () => ({
    vaultId: 'v-1',
    expiresAt: 0,
    maxDownloads: 1,
    ciphertextSize: 1,
  })),
  uploadVaultChunked: vi.fn(),
}));

const config = {
  maxFileSize: 104857600,
  chunkSize: 10485760,
  cryptoChunkSize: 5242860,
  defaultTtl: 86400,
  defaultMaxDownloads: 10,
  turnstileSiteKey: '0xABC123',
  turnstileEnabled: true,
};

describe('Home', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-US']);
    vi.mocked(uploadVault).mockClear();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(config) }),
    );
  });

  afterEach(() => {
    delete window.turnstile;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function renderHome() {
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
    return view;
  }

  async function chooseFile(container: HTMLElement, name: string) {
    await act(async () => {
      fireEvent.change(container.querySelector('input[type="file"]')!, {
        target: { files: [new File(['x'], name)] },
      });
    });
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
  }

  it('should reset CAPTCHA verification and token when clearing the selected file', async () => {
    const widget = {
      render: vi.fn().mockReturnValueOnce('widget-1').mockReturnValueOnce('widget-2'),
      remove: vi.fn(),
      reset: vi.fn(),
    };
    window.turnstile = widget;

    const { container } = await renderHome();
    await chooseFile(container, 'first.pdf');
    expect(widget.render).toHaveBeenCalledTimes(1);

    act(() => widget.render.mock.calls[0][1].callback('token-1'));
    expect(screen.getByRole('button', { name: 'Encrypt & Upload' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }));
    expect(widget.remove).toHaveBeenCalledWith('widget-1');

    await chooseFile(container, 'second.pdf');
    expect(widget.render).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: 'Encrypt & Upload' })).not.toBeInTheDocument();

    act(() => widget.render.mock.calls[1][1].callback('token-2'));
    const uploadButton = screen.getByRole('button', { name: 'Encrypt & Upload' });
    expect(uploadButton).toBeEnabled();

    await act(async () => {
      fireEvent.click(uploadButton);
    });
    expect(uploadVault).toHaveBeenCalledOnce();
    expect(vi.mocked(uploadVault).mock.calls[0][5]).toBe('token-2');
  });

  it('should clear a CAPTCHA error when clearing the selected file', async () => {
    const widget = {
      render: vi.fn().mockReturnValueOnce('widget-1').mockReturnValueOnce('widget-2'),
      remove: vi.fn(),
      reset: vi.fn(),
    };
    window.turnstile = widget;

    const { container } = await renderHome();
    await chooseFile(container, 'first.pdf');
    expect(widget.render).toHaveBeenCalledTimes(1);

    act(() => widget.render.mock.calls[0][1]['error-callback']());
    const errorEl = container.querySelector('.text-vault-danger');
    expect(errorEl).not.toBeNull();
    const errorText = errorEl!.textContent!;

    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }));
    await chooseFile(container, 'second.pdf');
    expect(widget.render).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(errorText)).not.toBeInTheDocument();
  });

  it('should drop what was said about one file when another is chosen', async () => {
    // The limit comes down while the file is being looked at, so only the upload finds it too large.
    let answer: (response: unknown) => void = () => {};
    vi.mocked(fetch).mockReturnValue(
      new Promise((resolve) => (answer = resolve as typeof answer)) as never,
    );
    const { container } = await renderHome();
    const big = new File(['x'], 'big.iso');
    Object.defineProperty(big, 'size', { value: 50 * 1024 * 1024 });
    await act(async () => {
      fireEvent.change(container.querySelector('input[type="file"]')!, {
        target: { files: [big] },
      });
    });
    await act(async () => {
      answer({
        ok: true,
        json: () =>
          Promise.resolve({ ...config, turnstileEnabled: false, maxFileSize: 20 * 1024 * 1024 }),
      });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Encrypt & Upload' }));
    expect(container.querySelector('.text-vault-danger')).not.toBeNull();

    await chooseFile(container, 'small.pdf');

    expect(container.querySelector('.text-vault-danger')).toBeNull();
  });
});
