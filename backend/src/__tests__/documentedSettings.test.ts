/**
 * The settings as docs/CONFIGURATION.md has them, which is all an operator has to go by: what
 * each is when nobody sets it, and the last values that are taken, or taken without a warning.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DOCUMENT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../docs/CONFIGURATION.md',
);

/** The first two columns of its tables: a setting, and its default where it has one. */
const DEFAULTS = Array.from(
  fs.readFileSync(DOCUMENT, 'utf-8').matchAll(/^\| `([A-Z][A-Z0-9_]*)` +\| `([^`]*)`/gm),
  ([, name, value]): [string, string] => [name, value],
);

/** Docker reads the first. The others are empty in the server, which stands for what is written there. */
const NOT_THE_SERVERS = ['HOST_BIND_ADDRESS', 'BRAND_ACCENT_COLOR', 'BRANDING_PATH'];

describe('a setting', () => {
  const load = async (env: Record<string, string> = {}) => {
    vi.resetModules();
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    return import('../config.js');
  };
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    for (const [name] of DEFAULTS) vi.stubEnv(name, undefined);
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is in the document, with the names this test does not look at', () => {
    // Guards the test itself: a table that is not read any more would pass anything.
    expect(DEFAULTS.length).toBeGreaterThan(24);
    expect(DEFAULTS.map(([name]) => name)).toEqual(expect.arrayContaining(NOT_THE_SERVERS));
  });

  it.each(DEFAULTS.filter(([name]) => !NOT_THE_SERVERS.includes(name)))(
    '%s is %s when nobody sets it',
    async (name, value) => {
      const { config } = await load();

      expect(String(config[name as keyof typeof config])).toBe(value);
    },
  );

  it.each([
    ['TRUST_PROXY', '10.8.0.1/32'],
    ['TRUST_PROXY', '128.0.0.0/1'],
    ['TRUST_PROXY', '2001:db8::1/128'],
    ['UPDATE_CHECK_INTERVAL', '300'],
  ])('%s can be %s', async (name, value) => {
    const { validateConfig } = await load({ UPDATE_CHECK_ENABLED: 'true', [name]: value });

    expect(() => validateConfig()).not.toThrow();
  });

  it.each([
    ['DEFAULT_TTL', '60', '59'],
    ['DEFAULT_MAX_DOWNLOADS', '1000', '1001'],
    // Every request counts for this one, so a limit above it is never reached.
    ['RATE_LIMIT_MAX', '120', '121'],
    ['RATE_LIMIT_DOWNLOAD_MAX', '120', '121'],
    ['RATE_LIMIT_ADMIN_MAX', '120', '121'],
  ])('%s is taken in silence at %s, and with a warning at %s', async (name, last, first) => {
    const warnings = () => warn.mock.calls.filter(([line]) => String(line).includes(name)).length;

    (await load({ [name]: last })).validateConfig();
    expect(warnings()).toBe(0);

    (await load({ [name]: first })).validateConfig();
    expect(warnings()).toBe(1);
  });
});
