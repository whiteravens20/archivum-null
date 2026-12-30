/**
 * The small parts of the pages, in what the tests of each leave out: a file dragged over the
 * zone and away, a link that is copied or clicked, a widget whose script is still on its way,
 * a value a message is not given, the times to choose from, a time where a day or an hour is
 * full.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createEvent, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Turnstile from '../components/Turnstile.js';
import UploadZone from '../components/UploadZone.js';
import VaultLink from '../components/VaultLink.js';
import { formatDuration } from '../format.js';
import { browserLanguages, createTranslator } from '../i18n/i18n.js';
import Tos from '../pages/Tos.js';
import { ttlOptions } from '../ttl.js';

const translator = createTranslator('en', 'en', () => {});
const { t } = translator;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a file dragged over the page', () => {
  const zone = (disabled = false) => {
    const select = vi.fn();
    const { container } = render(
      <UploadZone onFileSelect={select} maxSize={1000} disabled={disabled} />,
    );
    return { area: screen.getByRole('button'), input: container.querySelector('input')!, select };
  };
  const inviting = () => screen.queryByText(t('uploadZone.dropHere')) !== null;

  it('is invited for as long as it is over the zone, whatever part of it it crosses', () => {
    const { area } = zone();

    fireEvent.dragEnter(area);
    expect(inviting()).toBe(true);
    // Into a part of the zone: that one is entered before the zone itself is left.
    fireEvent.dragEnter(area);
    fireEvent.dragLeave(area);
    expect(inviting()).toBe(true);

    fireEvent.dragLeave(area);
    expect(inviting()).toBe(false);
  });

  it('is not invited while an upload is under way', () => {
    const { area } = zone(true);

    fireEvent.dragEnter(area);

    expect(inviting()).toBe(false);
  });

  it.each(['dragEnter', 'dragOver', 'drop'] as const)(
    'is not left to the browser, which would open it in place of the page (%s)',
    (kind) => {
      const { area } = zone();
      const event = createEvent[kind](area, { dataTransfer: { files: [], items: [] } });

      fireEvent(area, event);

      expect(event.defaultPrevented).toBe(true);
    },
  );

  it('is invited again after one was dropped', () => {
    const { area, select } = zone();
    const file = new File(['x'], 'first.txt');

    fireEvent.dragEnter(area);
    fireEvent.drop(area, { dataTransfer: { files: [file], items: [] } });
    expect(select).toHaveBeenCalledExactlyOnceWith(file);
    expect(inviting()).toBe(false);

    fireEvent.dragEnter(area);
    expect(inviting()).toBe(true);
  });

  it('changes nothing when the chooser is closed without one', () => {
    const { input, select } = zone();

    fireEvent.change(input, { target: { files: [] } });

    expect(select).not.toHaveBeenCalled();
    expect(screen.getByText(t('uploadZone.prompt'))).toBeInTheDocument();
  });
});

describe('a file chosen in the zone', () => {
  it('may be as large as the limit, and what was said of one before it is taken back', async () => {
    const select = vi.fn();
    const { container } = render(<UploadZone onFileSelect={select} maxSize={1000} />);
    const input = container.querySelector('input')!;
    const choose = (size: number) => userEvent.upload(input, new File([new Uint8Array(size)], 'a'));
    const tooLarge = () => screen.queryByText(t('uploadZone.tooLarge', { size: '1000 B' }));

    await choose(1001);
    expect(tooLarge()).toBeInTheDocument();
    expect(select).not.toHaveBeenCalled();

    await choose(1000);
    expect(tooLarge()).not.toBeInTheDocument();
    expect(select).toHaveBeenCalledOnce();
  });

  it('can be chosen a second time, which a browser tells of only when the first is forgotten', async () => {
    const select = vi.fn();
    const { container } = render(<UploadZone onFileSelect={select} maxSize={1000} />);
    const file = new File(['x'], 'again.txt');

    await userEvent.upload(container.querySelector('input')!, file);
    await userEvent.upload(container.querySelector('input')!, file);

    expect(select.mock.calls).toEqual([[file], [file]]);
  });
});

describe('the link to a vault', () => {
  const URL = 'https://example.com/vault/abc123#key.name';

  it('is said to be copied for two seconds', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    render(<VaultLink url={URL} />);

    await act(async () => void fireEvent.click(screen.getByRole('button')));
    expect(writeText).toHaveBeenCalledExactlyOnceWith(URL);
    expect(screen.getByRole('button')).toHaveTextContent(t('vaultLink.copied'));

    act(() => vi.advanceTimersByTime(1_900));
    expect(screen.getByRole('button')).toHaveTextContent(t('vaultLink.copied'));
    act(() => vi.advanceTimersByTime(200));
    expect(screen.getByRole('button')).toHaveTextContent(t('vaultLink.copy'));
  });

  it('is selected whole at a click, the key at its end included', () => {
    render(<VaultLink url={URL} />);
    const field = screen.getByRole<HTMLInputElement>('textbox');

    fireEvent.click(field);

    expect(field.value.slice(field.selectionStart!, field.selectionEnd!)).toBe(URL);
  });
});

describe('the CAPTCHA', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    delete window.turnstile;
  });

  it('is shown once its script has come, however long that takes', () => {
    const { container } = render(<Turnstile siteKey="a-site-key" onVerify={() => {}} />);
    act(() => vi.advanceTimersByTime(30_000));

    const render_ = vi.fn(() => 'widget-1');
    window.turnstile = { render: render_, remove: vi.fn(), reset: vi.fn() };
    expect(render_).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(100));

    expect(render_).toHaveBeenCalledExactlyOnceWith(
      container.firstElementChild,
      expect.objectContaining({ sitekey: 'a-site-key' }),
    );
    // It is looked for no more.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is looked for no more once the visitor has left before its script came', () => {
    const { unmount } = render(<Turnstile siteKey="a-site-key" onVerify={() => {}} />);
    act(() => vi.advanceTimersByTime(1_000));

    unmount();

    expect(vi.getTimerCount()).toBe(0);
  });

  it('is taken away once when another takes its place, and that one with the form', () => {
    const remove = vi.fn();
    const show = vi.fn().mockReturnValueOnce('widget-1').mockReturnValueOnce('widget-2');
    window.turnstile = { render: show, remove, reset: vi.fn() };
    const { rerender, unmount } = render(<Turnstile siteKey="a-site-key" onVerify={() => {}} />);
    act(() => vi.advanceTimersByTime(100));

    rerender(<Turnstile siteKey="another-site-key" onVerify={() => {}} />);
    expect(show).toHaveBeenCalledTimes(2);
    expect(remove.mock.calls).toEqual([['widget-1']]);

    unmount();
    expect(remove.mock.calls).toEqual([['widget-1'], ['widget-2']]);
  });
});

describe('the times to choose from', () => {
  it('are each as long as they say', () => {
    const seconds: Record<string, number> = {
      'vaultConfig.minutes': 60,
      'vaultConfig.hours': 3600,
      'vaultConfig.days': 86400,
    };

    const offered = ttlOptions(Infinity);

    expect(offered.length).toBeGreaterThan(5);
    expect(offered.map(({ count, unit }) => count * seconds[unit])).toEqual(
      offered.map(({ value }) => value),
    );
  });
});

describe('a time to go', () => {
  it.each([
    [59 * 60, '59m'],
    [3600, '1h 0m'],
    [86400 - 60, '23h 59m'],
    [86400, '1d 0h'],
    [86400 + 3600, '1d 1h'],
    [2 * 86400, '2d 0h'],
  ])('is counted in the next unit once it is full: %i seconds are %s', (seconds, shown) => {
    expect(formatDuration(seconds, t)).toBe(shown);
  });
});

describe('a message', () => {
  it('should show a placeholder it is given no value for, and not `undefined`', () => {
    const key = 'admin.runs';
    const without = {} as { version: string };

    expect(t(key, without)).toContain('{version}');
    const { container } = render(translator.rich(key, without));
    expect(container).toHaveTextContent('{version}');
  });
});

describe('the languages of the browser', () => {
  it.each([
    [['pl-PL', 'en'], 'de', ['pl-PL', 'en']],
    [['pl'], 'de', ['pl']],
    [[], 'pl', ['pl']],
  ])(
    'are its list %j, or the one language %s when that is empty',
    (languages, language, wanted) => {
      vi.stubGlobal('navigator', { languages, language });

      expect(browserLanguages()).toEqual(wanted);
    },
  );
});

describe('the terms', () => {
  it.each([
    'null',
    '"terms"',
    '[]',
    '{"terms":7,"translations":{}}',
    '{"terms":"x","translations":null}',
  ])('are said not to have come when the answer is %s', async (body) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)));

    await act(async () => void render(<Tos />));

    expect(await screen.findByText(t('tos.failed'))).toBeInTheDocument();
  });
});
