/**
 * The administrator's page over a server that answers in each way it can: how full the
 * storage is, a backend that fails, a limit that does not say for how long, a list that can
 * no longer be read after a deletion.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { createTranslator, I18nContext, type Language } from '../i18n/i18n.js';
import Admin from '../pages/Admin.js';

const { t } = createTranslator('en', 'en', () => {});
const GB = 1024 ** 3;
const stats = (over: object = {}) => ({
  totalVaults: 3,
  activeVaults: 3,
  totalStorageBytes: 5 * GB,
  totalStorageMB: 5120,
  storageQuotaBytes: 0,
  ...over,
});
const VAULT = {
  vaultId: 'the-first-vault',
  ciphertextSize: 1024,
  createdAt: 0,
  expiresAt: 0,
  remainingDownloads: 1,
  maxDownloads: 5,
};
const version = (over: object = {}) => ({
  current: 'v3.3.2',
  latest: null,
  updateAvailable: null,
  releaseUrl: null,
  compareUrl: null,
  publishedAt: null,
  checkedAt: null,
  enabled: true,
  error: null,
  uptime: 60,
  ...over,
});

/** What the server answers the panel, by the last word of the address. */
let answers: Record<'stats' | 'vaults' | 'version' | 'DELETE', () => Response>;
const ask = vi.fn(async (url: string, init?: RequestInit) =>
  answers[(init?.method ?? url.split('/').at(-1)) as keyof typeof answers](),
);
const askedFor = (word: string) => ask.mock.calls.filter(([url]) => url.endsWith(word)).length;

async function signIn(lang: Language = 'en'): Promise<void> {
  render(
    <I18nContext.Provider value={createTranslator(lang, lang, () => {})}>
      <Admin />
    </I18nContext.Provider>,
  );
  await act(async () => void fireEvent.submit(document.querySelector('form')!));
}
const press = async (name: string) =>
  act(async () => void fireEvent.click(screen.getByRole('button', { name })));
const signedOut = () => screen.queryByPlaceholderText(t('admin.password')) !== null;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  ask.mockClear();
  vi.stubGlobal('fetch', ask);
  answers = {
    stats: () => Response.json(stats()),
    vaults: () => Response.json([VAULT]),
    version: () => Response.json(version()),
    DELETE: () => Response.json({ deleted: true }),
  };
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the password of the panel', () => {
  it('goes to the server with each request and is kept nowhere in the browser', async () => {
    render(<Admin />);
    const type = (field: string, value: string) =>
      fireEvent.change(screen.getByPlaceholderText(field), { target: { value } });
    type(t('admin.username'), 'admin');
    type(t('admin.password'), 'zażółć');
    await press(t('admin.login'));

    expect(ask.mock.calls.length).toBeGreaterThan(2);
    for (const [url, init] of ask.mock.calls) {
      const [scheme, token] = new Headers(init?.headers).get('authorization')!.split(' ');
      const bytes = Uint8Array.from(atob(token), (c) => c.charCodeAt(0));
      expect([scheme, new TextDecoder().decode(bytes)]).toEqual(['Basic', 'admin:zażółć']);
      expect(url).toMatch(/^\/api\/admin\/\w+$/);
    }
    expect([localStorage.length, sessionStorage.length, document.cookie]).toEqual([0, 0, '']);
    expect(window.location.href).not.toContain('admin:');
  });
});

describe('a login', () => {
  it('is no form that the browser sends, which would load the page anew and forget it', () => {
    render(<Admin />);

    // False when the browser is kept from it.
    expect(fireEvent.submit(document.querySelector('form')!)).toBe(false);
  });

  it('is under way until the server has answered, and does not say that there are no vaults', async () => {
    let answer!: (response: Response) => void;
    ask.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));

    await signIn();
    expect(screen.getByText(t('admin.loading'))).toBeInTheDocument();
    expect(screen.queryByText(t('admin.noVaults'))).not.toBeInTheDocument();

    await act(async () => answer(Response.json(stats())));
    expect(screen.queryByText(t('admin.loading'))).not.toBeInTheDocument();
    expect(screen.getByText(VAULT.vaultId)).toBeInTheDocument();
  });
});

describe('how full the storage is, in the panel', () => {
  it.each([
    ['with room in it', 5 * GB, '50.0', 'text-vault-text', 'bg-vault-accent', '50%'],
    ['nearly full', 9 * GB, '90.0', 'text-vault-warning', 'bg-vault-warning-fill', '90%'],
    ['full', 10 * GB, '100.0', 'text-vault-danger', 'bg-vault-danger-fill', '100%'],
    // A quota made smaller than what is stored already: the bar ends where it ends.
    [
      'over a quota made smaller',
      12 * GB,
      '100.0',
      'text-vault-danger',
      'bg-vault-danger-fill',
      '100%',
    ],
  ])('is drawn %s', async (_what, used, percent, figure, bar, width) => {
    answers.stats = () =>
      Response.json(stats({ totalStorageBytes: used, storageQuotaBytes: 10 * GB }));

    await signIn();

    const said = screen.getByText(t('admin.storageUsed', { percent }));
    const drawn = said.previousElementSibling!.firstElementChild as HTMLElement;
    expect(drawn.style.width).toBe(width);
    expect(drawn).toHaveClass(bar);
    const amount = screen.getByText(`${used / GB} GB`, { exact: false, selector: 'p' });
    expect(amount).toHaveClass(figure);
    expect(amount).toHaveTextContent(`${used / GB} GB/ 10 GB`);
  });

  it('is not drawn at all without a quota, which nothing is a part of', async () => {
    await signIn();

    const amount = screen.getByText('5 GB', { exact: false, selector: 'p' });
    expect(amount).toHaveTextContent('5 GB/ ∞');
    expect(amount.parentElement!.querySelector('[style]')).toBeNull();
  });

  it('is written as numbers are in the language of the page', async () => {
    answers.stats = () =>
      Response.json(stats({ totalStorageBytes: 1.2345 * GB, storageQuotaBytes: 10 * GB }));

    await signIn('pl');

    const polish = createTranslator('pl', 'pl', () => {});
    expect(
      screen.getByText(polish.t('admin.storageUsed', { percent: '12,3' })),
    ).toBeInTheDocument();
  });
});

describe('a server that fails, in the panel', () => {
  it.each([
    ['the figures', 'stats', 502],
    ['the list', 'vaults', 503],
  ] as const)('is said to when it cannot give %s, until it can', async (_what, part, status) => {
    const well = answers[part];
    answers[part] = () => new Response('<html>', { status });

    await signIn();

    expect(screen.getByText(t('admin.backendUnavailable', { status }))).toBeInTheDocument();
    expect(signedOut()).toBe(false);

    answers[part] = well;
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(screen.getByText(VAULT.vaultId)).toBeInTheDocument();
    expect(screen.queryByText(t('admin.backendUnavailable', { status }))).not.toBeInTheDocument();
  });

  it.each([
    ['says nothing of the time', {}, '{"error":"Too many requests"}'],
    ['has a word for the time', { 'Retry-After': 'soon' }, '{}'],
    ['is no answer of this server', {}, '<html>'],
    ['is a text', {}, '"Too many failed login attempts"'],
    ['is nothing', {}, 'null'],
  ])(
    'and limits the login has it wait a minute when its answer %s',
    async (_what, headers, body) => {
      answers.stats = () => new Response(body, { status: 429, headers });

      await signIn();

      expect(signedOut()).toBe(true);
      expect(screen.getByText(t('admin.rateLimited', { seconds: 60 }))).toBeInTheDocument();
    },
  );
});

describe('a login after the password was not taken any more', () => {
  it('is up to the visitor: the panel goes on asking for nothing with the old one', async () => {
    await signIn();
    answers.stats = () => new Response('{}', { status: 401 });
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(signedOut()).toBe(true);
    ask.mockClear();

    // Every such request is a failed login, and ten of them lock the visitor out.
    await act(() => vi.advanceTimersByTimeAsync(1_200_000));

    expect(ask).not.toHaveBeenCalled();
  });

  it('says nothing more of a deletion that failed before', async () => {
    await signIn();
    answers.DELETE = () => new Response('{}', { status: 500 });
    await press(t('admin.delete'));
    await press(t('admin.yes'));
    expect(screen.getByRole('alert')).toHaveTextContent('500');
    const { stats: well } = answers;
    answers.stats = () => new Response('{}', { status: 401 });
    await act(() => vi.advanceTimersByTimeAsync(10_000));

    answers.stats = well;
    await press(t('admin.login'));

    expect(screen.getByText(VAULT.vaultId)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('is as good as the first: refused for too many of them, it shows nothing of the panel', async () => {
    await signIn();
    expect(screen.getByText(VAULT.vaultId)).toBeInTheDocument();
    answers.stats = () => new Response('{}', { status: 401 });
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(signedOut()).toBe(true);

    answers.stats = () => new Response('{}', { status: 429, headers: { 'Retry-After': '30' } });
    await press(t('admin.login'));

    expect(signedOut()).toBe(true);
    expect(screen.getByText(t('admin.rateLimited', { seconds: 30 }))).toBeInTheDocument();
    expect(screen.queryByText(VAULT.vaultId)).not.toBeInTheDocument();
  });
});

describe('a vault to be deleted, in the panel', () => {
  it('stays when that is called off', async () => {
    await signIn();
    await press(t('admin.delete'));
    expect(screen.getByText(t('admin.confirm'))).toBeInTheDocument();

    await press(t('admin.cancel'));

    expect(screen.queryByText(t('admin.confirm'))).not.toBeInTheDocument();
    expect(screen.getByText(VAULT.vaultId)).toBeInTheDocument();
    expect(ask.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  });

  it('is deleted, and the visitor signed out, when the password is not taken any more after it', async () => {
    await signIn();
    await press(t('admin.delete'));
    answers.vaults = () => new Response('{}', { status: 401 });

    await press(t('admin.yes'));

    expect(ask).toHaveBeenCalledWith(
      `/api/admin/vaults/${VAULT.vaultId}`,
      expect.objectContaining({ method: 'DELETE' }),
    );
    expect(signedOut()).toBe(true);
    expect(screen.getByText(t('admin.authFailed'))).toBeInTheDocument();
  });
});

describe('the version, in the panel', () => {
  it('is a dash until it is known, and the panel is as usable without it', async () => {
    answers.version = () => new Response('', { status: 500 });

    await signIn();

    expect(screen.getByText('—')).toBeInTheDocument();
    expect(screen.getByText(t('admin.online'))).toBeInTheDocument();
    expect(screen.getByText(VAULT.vaultId)).toBeInTheDocument();
  });

  it('is asked for every ten minutes, and what was known stays when it is not told', async () => {
    await signIn();
    expect(askedFor('/version')).toBe(1);
    expect(screen.getByText('v3.3.2')).toBeInTheDocument();

    answers.version = () => new Response('', { status: 500 });
    await act(() => vi.advanceTimersByTimeAsync(600_000));
    expect(askedFor('/version')).toBe(2);
    expect(screen.getByText('v3.3.2')).toBeInTheDocument();

    answers.version = () => Response.json(version({ current: 'v3.3.3' }));
    await act(() => vi.advanceTimersByTimeAsync(600_000));
    expect(screen.getByText('v3.3.3')).toBeInTheDocument();
  });

  it('that is newer is announced without a day when none is known', async () => {
    answers.version = () => Response.json(version({ latest: 'v3.4.0', updateAvailable: true }));

    await signIn();

    expect(screen.getByText(t('admin.updateAvailable', { version: 'v3.4.0' }))).toBeInTheDocument();
    expect(screen.getByText(t('admin.runs', { version: 'v3.3.2' }))).toBeInTheDocument();
    expect(screen.getByText('v3.3.2')).toHaveClass('text-vault-warning');
    // Neither of the two addresses is known, so there is nothing to follow.
    expect(screen.queryByText(t('admin.viewChanges'))).not.toBeInTheDocument();
    expect(screen.queryByText(t('admin.releaseNotes'))).not.toBeInTheDocument();
  });
});
