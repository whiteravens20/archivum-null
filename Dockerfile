# ── Archivum Null Backend Dockerfile ──
# Multi-stage build for minimal production image
#
# Every stage starts from the same base image, pinned by version and digest: the
# digest is what gets pulled, the version says what it is. Dependabot moves both
# (.github/dependabot.yml).
#
# The image is published for amd64 and arm64. The stages that run npm run on the
# platform that builds ($BUILDPLATFORM): what they make is JavaScript, the same for
# both, so npm never runs under emulation.

# Stage 1: Build backend
FROM --platform=$BUILDPLATFORM node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS backend-build
WORKDIR /app/backend
COPY backend/package.json backend/package-lock.json* backend/.npmrc* ./
RUN npm ci --ignore-scripts
COPY backend/ ./
RUN npm run build

# Stage 2: Build frontend
FROM --platform=$BUILDPLATFORM node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS frontend-build
WORKDIR /app/frontend
COPY frontend/package.json frontend/package-lock.json* frontend/.npmrc* ./
RUN npm ci --ignore-scripts
COPY frontend/ ./
RUN npm run build

# Stage 3: Production dependencies
FROM --platform=$BUILDPLATFORM node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS backend-deps
WORKDIR /app/backend
COPY backend/package.json backend/package-lock.json* backend/.npmrc* ./
# A compiled addon or program works on one architecture only, and this install goes
# into the image of each: a package that brings one fails the build here.
RUN npm ci --omit=dev --ignore-scripts \
 && if grep -rl "^$(printf '\177')ELF" node_modules; then exit 1; fi

# Stage 4: Production image
FROM node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS production

# Upgrade the OS packages, then have the package manager remove itself. Nothing
# installs a package in a running container, and with apk-tools go the packages only
# it needed: libapk, the OpenSSL libraries, zlib, ssl_client and the CA bundle. Node
# carries its own TLS stack and CA store, and the health check speaks plain HTTP to
# loopback. The package database stays, and it is what image scanners read.
#
# CACHE_BUST_APK keeps this layer out of the build cache: the release and snapshot
# workflows set it to github.run_id, so the upgrade runs on every one of their builds.
ARG CACHE_BUST_APK=""
RUN apk upgrade --no-cache && apk del --no-network apk-tools

# Security: non-root user
RUN addgroup -g 1001 -S archivum && \
    adduser -u 1001 -S archivum -G archivum

WORKDIR /app

# Take the production dependencies, and strip every package manager.
#
# The runtime entrypoint is plain `node`, and the base docker-entrypoint.sh
# only needs node on PATH — so npm, corepack and yarn are all build-time
# tooling that has no business in the shipped image. Each one carries its own
# vendored dependency tree, and those trees, not our dependencies, have been
# the recurring source of image-scan findings: CVE-2026-14257
# (brace-expansion <= 5.0.7) lives in npm's bundle and cannot be fixed by
# upgrading, because every npm release through 12.0.2 still ships 5.0.7.
# Deleting them removes that whole class of finding at the source.
#
# corepack and yarn are clean today; they are removed for the same reason, so
# the next advisory in either never reaches a running container.
WORKDIR /app/backend
COPY backend/package.json backend/package-lock.json* backend/.npmrc* ./
COPY --from=backend-deps /app/backend/node_modules ./node_modules
RUN rm -rf /usr/local/lib/node_modules/npm \
           /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /usr/local/bin/yarn /usr/local/bin/yarnpkg \
           /opt/yarn-v*
WORKDIR /app

# Copy built backend
COPY --from=backend-build /app/backend/dist ./backend/dist

# Copy built frontend
COPY --from=frontend-build /app/frontend/dist ./frontend/dist

# Copy TOS (can be overridden by volume mount in production)
COPY TOS.md ./TOS.md

# Create data directory
RUN mkdir -p /data/vaults && chown -R archivum:archivum /data

# Switch to non-root user
USER archivum

# Health check
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:${PORT:-3000}/api/health || exit 1

# PORT is a runtime env var (set via env_file / environment: in compose).
# Declaring it as ARG here lets EXPOSE track it at build time when --build-arg PORT=<n> is passed.
ARG PORT=3000
EXPOSE ${PORT}

ENV NODE_ENV=production
ENV STORAGE_PATH=/data/vaults

# Version stamp — the only source the admin panel reads for "what am I running".
# Passed by the release workflow from the git tag; an image built without it
# honestly reports "unknown" rather than guessing from a package.json that the
# tag-triggered release never bumps.
#
# Declared last on purpose: it changes on every release, and any layer after it
# would be rebuilt each time. Nothing here reaches an unauthenticated caller —
# the version is served only from GET /api/admin/version.
ARG APP_VERSION=""
ENV APP_VERSION=${APP_VERSION}

# Node's permission model, as a seat belt behind the container's own limits. Started
# this way the process cannot run a child process or a worker thread, load a native
# addon, use WASI or open the inspector, and the server needs none of them. File
# access is left open to it: the read-only root filesystem and the volume already
# decide what can be written, and STORAGE_PATH and BRANDING_PATH may point anywhere.
CMD ["node", "--permission", "--allow-fs-read=*", "--allow-fs-write=*", "backend/dist/index.js"]
