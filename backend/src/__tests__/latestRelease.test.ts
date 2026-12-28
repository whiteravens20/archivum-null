/**
 * Update check — fetchLatestRelease.
 *
 * fetchLatestRelease is not exported, so these tests reach it through
 * getUpdateStatus with a fresh module registry. They cover the branches the
 * general update check tests leave out: empty body, odd release payloads,
 * status codes, uncomparable versions and the byte cap.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const LATEST_RELEASE = {
  tag_name: 'v2.0.0',
  html_url: 'https://github.com/whiteravens20/archivum-null/releases/tag/v2.0.0',
  published_at: '2026-07-31T12:31:45Z',
};

const MAX_BYTES = 256 * 1024;

async function loadUpdateCheck() {
  vi.resetModules();
  const mod = await import('../updateCheck.js');
  mod.resetUpdateCheckCache();
  return mod;
}

function mockGitHub({ status = 200, body = JSON.stringify(LATEST_RELEASE) as string | null } = {}) {
  const fetchMock = vi
    .fn()
    .mockImplementation(
      async () => new Response(body, { status, headers: { 'Content-Type': 'application/json' } }),
    );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/** A valid release payload whose serialised size is exactly `bytes` (ASCII only). */
function payloadOfSize(bytes: number): string {
  const base = JSON.stringify({ tag_name: 'v2.0.0', pad: '' });
  return JSON.stringify({ tag_name: 'v2.0.0', pad: 'x'.repeat(bytes - base.length) });
}

describe('fetchLatestRelease (through getUpdateStatus)', () => {
  beforeEach(() => {
    vi.stubEnv('APP_VERSION', 'v0.16.4');
    vi.stubEnv('UPDATE_CHECK_ENABLED', 'true');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('reports an empty response when GitHub answers 200 with no body', async () => {
    mockGitHub({ body: null });

    const { getUpdateStatus } = await loadUpdateCheck();
    const status = await getUpdateStatus();

    expect(status.error).toBe('GitHub API returned an empty response');
    expect(status.latest).toBeNull();
    expect(status.checkedAt).toBeNull();
  });

  it('treats HTTP 429 as rate limiting', async () => {
    mockGitHub({ status: 429 });

    const { getUpdateStatus } = await loadUpdateCheck();

    expect((await getUpdateStatus()).error).toBe('GitHub rate limit reached — try again later');
  });

  it('reports other failing statuses with the code', async () => {
    mockGitHub({ status: 500 });

    const { getUpdateStatus } = await loadUpdateCheck();
    const status = await getUpdateStatus();

    expect(status.error).toBe('GitHub API returned 500');
    expect(status.latest).toBeNull();
  });

  it('reports a 404 as a plain API error, not as rate limiting', async () => {
    mockGitHub({ status: 404 });

    const { getUpdateStatus } = await loadUpdateCheck();

    expect((await getUpdateStatus()).error).toBe('GitHub API returned 404');
  });

  it('reports a missing release tag', async () => {
    mockGitHub({ body: JSON.stringify({ html_url: LATEST_RELEASE.html_url }) });

    const { getUpdateStatus } = await loadUpdateCheck();
    const status = await getUpdateStatus();

    expect(status.error).toBe('GitHub API returned no release tag');
    expect(status.latest).toBeNull();
    expect(status.releaseUrl).toBeNull();
    expect(status.checkedAt).toBeNull();
  });

  it('reports an empty release tag', async () => {
    mockGitHub({ body: JSON.stringify({ tag_name: '' }) });

    const { getUpdateStatus } = await loadUpdateCheck();
    const status = await getUpdateStatus();

    expect(status.error).toBe('GitHub API returned no release tag');
    expect(status.latest).toBeNull();
  });

  it('reports a release tag that is not a string', async () => {
    mockGitHub({ body: JSON.stringify({ tag_name: 2 }) });

    const { getUpdateStatus } = await loadUpdateCheck();
    const status = await getUpdateStatus();

    expect(status.error).toBe('GitHub API returned no release tag');
    expect(status.latest).toBeNull();
  });

  it('leaves publishedAt null when the release has no string date', async () => {
    mockGitHub({ body: JSON.stringify({ tag_name: 'v2.0.0', published_at: 12345 }) });

    const { getUpdateStatus } = await loadUpdateCheck();
    const status = await getUpdateStatus();

    expect(status.latest).toBe('v2.0.0');
    expect(status.publishedAt).toBeNull();
  });

  it('builds the release link itself when html_url is missing', async () => {
    mockGitHub({ body: JSON.stringify({ tag_name: 'v2.0.0' }) });

    const { getUpdateStatus } = await loadUpdateCheck();
    const status = await getUpdateStatus();

    expect(status.releaseUrl).toBe(
      'https://github.com/whiteravens20/archivum-null/releases/tag/v2.0.0',
    );
  });

  it('says the running version is unknown for an unstamped build', async () => {
    vi.stubEnv('APP_VERSION', '');
    mockGitHub({});

    const { getUpdateStatus } = await loadUpdateCheck();
    const status = await getUpdateStatus();

    expect(status.current).toBe('unknown');
    expect(status.latest).toBe('v2.0.0');
    expect(status.updateAvailable).toBeNull();
    expect(status.compareUrl).toBeNull();
    expect(status.error).toBe('Running version is unknown — set APP_VERSION to enable comparison');
  });

  it('says the running version is not a release tag for a snapshot build', async () => {
    vi.stubEnv('APP_VERSION', 'edge-9f2c1ab');
    mockGitHub({});

    const { getUpdateStatus } = await loadUpdateCheck();
    const status = await getUpdateStatus();

    expect(status.latest).toBe('v2.0.0');
    expect(status.updateAvailable).toBeNull();
    expect(status.compareUrl).toBeNull();
    expect(status.error).toBe('Running version is not a release tag — comparison unavailable');
  });

  it('reports no update and no compare link when running a newer version than the release', async () => {
    vi.stubEnv('APP_VERSION', 'v3.0.0');
    mockGitHub({});

    const { getUpdateStatus } = await loadUpdateCheck();
    const status = await getUpdateStatus();

    expect(status.updateAvailable).toBe(false);
    expect(status.compareUrl).toBeNull();
    expect(status.error).toBeNull();
  });

  it('refuses to follow redirects and bounds the request with a timeout signal', async () => {
    const fetchMock = mockGitHub({});

    const { getUpdateStatus } = await loadUpdateCheck();
    await getUpdateStatus();

    const init = fetchMock.mock.calls[0][1];
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.headers.Accept).toBe('application/vnd.github+json');
  });

  it('stamps checkedAt with the time of the successful check', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-08-01T10:00:00Z'));
    mockGitHub({});

    const { getUpdateStatus } = await loadUpdateCheck();
    const status = await getUpdateStatus();

    expect(status.checkedAt).toBe(Date.parse('2026-08-01T10:00:00Z'));
  });

  it('accepts a body of exactly the size cap', async () => {
    const body = payloadOfSize(MAX_BYTES);
    expect(Buffer.byteLength(body)).toBe(MAX_BYTES);
    mockGitHub({ body });

    const { getUpdateStatus } = await loadUpdateCheck();
    const status = await getUpdateStatus();

    expect(status.latest).toBe('v2.0.0');
    expect(status.error).toBeNull();
  });

  it('discards a body one byte over the size cap', async () => {
    const body = payloadOfSize(MAX_BYTES + 1);
    expect(Buffer.byteLength(body)).toBe(MAX_BYTES + 1);
    mockGitHub({ body });

    const { getUpdateStatus } = await loadUpdateCheck();
    const status = await getUpdateStatus();

    expect(status.latest).toBeNull();
    expect(status.error).toBe('GitHub API response was larger than expected — discarded');
  });
});
