/**
 * What an operator gives for the branding and the server does not take, or not in silence: a
 * file that is listed and cannot be opened, a link to nothing as a mounted directory can hold
 * one, a colour that brings more than a colour into the <style> element it is written into,
 * and one that is hard to read. A name of one letter is taken.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { brandingWarnings, contrastRatio, parseBranding } from '../static/branding.js';
import { loadBrandingAssets } from '../static/brandingAssets.js';

describe('a branding file that cannot be read', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archivum-branding-refused-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('should be skipped with a warning, and the next format of the logo taken', () => {
    fs.symlinkSync(path.join(dir, 'gone'), path.join(dir, 'favicon.svg'));
    fs.symlinkSync(path.join(dir, 'gone'), path.join(dir, 'logo.svg'));
    fs.writeFileSync(path.join(dir, 'logo.png'), 'a picture');
    const warnings: string[] = [];

    const assets = loadBrandingAssets(dir, (message) => warnings.push(message));

    expect([...assets.files.keys()]).toEqual(['/brand/logo.png']);
    expect(assets.logo).toBe('/brand/logo.png');
    expect(warnings).toEqual([
      'Branding: favicon.svg could not be read and was skipped',
      'Branding: logo.svg could not be read and was skipped',
    ]);
  });
});

describe('an accent colour', () => {
  const branding = { name: 'N', tagline: 'T', theme: 'dark' };

  it.each([
    ['before it', 'red}body{display:none}a{color:#60a5fa'],
    ['after it', '#60a5fa}body{display:none}'],
    ['on a line of its own', 'red}body{display:none}\n#60a5fa'],
  ])('should be refused with anything %s', (_what, accentColor) => {
    expect(() => parseBranding({ ...branding, accentColor })).toThrow('BRAND_ACCENT_COLOR');
  });

  it.each([
    ['#5e5e5e', 1],
    ['#606060', 0],
  ])(
    '%s should be warned of below a contrast of 3 with the dark page, and only then',
    (accentColor, warnings) => {
      expect(brandingWarnings(parseBranding({ ...branding, accentColor }))).toHaveLength(warnings);
    },
  );

  it('should be as dark as WCAG has it down to the last shades above black', () => {
    // 10 of 255 is on the straight piece of the curve: 10 / 255 / 12.92 is the luminance.
    expect(contrastRatio('#0a0a0a', '#000000')).toBeCloseTo(1.0607, 4);
  });
});
