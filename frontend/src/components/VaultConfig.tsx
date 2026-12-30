import { useId } from 'react';
import { useI18n } from '../i18n/i18n.ts';
import { ttlOptions } from '../ttl.ts';

interface VaultConfigProps {
  ttl: number;
  /** The longest time the server keeps a vault, in seconds. Without it all are offered. */
  maxTtl?: number;
  maxDownloads: number;
  onTtlChange: (ttl: number) => void;
  onMaxDownloadsChange: (max: number) => void;
  disabled?: boolean;
}

const DOWNLOAD_OPTIONS = [1, 3, 5, 10, 25, 50, 100];

export default function VaultConfig({
  ttl,
  maxTtl = Infinity,
  maxDownloads,
  onTtlChange,
  onMaxDownloadsChange,
  disabled,
}: VaultConfigProps) {
  const { t, plural } = useI18n();
  const id = useId();
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
      <div>
        <label
          htmlFor={`${id}-ttl`}
          className="block text-xs text-vault-muted mb-2 uppercase tracking-wider"
        >
          {t('vaultConfig.expiresAfter')}
        </label>
        <select
          id={`${id}-ttl`}
          value={ttl}
          onChange={(e) => onTtlChange(Number(e.target.value))}
          disabled={disabled}
          className="w-full bg-vault-secondary border border-vault-line rounded px-3 py-2 text-sm
                     text-vault-text focus:border-vault-accent-ink focus:outline-none
                     disabled:opacity-50"
        >
          {ttlOptions(maxTtl).map((opt) => (
            <option key={opt.value} value={opt.value}>
              {plural(opt.unit, opt.count)}
            </option>
          ))}
        </select>
      </div>

      <div>
        <label
          htmlFor={`${id}-downloads`}
          className="block text-xs text-vault-muted mb-2 uppercase tracking-wider"
        >
          {t('vaultConfig.maxDownloads')}
        </label>
        <select
          id={`${id}-downloads`}
          value={maxDownloads}
          onChange={(e) => onMaxDownloadsChange(Number(e.target.value))}
          disabled={disabled}
          className="w-full bg-vault-secondary border border-vault-line rounded px-3 py-2 text-sm
                     text-vault-text focus:border-vault-accent-ink focus:outline-none
                     disabled:opacity-50"
        >
          {DOWNLOAD_OPTIONS.map((n) => (
            <option key={n} value={n}>
              {plural('vaultConfig.downloads', n)}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}
