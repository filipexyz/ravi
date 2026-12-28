// Reads the installation's authority document from the Console (spec cloud/authority) and keeps the newest valid copy,
// in memory and on disk. It decides nothing: the commands and turns of this daemon do not read it yet.
//
// - every 30 seconds, with `If-None-Match`, on the operator's `ravi login` session (its role needs `ravi.admin` for the
//   Console to answer with the installation's whole document);
// - verified against the keys the Console publishes, fetched again when a document names a key not cached;
// - a document is kept only when it is not older than the one held (`compareWithHeld`), also across restarts: the copy
//   on disk keeps the version floor even after it expires, but only once it verifies against keys fetched from the
//   Console after the restart (nothing kept on disk is a trust anchor);
// - on failure the reader keeps what it holds and backs off up to five minutes.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { JWK } from "jose";
import { logger } from "../utils/logger.js";
import {
  AuthorityDocumentRefused,
  compareWithHeld,
  publicVerificationKeys,
  verifyAuthorityDocument,
  type AuthorityDocument,
} from "./authority-document.js";
import { writeAuthorityStatus } from "./authority-status.js";
import { ConsoleApiClient, RENEWAL_NOT_WRITTEN, refreshCredentialsForStore } from "./client.js";
import { isCloudAuthError } from "./errors.js";
import { writeUserOnlyFile } from "./secret-backends.js";
import {
  deleteCloudCredentials,
  deleteCloudCredentialsIfHolding,
  getCloudAuthDir,
  readCloudCredentials,
  WRITE_NOT_STORED,
  type WriteCloudCredentialsOptions,
  writeCloudCredentials,
} from "./storage.js";
import type { CloudCredentials } from "./types.js";

const log = logger.child("cloud-auth:authority");

export const AUTHORITY_POLL_INTERVAL_MS = 30_000;
export const AUTHORITY_MAX_BACKOFF_MS = 5 * 60_000;
/** The Console lets its keys be cached for five minutes. */
export const AUTHORITY_KEYS_MAX_AGE_MS = 5 * 60_000;
/** Each Console request of a read gives up after this long. */
export const AUTHORITY_REQUEST_TIMEOUT_MS = 10_000;
/** Shutdown waits at most this long for a read in flight; the read then ends on its own request timeout. */
export const AUTHORITY_STOP_WAIT_MS = 2_000;
const FIRST_READ_DELAY_MS = 5_000;
/** Format 2 keeps no key: format 1 kept the verifying key next to the document, which a writer of the file controls. */
const STORED_FORMAT = 2;
const READABLE_STORED_FORMATS: readonly unknown[] = [1, 2];

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** The saved login is not the one this session renewed any more: the renewal is dropped, nothing is written over it. */
class RenewalNoLongerActive extends Error {
  constructor() {
    super("The active login changed; the renewal was not written.");
  }
}

export type AuthorityReaderDeps = {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  fetch?: FetchLike;
  readCredentials?: (env: NodeJS.ProcessEnv) => CloudCredentials | null;
  writeCredentials?: (
    credentials: CloudCredentials,
    env: NodeJS.ProcessEnv,
    options?: WriteCloudCredentialsOptions,
  ) => void;
  deleteCredentials?: (env: NodeJS.ProcessEnv) => void;
  firstReadDelayMs?: number;
  stopWaitMs?: number;
};

export type AuthorityReadFailure = { code: string; reason?: string; message: string };

export type AuthorityReaderStatus = {
  installationId: string | null;
  /** The newest valid document, while it has not expired. */
  document: AuthorityDocument | null;
  /** The newest document held, expired or not: a new one is never older than it. */
  held: { version: number; epoch: number; expiresAt: number } | null;
  lastAttemptAt: number | null;
  /** The last read the Console answered with a valid document, or with 304 for the one held. */
  lastSuccessAt: number | null;
  consecutiveFailures: number;
  lastError: AuthorityReadFailure | null;
};

/** A document verified against keys fetched from the Console, and the ETag it was served with. */
type Held = { document: AuthorityDocument; etag: string | null };
/** The copy read from disk, not verified yet: it counts for nothing until it verifies against the Console's keys. */
type Stored = { jws: string; etag: string | null };

export class AuthorityDocumentReader {
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private held: Held | null = null;
  private stored: Stored | null = null;
  /** False while the document held is newer than the copy on disk: a write failed and is retried on every read. */
  private persisted = true;
  private keys: { keys: JWK[]; fetchedAt: number; consoleUrl: string } | null = null;
  private installationId: string | null = null;
  private lastAttemptAt: number | null = null;
  private lastSuccessAt: number | null = null;
  private consecutiveFailures = 0;
  private lastError: AuthorityReadFailure | null = null;
  private running = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private tickInFlight: Promise<void> | null = null;
  private statusWriteFailed = false;

  constructor(private readonly deps: AuthorityReaderDeps = {}) {
    this.env = deps.env ?? process.env;
    this.now = deps.now ?? Date.now;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.schedule(this.deps.firstReadDelayMs ?? FIRST_READ_DELAY_MS);
  }

  /**
   * Stops reading. A read in flight is waited on for at most `AUTHORITY_STOP_WAIT_MS`, so the daemon's shutdown never
   * waits on the Console; that read ends on its own request timeout and schedules nothing after.
   */
  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const inFlight = this.tickInFlight;
    if (!inFlight) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.deps.stopWaitMs ?? AUTHORITY_STOP_WAIT_MS);
    });
    await Promise.race([inFlight, waited]);
    clearTimeout(timer);
  }

  status(): AuthorityReaderStatus {
    const document = this.held?.document ?? null;
    return {
      installationId: this.installationId,
      document: document && Math.floor(this.now() / 1000) < document.expiresAt ? document : null,
      held: document ? { version: document.version, epoch: document.epoch, expiresAt: document.expiresAt } : null,
      lastAttemptAt: this.lastAttemptAt,
      lastSuccessAt: this.lastSuccessAt,
      consecutiveFailures: this.consecutiveFailures,
      lastError: this.lastError,
    };
  }

  /** One read. Returns the delay until the next one. */
  async tick(): Promise<number> {
    try {
      const now = this.now();
      this.lastAttemptAt = now;
      try {
        const credentials = (this.deps.readCredentials ?? readCloudCredentials)(this.env);
        if (!credentials?.installationId) {
          this.switchInstallation(null);
          this.failed({ code: "AUTH_REQUIRED", message: "No ravi login session on this machine." });
          // Looking again costs no request: keep the normal interval, so a new `ravi login` is read within 30 seconds.
          return AUTHORITY_POLL_INTERVAL_MS;
        }
        this.switchInstallation(credentials.installationId);
        await this.read(credentials, credentials.installationId, now);
      } catch (error) {
        return this.failed(describeFailure(error));
      }
      if (this.consecutiveFailures > 0)
        log.info("Authority document read recovered", { after: this.consecutiveFailures });
      this.consecutiveFailures = 0;
      this.lastError = null;
      this.lastSuccessAt = now;
      return AUTHORITY_POLL_INTERVAL_MS;
    } finally {
      // After every read, whatever its result: `ravi authority status` runs outside the daemon and reads this file.
      this.writeStatus();
    }
  }

  /** Informational: a failed write is logged once and never fails the read. */
  private writeStatus(): void {
    try {
      writeAuthorityStatus(this.env, this.status(), this.now());
    } catch (error) {
      // no-cause: the status file only informs `ravi authority status`; the reader goes on, and the failure is logged once.
      if (!this.statusWriteFailed) log.warn("Authority status could not be written", { error: errorMessage(error) });
      this.statusWriteFailed = true;
      return;
    }
    this.statusWriteFailed = false;
  }

  private async read(credentials: CloudCredentials, installationId: string, now: number): Promise<void> {
    const client = new ConsoleApiClient({
      consoleUrl: credentials.consoleUrl,
      ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
      timeoutMs: AUTHORITY_REQUEST_TIMEOUT_MS,
      actorContact: () => null,
    });
    if (this.stored) await this.adoptStored(client, this.stored, installationId, now);
    const served = await this.withRefresh(client, credentials, (token) =>
      client.getAuthorityDocument(token, this.held?.etag ?? null),
    );
    if (served === null) {
      // 304: the Console still serves the very bytes held (the ETag covers the signed copy).
      this.persist();
      return;
    }

    const document = await this.verify(client, served.jws, installationId, now);
    // Once more after the signature check awaited: nothing awaits between this check and the commit below.
    if (Math.floor(this.now() / 1000) >= document.expiresAt) {
      throw new AuthorityDocumentRefused("expired", "The document expired while it was being read.");
    }
    const decision = compareWithHeld(this.held?.document ?? null, document);
    if (decision === "older_version" || decision === "version_reused") {
      throw new AuthorityDocumentRefused(
        decision,
        `The Console served version ${document.version} (epoch ${document.epoch}); this daemon holds version ${this.held?.document.version} (epoch ${this.held?.document.epoch}).`,
      );
    }
    if (decision === "keep") {
      // The same document as held: later reads may name the ETag the Console just sent.
      if (this.held) this.held = { ...this.held, etag: served.etag };
      this.persist();
      return;
    }
    const previous = this.held?.document;
    this.held = { document, etag: served.etag };
    this.persisted = false;
    if (previous?.version !== document.version || previous?.epoch !== document.epoch) {
      log.info("Authority document updated", {
        installationId,
        version: document.version,
        epoch: document.epoch,
        people: document.content.people.length,
      });
    }
    this.persist();
  }

  /**
   * Write the document held to disk when the copy there is older. A failed write fails the read, and is retried on
   * every later read (a 304 or the same document included) until it lands, so the version floor kept for restarts
   * never stays behind what this daemon accepted.
   */
  private persist(): void {
    if (this.persisted || !this.held) return;
    writeStoredDocument(this.env, this.held);
    this.persisted = true;
  }

  /**
   * The copy read from disk after a restart or a login switch. It is verified against keys fetched from the Console
   * (never a key kept on disk) before it counts for anything: then it becomes the document held, and its version the
   * floor. A copy that does not verify is dropped; a failure to reach the Console keeps it pending for the next read.
   */
  private async adoptStored(client: ConsoleApiClient, stored: Stored, installationId: string, now: number) {
    let document: AuthorityDocument;
    try {
      document = await this.verify(client, stored.jws, installationId, now, { allowExpired: true });
    } catch (error) {
      if (!(error instanceof AuthorityDocumentRefused)) throw error;
      this.stored = null;
      log.warn("Stored authority document ignored", { installationId, reason: error.reason, error: error.message });
      return;
    }
    this.stored = null;
    // The ETag kept on disk is not signed: a writer of the file could pair an older document with the current ETag and
    // get a 304 that keeps the older one. The first read after adopting a copy sends no `If-None-Match`; only an ETag
    // the Console sent to this process is ever sent back.
    this.held = { document, etag: null };
  }

  private async verify(
    client: ConsoleApiClient,
    jws: string,
    installationId: string,
    now: number,
    options: { allowExpired?: boolean } = {},
  ): Promise<AuthorityDocument> {
    for (const refetch of [false, true]) {
      const keys = await this.currentKeys(client, now, refetch);
      try {
        // Checked against the time after the waits for the document and the keys: one that expired meanwhile is refused.
        return await verifyAuthorityDocument({ jws, keys, installationId, now: this.now(), ...options });
      } catch (error) {
        // A key the cached set lacks may be a rotation the cache has not seen: fetch the keys once more.
        if (!(error instanceof AuthorityDocumentRefused && error.reason === "unknown_key" && !refetch)) throw error;
      }
    }
    throw new AuthorityDocumentRefused("unknown_key", "The document was signed by a key the Console does not publish.");
  }

  private async currentKeys(client: ConsoleApiClient, now: number, refetch: boolean): Promise<JWK[]> {
    const cached = this.keys;
    if (
      !refetch &&
      cached &&
      cached.consoleUrl === client.consoleUrl &&
      now - cached.fetchedAt < AUTHORITY_KEYS_MAX_AGE_MS
    ) {
      return cached.keys;
    }
    const keys = publicVerificationKeys(await client.getAuthorityKeys());
    this.keys = { keys, fetchedAt: now, consoleUrl: client.consoleUrl };
    return keys;
  }

  /**
   * Call with the session's token; on `AUTH_EXPIRED`, refresh once and call again. The refreshed session is written
   * only while it is still the active one, so a `ravi login` to another account in between is never undone.
   */
  private async withRefresh<T>(
    client: ConsoleApiClient,
    credentials: CloudCredentials,
    call: (token: string) => Promise<T>,
  ): Promise<T> {
    try {
      return await call(credentials.accessToken);
    } catch (error) {
      if (!isCloudAuthError(error) || error.code !== "AUTH_EXPIRED") throw error;
    }
    const read = this.deps.readCredentials ?? readCloudCredentials;
    const stillActive = () => read(this.env)?.refreshToken === credentials.refreshToken;
    const refreshed = await refreshCredentialsForStore({
      client,
      credentials,
      write: (next, _env, options) => {
        // The login this renewal belongs to is not the active one any more: nothing is written over the active one, and the
        // renewal helper is told so it keeps the renewal (and the mark of the consumed token) instead of clearing them.
        if (!stillActive()) return RENEWAL_NOT_WRITTEN;
        // The look at the active login is made again INSIDE the store lock, right before the write (and after the check the
        // renewal itself asked for): a logout or a login to another account that lands in between is never written over.
        try {
          const answer: unknown = (this.deps.writeCredentials ?? writeCloudCredentials)(next, this.env, {
            ...options,
            validate: () => {
              options?.validate?.();
              if (!stillActive()) throw new RenewalNoLongerActive();
            },
          });
          // A writer that judged the renewal under its lock and stored nothing (the slot holds another login) says so: the
          // renewal is kept, never taken for stored.
          return answer === WRITE_NOT_STORED ? RENEWAL_NOT_WRITTEN : undefined;
        } catch (error) {
          if (!(error instanceof RenewalNoLongerActive)) throw error;
          return RENEWAL_NOT_WRITTEN;
        }
      },
      delete: () => {
        if (stillActive()) (this.deps.deleteCredentials ?? deleteCloudCredentials)(this.env);
      },
      // The removal after a refusal is decided inside the store's lock by the refused token, not by a look before it. (A
      // stand-in store of the tests keeps its own `delete`.)
      ...(this.deps.deleteCredentials
        ? {}
        : { deleteIfHolding: (token) => deleteCloudCredentialsIfHolding(token, this.env) }),
    });
    return call(refreshed.accessToken);
  }

  /**
   * The login moved to another installation (or away): what is held belongs to the old one. A write still pending for
   * it is tried once more first, so its version floor is not lost. The new installation's copy on disk is read but
   * counts for nothing until the next read verifies it against the Console's keys; the backoff starts over.
   */
  private switchInstallation(installationId: string | null): void {
    if (installationId === this.installationId) return;
    if (!this.persisted) {
      try {
        this.persist();
      } catch (error) {
        // no-cause: the login already moved; the floor of the old installation is lost, and that is said in the log.
        log.warn("Authority document of the previous login could not be written", { error: errorMessage(error) });
      }
    }
    this.installationId = installationId;
    this.held = null;
    this.persisted = true;
    this.keys = null;
    this.consecutiveFailures = 0;
    this.stored = installationId ? readStoredDocument(this.env, installationId) : null;
  }

  private failed(failure: AuthorityReadFailure): number {
    const changed = this.lastError?.code !== failure.code || this.lastError?.reason !== failure.reason;
    this.consecutiveFailures += 1;
    this.lastError = failure;
    if (changed) {
      log.warn("Authority document read failed", {
        code: failure.code,
        ...(failure.reason ? { reason: failure.reason } : {}),
        error: failure.message,
        consecutive: this.consecutiveFailures,
      });
    }
    return Math.min(AUTHORITY_POLL_INTERVAL_MS * 2 ** (this.consecutiveFailures - 1), AUTHORITY_MAX_BACKOFF_MS);
  }

  private schedule(delay: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.tickInFlight = this.tick()
        .then((next) => this.schedule(next))
        .catch((error) => {
          log.error("Authority document reader tick failed", { error: errorMessage(error) });
          this.schedule(AUTHORITY_MAX_BACKOFF_MS);
        })
        .finally(() => {
          this.tickInFlight = null;
        });
    }, delay);
  }
}

function describeFailure(error: unknown): AuthorityReadFailure {
  if (error instanceof AuthorityDocumentRefused) {
    return { code: "AUTHORITY_DOCUMENT_REFUSED", reason: error.reason, message: error.message };
  }
  if (isCloudAuthError(error)) {
    const reason = typeof error.details?.reason === "string" ? error.details.reason : undefined;
    return { code: error.code, ...(reason ? { reason } : {}), message: error.message };
  }
  return { code: "UNEXPECTED", message: errorMessage(error) };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Where the newest document of an installation is kept: next to the `ravi login` credentials, user-only. */
export function storedDocumentPath(env: NodeJS.ProcessEnv, installationId: string): string | null {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(installationId)) return null;
  return join(getCloudAuthDir(env), "authority", `${installationId}.json`);
}

function writeStoredDocument(env: NodeJS.ProcessEnv, held: Held): void {
  const path = storedDocumentPath(env, held.document.installationId);
  if (!path) return;
  writeUserOnlyFile(
    path,
    `${JSON.stringify({ v: STORED_FORMAT, jws: held.document.jws, etag: held.etag }, null, 2)}\n`,
  );
}

/**
 * The copy kept on disk, unverified: only the signed document and its ETag. A key kept next to it by format 1 is
 * ignored. The reader verifies the copy against the Console's keys before it counts for anything.
 */
function readStoredDocument(env: NodeJS.ProcessEnv, installationId: string): Stored | null {
  const path = storedDocumentPath(env, installationId);
  if (!path || !existsSync(path)) return null;
  try {
    const stored = JSON.parse(readFileSync(path, "utf8")) as { v?: unknown; jws?: unknown; etag?: unknown };
    if (!READABLE_STORED_FORMATS.includes(stored.v) || typeof stored.jws !== "string") return null;
    return { jws: stored.jws, etag: typeof stored.etag === "string" ? stored.etag : null };
  } catch (error) {
    // no-cause: an unreadable copy is no copy; the next read from the Console replaces it.
    log.warn("Stored authority document ignored", { installationId, error: errorMessage(error) });
    return null;
  }
}

/**
 * The document the daemon keeps on disk, verified now against keys fetched from the Console, for a command that runs
 * outside the daemon (the operator's terminal runs commands in its own process). Read-only: it writes nothing, and it
 * returns a document only when it verifies and has not expired. Errors (no login, no copy, a refusal, the Console out
 * of reach) are thrown with their reason.
 */
export async function readVerifiedStoredAuthorityDocument(
  deps: Pick<AuthorityReaderDeps, "env" | "now" | "fetch" | "readCredentials"> = {},
): Promise<AuthorityDocument> {
  const env = deps.env ?? process.env;
  const credentials = (deps.readCredentials ?? readCloudCredentials)(env);
  if (!credentials?.installationId) {
    throw new AuthorityDocumentRefused("wrong_installation", "No ravi login session on this machine.");
  }
  const stored = readStoredDocument(env, credentials.installationId);
  if (!stored) {
    throw new AuthorityDocumentRefused("malformed", "The daemon keeps no copy of the authority document yet.");
  }
  const client = new ConsoleApiClient({
    consoleUrl: credentials.consoleUrl,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    timeoutMs: AUTHORITY_REQUEST_TIMEOUT_MS,
    actorContact: () => null,
  });
  const keys = publicVerificationKeys(await client.getAuthorityKeys());
  return verifyAuthorityDocument({
    jws: stored.jws,
    keys,
    installationId: credentials.installationId,
    now: (deps.now ?? Date.now)(),
  });
}

let singleton: AuthorityDocumentReader | null = null;

export async function startAuthorityDocumentReader(): Promise<void> {
  singleton ??= new AuthorityDocumentReader();
  await singleton.start();
}

export async function stopAuthorityDocumentReader(): Promise<void> {
  if (!singleton) return;
  await singleton.stop();
  singleton = null;
}

/** What the daemon's reader holds and how its last reads went; `null` outside the daemon. */
export function authorityDocumentReaderStatus(): AuthorityReaderStatus | null {
  return singleton?.status() ?? null;
}
