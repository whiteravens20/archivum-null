import Fastify from 'fastify';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { stdSerializers, type SerializedError } from 'pino';
import { config, validateConfig } from './config.js';
import { vaultRoutes } from './routes/vault.js';
import { adminRoutes } from './routes/admin.js';
import { healthRoutes, termsServed } from './routes/health.js';
import { rateLimitPlugin } from './middleware/rateLimit.js';
import { buildProxyHint } from './middleware/proxyHint.js';
import { isApiRequest } from './middleware/requestPath.js';
import { pinPeerAddress } from './middleware/peerAddress.js';
import { vaultManager } from './vault/manager.js';
import { buildAssetCloak } from './static/assetCloak.js';
import {
  applyBranding,
  brandingWarnings,
  buildManifest,
  MANIFEST_PATH,
  parseBranding,
} from './static/branding.js';
import { loadBrandingAssets } from './static/brandingAssets.js';
import { markNoTerms } from './static/terms.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Request log fields. Fastify's default adds `remoteAddress` and `remotePort`, which
 * would write every client's IP to the container log — the service keeps no record
 * of who connected, so they are left out.
 *
 * The matched route pattern stands in for the URL: a raw URL carries vault and upload
 * IDs (`/api/vault/<id>/download`, the SPA's `/vault/<id>`), and anyone reading the log
 * could use one to burn a vault's downloads. Unmatched paths are not logged at all.
 */
export function serializeRequest(request: FastifyRequest) {
  return { method: request.method, route: request.routeOptions.url, host: request.host };
}

/** The ID of a vault or an upload as a name in a path: 24 characters, ID_LENGTH in vault/manager.ts. */
const ID_IN_PATH = /(?<=[\\/])[\w-]{24}(?![\w-])/g;

/**
 * An error the way it is logged. One from the disk names the file it is about, in its
 * message, in its stack and in fields of their own, and the ID is in that path.
 */
export function serializeError(err: Error): SerializedError {
  const logged = stdSerializers.err(err);
  for (const [field, value] of Object.entries(logged)) {
    if (typeof value === 'string') logged[field] = value.replace(ID_IN_PATH, '<id>');
  }
  return logged;
}

/**
 * Build the fully-wired Fastify instance (without listening).
 *
 * Kept separate from the server entrypoint so tests exercise the exact same
 * wiring production uses — see `__tests__/app.test.ts`.
 */
export async function buildApp(): Promise<FastifyInstance> {
  validateConfig();
  const branding = parseBranding({
    name: config.BRAND_NAME,
    tagline: config.BRAND_TAGLINE,
    accentColor: config.BRAND_ACCENT_COLOR,
    theme: config.BRAND_THEME,
  });

  const app = Fastify({
    logger: {
      level: config.NODE_ENV === 'production' ? 'info' : 'debug',
      serializers: { req: serializeRequest, err: serializeError },
      transport:
        config.NODE_ENV === 'development'
          ? { target: 'pino-pretty', options: { colorize: true } }
          : undefined,
    },
    // Honour X-Forwarded-For only when the connecting peer is a configured proxy address.
    // Never `true` (trust all) and never a hop count — neither checks who is connecting,
    // so a client reaching the port directly could spoof its IP past rate limiting.
    trustProxy: [...config.TRUST_PROXY],
    // Small: the JSON bodies this API takes are a few hundred bytes. It does not
    // bound the two upload routes: a multipart body is read by the multipart parser,
    // under the limits set for it below.
    bodyLimit: 16 * 1024,
  });

  // What went wrong here is for the log. Fastify answers with the message of the error, and
  // one from the disk has STORAGE_PATH in it. What the client did wrong it is still told.
  app.setErrorHandler((err: FastifyError, request, reply) => {
    if (err.statusCode !== undefined && err.statusCode < 500) return reply.send(err);
    request.log.error(err, 'Request failed');
    return reply.status(500).send({ error: 'Internal server error' });
  });

  // Every connection's address, read when it is accepted: see middleware/peerAddress.ts.
  app.server.on('connection', pinPeerAddress);

  // Security headers
  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('X-XSS-Protection', '0');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    reply.header(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    );
    reply.header('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
    return payload;
  });

  // CORS — only the local dev setup (frontend on a separate Vite port) needs
  // cross-origin access. Everything else — production (frontend served same-origin
  // via fastifyStatic), staging, test, or an unrecognised NODE_ENV — fails safe to
  // no cross-origin reflection. Keyed on `development` (not `!== 'production'`) so a
  // misconfigured NODE_ENV can never silently open CORS on an internet-facing box.
  await app.register(cors, {
    origin: config.NODE_ENV === 'development',
    methods: ['GET', 'POST', 'DELETE'],
    credentials: false,
  });

  // Multipart (streaming)
  // One upload request carries at most one chunk, on the single-request route and on
  // the chunk route alike; the 64 KiB on top leave room for the encryption overhead
  // of a chunk. The parser does not fail a file part over the limit, it cuts it off:
  // routes/vault.ts turns that into a 413.
  await app.register(multipart, {
    limits: {
      fileSize: config.CHUNK_SIZE + 1024 * 64,
      files: 1,
      fields: 10,
    },
  });

  // Rate limiting.
  // Call the plugin function directly (NOT via app.register) so its global
  // `onRequest` hook is added to this root scope and therefore covers every
  // route below. Using `app.register(rateLimitPlugin)` would encapsulate the
  // hook in a child context where it never runs for the sibling-registered
  // routes — silently disabling all rate limiting.
  await rateLimitPlugin(app);

  // With client addresses kept out of the logs, this is how an operator learns the
  // proxy address to put in TRUST_PROXY.
  app.addHook('onRequest', buildProxyHint());

  // API routes
  await app.register(healthRoutes);
  await app.register(vaultRoutes);
  await app.register(adminRoutes, { prefix: '' });

  // Serve frontend static files in production.
  //
  // Everything the browser can see is fingerprint surface, so this block is
  // deliberately not the stock fastifyStatic setup:
  //   - asset URLs are randomised per boot (see static/assetCloak.ts), because Vite's
  //     content-hash filenames are reproducible from any published tag and identify
  //     the running release to an unauthenticated caller;
  //   - mtime-derived Last-Modified/ETag are suppressed, because they date the build
  //     and pin it to a release just as precisely.
  //
  // Both live in the Node process, so they apply identically to a container and a
  // bare-metal `node backend/dist/index.js`. They are bypassed only if a reverse
  // proxy is configured to serve frontend/dist off disk instead of proxying here —
  // docs/HARDENING.md says not to do that.
  const frontendDist = path.join(__dirname, '..', '..', 'frontend', 'dist');
  const assetCloak = fs.existsSync(frontendDist) ? buildAssetCloak(frontendDist) : null;

  if (assetCloak) {
    // Branding goes on top of the cloak's output, once, here — the request path
    // below only ever sends a finished string.
    const brandingAssets = loadBrandingAssets(
      config.BRANDING_PATH || path.join(__dirname, '..', '..', 'branding'),
      (warning) => app.log.warn(warning),
    );
    const branded = applyBranding(assetCloak.indexHtml, branding, brandingAssets);
    const indexHtml = termsServed ? branded : markNoTerms(branded);
    for (const warning of brandingWarnings(branding)) app.log.warn(warning);
    if (brandingAssets.files.size > 0) {
      app.log.info(
        { files: [...brandingAssets.files.keys()] },
        "Serving the operator's branding files",
      );
    }

    const sendIndex = (reply: FastifyReply) =>
      reply.header('Cache-Control', 'no-store').type('text/html; charset=utf-8').send(indexHtml);

    // Cloaked assets. The name changes on every restart, so the bytes behind a given
    // URL never do — safe to cache immutably for as long as the client likes.
    app.get<{ Params: { name: string } }>('/assets/:name', async (request, reply) => {
      const asset = assetCloak.get(request.params.name);
      if (!asset) {
        return reply.status(404).send({ error: 'Not found' });
      }
      reply.header('Cache-Control', 'public, max-age=31536000, immutable');
      if (asset.body) {
        return reply.type(asset.contentType ?? 'application/octet-stream').send(asset.body);
      }
      return reply.sendFile(asset.relativePath, frontendDist);
    });

    // The operator's own images, answered from memory. These are exact routes, which
    // the router prefers over the static plugin's wildcard, so each one takes the
    // place of the built-in file at the same URL. Cached like any unhashed public file.
    for (const [url, asset] of brandingAssets.files) {
      app.get(url, async (_request, reply) =>
        reply
          .header('Cache-Control', 'public, max-age=0, must-revalidate')
          .type(asset.contentType)
          .send(asset.body),
      );
    }

    // Generated, because it carries the configured name. Built once: config is frozen.
    const manifest = buildManifest(branding);
    app.get(MANIFEST_PATH, async (_request, reply) =>
      reply
        .header('Cache-Control', 'public, max-age=0, must-revalidate')
        .type('application/manifest+json; charset=utf-8')
        .send(manifest),
    );

    await app.register(fastifyStatic, {
      root: frontendDist,
      prefix: '/',
      // index.html is served from the cloak, never off disk — the on-disk copy still
      // points at the real, reproducible asset names.
      index: false,
      // The weak ETag @fastify/static emits is `"<size>-<mtimeMs as hex>"`, so it
      // carries the same build timestamp as Last-Modified. Both go.
      etag: false,
      lastModified: false,
      cacheControl: false,
      // Keep the real asset names unreachable; /assets/:name above is the only door. The
      // page as it was built names them too: who asks for its file gets the page from the
      // cloak, through the fallback below.
      allowedPath: (pathname) => !pathname.startsWith('/assets/') && pathname !== '/index.html',
      setHeaders: (reply) => {
        // Default for unhashed public/ files (favicon, logos) — revalidate rather
        // than pin. Skipped when a route already decided: sendFile() for a cloaked
        // asset comes through here too, and would otherwise lose its immutable
        // header on the way out.
        if (!reply.hasHeader('Cache-Control')) {
          reply.header('Cache-Control', 'public, max-age=0, must-revalidate');
        }
      },
    });

    app.get('/', async (_request, reply) => sendIndex(reply));

    // SPA fallback — serve index.html for non-API routes. The page is the answer to a
    // navigation, so only to GET and HEAD: a POST or DELETE that matches no route gets
    // a 404, not a page and a 200.
    app.setNotFoundHandler(async (request, reply) => {
      const navigation = request.method === 'GET' || request.method === 'HEAD';
      if (!navigation || isApiRequest(request)) {
        return reply.status(404).send({ error: 'Not found' });
      }
      return sendIndex(reply);
    });
  } else {
    app.setNotFoundHandler(async (_request, reply) => {
      return reply.status(404).send({ error: 'Not found' });
    });
  }

  // Init vault manager
  await vaultManager.init();

  return app;
}
