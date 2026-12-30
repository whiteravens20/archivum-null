/**
 * Which page an address opens, the footer under each of them, and the page as it comes up in
 * the browser: what the tests of the single pages leave out, since they mount one alone.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import App from '../App.js';
import { createTranslator } from '../i18n/i18n.js';

const { t } = createTranslator('en', 'en', () => {});
const TERMS = 'What this instance is for.';

/** What the pages asked of the server. */
let asked: string[];
const scrollTo = vi.fn();

const open = async (address: string) =>
  act(
    async () =>
      void render(
        <MemoryRouter initialEntries={[address]}>
          <App />
        </MemoryRouter>,
      ),
  );

beforeEach(() => {
  asked = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      asked.push(url);
      return url === '/api/tos'
        ? Response.json({ terms: `<p>${TERMS}</p>`, translations: {} })
        : Response.json({ error: 'Not found' }, { status: 404 });
    }),
  );
  scrollTo.mockClear();
  vi.stubGlobal('scrollTo', scrollTo);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('an address', () => {
  it.each([
    ['/', t('uploadZone.prompt'), ['/api/config']],
    ['/vault/abc', t('vault.subtitle'), ['/api/vault/abc']],
    ['/admin', t('admin.title'), []],
    ['/tos', TERMS, ['/api/tos']],
    ['/vault', t('notFound.title'), []],
    ['/admin/users', t('notFound.title'), []],
    ['/no/such/page', t('notFound.title'), []],
  ])('%s opens the page with "%s", which asks for %j', async (address, shown, requests) => {
    await open(address);

    expect(screen.getByText(shown)).toBeInTheDocument();
    expect(asked).toEqual(requests);
    // The footer is under every page.
    expect(screen.getByRole('link', { name: t('footer.source') })).toBeInTheDocument();
  });

  it('opened from another page begins at its top', async () => {
    await open('/no/such/page');
    scrollTo.mockClear();

    await act(async () => void fireEvent.click(screen.getByText(t('notFound.back'))));

    expect(screen.getByText(t('uploadZone.prompt'))).toBeInTheDocument();
    expect(scrollTo).toHaveBeenCalledExactlyOnceWith(0, 0);
  });
});

describe('the page as the browser loads it', () => {
  it('comes up in the element that index.html has for it, at the address it was asked for', async () => {
    window.history.replaceState(null, '', '/tos');
    const root = document.body.appendChild(document.createElement('div'));
    root.id = 'root';
    try {
      await act(async () => void (await import('../main.js')));

      expect(root).toHaveTextContent(TERMS);
      expect(document.documentElement.lang).toBe('en');
    } finally {
      root.remove();
      window.history.replaceState(null, '', '/');
    }
  });
});
