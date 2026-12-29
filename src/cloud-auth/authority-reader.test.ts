import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AUTHORITY_MAX_BACKOFF_MS,
  AUTHORITY_POLL_INTERVAL_MS,
  AuthorityDocumentReader,
  readVerifiedStoredAuthorityDocument,
  storedDocumentPath,
} from "./authority-reader.js";
import {
  seconds,
  signTestDocument,
  testContent,
  testSigner,
  TEST_INSTALLATION,
  type TestSigner,
} from "./authority-test-helpers.js";
import { readAuthorityStatus } from "./authority-status.js";
import {
  forgetProcessMemoryForTests,
  forgetUnstoredRenewal,
  isRefreshUncertain,
  unstoredRenewalOf,
} from "./refresh-uncertain.js";
import { readCloudCredentialsForUser, writeCloudCredentials } from "./storage.js";
import type { CloudCredentials } from "./types.js";

const START = Date.parse("2026-11-28T15:00:00Z");
const CONSOLE = "https://console.test";

let signer: TestSigner;
let rotated: TestSigner;

beforeAll(async () => {
  signer = await testSigner("key-1");
  rotated = await testSigner("key-2");
});

type Served = { status: number; body?: unknown; etag?: string };

/** A Console that serves one document (or an error) and its keys, and records what the daemon sent. */
class FakeConsole {
  document: Served = { status: 503, body: { error: { code: "SERVER_UNAVAILABLE" } } };
  keys: Array<{ keys: unknown[] }> = [];
  keyReads = 0;
  documentRequests: Array<{ authorization: string | null; ifNoneMatch: string | null; actor: string | null }> = [];
  refreshes = 0;
  expireToken: string | null = null;
  /** Runs while the document request is in flight (time passing, a slow Console). */
  onDocument: (() => void | Promise<void>) | null = null;
  /** Answers the document request with this response instead of the served document. */
  documentOverride: (() => Response) | null = null;

  async serve(jws: string, etag: string) {
    this.document = { status: 200, body: { document: jws, version: 1, epoch: 1 }, etag };
  }

  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const path = new URL(url).pathname;
    const headers = new Headers(init?.headers);
    if (path === "/api/cli/authority/jwks") {
      const keys = this.keys[Math.min(this.keyReads, this.keys.length - 1)] ?? { keys: [] };
      this.keyReads += 1;
      return Response.json(keys);
    }
    if (path === "/api/cli/auth/refresh") {
      this.refreshes += 1;
      return Response.json({ accessToken: "token-2", refreshToken: "refresh-2", accessTokenExpiresAt: null });
    }
    if (path === "/api/cli/authority/document") {
      const authorization = headers.get("authorization");
      this.documentRequests.push({
        authorization,
        ifNoneMatch: headers.get("if-none-match"),
        actor: headers.get("x-ravi-actor-contact"),
      });
      if (this.expireToken && authorization === `Bearer ${this.expireToken}`) {
        return Response.json({ error: { code: "AUTH_EXPIRED", message: "expired" } }, { status: 401 });
      }
      await this.onDocument?.();
      if (this.documentOverride) return this.documentOverride();
      const served = this.document;
      if (served.etag && headers.get("if-none-match") === served.etag) return new Response(null, { status: 304 });
      return Response.json(served.body, { status: served.status, headers: served.etag ? { ETag: served.etag } : {} });
    }
    return new Response("not found", { status: 404 });
  };
}

let stateDir: string;
let clock: number;
let fakeConsole: FakeConsole;
let credentials: CloudCredentials | null;
let written: CloudCredentials[];

function credentialsFor(installationId: string): CloudCredentials {
  return {
    version: 1,
    consoleUrl: CONSOLE,
    installationId,
    accessToken: "token-1",
    refreshToken: "refresh-1",
    accessTokenExpiresAt: null,
    scopes: [],
    createdAt: "2026-11-28T00:00:00Z",
    updatedAt: "2026-11-28T00:00:00Z",
  };
}

function reader(overrides: Partial<ConstructorParameters<typeof AuthorityDocumentReader>[0]> = {}) {
  return new AuthorityDocumentReader({
    env: { RAVI_STATE_DIR: stateDir },
    now: () => clock,
    fetch: fakeConsole.fetch,
    readCredentials: () => credentials,
    writeCredentials: (next) => {
      written.push(next);
    },
    deleteCredentials: () => {
      credentials = null;
    },
    ...overrides,
  });
}

function sign(input: { version: number; epoch?: number; with?: TestSigner; content?: Record<string, unknown> }) {
  return signTestDocument(input.with ?? signer, {
    version: input.version,
    epoch: input.epoch,
    issuedAt: seconds(clock),
    content: input.content,
  });
}

let previousStateDir: string | undefined;
let processStateDir = "";

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "ravi-authority-reader-"));
  // What this process remembers about a renewal that was not stored (the mark of its consumed token, the renewal itself) goes to a
  // state directory of its own, apart from the one the tests give the reader: the process default stays empty, as it was.
  processStateDir = mkdtempSync(join(tmpdir(), "ravi-authority-process-"));
  previousStateDir = process.env.RAVI_STATE_DIR;
  process.env.RAVI_STATE_DIR = processStateDir;
  clock = START;
  fakeConsole = new FakeConsole();
  fakeConsole.keys = [{ keys: [signer.jwk] }];
  credentials = credentialsFor(TEST_INSTALLATION);
  written = [];
});

afterEach(() => {
  forgetProcessMemoryForTests();
  if (previousStateDir === undefined) delete process.env.RAVI_STATE_DIR;
  else process.env.RAVI_STATE_DIR = previousStateDir;
  rmSync(processStateDir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

describe("AuthorityDocumentReader", () => {
  test("keeps a verified document, on disk too, and re-reads it with If-None-Match", async () => {
    const subject = reader();
    await fakeConsole.serve(await sign({ version: 3 }), '"3.a"');
    expect(await subject.tick()).toBe(AUTHORITY_POLL_INTERVAL_MS);
    expect(subject.status().document?.version).toBe(3);
    const path = storedDocumentPath({ RAVI_STATE_DIR: stateDir }, TEST_INSTALLATION)!;
    expect(JSON.parse(readFileSync(path, "utf8")).etag).toBe('"3.a"');

    clock += AUTHORITY_POLL_INTERVAL_MS;
    expect(await subject.tick()).toBe(AUTHORITY_POLL_INTERVAL_MS);
    expect(fakeConsole.documentRequests.map((request) => request.ifNoneMatch)).toEqual([null, '"3.a"']);
    expect(subject.status()).toMatchObject({ lastSuccessAt: clock, consecutiveFailures: 0 });
  });

  test("reads for the installation: the session's token, never a turn's author", async () => {
    await fakeConsole.serve(await sign({ version: 1 }), '"1.a"');
    await reader().tick();
    expect(fakeConsole.documentRequests).toEqual([{ authorization: "Bearer token-1", ifNoneMatch: null, actor: null }]);
  });

  test("an older version after a newer one is refused and the newer one stays", async () => {
    const subject = reader();
    await fakeConsole.serve(await sign({ version: 5 }), '"5.a"');
    await subject.tick();
    await fakeConsole.serve(await sign({ version: 4 }), '"4.a"');
    expect(await subject.tick()).toBe(AUTHORITY_POLL_INTERVAL_MS);
    expect(subject.status()).toMatchObject({
      document: { version: 5 },
      consecutiveFailures: 1,
      lastError: { code: "AUTHORITY_DOCUMENT_REFUSED", reason: "older_version" },
    });
  });

  test("a per-person document is refused and nothing is kept", async () => {
    const subject = reader();
    await fakeConsole.serve(await sign({ version: 2, content: testContent({ subject: "user-1" }) }), '"2.a"');
    await subject.tick();
    expect(subject.status()).toMatchObject({ document: null, lastError: { reason: "subject_document" } });
    expect(existsSync(storedDocumentPath({ RAVI_STATE_DIR: stateDir }, TEST_INSTALLATION)!)).toBe(false);
  });

  test("a 402 from the Console fails the read with the local message: nothing the Console wrote is kept or logged", async () => {
    const marker = "AUTHORITY_402_BODY_MARKER_K3";
    const subject = reader();
    fakeConsole.document = { status: 402, body: { message: `${marker} billing`, error: { code: "PAYLOAD_INVALID" } } };
    await subject.tick();
    const failure = subject.status().lastError;
    expect(failure?.code).toBe("CONSOLE_PAYMENT_REQUIRED");
    expect(failure?.message).toBe("The Console refused the request with HTTP 402 (a plan, payment or project limit).");
    expect(JSON.stringify(subject.status())).not.toContain(marker);
  });

  test("a 402 whose body is cut after the headers is still the payment refusal, not an unexpected failure", async () => {
    const subject = reader();
    fakeConsole.documentOverride = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("CUT_BODY_MARKER"));
          },
        }),
        { status: 402 },
      );
    await subject.tick();
    const failure = subject.status().lastError;
    expect(failure?.code).toBe("CONSOLE_PAYMENT_REQUIRED");
    expect(JSON.stringify(subject.status())).not.toContain("CUT_BODY_MARKER");
  });

  test("after a restart, the copy on disk keeps the version floor even once it has expired", async () => {
    await fakeConsole.serve(await sign({ version: 8 }), '"8.a"');
    await reader().tick();

    clock += 2 * 60 * 60 * 1000;
    const restarted = reader();
    await fakeConsole.serve(await sign({ version: 6 }), '"6.a"');
    await restarted.tick();
    expect(restarted.status()).toMatchObject({
      document: null,
      held: { version: 8 },
      lastError: { reason: "older_version" },
    });

    await fakeConsole.serve(await sign({ version: 2, epoch: 2 }), '"2.b"');
    await restarted.tick();
    expect(restarted.status().document).toMatchObject({ version: 2, epoch: 2 });
  });

  test("after a restart, a restore is accepted only above the epoch the version it replaces served", async () => {
    // The numbers of the standalone way back (deploy/standalone/README.md, Upgrade): the version being left served
    // version 8 at epoch 40000000; a restore at the epoch of the Unix time in minutes is refused, one above is accepted.
    await fakeConsole.serve(await sign({ version: 8, epoch: 40_000_000 }), '"8.b"');
    await reader().tick();

    clock += 2 * 60 * 60 * 1000;
    const restarted = reader();
    await fakeConsole.serve(await sign({ version: 7, epoch: 29_975_489 }), '"7.c"');
    await restarted.tick();
    expect(restarted.status()).toMatchObject({
      document: null,
      held: { version: 8, epoch: 40_000_000 },
      lastError: { reason: "older_version" },
    });

    await fakeConsole.serve(await sign({ version: 7, epoch: 40_000_001 }), '"7.d"');
    await restarted.tick();
    expect(restarted.status().document).toMatchObject({ version: 7, epoch: 40_000_001 });
  });

  test("a copy on disk signed by a key the Console does not publish is ignored, even with that key in the file", async () => {
    await fakeConsole.serve(await sign({ version: 8 }), '"8.a"');
    await reader().tick();
    const path = storedDocumentPath({ RAVI_STATE_DIR: stateDir }, TEST_INSTALLATION)!;
    // A writer of the state directory plants its own key and a document it signed, fresh and of a high version,
    // in the format that used to keep the verifying key next to the document.
    const forged = await sign({ version: 99, with: rotated });
    writeFileSync(path, JSON.stringify({ v: 1, jws: forged, etag: '"99.x"', key: rotated.jwk }));

    const restarted = reader();
    await fakeConsole.serve(await sign({ version: 9 }), '"9.a"');
    await restarted.tick();
    expect(restarted.status()).toMatchObject({ document: { version: 9 }, consecutiveFailures: 0 });
    expect(fakeConsole.documentRequests.at(-1)?.ifNoneMatch).toBeNull();
  });

  test("after a restart, the copy on disk counts for nothing until the Console's keys are fetched", async () => {
    await fakeConsole.serve(await sign({ version: 8 }), '"8.a"');
    await reader().tick();

    const serve = fakeConsole.fetch;
    let keysAvailable = false;
    const fetchWithKeysDown = async (url: string, init?: RequestInit) => {
      if (new URL(url).pathname === "/api/cli/authority/jwks" && !keysAvailable) {
        return Response.json({ error: "authority_not_configured" }, { status: 503 });
      }
      return serve(url, init);
    };
    const subject = reader({ fetch: fetchWithKeysDown });
    await subject.tick();
    expect(subject.status()).toMatchObject({ document: null, held: null, consecutiveFailures: 1 });

    keysAvailable = true;
    await subject.tick();
    expect(subject.status()).toMatchObject({ document: { version: 8 }, consecutiveFailures: 0 });
    // Adopted from disk, then confirmed by a full read: the ETag kept on disk is never sent.
    expect(fakeConsole.documentRequests.at(-1)?.ifNoneMatch).toBeNull();
    // From then on, the ETag the Console sent to this process.
    clock += 30_000;
    await subject.tick();
    expect(fakeConsole.documentRequests.at(-1)?.ifNoneMatch).toBe('"8.a"');
  });

  test("an older document kept on disk with the current ETag gets no 304: the Console's document replaces it", async () => {
    await fakeConsole.serve(await sign({ version: 5 }), '"5.a"');
    await reader().tick();
    const path = storedDocumentPath({ RAVI_STATE_DIR: stateDir }, TEST_INSTALLATION)!;
    const older = JSON.parse(readFileSync(path, "utf8"));
    // The Console moves on to version 6; a writer of the file pairs version 5 with version 6's ETag.
    await fakeConsole.serve(await sign({ version: 6 }), '"6.a"');
    writeFileSync(path, JSON.stringify({ ...older, etag: '"6.a"' }));

    const restarted = reader();
    await restarted.tick();
    expect(fakeConsole.documentRequests.at(-1)?.ifNoneMatch).toBeNull();
    expect(restarted.status().document?.version).toBe(6);
  });

  test("an expired token is refreshed once; the refreshed session is written only while it is still active", async () => {
    fakeConsole.expireToken = "token-1";
    await fakeConsole.serve(await sign({ version: 1 }), '"1.a"');
    const subject = reader();
    await subject.tick();
    expect(subject.status().document?.version).toBe(1);
    expect(fakeConsole.documentRequests.map((request) => request.authorization)).toEqual([
      "Bearer token-1",
      "Bearer token-2",
    ]);
    expect(written.map((next) => next.accessToken)).toEqual(["token-2"]);
  });

  test("a ravi login to another account during the refresh is never overwritten", async () => {
    fakeConsole.expireToken = "token-1";
    await fakeConsole.serve(await sign({ version: 1 }), '"1.a"');
    const serve = fakeConsole.fetch;
    fakeConsole.fetch = async (url, init) => {
      if (new URL(url).pathname === "/api/cli/auth/refresh") {
        credentials = { ...credentialsFor(TEST_INSTALLATION), refreshToken: "someone-else" };
      }
      return serve(url, init);
    };
    await reader().tick();
    expect(fakeConsole.refreshes).toBe(1);
    expect(written).toEqual([]);
  });

  test("the active-login look is made again inside the store lock, through the check the writer is handed (N16, the daemon's writer)", async () => {
    fakeConsole.expireToken = "token-1";
    await fakeConsole.serve(await sign({ version: 1 }), '"1.a"');
    let validateRan = false;
    // The writer stands for the store's: it runs the check it is handed inside its lock, before storing. A logout lands right
    // before that check (after the look that precedes the write).
    const writeCredentials = (next: CloudCredentials, _env: NodeJS.ProcessEnv, options?: { validate?: () => void }) => {
      credentials = null;
      validateRan = options?.validate !== undefined;
      options?.validate?.();
      written.push(next);
    };
    await reader({ writeCredentials }).tick();
    expect(validateRan).toBe(true);
    expect(fakeConsole.refreshes).toBe(1);
    // Logged out stays logged out: the renewal was dropped, nothing stored, and the tick did not fail on it.
    expect(written).toEqual([]);
  });

  test("N24: a renewal that was not written because the login is no longer the active one is kept, and the consumed token is held back", async () => {
    fakeConsole.expireToken = "token-1";
    await fakeConsole.serve(await sign({ version: 1 }), '"1.a"');
    const consumed = credentials?.refreshToken ?? "";
    expect(consumed).not.toBe("");
    try {
      // Another account became the active one before the writer looked (the look before the write already fails).
      const writeCredentials = (next: CloudCredentials) => {
        written.push(next);
      };
      const other = { ...credentialsFor(TEST_INSTALLATION), refreshToken: "refresh-of-another-account" };
      const first = credentials;
      await reader({
        writeCredentials,
        readCredentials: () => (fakeConsole.refreshes >= 1 ? other : first),
      }).tick();
      expect(written).toEqual([]);
      // The renewal is kept for the day that login is the saved one, and the consumed token is not sent again.
      expect(unstoredRenewalOf<CloudCredentials>(consumed)?.accessToken).toBe("token-2");
      expect(isRefreshUncertain(consumed)).toBe(true);
    } finally {
      forgetUnstoredRenewal(consumed);
    }
  });

  test("SEC-N2: a writer that answers that it stored nothing (the slot holds another login) keeps the renewal and holds the consumed token back: never a renewal taken for stored", async () => {
    fakeConsole.expireToken = "token-1";
    await fakeConsole.serve(await sign({ version: 1 }), '"1.a"');
    const consumed = credentials?.refreshToken ?? "";
    try {
      // The store's writer judged the renewal under its lock and stored nothing: it answers the marker (as the real one does).
      const writeCredentials = () => "renewal-not-written" as unknown as void;
      await reader({ writeCredentials }).tick();
      expect(written).toEqual([]);
      expect(unstoredRenewalOf<CloudCredentials>(consumed)?.accessToken).toBe("token-2");
      expect(isRefreshUncertain(consumed)).toBe(true);
    } finally {
      forgetUnstoredRenewal(consumed);
    }
  });

  test("the daemon's writer stores a legitimate renewal through the check it is handed", async () => {
    fakeConsole.expireToken = "token-1";
    await fakeConsole.serve(await sign({ version: 1 }), '"1.a"');
    let validateRan = false;
    const writeCredentials = (next: CloudCredentials, _env: NodeJS.ProcessEnv, options?: { validate?: () => void }) => {
      validateRan = options?.validate !== undefined;
      options?.validate?.();
      written.push(next);
    };
    await reader({ writeCredentials }).tick();
    expect(validateRan).toBe(true);
    expect(written.map((next) => next.accessToken)).toEqual(["token-2"]);
  });

  test("B10: a refused renewal removes the refused login through the store's own conditional removal: another account saved during the refresh is never the one removed", async () => {
    fakeConsole.expireToken = "token-1";
    await fakeConsole.serve(await sign({ version: 1 }), '"1.a"');
    const env = { RAVI_STATE_DIR: stateDir, RAVI_CLOUD_AUTH_BACKEND: "file" };
    const account = (id: string, refreshToken: string): CloudCredentials => ({
      ...credentialsFor(TEST_INSTALLATION),
      refreshToken,
      user: { id, email: `${id}@example.test` },
    });
    const held = account("user-a", "refresh-a");
    writeCloudCredentials(held, env);
    credentials = held;
    const serve = fakeConsole.fetch;
    fakeConsole.fetch = async (url, init) => {
      if (new URL(url).pathname === "/api/cli/auth/refresh") {
        // `ravi login` of another account lands while the renewal is out, then the Console refuses the renewal of A.
        writeCloudCredentials(account("user-b", "refresh-b"), env);
        return Response.json({ error: { code: "AUTH_EXPIRED", message: "revoked" } }, { status: 401 });
      }
      return serve(url, init);
    };
    // No stand-in for the store's removal: the reader uses the real one, so the check is inside the store's lock.
    await new AuthorityDocumentReader({
      env,
      now: () => clock,
      fetch: fakeConsole.fetch,
      readCredentials: () => credentials,
      writeCredentials: undefined,
    }).tick();
    expect(readCloudCredentialsForUser("user-a", env)).toBeNull();
    expect(readCloudCredentialsForUser("user-b", env)?.refreshToken).toBe("refresh-b");
  });

  test("a rotated key is fetched again once", async () => {
    fakeConsole.keys = [{ keys: [signer.jwk] }, { keys: [signer.jwk, rotated.jwk] }];
    const subject = reader();
    await fakeConsole.serve(await sign({ version: 1 }), '"1.a"');
    await subject.tick();
    await fakeConsole.serve(await sign({ version: 2, with: rotated }), '"2.a"');
    await subject.tick();
    expect(subject.status().document).toMatchObject({ version: 2, kid: "key-2" });
    expect(fakeConsole.keyReads).toBe(2);
  });

  test("failures keep what is held and back off up to five minutes", async () => {
    const subject = reader();
    await fakeConsole.serve(await sign({ version: 1 }), '"1.a"');
    await subject.tick();
    fakeConsole.document = {
      status: 503,
      body: {
        error: { code: "SERVER_UNAVAILABLE", message: "no key", details: { reason: "authority_not_configured" } },
      },
    };
    const delays: number[] = [];
    for (let i = 0; i < 6; i += 1) delays.push(await subject.tick());
    expect(delays).toEqual([30_000, 60_000, 120_000, 240_000, AUTHORITY_MAX_BACKOFF_MS, AUTHORITY_MAX_BACKOFF_MS]);
    expect(subject.status()).toMatchObject({
      document: { version: 1 },
      consecutiveFailures: 6,
      lastError: { code: "SERVER_UNAVAILABLE", reason: "authority_not_configured" },
    });
  });

  test("without a ravi login there is nothing to read; a login to another installation drops what was held", async () => {
    const subject = reader();
    await fakeConsole.serve(await sign({ version: 1 }), '"1.a"');
    await subject.tick();

    credentials = credentialsFor("44444444-4444-4444-8444-444444444444");
    await subject.tick();
    expect(subject.status()).toMatchObject({
      installationId: "44444444-4444-4444-8444-444444444444",
      document: null,
      held: null,
      lastError: { reason: "wrong_installation" },
    });

    credentials = null;
    await subject.tick();
    expect(subject.status()).toMatchObject({ installationId: null, lastError: { code: "AUTH_REQUIRED" } });
  });

  test("without a ravi login the reader looks again every 30 seconds, so a new login is read soon", async () => {
    credentials = null;
    const subject = reader();
    const delays = [await subject.tick(), await subject.tick(), await subject.tick()];
    expect(delays).toEqual([AUTHORITY_POLL_INTERVAL_MS, AUTHORITY_POLL_INTERVAL_MS, AUTHORITY_POLL_INTERVAL_MS]);
    expect(fakeConsole.documentRequests).toEqual([]);
  });

  test("a write still pending is tried again before the login moves to another installation", async () => {
    const subject = reader();
    const blocked = join(stateDir, "cloud-auth", "authority");
    mkdirSync(join(stateDir, "cloud-auth"), { recursive: true });
    writeFileSync(blocked, "");
    await fakeConsole.serve(await sign({ version: 3 }), '"3.a"');
    await subject.tick();
    expect(subject.status()).toMatchObject({ document: { version: 3 }, consecutiveFailures: 1 });

    rmSync(blocked);
    credentials = credentialsFor("44444444-4444-4444-8444-444444444444");
    await subject.tick();
    const path = storedDocumentPath({ RAVI_STATE_DIR: stateDir }, TEST_INSTALLATION)!;
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ v: 2, etag: '"3.a"' });
    expect(JSON.parse(readFileSync(path, "utf8")).key).toBeUndefined();
  });

  test("a document that expires while it is being read is refused", async () => {
    const subject = reader();
    // Ten seconds left when the Console signs it; the read takes twenty.
    const jws = await signTestDocument(signer, { version: 1, issuedAt: seconds(clock) - 3590 });
    await fakeConsole.serve(jws, '"1.a"');
    fakeConsole.onDocument = () => {
      clock += 20_000;
    };
    await subject.tick();
    expect(subject.status()).toMatchObject({ held: null, lastError: { reason: "expired" } });
    expect(existsSync(storedDocumentPath({ RAVI_STATE_DIR: stateDir }, TEST_INSTALLATION)!)).toBe(false);
  });

  test("expiry is checked again after the signature check, right before the document is kept", async () => {
    // Each reading of the clock moves it one second. Readings: the tick, the verification, the check before the
    // commit. The document expires at the third: the verification accepts it, the last check refuses it.
    let readings = 0;
    const subject = reader({ now: () => START + 1000 * ++readings });
    const jws = await signTestDocument(signer, {
      version: 1,
      issuedAt: seconds(START) - 3597,
      expiresAt: seconds(START) + 3,
    });
    await fakeConsole.serve(jws, '"1.a"');
    await subject.tick();
    expect(subject.status()).toMatchObject({ held: null, lastError: { reason: "expired" } });
    expect(existsSync(storedDocumentPath({ RAVI_STATE_DIR: stateDir }, TEST_INSTALLATION)!)).toBe(false);
  });

  test("a failed write to disk fails the read and is retried until it lands, also on a 304", async () => {
    const subject = reader();
    const path = storedDocumentPath({ RAVI_STATE_DIR: stateDir }, TEST_INSTALLATION)!;
    // A file where the directory should be: the write fails.
    mkdirSync(join(stateDir, "cloud-auth"), { recursive: true });
    writeFileSync(join(stateDir, "cloud-auth", "authority"), "");
    await fakeConsole.serve(await sign({ version: 3 }), '"3.a"');
    await subject.tick();
    expect(subject.status()).toMatchObject({ document: { version: 3 }, consecutiveFailures: 1 });
    expect(existsSync(path)).toBe(false);

    rmSync(join(stateDir, "cloud-auth", "authority"));
    await subject.tick();
    expect(fakeConsole.documentRequests.at(-1)?.ifNoneMatch).toBe('"3.a"');
    expect(subject.status()).toMatchObject({ consecutiveFailures: 0, lastError: null });
    expect(JSON.parse(readFileSync(path, "utf8")).etag).toBe('"3.a"');
  });

  test("stopping does not wait on a Console that does not answer", async () => {
    let called: () => void = () => {};
    const requested = new Promise<void>((resolve) => {
      called = resolve;
    });
    const subject = reader({
      firstReadDelayMs: 0,
      stopWaitMs: 50,
      fetch: () => {
        called();
        return new Promise<Response>(() => {});
      },
    });
    await subject.start();
    await requested;
    const started = performance.now();
    await subject.stop();
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("after every read the status for `ravi authority status` is written, a failed read included", async () => {
    const subject = reader();
    const env = { RAVI_STATE_DIR: stateDir };
    await fakeConsole.serve(await sign({ version: 4 }), '"4.a"');
    await subject.tick();
    expect(readAuthorityStatus(env, clock)).toMatchObject({
      state: "current",
      record: { document: { version: 4, people: 1 }, consecutiveFailures: 0, lastSuccessAt: clock },
    });

    fakeConsole.document = { status: 503, body: { error: { code: "SERVER_UNAVAILABLE", message: "down" } } };
    clock += 30_000;
    await subject.tick();
    expect(readAuthorityStatus(env, clock)).toMatchObject({
      state: "current",
      record: { consecutiveFailures: 1, lastError: { code: "SERVER_UNAVAILABLE" }, writtenAt: clock },
    });
  });

  test("outside the daemon, the copy it keeps is read only once it verifies against the Console's keys now", async () => {
    await fakeConsole.serve(await sign({ version: 5 }), '"5.a"');
    await reader().tick();
    const outside = {
      env: { RAVI_STATE_DIR: stateDir },
      now: () => clock,
      fetch: fakeConsole.fetch,
      readCredentials: () => credentials,
    };
    expect((await readVerifiedStoredAuthorityDocument(outside)).version).toBe(5);

    // A copy signed by a key of its own, with that key in the file, is refused.
    const path = storedDocumentPath({ RAVI_STATE_DIR: stateDir }, TEST_INSTALLATION)!;
    writeFileSync(
      path,
      JSON.stringify({ v: 1, jws: await sign({ version: 99, with: rotated }), etag: null, key: rotated.jwk }),
    );
    await expect(readVerifiedStoredAuthorityDocument(outside)).rejects.toMatchObject({ reason: "unknown_key" });

    // An expired copy is no document.
    await reader().tick();
    clock += 2 * 60 * 60 * 1000;
    await expect(readVerifiedStoredAuthorityDocument(outside)).rejects.toMatchObject({ reason: "expired" });
  });
});
