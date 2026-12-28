# Security — Archivum Null

## Reporting a vulnerability

Report vulnerabilities privately through GitHub's [private vulnerability reporting](https://github.com/whiteravens20/archivum-null/security/advisories/new). Please do not open a public issue, discussion or pull request for a security bug.

Include the version or commit you tested, the steps that reproduce the problem and the impact you expect. You will get a first reply within a week. A confirmed issue is fixed in a new release, and the advisory credits you unless you ask otherwise.

## Supported versions

Only the latest release receives security fixes.

## Security checklist

What the code guarantees today, and what it deliberately does not protect against.

### Cryptography

- [x] AES-256-GCM (authenticated encryption)
- [x] 256-bit key from `crypto.getRandomValues()`
- [x] Unique IV (96-bit) per **chunk** (not per file)
- [x] Additional Authenticated Data (AAD) = chunk index (uint32 BE) followed by a last-chunk marker (uint8) — reordering, dropping or appending chunks makes decryption fail
- [x] WebCrypto API (hardware-accelerated, constant-time)
- [x] Key stored exclusively in URL fragment (`#`) — never sent to server
- [x] Server receives only ciphertext — zero-knowledge

### Server-Side Security

- [x] No plaintext storage
- [x] No encryption key storage
- [x] No user identity storage
- [x] No cookies
- [x] No analytics / tracking
- [x] No persistent IP logging (in-memory rate limit only) — request logs omit the client address and port
- [x] No vault or upload IDs in logs — request logs record the matched route pattern, never the raw URL, and an error from the disk is logged without the ID in its path
- [x] Streaming file upload — no full-file memory buffering
- [x] Path traversal protection on vault IDs
- [x] A download is taken by `GET` only — the download route registers no `HEAD` handler, so a request for headers cannot use up a download
- [x] Ciphertext shorter than one encrypted chunk is refused on upload, single-request and chunked alike
- [x] Admin force-delete acts on known vaults only — an id that is not a vault, the upload staging directory included, gets a 404
- [x] Startup cleanup removes only what the app itself created — any other directory under `STORAGE_PATH` is left alone and named in a warning
- [x] File size enforced at frontend, backend, and proxy levels:
  - Frontend: `file.size > MAX_FILE_SIZE` check before encryption
  - Backend multipart: `@fastify/multipart` limit set to `CHUNK_SIZE + 64KB` — with streaming per-chunk encryption, no single HTTP request exceeds one chunk. The parser cuts a larger file part off at the limit without an error of its own; both upload routes turn that into a 413 and keep nothing of the part
  - Backend streaming: transform stream aborts at `MAX_FILE_SIZE + MAX_METADATA_HEADER(768) + calcEncryptionOverhead(…)` in `writeFile` — `MAX_FILE_SIZE` refers to the user's raw file; the 768-byte metadata-header allowance accounts for the encrypted filename + MIME header the frontend prepends; encryption overhead is `ceil(plaintextMax / CRYPTO_CHUNK_SIZE) * 28` (28 bytes per chunk: 12-byte IV + 16-byte GCM tag)
  - Reverse proxy: `client_max_body_size` (documented in README)
- [x] Timing-safe comparison for admin credentials
- [x] Security headers: HSTS, CSP, X-Content-Type-Options, X-Frame-Options, Referrer-Policy
- [x] No outbound connections by default — the only two are opt-in (Turnstile verification, and the admin update check)

### Version Disclosure

Knowing which release a host runs turns a published advisory into a target list, so
the version is treated as something to withhold from unauthenticated callers.

- [x] Asset filenames randomised per boot — Vite's content hashes (`/assets/index-Qld3srqp.js`) are reproducible from any published tag, so they identified the exact release to anyone who fetched `/`. The real names now 404
- [x] Randomised **at container start, not at build time** — release images are public on ghcr.io, so a build-time salt would be knowable to anyone who pulled the image. Names are rewritten in memory only, so `read_only: true` still holds
- [x] `Last-Modified` suppressed on static files — dated the build to the second
- [x] `ETag` suppressed on static files — `"<size>-<mtime as hex>"` carried the same timestamp
- [x] `uptime` removed from the public `GET /api/health` — it dated the deploy, which pins the release; it is now behind Basic Auth on `GET /api/admin/version`
- [x] Version served only from the authenticated admin API, never bundled into the frontend
- [x] Enforced in the Node process, so Docker and bare-metal behave identically

**Limit, stated plainly:** the bundle's _contents_ are the version. Client-side code
is delivered to the browser by definition, so downloading the JavaScript and diffing
it against a rebuilt tag still identifies the release, and the bundle names its
dependency versions in cleartext regardless. The measures above remove the cheap,
passive signal that mass scanners use; they do not stop a targeted analyst, and
nothing short of not shipping JavaScript would. Obscurity is not the control here —
running a current version is. See
[HARDENING.md → Version Disclosure](docs/HARDENING.md#version-disclosure).

### Branding

Operators can change the name, tagline, accent colour, theme, logo and icons
([docs/BRANDING.md](docs/BRANDING.md)). None of it is security logic, and it is kept
from becoming an attack surface:

- [x] `BRAND_*` values are validated at startup and the server refuses to start on a bad one; the name and tagline are HTML-escaped where they are written into the page and rendered as text by the frontend
- [x] The accent colour is accepted as six hex digits and nothing else, because it is written into a `<style>` element
- [x] No branding setting takes a URL — logo and icons come from a local directory, by a fixed list of file names, with a size limit, read once at startup; no request path reaches that directory
- [x] Branding changes no security header: the Content-Security-Policy is the same with and without it, and still refuses images and fonts from other origins
- [x] The web app manifest is metadata only. There is no service worker, so the client-side code is fetched from the server on every visit and never served from a copy held by the browser

### Anti-Abuse

- [x] Cloudflare Turnstile integration (optional)
- [x] The Turnstile script is requested by the upload form at the moment a challenge is shown, and only when Turnstile is enabled — the page itself references no other origin, so an instance without Turnstile never makes a visitor's browser contact a third party, and one with it does not do so for visitors who only download
- [x] Turnstile hostname validation — token reuse from a different site rejected (`TURNSTILE_HOSTNAME`)
- [x] Turnstile API call has a 10-second timeout (`AbortSignal.timeout`) — prevents hung workers on Cloudflare degradation; returns HTTP 504 on timeout
- [x] Four-tier in-memory per-IP rate limiting:
  - General API tier: all `/api/` routes (default 120 req/window) — guards file I/O endpoints like `/api/tos`
  - Admin tier: failed logins on `/api/admin` (default 10 per window) — once reached, every admin request from that client is refused until the window ends, a correct password included; requests with valid credentials are not counted. Ten times as many failures from all clients together refuse everyone until the window ends, and are logged
  - Upload tier: `POST /api/vault` and `POST /api/vault/upload/init` (default 10 req/window) — stricter
  - Download tier: `/api/vault/:id/download`, whatever the method (default 30 req/window) — prevents bulk download exhaustion
- [x] Limits follow the route the router matched, not the text of the URL — a path written another way, percent-encoded or as an absolute URL, counts where the plain path does
- [x] `request.ip` used for rate limiting — resolved by Fastify via `trustProxy` chain, not raw `X-Forwarded-For` (prevents IP spoofing); a forwarded value that is no address gets no bucket of its own
- [x] IPv6 clients rate-limited and capped on uploads in progress per /64, not per address — rotating addresses inside one allocation gains no extra quota; a whole /48 shares ten times each limit
- [x] The memory rate limiting uses is bounded — at most 100,000 clients per tier, the oldest going first, and an address is forgotten within a minute of the end of its window
- [x] `TRUST_PROXY` validated at startup: IPs, CIDR ranges with a non-zero prefix, or named private ranges only — hop counts are rejected, because a hop count cannot check who is connecting and lets a client that reaches the port directly spoof its IP (GHSA-3m5p-2c4r-xxw2)
- [x] Max file size enforcement (413 response)
- [x] CAPTCHA gate — with Turnstile on, the upload is blocked until the widget verifies; after 10 seconds without a result the page says so and keeps waiting, and it shows an error only when the widget reports a failure or the challenge expires
- [x] TTL clamping (min 60s, max configurable)
- [x] Download count clamping (min 1, max 1000)
- [x] Chunked upload sessions protected by HMAC-SHA256 session token — returned at `POST /api/vault/upload/init`, required on all subsequent `/chunk`, `/complete`, and abort requests (`x-session-token` header); token is signed server-side with a per-process random key and verified in constant time
- [x] Storage quota enforced with reservations — a chunked upload holds its declared size for as long as its session is open and writes one chunk at a time, and a session with no new chunk for 15 minutes is dropped; a single-request upload holds the length its request declares while it is written, and is then counted by what it stored. Uploads that overlap cannot together exceed `MAX_TOTAL_STORAGE`, and one client can have only `MAX_UPLOAD_SESSIONS_PER_IP` of either kind in progress

### Client-Side Defenses

- [x] Filename sanitization — `sanitizeFilename()` replaces path separators (`/`, `\`); strips control characters, line and paragraph separators, every Unicode format character and everything Unicode marks as ignorable by default (bidirectional overrides and isolates, zero-width characters and joiners, fillers, variation selectors, tags), matched by property rather than from a list; strips leading dots together with the whitespace around them, and trailing whitespace; truncates to 255 characters without cutting one in half; falls back to `"file"` when the result is empty
- [x] No Markdown parser in the browser — the terms of service and their translations are converted to HTML on the server, once at startup; raw HTML in them is shown as text, and a link keeps its address only when that plainly is a web or mail address or a path on the site. The page that handles the key carries no parser and none of its dependencies
- [x] A download with no chunks is reported as corrupted — nothing is saved, where an empty file used to pass for a successful download
- [x] Filename mismatch detection — on download, the decrypted filename from the encrypted payload is compared to the one encoded in the URL fragment; a visible warning is shown if they differ, indicating possible link tampering
- [x] Interface language from the browser's language list and the switch in the page only — never read from or written to the address, a cookie or browser storage; a choice made in the page lasts until it is reloaded and is sent to no one. The terms of service come with every translation in one response, so showing them in the chosen language asks the server for nothing
- [x] The translations of the languages offered are part of the single frontend script — a file of a language not offered is not built in, none is fetched at runtime, and no message comes from the server or from a link
- [x] Values put into a message (the file names from the link and from the decrypted payload, the version strings from the server) are inserted in one pass as text, so a name such as `{actual}` or `$&` shows as itself; markup inside a sentence is built in the code, and no message is parsed as HTML
- [x] Errors are shown in the page's own words, chosen by the HTTP status — the text of a server's error response is not displayed. The one server text the interface shows is the admin panel's note on a failed update check

### Container Security

- [x] Non-root container user (UID 1001)
- [x] Read-only root filesystem
- [x] `cap_drop: ALL`
- [x] `no-new-privileges: true`
- [x] No docker.sock mount
- [x] tmpfs for /tmp (noexec, nosuid)
- [x] Resource limits (memory, CPU, number of processes)
- [x] Health checks
- [x] No package manager in the runtime image — npm, corepack, yarn and apk are removed, together with the libraries only apk needed (OpenSSL, zlib); the package database stays for image scanners
- [x] Node's permission model — the server is started with `--permission`, so the process cannot run a child process or a worker thread, load a native addon, use WASI or open the inspector
- [x] The quick-start Compose file carries the same hardening and limits as the production one
- [x] Proxmox LXC installs run the app as its own user under a sandboxed systemd unit: no capabilities, a read-only filesystem except the vault directory, a system-call filter, the same permission model. The build runs as a throwaway unprivileged user

### Network Security

- [x] Docker port published only on tunnel/private interface (`HOST_BIND_ADDRESS` in `.env`, default `127.0.0.1`)
- [x] App inside container binds to `0.0.0.0` of its own network namespace — Docker port mapping is the enforcement boundary
- [x] Dedicated Docker bridge network (container isolated from default `docker0` and unrelated containers)
- [x] Tunnel/private-interface-only access in production
- [x] Firewall rules that contain the app, applied and removed by `scripts/setup-firewall.sh` (iptables or nftables, IPv4 and IPv6): connections the app opens are dropped, the Docker host is out of the container's reach, and only the tunnel interface reaches the app port
- [x] VPS hardening documented (UFW + nftables — port 3000 never public, only 80/443)
- [x] WireGuard `AllowedIPs = <tunnel-ip>/32` documented to prevent lateral LAN movement
- [x] Deployment validation script (`scripts/check-deployment.sh`) to verify posture on the running host: it reads the container's confinement and has the container try to connect out
- [x] No LAN exposure in production mode, by different means on each path. Docker: the port is published on the tunnel address and the inbound guard drops what does not arrive on the tunnel interface. Proxmox LXC: the container's firewall lets the reverse proxy in and nothing else, for as long as the datacenter firewall is enabled
- [x] CORS restricted in production
- [x] Reverse-proxy trust by address (`TRUST_PROXY`, default `loopback`) — `X-Forwarded-For` is honoured only when the connection comes from a listed proxy, so a direct client cannot spoof its IP

### Admin Panel

- [x] HTTP Basic Auth (env-based, no DB)
- [x] Timing-safe credential comparison — both username and password comparisons are always executed unconditionally before the result is checked, preventing timing side-channels that could reveal whether the username alone was correct; each comparison runs over the whole length of the configured value with no early exit, a difference in length included
- [x] No encryption key exposure
- [x] No plaintext exposure
- [x] No uploader identity exposure
- [x] Intended for reverse proxy / tunnel protection
- [x] Reports the running version and, when the operator opts in, whether a newer release exists — `GET /api/admin/version`, Basic Auth like every other admin route
- [x] Update check is **off by default** (`UPDATE_CHECK_ENABLED`) — it is the app's only self-initiated outbound connection, and `docs/HARDENING.md` instructs operators to block exactly that
- [x] When enabled it sends no token, no cookies, and no version in the `User-Agent`; the response is cached and never reaches end users
- [x] `UPDATE_CHECK_REPO` validated as `owner/repo` at startup — the value is interpolated into the api.github.com URL and must not be able to steer the request elsewhere

### Supply Chain

- [x] Minimal dependencies
- [x] 7-day dependency quarantine — Dependabot `cooldown: default-days: 7` on every ecosystem, so a freshly published version is never proposed, never auto-merged. Security advisories are exempt and land immediately.
- [x] `min-release-age=7` in every `.npmrc` as the client-side backstop for manual installs
- [x] Registry signatures verified in CI (`npm audit signatures`, both workspaces and the formatter at the root)
- [x] `npm ci --ignore-scripts` in Docker build
- [x] Multi-stage Docker build (no build tools in prod image)
- [x] Alpine-based images
- [x] Base image pinned by version and digest in both Dockerfiles; Dependabot updates it under the same 7-day quarantine
- [x] The workflows audited by zizmor on every push, pull request and week, findings in the Security tab: no checkout leaves its token for later steps, no expression is pasted into a script, a pull request merges by itself only when Dependabot opened it

### What This Does NOT Protect Against

| Threat vector                                     | Why it is out of scope                                                                           |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Compromised client device                         | Encryption key resides in browser memory and the URL bar; malware/physical access exposes it     |
| Malicious browser extension                       | Extensions can read page content, URL fragments, and intercept WebCrypto calls                   |
| Link sharing over insecure channel                | Anyone holding the vault URL `#KEY` fragment can decrypt the file                                |
| Server-side JS tampering                          | A compromised server could serve a modified frontend that exfiltrates the key before encryption  |
| Targeted state-level adversary with client access | Outside scope — use offline, air-gapped tools for this threat model                              |
| Sustained DDoS                                    | Rate limiting covers casual abuse; deploy behind Cloudflare or another CDN for sustained attacks |
| Long-term storage security                        | Vaults are designed to be ephemeral; do not use for archival of sensitive material               |
