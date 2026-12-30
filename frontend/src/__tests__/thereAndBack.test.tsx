/**
 * A file on its whole way: chosen on one page, encrypted, sent, fetched by its link on the
 * other page and decrypted there. The encryption and both clients are the real ones; only
 * the server is not, and it keeps everything it is sent, so that can be looked at.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import Home from '../pages/Home.js';
import Vault from '../pages/Vault.js';

const CRYPTO_CHUNK = 100;
/** One request takes two encrypted chunks: the IV and the tag add 28 bytes to each. */
const HTTP_CHUNK = 2 * (CRYPTO_CHUNK + 28);

const CONFIG = {
  maxFileSize: 1_000_000,
  chunkSize: HTTP_CHUNK,
  cryptoChunkSize: CRYPTO_CHUNK,
  defaultTtl: 86400,
  maxTtl: 604800,
  defaultMaxDownloads: 10,
  turnstileSiteKey: '',
  turnstileEnabled: false,
};

const answer = (body: unknown, status = 200) => ({
  ok: status < 300,
  status,
  headers: new Headers(),
  json: () => Promise.resolve(body),
  blob: () => Promise.resolve(body as Blob),
});

/** The files the page gave the browser to save. */
let saved: File[];
/** The links the page followed by itself: where to, under which name, and whether on the page. */
let followed: [string, string, boolean][];
/** What the server has of the file, a part for each request that brought one. */
let stored: Blob[];
/** Everything else the server was told: addresses, headers, fields. */
let told: string[];

const bytesOf = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer());
const latin1 = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => String.fromCharCode(byte)).join('');

const fields = (form: FormData) => {
  stored.push(form.get('file') as Blob);
  told.push(...[...form].filter(([name]) => name !== 'file').map((field) => field.join('=')));
};

function asked(url: string, init: RequestInit = {}) {
  told.push(url, JSON.stringify(init.headers ?? {}));
  if (typeof init.body === 'string') told.push(init.body);
  if (url === '/api/config') return answer(CONFIG);
  if (url.endsWith('/upload/init'))
    return answer({ uploadId: 'upload-1', chunkSize: HTTP_CHUNK, sessionToken: 'token' }, 201);
  if (url.endsWith('/chunk')) {
    fields(init.body as FormData);
    return answer({});
  }
  if (url.endsWith('/complete')) return answer({ vaultId: 'vault-1' }, 201);
  if (url.endsWith('/download')) return answer(new Blob(stored));
  return answer({
    vaultId: 'vault-1',
    ciphertextSize: stored.reduce((sum, part) => sum + part.size, 0),
    chunkPlaintextSize: CRYPTO_CHUNK,
    createdAt: Date.now(),
    expiresAt: Date.now() + 86_400_000,
    remainingDownloads: 10,
  });
}

/** The request of a small file, which goes in one piece. */
class Request {
  upload: { onprogress?: (event: object) => void } = {};
  status = 0;
  responseText = '';
  onload?: () => void;
  open(_method: string, url: string) {
    told.push(url);
  }
  setRequestHeader(name: string, value: string) {
    told.push(`${name}: ${value}`);
  }
  send(form: FormData) {
    fields(form);
    this.status = 201;
    this.responseText = JSON.stringify({ vaultId: 'vault-1' });
    setTimeout(() => this.onload?.());
  }
}

beforeEach(() => {
  [saved, followed, stored, told] = [[], [], [], []];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => asked(url, init)),
  );
  vi.stubGlobal('XMLHttpRequest', Request);
  URL.createObjectURL = vi.fn((file) => {
    saved.push(file as File);
    return 'blob:1';
  });
  URL.revokeObjectURL = vi.fn();
  // jsdom follows no link, and says so for each it is asked to.
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    followed.push([this.href, this.download, this.isConnected]);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.location.hash = '';
});

/** Send the file from the page. The link it gives is the only way back to it. */
async function send(file: File): Promise<string> {
  const user = userEvent.setup();
  const { container } = render(
    <MemoryRouter>
      <Home />
    </MemoryRouter>,
  );
  await user.upload(container.querySelector<HTMLInputElement>('input[type="file"]')!, file);
  await user.click(screen.getByRole('button', { name: 'Encrypt & Upload' }));
  const link = (await screen.findByRole<HTMLInputElement>('textbox')).value;
  cleanup();
  return link;
}

/** Open the link on the other page, and ask for the file. */
async function fetchBack(link: string): Promise<void> {
  const { pathname, hash } = new URL(link);
  window.location.hash = hash;
  render(
    <MemoryRouter initialEntries={[pathname]}>
      <Routes>
        <Route path="/vault/:vaultId" element={<Vault />} />
      </Routes>
    </MemoryRouter>,
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Decrypt & Download' }));
}

const NAME = 'plan of the attic.txt';
const SECRET = 'The spare key is under the third flowerpot. ';
const aFile = (times: number) => new File([SECRET.repeat(times)], NAME, { type: 'text/plain' });

describe('a file sent on one page and fetched on the other', () => {
  it.each([
    ['in one piece', 1, 1],
    // 440 bytes and the header are five chunks of 100, two to a request.
    ['in several', 10, 3],
  ])('comes back as it was, name and type too, having gone %s', async (_how, times, requests) => {
    const link = await send(aFile(times));
    expect(stored).toHaveLength(requests);

    await fetchBack(link);

    expect(await screen.findByText(/decrypted and downloaded successfully/)).toBeInTheDocument();
    expect(saved).toHaveLength(1);
    expect([saved[0].name, saved[0].type]).toEqual([NAME, 'text/plain']);
    expect(latin1(await bytesOf(saved[0]))).toBe(SECRET.repeat(times));
    // Which is what the browser saves, under that name, and nothing of it stays on the page.
    expect(followed).toEqual([['blob:1', NAME, true]]);
    expect(document.querySelector('a[download]')).toBeNull();
    expect(screen.queryByText(/Filename mismatch/)).not.toBeInTheDocument();
  });

  it.each([1, 10])(
    'tells the server neither the key nor the name nor a word of it (%i)',
    async (times) => {
      const link = await send(aFile(times));
      await fetchBack(link);
      await screen.findByText(/decrypted and downloaded successfully/);

      const [key, name] = new URL(link).hash.slice(1).split('.');
      expect(key).toHaveLength(43);
      const everything = told.join('\n') + latin1(await bytesOf(new Blob(stored)));
      for (const secret of [key, name, NAME, SECRET, 'text/plain']) {
        expect(everything).not.toContain(secret);
      }
    },
  );

  it.each([
    ['one byte of it is another', (sent: Uint8Array) => sent.with(300, sent[300] ^ 1)],
    ['its last chunk is missing', (sent: Uint8Array) => sent.slice(0, 4 * (CRYPTO_CHUNK + 28))],
    [
      'two of its chunks have changed places',
      (sent: Uint8Array) => {
        const chunk = (n: number) => sent.slice(n * 128, (n + 1) * 128);
        return new Uint8Array([...chunk(1), ...chunk(0), ...sent.slice(256)]);
      },
    ],
    [
      'something comes after it',
      (sent: Uint8Array) => new Uint8Array([...sent, ...sent.slice(0, 128)]),
    ],
  ])('is not given out when %s', async (_what, change) => {
    const link = await send(aFile(10));
    stored = [new Blob([change(await bytesOf(new Blob(stored)))])];

    await fetchBack(link);

    expect(
      await screen.findByText('Decryption failed. The link may be incomplete or altered.'),
    ).toBeInTheDocument();
    expect(saved).toEqual([]);
  });

  it('is not given out with another key', async () => {
    const link = await send(aFile(10));
    const { hash } = new URL(link);
    const other = hash[1] === 'A' ? 'B' : 'A';

    await fetchBack(link.replace(hash, `#${other}${hash.slice(2)}`));

    expect(
      await screen.findByText('Decryption failed. The link may be incomplete or altered.'),
    ).toBeInTheDocument();
    expect(saved).toEqual([]);
  });
});
