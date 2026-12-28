import { isIP } from 'node:net';
import { isIpv4InIpv6Form } from './middleware/clientKey.js';
import { DEFAULT_TAGLINE } from './static/branding.js';

/** What the Turnstile keys hold when Turnstile is not configured. */
const TURNSTILE_PLACEHOLDER = '0x0000000000000000000000';

/** The bounds every vault is held to, whatever a request or a default asks for. */
export const MIN_TTL_SECONDS = 60;
export const MAX_DOWNLOADS_PER_VAULT = 1000;

/**
 * How many times a client's own limit a group of clients may use together: an IPv6 /48
 * in every limit, and all clients together in failed admin logins. A limit per client
 * says nothing about someone who can be many clients.
 */
export const SHARED_LIMIT_FACTOR = 10;

// Per-chunk AES-GCM overhead: 12-byte IV + 16-byte GCM authentication tag = 28 bytes per chunk.
const PER_CHUNK_OVERHEAD = 28;

// Pre-compute CHUNK_SIZE so CRYPTO_CHUNK_SIZE can reference it in the same schema.
const _CHUNK_SIZE = Number(process.env.CHUNK_SIZE || 10485760);

const envSchema = {
  MAX_FILE_SIZE: Number(process.env.MAX_FILE_SIZE || 104857600),
  TURNSTILE_SECRET: process.env.TURNSTILE_SECRET || '',
  // Public site key — safe to expose to the browser via /api/config
  TURNSTILE_SITE_KEY: process.env.TURNSTILE_SITE_KEY || TURNSTILE_PLACEHOLDER,
  TURNSTILE_ENABLED:
    !!process.env.TURNSTILE_SECRET && process.env.TURNSTILE_SECRET !== TURNSTILE_PLACEHOLDER,
  // Expected hostname in Turnstile response (e.g. 'example.com'). Leave empty to skip hostname check.
  TURNSTILE_HOSTNAME: process.env.TURNSTILE_HOSTNAME || '',
  // Upload-specific rate limit
  RATE_LIMIT_WINDOW: Number(process.env.RATE_LIMIT_WINDOW || 60),
  RATE_LIMIT_MAX: Number(process.env.RATE_LIMIT_MAX || 10),
  // General API rate limit (covers all /api/ routes incl. tos, health, vault GET)
  RATE_LIMIT_API_MAX: Number(process.env.RATE_LIMIT_API_MAX || 120),
  // Download-specific rate limit (GET /api/vault/:id/download)
  RATE_LIMIT_DOWNLOAD_MAX: Number(process.env.RATE_LIMIT_DOWNLOAD_MAX || 30),
  // Admin-specific rate limit (all /api/admin/ routes — brute-force protection)
  RATE_LIMIT_ADMIN_MAX: Number(process.env.RATE_LIMIT_ADMIN_MAX || 10),
  DEFAULT_TTL: Number(process.env.DEFAULT_TTL || 86400),
  MAX_TTL: Number(process.env.MAX_TTL || 604800),
  DEFAULT_MAX_DOWNLOADS: Number(process.env.DEFAULT_MAX_DOWNLOADS || 10),
  // Global storage quota — 0 means unlimited
  MAX_TOTAL_STORAGE: Number(process.env.MAX_TOTAL_STORAGE || 0),
  // Chunked upload — chunk size per HTTP request in bytes (default 10 MB, works well with homelab/tailscale/VPS setups).
  // Keep below 100 MB when using Cloudflare Tunnel (Cloudflare Free/Pro per-request limit).
  CHUNK_SIZE: _CHUNK_SIZE,
  // How long an incomplete chunked upload session stays alive (seconds, default 60 min).
  // Must be long enough for the largest allowed file on the slowest expected link.
  UPLOAD_SESSION_TTL: Number(process.env.UPLOAD_SESSION_TTL || 3600),
  // Max concurrent open chunked-upload sessions a single client IP may hold.
  // Bounds the storage-quota reservation an attacker can tie up by opening
  // sessions and never completing them. 0 = unlimited (not recommended).
  MAX_UPLOAD_SESSIONS_PER_IP: Number(process.env.MAX_UPLOAD_SESSIONS_PER_IP || 10),
  // Per-chunk plaintext size for client-side AES-GCM streaming encryption.
  // Each chunk is encrypted independently with a unique IV and chunkIndex in AAD.
  // Default: min(5 MB, CHUNK_SIZE) less the 28 bytes each chunk gains when encrypted,
  // so that whole encrypted chunks fill an upload request of CHUNK_SIZE exactly: two
  // of them with the default 10 MB. At a round 5 MB a second one would be 56 bytes
  // too many, and every request would carry a single chunk.
  CRYPTO_CHUNK_SIZE: Number(
    process.env.CRYPTO_CHUNK_SIZE || Math.min(5242880, _CHUNK_SIZE) - PER_CHUNK_OVERHEAD,
  ),
  ADMIN_USER: process.env.ADMIN_USER || 'admin',
  ADMIN_PASSWORD: process.env.ADMIN_PASSWORD || '',
  // Update check — compares the running version against the latest GitHub release.
  // OFF by default and opt-in only: docs/HARDENING.md instructs operators to cut all
  // container egress, and the TOS states the service does not phone home. Enabling
  // it is the operator's call. Admin-authenticated, cached, and never user-facing.
  UPDATE_CHECK_ENABLED: process.env.UPDATE_CHECK_ENABLED === 'true',
  // Source repository for the release comparison — change it on a fork.
  UPDATE_CHECK_REPO: process.env.UPDATE_CHECK_REPO || 'whiteravens20/archivum-null',
  // Seconds between checks (default 6 h). Failures are retried sooner.
  UPDATE_CHECK_INTERVAL: Number(process.env.UPDATE_CHECK_INTERVAL || 21600),
  // Branding — cosmetic. Checked and written into index.html at startup by
  // static/branding.ts; see docs/BRANDING.md.
  BRAND_NAME: process.env.BRAND_NAME?.trim() || 'Archivum Null',
  BRAND_TAGLINE: process.env.BRAND_TAGLINE?.trim() || DEFAULT_TAGLINE,
  // #RRGGBB. Empty keeps the accent built into the stylesheet.
  BRAND_ACCENT_COLOR: process.env.BRAND_ACCENT_COLOR?.trim() || '',
  // dark | light | auto. `auto` follows the visitor's system setting.
  BRAND_THEME: process.env.BRAND_THEME?.trim() || 'dark',
  // Directory with the operator's own logo and icons. Empty means `branding` in the
  // install directory (/app/branding in the image). Only known file names are read.
  BRANDING_PATH: process.env.BRANDING_PATH || '',
  STORAGE_PATH: process.env.STORAGE_PATH || '/data/vaults',
  BIND_ADDRESS: process.env.BIND_ADDRESS || '0.0.0.0',
  PORT: Number(process.env.PORT || 3000),
  NODE_ENV: process.env.NODE_ENV || 'development',
  // Reverse proxies allowed to set X-Forwarded-For: comma-separated IPs, CIDR ranges,
  // or the named ranges loopback / linklocal / uniquelocal. Empty = trust no proxy.
  TRUST_PROXY: Object.freeze(
    (process.env.TRUST_PROXY ?? 'loopback')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
  ),
};

export const config = Object.freeze(envSchema);

/**
 * Calculate total encryption overhead for a given plaintext size.
 * Each crypto chunk adds 28 bytes (12-byte IV + 16-byte GCM tag).
 */
export function calcEncryptionOverhead(plaintextSize: number): number {
  const chunkSize = config.CRYPTO_CHUNK_SIZE;
  const numChunks = Math.max(1, Math.ceil(plaintextSize / chunkSize));
  return numChunks * PER_CHUNK_OVERHEAD;
}

const TRUST_PROXY_NAMED_RANGES = new Set(['loopback', 'linklocal', 'uniquelocal']);

/** An IP, an IP/prefix CIDR, or a named range that Fastify's proxy-addr understands. */
function isValidTrustProxyEntry(entry: string): boolean {
  if (TRUST_PROXY_NAMED_RANGES.has(entry)) return true;
  const [address, prefix, ...rest] = entry.split('/');
  const family = isIP(address);
  if (family === 0 || rest.length > 0) return false;
  if (prefix === undefined) return true;
  if (!/^\d+$/.test(prefix)) return false;
  const bits = Number(prefix);
  // In IPv6 form an IPv4 range takes the prefix of the whole address: 10.0.0.0/8 is
  // `::ffff:10.0.0.0/104`. A shorter one matches no proxy, and /96 is every IPv4 address.
  if (family === 6 && bits <= 96 && isIpv4InIpv6Form(address)) return false;
  // A /0 trusts every address on the internet — the spoofing hole this setting closes.
  return bits > 0 && bits <= (family === 4 ? 32 : 128);
}

export function validateConfig(): void {
  if (!config.ADMIN_PASSWORD || config.ADMIN_PASSWORD === 'CHANGE_ME_IMMEDIATELY') {
    console.warn(
      '[WARN] ADMIN_PASSWORD is not set or uses default. Admin panel will be inaccessible.',
    );
  }
  // Turnstile needs both keys. With one of them the result is never what was meant.
  const siteKeySet = config.TURNSTILE_SITE_KEY !== TURNSTILE_PLACEHOLDER;
  if (config.TURNSTILE_ENABLED && !siteKeySet) {
    console.warn(
      '[WARN] TURNSTILE_SECRET is set but TURNSTILE_SITE_KEY is not — every upload will be refused, because the page has no challenge to show.',
    );
  }
  if (!config.TURNSTILE_ENABLED && siteKeySet) {
    console.warn(
      '[WARN] TURNSTILE_SITE_KEY is set but TURNSTILE_SECRET is not — Turnstile is off and uploads are not challenged.',
    );
  }
  if (!Number.isInteger(config.PORT) || config.PORT < 0 || config.PORT > 65535) {
    throw new Error('PORT must be an integer between 0 and 65535');
  }
  if (!isFinite(config.MAX_FILE_SIZE) || config.MAX_FILE_SIZE <= 0) {
    throw new Error('MAX_FILE_SIZE must be a positive number');
  }
  if (
    !isFinite(config.RATE_LIMIT_WINDOW) ||
    !isFinite(config.RATE_LIMIT_MAX) ||
    !isFinite(config.RATE_LIMIT_API_MAX) ||
    !isFinite(config.RATE_LIMIT_DOWNLOAD_MAX) ||
    !isFinite(config.RATE_LIMIT_ADMIN_MAX)
  ) {
    throw new Error('Rate limit values must be valid numbers');
  }
  if (
    config.RATE_LIMIT_WINDOW <= 0 ||
    config.RATE_LIMIT_MAX <= 0 ||
    config.RATE_LIMIT_API_MAX <= 0 ||
    config.RATE_LIMIT_DOWNLOAD_MAX <= 0 ||
    config.RATE_LIMIT_ADMIN_MAX <= 0
  ) {
    throw new Error('Rate limit values must be positive');
  }
  if (!isFinite(config.MAX_TTL) || config.MAX_TTL <= 0) {
    throw new Error('MAX_TTL must be a positive number');
  }
  if (!isFinite(config.DEFAULT_TTL) || config.DEFAULT_TTL <= 0) {
    throw new Error('DEFAULT_TTL must be a positive number');
  }
  if (config.DEFAULT_TTL > config.MAX_TTL) {
    throw new Error('DEFAULT_TTL must not exceed MAX_TTL');
  }
  if (!isFinite(config.DEFAULT_MAX_DOWNLOADS) || config.DEFAULT_MAX_DOWNLOADS <= 0) {
    throw new Error('DEFAULT_MAX_DOWNLOADS must be a positive number');
  }
  // Every vault is held to these bounds, so a default outside them is not the default
  // that applies. Said, not refused: the instance works, just not as configured.
  if (config.DEFAULT_TTL < MIN_TTL_SECONDS) {
    console.warn(
      `[WARN] DEFAULT_TTL is below ${MIN_TTL_SECONDS} seconds — vaults get the ${MIN_TTL_SECONDS}-second minimum instead.`,
    );
  }
  if (config.DEFAULT_MAX_DOWNLOADS > MAX_DOWNLOADS_PER_VAULT) {
    console.warn(
      `[WARN] DEFAULT_MAX_DOWNLOADS is above ${MAX_DOWNLOADS_PER_VAULT} — vaults get the ${MAX_DOWNLOADS_PER_VAULT}-download maximum instead.`,
    );
  }
  if (!isFinite(config.CHUNK_SIZE) || config.CHUNK_SIZE <= 0) {
    throw new Error('CHUNK_SIZE must be a positive number');
  }
  if (!isFinite(config.CRYPTO_CHUNK_SIZE) || config.CRYPTO_CHUNK_SIZE <= 0) {
    throw new Error('CRYPTO_CHUNK_SIZE must be a positive number');
  }
  if (!isFinite(config.UPLOAD_SESSION_TTL) || config.UPLOAD_SESSION_TTL <= 0) {
    throw new Error('UPLOAD_SESSION_TTL must be a positive number');
  }
  if (!isFinite(config.MAX_UPLOAD_SESSIONS_PER_IP) || config.MAX_UPLOAD_SESSIONS_PER_IP < 0) {
    throw new Error('MAX_UPLOAD_SESSIONS_PER_IP must be a non-negative number');
  }
  if (!isFinite(config.MAX_TOTAL_STORAGE) || config.MAX_TOTAL_STORAGE < 0) {
    throw new Error('MAX_TOTAL_STORAGE must be a non-negative number');
  }
  if (config.MAX_TOTAL_STORAGE === 0) {
    console.warn(
      '[WARN] MAX_TOTAL_STORAGE is 0 — uploads are limited only by the free space of the disk the vaults are on. Set a quota in bytes.',
    );
  }
  if (config.CRYPTO_CHUNK_SIZE > config.CHUNK_SIZE) {
    throw new Error('CRYPTO_CHUNK_SIZE must not exceed CHUNK_SIZE');
  }
  if (config.CHUNK_SIZE > config.MAX_FILE_SIZE) {
    throw new Error('CHUNK_SIZE must not exceed MAX_FILE_SIZE');
  }
  // fastify 5.12.1 dropped hop counts (GHSA-3m5p-2c4r-xxw2): a count cannot check who is
  // actually connecting, so a client reaching the port directly could spoof its IP.
  // Fastify now treats a number as "trust nothing", which would silently put every
  // client behind the proxy into one rate-limit bucket — refuse to start instead.
  if (config.TRUST_PROXY.some((entry) => /^\d+$/.test(entry))) {
    throw new Error(
      'TRUST_PROXY is no longer a hop count — set it to the IP or CIDR your reverse proxy connects from (see docs/CONFIGURATION.md)',
    );
  }
  const invalidProxy = config.TRUST_PROXY.find((entry) => !isValidTrustProxyEntry(entry));
  if (invalidProxy !== undefined) {
    throw new Error(
      `TRUST_PROXY entry "${invalidProxy}" must be an IP address, a CIDR range with a non-zero prefix (an IPv4 one as 10.0.0.0/8), or one of: loopback, linklocal, uniquelocal`,
    );
  }
  if (config.UPDATE_CHECK_ENABLED) {
    // UPDATE_CHECK_REPO is interpolated into the api.github.com URL. Constrain it to
    // the characters GitHub actually allows in owner/repo so a stray value cannot
    // steer the request at another host or path.
    // A segment made of dots alone is refused too: `..` would not leave the host, but
    // it would turn the request into one for a different path of the API.
    if (!/^(?!\.+\/)[A-Za-z0-9._-]+\/(?!\.+$)[A-Za-z0-9._-]+$/.test(config.UPDATE_CHECK_REPO)) {
      throw new Error('UPDATE_CHECK_REPO must be in "owner/repo" form');
    }
    // Below 5 minutes the check stops being a check and starts being a poll that
    // burns the unauthenticated GitHub rate limit for no added freshness.
    if (!isFinite(config.UPDATE_CHECK_INTERVAL) || config.UPDATE_CHECK_INTERVAL < 300) {
      throw new Error('UPDATE_CHECK_INTERVAL must be at least 300 seconds');
    }
  }
  // Soft warnings for rate limit tiers that will never trigger independently
  // because the general API limit (applied to ALL /api/ routes) is lower.
  if (config.RATE_LIMIT_MAX > config.RATE_LIMIT_API_MAX) {
    console.warn(
      '[WARN] RATE_LIMIT_MAX > RATE_LIMIT_API_MAX — upload limit will never trigger (API limit fires first).',
    );
  }
  if (config.RATE_LIMIT_DOWNLOAD_MAX > config.RATE_LIMIT_API_MAX) {
    console.warn(
      '[WARN] RATE_LIMIT_DOWNLOAD_MAX > RATE_LIMIT_API_MAX — download limit will never trigger (API limit fires first).',
    );
  }
  if (config.RATE_LIMIT_ADMIN_MAX > config.RATE_LIMIT_API_MAX) {
    console.warn(
      '[WARN] RATE_LIMIT_ADMIN_MAX > RATE_LIMIT_API_MAX — admin limit will never trigger (API limit fires first).',
    );
  }
}
