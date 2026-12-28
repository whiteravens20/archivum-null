import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import UploadZone from '../components/UploadZone.js';

/**
 * Choosing a file without a mouse.
 *
 * jsdom has no stylesheet, and what the Tab key reaches depends on one: the class the
 * input is hidden with takes it out of the page. So the rule Tailwind makes of that
 * class is put in here.
 */
describe('UploadZone with the keyboard', () => {
  /** Called each time the browser would open its chooser. */
  const opened = vi.fn<() => void>();

  beforeEach(() => {
    opened.mockClear();
    const style = document.createElement('style');
    style.textContent = '.hidden { display: none }';
    document.head.append(style);
  });

  function show(disabled = false) {
    const { container } = render(
      <UploadZone onFileSelect={() => {}} maxSize={1024} disabled={disabled} />,
    );
    container.querySelector('input[type="file"]')!.addEventListener('click', () => opened());
    return container;
  }

  it('is reached with the Tab key and opens the chooser with Enter', async () => {
    const user = userEvent.setup();
    show();

    await user.tab();
    expect(screen.getByRole('button', { name: /click to select/ })).toHaveFocus();
    await user.keyboard('{Enter}');

    expect(opened).toHaveBeenCalledOnce();
  });

  it('opens the chooser once for a click', async () => {
    const container = show();

    await userEvent.click(container.firstElementChild!);

    expect(opened).toHaveBeenCalledOnce();
  });

  it('opens nothing while it is disabled', async () => {
    const user = userEvent.setup();
    show(true);

    await user.tab();
    expect(document.body).toHaveFocus();
    await user.click(screen.getByRole('button'));
    await user.keyboard('{Enter}');

    expect(opened).not.toHaveBeenCalled();
  });

  it('opens the chooser with the space bar, which does not scroll the page then', async () => {
    const user = userEvent.setup();
    const container = show();
    const pressed = vi.fn<(event: Event) => void>();
    container.addEventListener('keydown', pressed);

    await user.tab();
    await user.keyboard(' ');

    expect(opened).toHaveBeenCalledOnce();
    expect(pressed.mock.calls[0][0].defaultPrevented).toBe(true);
  });

  it('leaves the other keys to the browser', async () => {
    const user = userEvent.setup();
    show();

    await user.tab();
    await user.keyboard('a{Escape}{ArrowDown}');

    expect(opened).not.toHaveBeenCalled();
  });
});
