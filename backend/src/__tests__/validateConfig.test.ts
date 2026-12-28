/**
 * validateConfig refuses a configuration the server cannot run with. The values are
 * read from the environment when the module loads, so each case sets the environment
 * and loads the module anew.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

let warn: ReturnType<typeof vi.spyOn>;

async function validateWith(env: Record<string, string>): Promise<() => void> {
  vi.resetModules();
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const { validateConfig } = await import('../config.js');
  return () => validateConfig();
}

/** Exact message: one message must not pass for another that contains it. */
function expectRefusal(run: () => void, message: string): void {
  expect(run).toThrow(new Error(message));
}

function warned(text: string): boolean {
  return warn.mock.calls.some((call) => String(call[0]).includes(text));
}

describe('validateConfig', () => {
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe('ADMIN_PASSWORD', () => {
    it('should warn when ADMIN_PASSWORD is not set', async () => {
      const run = await validateWith({ ADMIN_PASSWORD: '' });
      run();
      expect(warned('ADMIN_PASSWORD is not set or uses default')).toBe(true);
    });

    it('should warn when ADMIN_PASSWORD is the default CHANGE_ME_IMMEDIATELY', async () => {
      const run = await validateWith({ ADMIN_PASSWORD: 'CHANGE_ME_IMMEDIATELY' });
      run();
      expect(warned('ADMIN_PASSWORD is not set or uses default')).toBe(true);
    });

    it('should not warn about ADMIN_PASSWORD when a password is set', async () => {
      const run = await validateWith({ ADMIN_PASSWORD: 'a-real-password' });
      run();
      expect(warned('ADMIN_PASSWORD')).toBe(false);
    });
  });

  describe('Turnstile keys', () => {
    it('should warn when the Turnstile secret is set but the site key is not', async () => {
      const run = await validateWith({ TURNSTILE_SECRET: 'secret', TURNSTILE_SITE_KEY: '' });
      run();
      expect(warned('TURNSTILE_SECRET is set but TURNSTILE_SITE_KEY is not')).toBe(true);
      expect(warned('TURNSTILE_SITE_KEY is set but TURNSTILE_SECRET is not')).toBe(false);
    });

    it('should warn when the Turnstile site key is set but the secret is not', async () => {
      const run = await validateWith({ TURNSTILE_SECRET: '', TURNSTILE_SITE_KEY: 'sitekey' });
      run();
      expect(warned('TURNSTILE_SITE_KEY is set but TURNSTILE_SECRET is not')).toBe(true);
      expect(warned('TURNSTILE_SECRET is set but TURNSTILE_SITE_KEY is not')).toBe(false);
    });

    it('should not warn about Turnstile when both keys are set', async () => {
      const run = await validateWith({ TURNSTILE_SECRET: 'secret', TURNSTILE_SITE_KEY: 'sitekey' });
      run();
      expect(warned('TURNSTILE_')).toBe(false);
    });

    it('should not warn about Turnstile when neither key is set', async () => {
      const run = await validateWith({ TURNSTILE_SECRET: '', TURNSTILE_SITE_KEY: '' });
      run();
      expect(warned('TURNSTILE_')).toBe(false);
    });
  });

  describe('PORT', () => {
    it.each(['0', '65535'])('should accept a PORT of %s', async (value) => {
      const run = await validateWith({ PORT: value });
      expect(run).not.toThrow();
    });

    it.each(['-1', '65536', '1.5', 'abc'])('should refuse a PORT of %s', async (value) => {
      const run = await validateWith({ PORT: value });
      expectRefusal(run, 'PORT must be an integer between 0 and 65535');
    });
  });

  describe('MAX_FILE_SIZE', () => {
    it.each(['0', '-1', 'abc'])('should refuse a MAX_FILE_SIZE of %s', async (value) => {
      const run = await validateWith({ MAX_FILE_SIZE: value });
      expectRefusal(run, 'MAX_FILE_SIZE must be a positive number');
    });

    it('should accept a MAX_FILE_SIZE of 1', async () => {
      const run = await validateWith({
        MAX_FILE_SIZE: '1',
        CHUNK_SIZE: '1',
        CRYPTO_CHUNK_SIZE: '1',
      });
      expect(run).not.toThrow();
    });
  });

  describe('rate limits', () => {
    const names = [
      'RATE_LIMIT_WINDOW',
      'RATE_LIMIT_MAX',
      'RATE_LIMIT_API_MAX',
      'RATE_LIMIT_DOWNLOAD_MAX',
      'RATE_LIMIT_ADMIN_MAX',
    ];

    it.each(names)('should refuse %s when it is not a number', async (name) => {
      const run = await validateWith({ [name]: 'abc' });
      expectRefusal(run, 'Rate limit values must be valid numbers');
    });

    it.each(names)('should refuse %s of zero', async (name) => {
      const run = await validateWith({ [name]: '0' });
      expectRefusal(run, 'Rate limit values must be positive');
    });

    it.each(names)('should refuse %s below zero', async (name) => {
      const run = await validateWith({ [name]: '-1' });
      expectRefusal(run, 'Rate limit values must be positive');
    });

    it.each(names)('should accept %s of 1', async (name) => {
      const run = await validateWith({ [name]: '1' });
      expect(run).not.toThrow();
    });
  });

  describe('MAX_TTL', () => {
    it.each(['0', '-1', 'abc'])('should refuse a MAX_TTL of %s', async (value) => {
      const run = await validateWith({ MAX_TTL: value });
      expectRefusal(run, 'MAX_TTL must be a positive number');
    });

    it('should accept a MAX_TTL of 1', async () => {
      const run = await validateWith({ MAX_TTL: '1', DEFAULT_TTL: '1' });
      expect(run).not.toThrow();
    });
  });

  describe('DEFAULT_MAX_DOWNLOADS', () => {
    it.each(['0', '-1', 'abc'])('should refuse a DEFAULT_MAX_DOWNLOADS of %s', async (value) => {
      const run = await validateWith({ DEFAULT_MAX_DOWNLOADS: value });
      expectRefusal(run, 'DEFAULT_MAX_DOWNLOADS must be a positive number');
    });

    it('should accept a DEFAULT_MAX_DOWNLOADS of 1', async () => {
      const run = await validateWith({ DEFAULT_MAX_DOWNLOADS: '1' });
      expect(run).not.toThrow();
    });
  });

  describe('chunk sizes', () => {
    it.each(['0', '-5', 'abc'])('should refuse a CHUNK_SIZE of %s', async (value) => {
      const run = await validateWith({ CHUNK_SIZE: value });
      expectRefusal(run, 'CHUNK_SIZE must be a positive number');
    });

    it.each(['0', '-5', 'abc'])('should refuse a CRYPTO_CHUNK_SIZE of %s', async (value) => {
      const run = await validateWith({ CRYPTO_CHUNK_SIZE: value });
      expectRefusal(run, 'CRYPTO_CHUNK_SIZE must be a positive number');
    });

    it('should accept a CHUNK_SIZE and CRYPTO_CHUNK_SIZE of 1', async () => {
      const run = await validateWith({ CHUNK_SIZE: '1', CRYPTO_CHUNK_SIZE: '1' });
      expect(run).not.toThrow();
    });
  });

  describe('UPLOAD_SESSION_TTL', () => {
    it.each(['0', '-1', 'abc'])('should refuse an UPLOAD_SESSION_TTL of %s', async (value) => {
      const run = await validateWith({ UPLOAD_SESSION_TTL: value });
      expectRefusal(run, 'UPLOAD_SESSION_TTL must be a positive number');
    });

    it('should accept an UPLOAD_SESSION_TTL of 1', async () => {
      const run = await validateWith({ UPLOAD_SESSION_TTL: '1' });
      expect(run).not.toThrow();
    });
  });

  describe('MAX_UPLOAD_SESSIONS_PER_IP', () => {
    it.each(['-1', 'abc'])('should refuse a MAX_UPLOAD_SESSIONS_PER_IP of %s', async (value) => {
      const run = await validateWith({ MAX_UPLOAD_SESSIONS_PER_IP: value });
      expectRefusal(run, 'MAX_UPLOAD_SESSIONS_PER_IP must be a non-negative number');
    });

    it('should accept a MAX_UPLOAD_SESSIONS_PER_IP of zero', async () => {
      const run = await validateWith({ MAX_UPLOAD_SESSIONS_PER_IP: '0' });
      expect(run).not.toThrow();
    });
  });

  describe('MAX_TOTAL_STORAGE', () => {
    it.each(['-1', 'abc'])('should refuse a MAX_TOTAL_STORAGE of %s', async (value) => {
      const run = await validateWith({ MAX_TOTAL_STORAGE: value });
      expectRefusal(run, 'MAX_TOTAL_STORAGE must be a non-negative number');
    });

    it('should accept a MAX_TOTAL_STORAGE of zero and warn that it is unlimited', async () => {
      const run = await validateWith({ MAX_TOTAL_STORAGE: '0' });
      expect(run).not.toThrow();
      expect(warned('MAX_TOTAL_STORAGE is 0')).toBe(true);
    });

    it('should not warn about storage when MAX_TOTAL_STORAGE is set', async () => {
      const run = await validateWith({ MAX_TOTAL_STORAGE: '1' });
      expect(run).not.toThrow();
      expect(warned('MAX_TOTAL_STORAGE is 0')).toBe(false);
    });
  });
});
