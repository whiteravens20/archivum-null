/**
 * What a screen reader calls the fields of the upload form and the button beside the file.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import VaultLink from '../components/VaultLink.js';
import { createTranslator } from '../i18n/i18n.js';
import Home from '../pages/Home.js';

const { t } = createTranslator('en', 'en', () => {});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the name a screen reader reads', () => {
  async function formWithAFile() {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('the built-in limits do')));
    const { container } = render(
      <MemoryRouter>
        <Home />
      </MemoryRouter>,
    );
    await act(async () => {
      fireEvent.change(container.querySelector('input[type="file"]')!, {
        target: { files: [new File(['x'], 'report.pdf')] },
      });
    });
  }

  it.each(['vaultConfig.expiresAfter', 'vaultConfig.maxDownloads'] as const)(
    'for a list of the form is the words above it (%s)',
    async (key) => {
      await formWithAFile();

      expect(screen.getByRole('combobox', { name: t(key) })).toBeInTheDocument();
    },
  );

  it('for the link is the words above it', () => {
    render(<VaultLink url="https://example.com/vault/abc#key" />);

    expect(screen.getByRole('textbox', { name: t('vaultLink.label') })).toBeInTheDocument();
  });

  it('for the button that takes the file away is what it does, in words', async () => {
    await formWithAFile();
    const beside = screen.getByText('report.pdf').closest('div.flex')!.querySelector('button')!;

    expect(beside).toHaveAccessibleName(expect.stringMatching(/\p{L}{3,}/u));
  });
});
