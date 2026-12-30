/**
 * An upload that is under way: how far it is, the visitor who calls it off, what it goes by
 * when the server's settings are of no use, and a CAPTCHA that is no good any more before it
 * began.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { uploadVault, uploadVaultChunked, type VaultCreateResponse } from '../api/vault.js';
import { createTranslator } from '../i18n/i18n.js';
import Home from '../pages/Home.js';

// The page alone is looked at: what goes over the network is stood in for.
vi.mock('../api/vault.js', () => ({ uploadVault: vi.fn(), uploadVaultChunked: vi.fn() }));

/** What the page handed the widget, so that a test can answer as Cloudflare's script would. */
const turnstile = vi.hoisted(() => ({
  props: null as null | {
    onVerify: (token: string) => void;
    onError: () => void;
    onExpire: () => void;
  },
}));
vi.mock('../components/Turnstile.js', () => ({
  default: (props: NonNullable<typeof turnstile.props>) => {
    turnstile.props = props;
    return null;
  },
}));

const { t } = createTranslator('en', 'en', () => {});
const CHUNK_SIZE = 1000;
const CONFIG = {
  maxFileSize: 1_000_000,
  chunkSize: CHUNK_SIZE,
  cryptoChunkSize: 500,
  defaultTtl: 86400,
  maxTtl: 604800,
  defaultMaxDownloads: 10,
  turnstileSiteKey: 'a-site-key',
  turnstileEnabled: false,
};
/** What an upload is given beside the file and the key: progress goes to one, `signal` ends it. */
type Upload = Parameters<typeof uploadVault>;

/** The page with a file of so many bytes chosen on it. */
async function chosen(size: number, config: Partial<Record<keyof typeof CONFIG, unknown>> = {}) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ ...CONFIG, ...config })));
  const { container } = render(
    <MemoryRouter>
      <Home />
    </MemoryRouter>,
  );
  await screen.findByRole('button', { name: /drop file or click/i });
  // The configuration has to be in force before the file is chosen by it.
  await act(async () => {});
  await act(async () => {
    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: { files: [new File([new Uint8Array(size)], 'report.pdf')] },
    });
  });
}
const press = async (name: string) =>
  act(async () => void fireEvent.click(screen.getByRole('button', { name })));
/** Press the button, and wait for the upload it begins: a key is made first, however long that takes. */
async function send(upload: typeof uploadVault = uploadVault): Promise<Upload> {
  await press(t('home.encryptAndUpload'));
  await vi.waitFor(() => expect(upload).toHaveBeenCalledOnce());
  return vi.mocked(upload).mock.calls[0];
}
/** An upload that goes on until it is called off, as both of the real ones do. */
const goesOn = (...given: Upload) =>
  new Promise<VaultCreateResponse>((_resolve, reject) => {
    const signal = given[7]!;
    signal.addEventListener('abort', () => reject(signal.reason));
  });

beforeEach(() => {
  vi.mocked(uploadVault).mockReset().mockImplementation(goesOn);
  vi.mocked(uploadVaultChunked).mockReset().mockImplementation(goesOn);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each([
  ['of one request', 100, uploadVault, uploadVaultChunked],
  ['of several', 3 * CHUNK_SIZE, uploadVaultChunked, uploadVault],
])('an upload %s', (_kind, size, upload, other) => {
  it('goes the way its size asks for, and says how far it is', async () => {
    await chosen(size);
    for (const list of screen.getAllByRole('combobox')) expect(list).toBeEnabled();

    const [file, , cryptoChunkSize, ttl, maxDownloads, token, onProgress] = await send(upload);

    expect(other).not.toHaveBeenCalled();
    expect([file.name, cryptoChunkSize, ttl, maxDownloads, token]).toEqual([
      'report.pdf',
      500,
      86400,
      10,
      undefined,
    ]);
    expect(screen.getByText('0%')).toBeInTheDocument();
    act(() => onProgress!(0.42));
    expect(screen.getByText('42%')).toBeInTheDocument();
    // Nothing of it can be changed meanwhile, and it cannot be sent a second time.
    for (const list of screen.getAllByRole('combobox')) expect(list).toBeDisabled();
    expect(screen.getByRole('button', { name: t('common.processing') })).toBeDisabled();
  });

  it('ends when the visitor calls it off, with a fresh form and no word of an error', async () => {
    await chosen(size);
    const [, , , , , , , signal] = await send(upload);

    await press(t('home.cancel'));

    expect(signal!.aborted).toBe(true);
    expect(screen.queryByText('report.pdf')).not.toBeInTheDocument();
    expect(screen.queryByText(t('upload.failed'))).not.toBeInTheDocument();
    expect(screen.queryByText(t('home.returnToMain'))).not.toBeInTheDocument();
    // The next file can be chosen.
    expect(screen.getByRole('button', { name: /drop file or click/i })).toHaveAttribute(
      'aria-disabled',
      'false',
    );
  });
});

describe('the number of downloads a server gives when nobody asks for another', () => {
  it.each([
    [1, 1],
    [2, 1],
    [3, 3],
    [5, 5],
    [7, 5],
    [10, 10],
    [25, 25],
    [50, 50],
    [100, 100],
    [1000, 100],
  ])('%i is on the form as the nearest that can be chosen, %i', async (given, nearest) => {
    await chosen(100, { defaultMaxDownloads: given });

    const [, downloads] = screen.getAllByRole<HTMLSelectElement>('combobox');
    expect(downloads.value).toBe(String(nearest));
    const [, , , , maxDownloads] = await send();
    expect(maxDownloads).toBe(nearest);
  });
});

describe('an upload to a server whose settings are of no use', () => {
  it.each([
    ['maxFileSize', 0],
    ['chunkSize', -1],
    ['cryptoChunkSize', '500'],
    ['defaultTtl', null],
    ['defaultMaxDownloads', 1.5],
    ['turnstileSiteKey', undefined],
    ['turnstileEnabled', 'yes'],
  ])('goes by the ones the page has itself, all of them: %s is %j', async (name, value) => {
    // More than the chunk size of these settings, and a hundredth of the built-in one.
    await chosen(100_000, { defaultTtl: 3600, defaultMaxDownloads: 1, [name]: value });

    const [, , cryptoChunkSize, ttl, maxDownloads] = await send();

    expect(uploadVaultChunked).not.toHaveBeenCalled();
    expect([cryptoChunkSize, ttl, maxDownloads]).toEqual([5 * 1024 * 1024 - 28, 86400, 10]);
  });
});

describe('a file chosen before the page knew how large one may be', () => {
  it('is not sent when it is larger than that, and the page says how large it may be', async () => {
    let tell!: (config: Response) => void;
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise((resolve) => (tell = resolve))));
    const { container } = render(
      <MemoryRouter>
        <Home />
      </MemoryRouter>,
    );
    await act(async () => {
      fireEvent.change(container.querySelector('input[type="file"]')!, {
        target: { files: [new File([new Uint8Array(3000)], 'report.pdf')] },
      });
    });
    await act(async () => tell(Response.json({ ...CONFIG, maxFileSize: 2048 })));

    await press(t('home.encryptAndUpload'));

    expect(screen.getByText(t('upload.fileTooLarge', { size: '2 KB' }))).toBeInTheDocument();
    expect(uploadVault).not.toHaveBeenCalled();
    expect(uploadVaultChunked).not.toHaveBeenCalled();
  });
});

describe('an upload that the browser ends', () => {
  it('because the file has gone from the disk is said to have failed, and is not called off', async () => {
    vi.mocked(uploadVault).mockRejectedValue(
      new DOMException('The requested file could not be read', 'NotReadableError'),
    );
    await chosen(100);

    await send();

    expect(await screen.findByText(t('upload.failed'))).toBeInTheDocument();
    expect(screen.getByText('report.pdf')).toBeInTheDocument();
    // It is over, so there is nothing to call off, only a way back to a fresh form.
    expect(screen.queryByRole('button', { name: t('home.cancel') })).not.toBeInTheDocument();
    await press(t('home.returnToMain'));
    expect(screen.queryByText(t('upload.failed'))).not.toBeInTheDocument();
    expect(screen.queryByText('report.pdf')).not.toBeInTheDocument();
  });
});

describe('a CAPTCHA that was solved', () => {
  /** The button that sends the file, whatever is on it. */
  const upload = () =>
    screen.queryByRole('button', { name: t('home.encryptAndUpload') }) ??
    screen.getByRole('button', { name: t('home.waitingForCaptcha') });

  it.each([
    ['has expired', 'onExpire', 'home.captchaExpired'],
    ['has failed since', 'onError', 'home.captchaFailed'],
  ] as const)(
    'and %s has to be solved again: the upload goes with the new one, never with the old',
    async (_what, tell, said) => {
      await chosen(100, { turnstileEnabled: true });
      act(() => turnstile.props!.onVerify('the first'));
      expect(upload()).toBeEnabled();

      act(() => turnstile.props![tell]());

      expect(screen.getByText(t(said))).toBeInTheDocument();
      expect(upload()).toHaveTextContent(t('home.waitingForCaptcha'));
      expect(upload()).toBeDisabled();

      act(() => turnstile.props!.onVerify('the second'));
      expect(screen.queryByText(t(said))).not.toBeInTheDocument();
      const [, , , , , token] = await send();
      expect(token).toBe('the second');
    },
  );
});
