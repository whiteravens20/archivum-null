import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import VaultLink from '../components/VaultLink.js';

/**
 * The link in a browser that keeps pages from the clipboard.
 *
 * It holds the key, and the page is the only place it is shown. "Copied" is what a
 * person closes the page on.
 */
describe('VaultLink when the clipboard is refused', () => {
  /** What the older way answers: whether it copied anything. It never throws. */
  let copies: boolean;

  beforeEach(() => {
    document.execCommand = vi.fn(() => copies);
  });

  afterEach(() => {
    Reflect.deleteProperty(document, 'execCommand');
  });

  async function pressCopy() {
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(
      new DOMException('Write permission denied.', 'NotAllowedError'),
    );
    render(<VaultLink url="https://example.com/vault/abc123#key" />);
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(document.execCommand).toHaveBeenCalledWith('copy');
  }

  it('does not say that the link was copied when neither way copied it', async () => {
    copies = false;

    await pressCopy();

    expect(screen.queryByText(/copied/i)).not.toBeInTheDocument();
  });

  it('says so when the older way copied it', async () => {
    copies = true;

    await pressCopy();

    expect(await screen.findByText(/copied/i)).toBeInTheDocument();
  });

  it('leaves the link selected, for the visitor to copy it', async () => {
    copies = false;

    await pressCopy();

    const link = screen.getByRole<HTMLInputElement>('textbox');
    expect(link.value.slice(link.selectionStart ?? 0, link.selectionEnd ?? 0)).toBe(link.value);
  });
});
