import type { VaultMetadata, ChunkedUploadSession } from './types.js';
import {
  config,
  calcEncryptionOverhead,
  MIN_TTL_SECONDS,
  MAX_DOWNLOADS_PER_VAULT,
  SHARED_LIMIT_FACTOR,
} from '../config.js';
import { LocalStorage } from '../storage/local.js';
import { nanoid } from 'nanoid';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Readable } from 'node:stream';

const storage = new LocalStorage(config.STORAGE_PATH);
const vaults = new Map<string, VaultMetadata>();
const uploadSessions = new Map<string, ChunkedUploadSession>();

/**
 * Downloads that were granted and are not over yet, per vault. The one that takes the last
 * slot can finish while an earlier one has still to open the file, so the vault goes when
 * the last of them is over.
 */
const activeDownloads = new Map<string, number>();

/**
 * Bytes held for uploads that are not vaults yet: the declared size of every open
 * chunked session, and of every single-request upload while it is being written.
 * Without it, uploads that overlap would each pass the quota check on their own and
 * together exceed MAX_TOTAL_STORAGE.
 */
let reservedBytes = 0;

/**
 * Count of uploads in progress per client IP and per wider network: open chunked-upload
 * sessions and single-request uploads still being read. Each holds a reservation.
 * Caps how much storage quota a single IP can tie up via reservations
 * without ever completing an upload (reservation-exhaustion DoS).
 */
const ipSessionCounts = new Map<string, number>();

/**
 * A chunked session gets no new chunk for this long, and it is dropped along with its
 * reservation. A session otherwise holds its whole declared size against the quota until
 * UPLOAD_SESSION_TTL, without a byte being sent. A chunk still being written does not count
 * as idle, however slow the link, so what this has to outlast is the pause between chunks.
 */
export const UPLOAD_SESSION_IDLE_MS = 15 * 60_000;

/** HMAC secret generated at startup — used to sign upload session tokens. */
const sessionSecret = randomBytes(32);

// Max bytes the client-side metadata header can occupy:
// 2 (nameLen) + 765 (MAX_NAME_BYTES) + 2 (mimeLen) + 254 (MAX_MIME_BYTES)
const MAX_METADATA_HEADER = 1023;

// Every vault and upload id is a nanoid of this length.
const ID_LENGTH = 24;

// The smallest ciphertext a real upload produces: one chunk's IV and tag around the
// 4 bytes of an empty metadata header (12 + 16 + 4). Anything shorter cannot be
// decrypted into a file, and zero bytes would even pass for one in the client.
const MIN_CIPHERTEXT_SIZE = 32;

// Cleanup interval — every 60 seconds, purge expired vaults
const CLEANUP_INTERVAL = 60_000;

/** Storage is full, or the upload would take it over MAX_TOTAL_STORAGE. */
function quotaExceeded(): Error {
  return Object.assign(
    new Error('Storage quota exceeded. Please try again later or contact the administrator.'),
    { statusCode: 507 },
  );
}

/**
 * Whether what was read from a meta.json is the metadata of the vault in that
 * directory. A file of that name written by anything else must not become a vault.
 */
function isVaultMetadata(meta: VaultMetadata, vaultId: string): boolean {
  return (
    meta.vaultId === vaultId &&
    Number.isFinite(meta.ciphertextSize) &&
    Number.isFinite(meta.expiresAt) &&
    Number.isFinite(meta.remainingDownloads)
  );
}

/** The codes of errors from the disk, each once. Their messages have the IDs of vaults in them. */
function codesOf(errors: unknown[]): string {
  const codes = errors.map((err) => (err as NodeJS.ErrnoException).code ?? 'unknown error');
  return Array.from(new Set(codes)).join(', ');
}

/** A second request for an upload session whose data file is being written to. */
function sessionBusy(): Error {
  return Object.assign(new Error('Another request for this upload is still being processed'), {
    statusCode: 409,
  });
}

export class VaultManager {
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  /** Whether the log says already that there are vaults the disk does not delete. */
  private refusalTold = false;

  async init(): Promise<void> {
    await storage.init();
    // Restore metadata from disk
    await this.restoreMetadata();
    // Remove any orphaned _uploads directories left after a crash / restart.
    // At this point uploadSessions is empty, so every _uploads/* dir is an orphan.
    const activeIds = new Set(Array.from(uploadSessions.keys()));
    await storage.purgeOrphanedUploads(activeIds);
    this.startCleanup();
  }

  private async restoreMetadata(): Promise<void> {
    const foreign: string[] = [];
    const refused: unknown[] = [];
    for (const vaultId of await storage.listVaults()) {
      try {
        const meta = await storage.readMetadata(vaultId);
        if (meta && isVaultMetadata(meta, vaultId)) {
          // One that is over goes at once, and stays for the clean-up when the disk refuses
          vaults.set(vaultId, meta);
          if (meta.expiresAt <= Date.now() || meta.remainingDownloads <= 0) {
            await this.deleteVault(vaultId);
          }
        } else if (vaultId.length === ID_LENGTH && (await storage.holdsOnlyVaultFiles(vaultId))) {
          // Orphaned vault directory (missing or corrupted meta.json) —
          // e.g. crash between writeFile and writeMetadata.  Clean it up.
          await storage.deleteVault(vaultId);
        } else {
          // Not something this app made: another tool's directory under a shared
          // STORAGE_PATH, or a bind mount of a directory that holds more than vaults.
          // Removing it would delete data that is not the app's to delete.
          foreign.push(vaultId);
        }
      } catch (err) {
        // That is one vault. Those after it are still to be found.
        refused.push(err);
      }
    }
    if (foreign.length > 0) {
      const shown = foreign.slice(0, 5).join(', ');
      const more = foreign.length > 5 ? ` and ${foreign.length - 5} more` : '';
      console.warn(
        `[WARN] STORAGE_PATH holds directories that are not vaults and were left alone: ${shown}${more}. Give the app a directory of its own.`,
      );
    }
    if (refused.length > 0) {
      console.warn(
        `[WARN] Vaults in STORAGE_PATH that could not be read or deleted, and were left as they are: ${refused.length} (${codesOf(refused)}). Check whom the files belong to, then restart the app.`,
      );
    }
  }

  private startCleanup(): void {
    this.cleanupTimer = setInterval(() => this.purgeExpired(), CLEANUP_INTERVAL);
    // Don't keep process alive just for cleanup
    if (this.cleanupTimer.unref) this.cleanupTimer.unref();
  }

  private async purgeExpired(): Promise<void> {
    const now = Date.now();

    // One without downloads left is deleted by the end of the last of them.
    const expiredVaults = Array.from(vaults.entries())
      .filter(
        ([id, meta]) =>
          meta.expiresAt <= now || (meta.remainingDownloads <= 0 && !activeDownloads.has(id)),
      )
      .map(([id]) => this.deleteVault(id));

    const expiredSessions = Array.from(uploadSessions.entries())
      .filter(
        ([, session]) =>
          session.expiresAt <= now ||
          (!session.writing && session.lastActivityAt + UPLOAD_SESSION_IDLE_MS <= now),
      )
      .map(([id, session]) => {
        this.releaseSessionAccounting(session);
        uploadSessions.delete(id);
        return storage.deleteChunkedUpload(id).catch(() => {});
      });

    const results = await Promise.allSettled([...expiredVaults, ...expiredSessions]);
    const refused = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason as unknown] : [],
    );
    // Once, not every minute
    if (refused.length > 0 && !this.refusalTold) {
      console.warn(
        `[WARN] Vaults that are over and could not be deleted from STORAGE_PATH: ${refused.length} (${codesOf(refused)}). It is tried again every minute.`,
      );
    }
    this.refusalTold = refused.length > 0;
  }

  /**
   * Release the quota reservation and per-IP session slot held by a session.
   * Must be called whenever a session is discarded (completed, aborted, or expired).
   */
  private releaseSessionAccounting(session: ChunkedUploadSession): void {
    // Once per session, whoever gets here. Two requests can reach this for one session:
    // an abort while a complete is mid-rename, a late chunk and a complete that both
    // find the session expired, or either of them racing purgeExpired. A second release
    // hands back a reservation and a slot that this session no longer holds, and they
    // are taken from whatever else the client has running: its uploads lose their slots
    // while they are still being written, and the quota counts less than is held.
    if (!session.accounted) return;
    session.accounted = false;
    reservedBytes = Math.max(0, reservedBytes - session.totalSize);
    this.releaseUploadSlot(session.clientIp, session.clientNetwork);
  }

  /**
   * Count one more upload in progress for a client, or refuse it. Without a cap, a single
   * client can start many uploads — each reserving quota via reservedBytes — and never
   * finish them, tying up MAX_TOTAL_STORAGE and blocking legitimate uploads
   * (reservation-exhaustion DoS).
   */
  private takeUploadSlot(clientIp?: string, clientNetwork?: string | null): void {
    if (clientIp && config.MAX_UPLOAD_SESSIONS_PER_IP > 0) {
      const open = ipSessionCounts.get(clientIp) ?? 0;
      const openNearby = clientNetwork ? (ipSessionCounts.get(clientNetwork) ?? 0) : 0;
      if (
        open >= config.MAX_UPLOAD_SESSIONS_PER_IP ||
        openNearby >= config.MAX_UPLOAD_SESSIONS_PER_IP * SHARED_LIMIT_FACTOR
      ) {
        throw Object.assign(
          new Error(
            'Too many concurrent uploads. Complete or cancel an upload before starting another.',
          ),
          { statusCode: 429 },
        );
      }
    }
    for (const key of [clientIp, clientNetwork]) {
      if (key) ipSessionCounts.set(key, (ipSessionCounts.get(key) ?? 0) + 1);
    }
  }

  private releaseUploadSlot(clientIp?: string, clientNetwork?: string | null): void {
    for (const key of [clientIp, clientNetwork]) {
      if (!key) continue;
      const remaining = (ipSessionCounts.get(key) ?? 0) - 1;
      if (remaining <= 0) ipSessionCounts.delete(key);
      else ipSessionCounts.set(key, remaining);
    }
  }

  /** Make a vault of a stored file: its metadata is written, and then it can be found. */
  private async registerVault(meta: VaultMetadata): Promise<VaultMetadata> {
    try {
      await storage.writeMetadata(meta.vaultId, meta);
    } catch (err) {
      // Without metadata the file belongs to no vault: nothing counts it, and nothing
      // would remove it before the next start.
      await storage.deleteVault(meta.vaultId).catch(() => {});
      throw err;
    }
    vaults.set(meta.vaultId, meta);
    return meta;
  }

  async createVault(
    stream: Readable,
    ttl: number,
    maxDownloads: number,
    chunkPlaintextSize: number = config.CRYPTO_CHUNK_SIZE,
    declaredSize?: number,
    clientIp?: string,
    clientNetwork?: string | null,
  ): Promise<VaultMetadata> {
    // MAX_FILE_SIZE refers to the user's raw file — account for the encrypted
    // metadata header (filename + MIME) that the frontend prepends before encryption.
    const plaintextMax = config.MAX_FILE_SIZE + MAX_METADATA_HEADER;
    const maxSize = plaintextMax + calcEncryptionOverhead(plaintextMax);

    // What the request says it carries, when it says anything usable. The upload cannot
    // store more than that, so it is what the quota holds for it while it is written.
    const declared =
      declaredSize !== undefined && Number.isSafeInteger(declaredSize) && declaredSize > 0
        ? Math.min(declaredSize, maxSize)
        : 0;

    // Enforce the global storage quota before reading the upload. Reservations of
    // uploads still in progress count, chunked and single-request alike, so uploads
    // that overlap cannot each pass the same check.
    if (config.MAX_TOTAL_STORAGE > 0) {
      const projected = this.getStats().totalStorageBytes + reservedBytes + declared;
      // With nothing declared, only a quota that is already full shows here. The real
      // size is checked below, once it is known.
      const over =
        declared > 0 ? projected > config.MAX_TOTAL_STORAGE : projected >= config.MAX_TOTAL_STORAGE;
      if (over) throw quotaExceeded();
    }

    // Held until the request has been read. A request can take as long as it likes to send
    // its body, and without this one client could keep any number of reservations open.
    this.takeUploadSlot(clientIp, clientNetwork);

    let held = declared;
    reservedBytes += held;
    try {
      const vaultId = nanoid(ID_LENGTH);
      const now = Date.now();

      const clampedTtl = Math.min(Math.max(ttl, MIN_TTL_SECONDS), config.MAX_TTL);
      const clampedDownloads = Math.min(Math.max(maxDownloads, 1), MAX_DOWNLOADS_PER_VAULT);

      let size: number;
      try {
        size = await storage.writeFile(vaultId, stream, maxSize);
      } catch (err) {
        // Ensure the vault directory is fully removed on any write failure
        await storage.deleteVault(vaultId).catch(() => {});
        throw err;
      }

      if (size < MIN_CIPHERTEXT_SIZE) {
        await storage.deleteVault(vaultId).catch(() => {});
        throw Object.assign(new Error('Upload is too small to be an encrypted file'), {
          statusCode: 400,
        });
      }

      // What was stored takes the place of what was declared: the declared length
      // includes the request's framing, and some requests declare none. Held until the
      // vault is in the map, so two uploads finishing together cannot both fit.
      reservedBytes += size - held;
      held = size;
      if (
        config.MAX_TOTAL_STORAGE > 0 &&
        this.getStats().totalStorageBytes + reservedBytes > config.MAX_TOTAL_STORAGE
      ) {
        await storage.deleteVault(vaultId).catch(() => {});
        throw quotaExceeded();
      }

      return await this.registerVault({
        vaultId,
        ciphertextSize: size,
        chunkPlaintextSize,
        createdAt: now,
        expiresAt: now + clampedTtl * 1000,
        remainingDownloads: clampedDownloads,
        maxDownloads: clampedDownloads,
      });
    } finally {
      reservedBytes = Math.max(0, reservedBytes - held);
      this.releaseUploadSlot(clientIp, clientNetwork);
    }
  }

  // ── Chunked upload ────────────────────────────────────────────────────────

  initChunkedUpload(
    totalSize: number,
    ttl: number,
    maxDownloads: number,
    chunkPlaintextSize: number = config.CRYPTO_CHUNK_SIZE,
    clientIp?: string,
    clientNetwork?: string | null,
  ): ChunkedUploadSession {
    const plaintextMax = config.MAX_FILE_SIZE + MAX_METADATA_HEADER;
    const maxAllowed = plaintextMax + calcEncryptionOverhead(plaintextMax);
    if (
      !Number.isSafeInteger(totalSize) ||
      totalSize < MIN_CIPHERTEXT_SIZE ||
      totalSize > maxAllowed
    ) {
      throw Object.assign(new Error('Invalid total size'), { statusCode: 400 });
    }

    // Reserve a per-IP session slot for the duration of the upload.
    this.takeUploadSlot(clientIp, clientNetwork);

    // Enforce global storage quota — include reservedBytes to prevent TOCTOU.
    if (config.MAX_TOTAL_STORAGE > 0) {
      const { totalStorageBytes } = this.getStats();
      if (totalStorageBytes + reservedBytes + totalSize > config.MAX_TOTAL_STORAGE) {
        this.releaseUploadSlot(clientIp, clientNetwork);
        throw quotaExceeded();
      }
    }

    // Reserve quota for the duration of the upload.
    reservedBytes += totalSize;

    const uploadId = nanoid(ID_LENGTH);
    const session: ChunkedUploadSession = {
      uploadId,
      totalSize,
      receivedBytes: 0,
      nextChunkIndex: 0,
      ttl: Math.min(Math.max(ttl, MIN_TTL_SECONDS), config.MAX_TTL),
      maxDownloads: Math.min(Math.max(maxDownloads, 1), MAX_DOWNLOADS_PER_VAULT),
      chunkPlaintextSize,
      expiresAt: Date.now() + config.UPLOAD_SESSION_TTL * 1000,
      clientIp,
      clientNetwork,
      lastActivityAt: Date.now(),
      // Both were taken above, and are this session's until it gives them back.
      accounted: true,
    };
    uploadSessions.set(uploadId, session);
    return session;
  }

  async appendChunk(
    uploadId: string,
    chunkIndex: number,
    stream: Readable,
  ): Promise<ChunkedUploadSession> {
    const session = uploadSessions.get(uploadId);
    if (!session || session.expiresAt <= Date.now()) {
      if (session) {
        this.releaseSessionAccounting(session);
        uploadSessions.delete(uploadId);
        await storage.deleteChunkedUpload(uploadId).catch(() => {});
      }
      throw Object.assign(new Error('Upload session not found or expired'), { statusCode: 404 });
    }

    // One chunk at a time. Whatever its index, a second request for the session is
    // refused while a write is running: the size bound handed to storage below is only
    // right when it counts every byte written before it, and two writers appending to
    // one file would interleave. The flag is set before the first await, so requests
    // that arrive together cannot both pass.
    if (session.writing) {
      throw sessionBusy();
    }

    if (chunkIndex !== session.nextChunkIndex) {
      // The expected index goes out with the error. A client whose response to the
      // previous chunk was lost sends that chunk again; this tells it the chunk is
      // already here, so it can go on instead of failing the upload.
      throw Object.assign(
        new Error(`Expected chunk index ${session.nextChunkIndex}, got ${chunkIndex}`),
        { statusCode: 400, expectedChunkIndex: session.nextChunkIndex },
      );
    }

    session.writing = true;
    try {
      const chunkBytes = await storage.appendChunk(
        uploadId,
        stream,
        session.totalSize,
        session.receivedBytes,
      );
      // Advance only once the bytes are on disk. A failed chunk leaves the session
      // where it was, so the client can send the same index again.
      session.receivedBytes += chunkBytes;
      session.nextChunkIndex += 1;
    } finally {
      session.writing = false;
      session.lastActivityAt = Date.now();
    }

    return session;
  }

  async completeChunkedUpload(uploadId: string): Promise<VaultMetadata> {
    const session = uploadSessions.get(uploadId);
    if (!session || session.expiresAt <= Date.now()) {
      if (session) {
        this.releaseSessionAccounting(session);
        uploadSessions.delete(uploadId);
        await storage.deleteChunkedUpload(uploadId).catch(() => {});
      }
      throw Object.assign(new Error('Upload session not found or expired'), { statusCode: 404 });
    }

    // A chunk still being written is not part of the count yet. Judging the upload
    // now would call it empty or incomplete, and discard a session that is in use.
    if (session.writing) {
      throw sessionBusy();
    }

    if (session.receivedBytes === 0) {
      this.releaseSessionAccounting(session);
      uploadSessions.delete(uploadId);
      await storage.deleteChunkedUpload(uploadId).catch(() => {});
      throw Object.assign(new Error('No chunks received'), { statusCode: 400 });
    }

    if (session.receivedBytes !== session.totalSize) {
      throw Object.assign(
        new Error(
          `Upload incomplete: expected ${session.totalSize} bytes, got ${session.receivedBytes}`,
        ),
        { statusCode: 400 },
      );
    }

    const vaultId = nanoid(ID_LENGTH);
    const now = Date.now();

    // Held while the file is moved, so a second complete or a late chunk is refused
    // instead of racing the rename.
    session.writing = true;
    try {
      await storage.finalizeChunkedUpload(uploadId, vaultId);
    } catch (err) {
      session.writing = false;
      throw err;
    }
    uploadSessions.delete(uploadId);

    try {
      return await this.registerVault({
        vaultId,
        ciphertextSize: session.receivedBytes,
        chunkPlaintextSize: session.chunkPlaintextSize,
        createdAt: now,
        expiresAt: now + session.ttl * 1000,
        remainingDownloads: session.maxDownloads,
        maxDownloads: session.maxDownloads,
      });
    } finally {
      // Held until the vault is in the map, as for a single-request upload
      this.releaseSessionAccounting(session);
    }
  }

  async abortChunkedUpload(uploadId: string): Promise<void> {
    const session = uploadSessions.get(uploadId);
    if (session) {
      this.releaseSessionAccounting(session);
    }
    uploadSessions.delete(uploadId);
    await storage.deleteChunkedUpload(uploadId).catch(() => {});
  }

  /**
   * Generate an HMAC token that binds an uploadId to a session.
   * The frontend must present this token on every chunk/complete/abort request.
   */
  signUploadSession(uploadId: string): string {
    return createHmac('sha256', sessionSecret).update(uploadId).digest('hex');
  }

  /** Verify that a session token matches the given uploadId. */
  verifyUploadSession(uploadId: string, token: string): boolean {
    const bufA = Buffer.from(this.signUploadSession(uploadId));
    const bufB = Buffer.from(token);
    // In bytes: a token of as many characters can hold more of them.
    if (bufA.length !== bufB.length) return false;
    // Constant-time comparison
    return timingSafeEqual(bufA, bufB);
  }

  getVault(vaultId: string): VaultMetadata | undefined {
    const meta = vaults.get(vaultId);
    if (!meta) return undefined;
    if (meta.expiresAt <= Date.now() || meta.remainingDownloads <= 0) {
      // Do NOT call deleteVault() here. A concurrent consumeDownload may have
      // just decremented remainingDownloads to 0 and is still opening / streaming
      // the file. Triggering an immediate rm() would race with that open, causing
      // ENOENT errors. Instead, rely on the end of the last download and purgeExpired()
      // (every 60 s) for physical cleanup.
      return undefined;
    }
    return meta;
  }

  /**
   * Count a download in progress. The function it gives back ends it, once however often it
   * is called, and deletes a vault whose last download this was.
   */
  private holdForDownload(meta: VaultMetadata): () => void {
    const { vaultId } = meta;
    activeDownloads.set(vaultId, (activeDownloads.get(vaultId) ?? 0) + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const others = (activeDownloads.get(vaultId) ?? 1) - 1;
      if (others > 0) {
        activeDownloads.set(vaultId, others);
        return;
      }
      activeDownloads.delete(vaultId);
      if (meta.remainingDownloads <= 0) this.deleteVault(vaultId).catch(() => {});
    };
  }

  async consumeDownload(
    vaultId: string,
  ): Promise<{ stream: Readable; meta: VaultMetadata } | null> {
    const meta = this.getVault(vaultId);
    if (!meta) return null;

    // Decrement FIRST (synchronously, before the initial await) to maintain
    // atomicity in Node.js's cooperative scheduling model.  If we awaited anything
    // before this, concurrent requests in the same microtask batch could all pass
    // the getVault() guard with the same remainingDownloads value.
    //
    // Trade-off (Risk-4): if the underlying file is missing (storage corruption),
    // the slot has already been consumed.  That is acceptable — a corrupt vault
    // would be deleted regardless, and the damage is bounded to a single slot.
    meta.remainingDownloads -= 1;
    const release = this.holdForDownload(meta);
    let stream: Readable | null;
    try {
      await storage.writeMetadata(vaultId, meta);
      stream = await storage.readFile(vaultId, meta.ciphertextSize);
    } catch (err) {
      // The disk refused and nothing is delivered, so the download is given back. The disk
      // can have the lower count by now, and a start would delete a vault with none left.
      // Not for one that was deleted meanwhile: the write would put its directory back.
      meta.remainingDownloads += 1;
      if (vaults.has(vaultId)) await storage.writeMetadata(vaultId, meta).catch(() => {});
      release();
      throw err;
    }

    if (!stream) {
      // File missing or cut short despite valid metadata — storage is corrupt.
      // Delete the vault; we intentionally do NOT restore the counter because
      // the vault is irrecoverable and will never serve further downloads.
      release();
      await this.deleteVault(vaultId).catch(() => {});
      return null;
    }

    // Read to its end, failed, or closed because the client went away
    for (const over of ['end', 'error', 'close']) stream.once(over, release);

    return { stream, meta };
  }

  /** Whether the id is a vault this instance holds, expired or not. */
  hasVault(vaultId: string): boolean {
    return vaults.has(vaultId);
  }

  /** False when there was none. Rejects when the disk refuses. */
  async deleteVault(vaultId: string): Promise<boolean> {
    const meta = vaults.get(vaultId);
    vaults.delete(vaultId);
    try {
      return await storage.deleteVault(vaultId);
    } catch (err) {
      // It is on the disk still and would be back after the next start. So it stays in the
      // list, where the administrator and the clean-up can try again.
      if (meta) vaults.set(vaultId, meta);
      throw err;
    }
  }

  listVaults(): VaultMetadata[] {
    const now = Date.now();
    const result: VaultMetadata[] = [];
    for (const meta of vaults.values()) {
      if (meta.expiresAt > now && meta.remainingDownloads > 0) {
        result.push(meta);
      }
    }
    return result;
  }

  getStats(): { totalVaults: number; totalStorageBytes: number; activeVaults: number } {
    const now = Date.now();
    let totalStorage = 0;
    let active = 0;
    for (const meta of vaults.values()) {
      if (meta.expiresAt > now && meta.remainingDownloads > 0) {
        totalStorage += meta.ciphertextSize;
        active++;
      }
    }
    return {
      totalVaults: vaults.size,
      totalStorageBytes: totalStorage,
      activeVaults: active,
    };
  }

  async shutdown(): Promise<void> {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
  }
}

export const vaultManager = new VaultManager();
