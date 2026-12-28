import type { PluralKey } from './i18n/i18n.ts';

/** A time a vault can be kept for: in seconds, and as it is shown. */
export interface TtlOption {
  value: number;
  count: number;
  unit: PluralKey;
}

const OPTIONS: readonly TtlOption[] = [
  { value: 300, count: 5, unit: 'vaultConfig.minutes' },
  { value: 1800, count: 30, unit: 'vaultConfig.minutes' },
  { value: 3600, count: 1, unit: 'vaultConfig.hours' },
  { value: 21600, count: 6, unit: 'vaultConfig.hours' },
  { value: 86400, count: 24, unit: 'vaultConfig.hours' },
  { value: 259200, count: 3, unit: 'vaultConfig.days' },
  { value: 604800, count: 7, unit: 'vaultConfig.days' },
];

const MINUTE = 60;
const UNITS: readonly { size: number; unit: PluralKey }[] = [
  { size: 86400, unit: 'vaultConfig.days' },
  { size: 3600, unit: 'vaultConfig.hours' },
  { size: MINUTE, unit: 'vaultConfig.minutes' },
];

/** The time in whole minutes, shown in the largest unit that gives a whole number. */
function toOption(seconds: number): TtlOption {
  const value = Math.max(Math.floor(seconds / MINUTE), 1) * MINUTE;
  const { size, unit } =
    UNITS.find((candidate) => value % candidate.size === 0) ?? UNITS[UNITS.length - 1];
  return { value, count: value / size, unit };
}

/**
 * The times to choose from on a server that keeps no vault longer than `maxTtl` seconds.
 * It cuts a longer one down without a word, so none is offered, and the list ends with
 * the longest time there is.
 */
export function ttlOptions(maxTtl: number): readonly TtlOption[] {
  const within = OPTIONS.filter((option) => option.value <= maxTtl);
  if (within.length === OPTIONS.length) return within;
  const longest = toOption(maxTtl);
  return within.at(-1)?.value === longest.value ? within : [...within, longest];
}
