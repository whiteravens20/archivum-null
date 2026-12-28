import { describe, it, expect } from 'vitest';
import { ttlOptions } from '../ttl.js';

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The options as a list of times, in seconds. */
const times = (maxTtl: number) => ttlOptions(maxTtl).map((option) => option.value);

describe('ttlOptions', () => {
  const all = [5 * MINUTE, 30 * MINUTE, HOUR, 6 * HOUR, DAY, 3 * DAY, 7 * DAY];

  it('offers every time where the server keeps a vault that long, and no longer one', () => {
    expect(times(7 * DAY)).toEqual(all);
    expect(times(30 * DAY)).toEqual(all);
    expect(times(Infinity)).toEqual(all);
  });

  it('leaves out what the server would cut down', () => {
    expect(times(DAY)).toEqual(all.slice(0, 5));
    expect(times(7 * DAY - 1).at(-1)).toBeLessThan(7 * DAY);
  });

  it('ends with the longest time there is, in its largest whole unit', () => {
    expect(ttlOptions(2 * DAY).at(-1)).toEqual({
      value: 2 * DAY,
      count: 2,
      unit: 'vaultConfig.days',
    });
    expect(ttlOptions(12 * HOUR).at(-1)).toEqual({
      value: 12 * HOUR,
      count: 12,
      unit: 'vaultConfig.hours',
    });
    expect(ttlOptions(90 * MINUTE).at(-1)).toEqual({
      value: 90 * MINUTE,
      count: 90,
      unit: 'vaultConfig.minutes',
    });
  });

  it('never offers more than the server gives, nor nothing at all', () => {
    expect(times(2 * MINUTE + 59)).toEqual([2 * MINUTE]);
    expect(times(MINUTE)).toEqual([MINUTE]);
    expect(times(20)).toEqual([MINUTE]);
  });
});
