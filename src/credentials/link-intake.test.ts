import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { chmodSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseSlackSecretPayload } from "../channels/slack/credentials.js";
import { getDb } from "../router/router-db.js";
import { RaviEnvFileError } from "../runtime/ravi-env-file.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { closeCredentialsDb } from "./store.js";
import { authorizeIntakeHandoff } from "./intake-authorization.js";
import {
  bindIntakeView,
  claimIntakeRequest,
  claimLinkIntakeRequest,
  closeLinkIntakeRequest,
  createIntakeRequest,
  getIntakeRequest,
  IntakeError,
  storeIntakeSecret,
  type IntakeMetadata,
  type IntakeRequest,
} from "./intake.js";
import {
  LINK_INTAKE_HKDF_INFO,
  linkIntakeFields,
  linkIntakeKeyFingerprint,
  linkIntakeUrl,
  linkSecretFromPlaintext,
  openLinkEnvelope,
  authorizeLinkIntake,
  openLinkIntake,
  reconcileLinkIntake,
  sweepLinkIntakeKeys,
  type LinkIntakeConsole,
  type LinkIntakeEnvelope,
} from "./link-intake.js";

const RECIPIENT = "contact_luis";
const CONSOLE_USER = "user_console_luis";

let stateDir: string;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-link-intake-test-");
  closeCredentialsDb();
});

afterEach(async () => {
  closeCredentialsDb();
  await cleanupIsolatedRaviState(stateDir);
});

function linkMetadata(extra: Partial<IntakeMetadata> = {}): IntakeMetadata {
  return {
    target: "connection:omie:convit-pedidos",
    delivery: "link",
    recipientContactId: RECIPIENT,
    issuerAgentId: "assistant",
    issuerSessionKey: "agent:assistant:whatsapp:dm:luis",
    reason: "Ler pedidos do Omie",
    backend: "file",
    scopes: [],
    ...extra,
  };
}

/** What the Console page does in the browser, with the same WebCrypto calls. */
async function browserSeal(requestId: string, publicKeyB64: string, plaintext: string): Promise<LinkIntakeEnvelope> {
  const subtle = globalThis.crypto.subtle;
  const recipientKey = await subtle.importKey(
    "raw",
    Buffer.from(publicKeyB64, "base64url"),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ephemeral = (await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const shared = await subtle.deriveBits({ name: "ECDH", public: recipientKey }, ephemeral.privateKey, 256);
  const hkdfKey = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const aesKey = await subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new TextEncoder().encode(requestId),
      info: new TextEncoder().encode(LINK_INTAKE_HKDF_INFO),
    },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(requestId) },
    aesKey,
    new TextEncoder().encode(plaintext),
  );
  const epk = await subtle.exportKey("raw", ephemeral.publicKey);
  return {
    epk: Buffer.from(epk).toString("base64url"),
    iv: Buffer.from(iv).toString("base64url"),
    ct: Buffer.from(ct).toString("base64url"),
  };
}

function fakeConsole(state: {
  publicKey?: string;
  envelope?: LinkIntakeEnvelope;
  submittedBy?: string;
  agentId?: string;
  consoleFingerprint?: string;
  created?: number;
  status?: "open" | "submitted" | "expired" | "consumed";
  completes: Array<{ status: string; code?: string }>;
  createError?: Error;
}): LinkIntakeConsole {
  return {
    async create(input) {
      if (state.createError) throw state.createError;
      state.publicKey = input.publicKey;
      state.agentId = input.agentId;
      state.created = (state.created ?? 0) + 1;
      expect(input.recipientConsoleUserId).toBe(CONSOLE_USER);
      expect(JSON.stringify(input)).not.toContain("app_secret_value");
      return {
        url: `https://console.ravi.bot/credential/tok-${input.requestId}`,
        expiresAt: input.expiresAt,
        keyFingerprint: state.consoleFingerprint ?? linkIntakeKeyFingerprint(input.publicKey),
      };
    },
    async fetch() {
      return {
        status: state.status ?? (state.envelope ? "submitted" : "open"),
        ...(state.envelope ? { envelope: state.envelope } : {}),
        ...(state.submittedBy ? { submittedByConsoleUserId: state.submittedBy } : {}),
      };
    },
    async complete(_id, result) {
      state.completes.push(result);
    },
  };
}

function keyPathFor(id: string): string {
  return join(stateDir, "credential-intakes-test", `${id}.key`);
}

async function opened(state: Parameters<typeof fakeConsole>[0]): Promise<IntakeRequest> {
  const request = createIntakeRequest(linkMetadata());
  await openLinkIntake(request, {
    console: fakeConsole(state),
    consoleUserForContact: (id) => (id === RECIPIENT ? CONSOLE_USER : null),
    installationOwner: () => CONSOLE_USER,
    keyPath: keyPathFor,
  });
  return request;
}

/** Authority and ownership hold unless a test says otherwise. */
const live = { installationOwner: () => CONSOLE_USER, authorize: () => true };

const omiePlaintext = JSON.stringify({ fields: { app_key: "app_key_value_123", app_secret: "app_secret_value" } });

describe("link credential intake", () => {
  it("keeps the request channel-neutral: a link request carries no chat coordinate", () => {
    expect(() => createIntakeRequest(linkMetadata({ accountId: "slack-test" }))).toThrow("INTAKE_METADATA_INVALID");
    expect(() => createIntakeRequest(linkMetadata({ recipientContactId: undefined }))).toThrow(
      "INTAKE_METADATA_INVALID",
    );
    expect(() =>
      createIntakeRequest({ target: "env:ANTHROPIC_API_KEY", delivery: "slack", reason: "x" } as IntakeMetadata),
    ).toThrow("INTAKE_METADATA_INVALID");
  });

  it("a Slack binding cannot claim a link request", () => {
    const request = createIntakeRequest(linkMetadata());
    expect(() =>
      // Coordinates equal to the link row's (none): only the delivery guard refuses.
      claimIntakeRequest(request.id, {
        accountId: undefined as unknown as string,
        teamId: undefined as unknown as string,
        userId: undefined as unknown as string,
        actorContactId: RECIPIENT,
        viewId: "V1",
      }),
    ).toThrow("INTAKE_BINDING_MISMATCH");
    expect(() =>
      bindIntakeView(
        request.id,
        {
          accountId: undefined as unknown as string,
          teamId: undefined as unknown as string,
          userId: undefined as unknown as string,
          actorContactId: RECIPIENT,
        },
        "V1",
      ),
    ).toThrow("INTAKE_BINDING_MISMATCH");
  });

  it("only the recipient contact can claim a link request, and only once", () => {
    const request = createIntakeRequest(linkMetadata());
    expect(() => claimLinkIntakeRequest(request.id, "contact_someone_else")).toThrow("INTAKE_BINDING_MISMATCH");
    expect(() => claimLinkIntakeRequest(request.id, "")).toThrow("INTAKE_BINDING_MISMATCH");
    expect(claimLinkIntakeRequest(request.id, RECIPIENT).status).toBe("pending");
    expect(() => claimLinkIntakeRequest(request.id, RECIPIENT)).toThrow("INTAKE_ALREADY_USED");
  });

  it("decrypts what the browser sealed and stores it once, as the store expects", async () => {
    const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
    const request = await opened(state);
    const keyPath = keyPathFor(request.id);
    expect(existsSync(keyPath)).toBe(true);
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    state.envelope = await browserSeal(request.id, state.publicKey!, omiePlaintext);
    state.submittedBy = CONSOLE_USER;
    const stored: string[] = [];
    const outcome = await reconcileLinkIntake(request.id, {
      ...live,
      console: fakeConsole(state),
      consoleUserForContact: () => CONSOLE_USER,
      keyPath: keyPathFor,
      store: async (_claimed, secret) => {
        stored.push(secret);
        return { fingerprint: "c".repeat(64), daemonReloadRequired: false };
      },
    });
    expect(outcome.status).toBe("stored");
    expect(stored).toEqual([JSON.stringify({ app_key: "app_key_value_123", app_secret: "app_secret_value" })]);
    expect(state.completes).toEqual([{ status: "stored" }]);
    expect(existsSync(keyPath)).toBe(false);
    expect(getIntakeRequest(request.id)?.actorContactId).toBe(RECIPIENT);
  });

  it("refuses an envelope submitted by another Console account and never reads it", async () => {
    const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
    const request = await opened(state);
    state.envelope = await browserSeal(request.id, state.publicKey!, omiePlaintext);
    state.submittedBy = "user_someone_else";
    let storeCalled = false;
    await expect(
      reconcileLinkIntake(request.id, {
        ...live,
        console: fakeConsole(state),
        consoleUserForContact: () => CONSOLE_USER,
        keyPath: keyPathFor,
        store: async () => {
          storeCalled = true;
          return { fingerprint: "c".repeat(64), daemonReloadRequired: false };
        },
      }),
    ).rejects.toMatchObject({ code: "INTAKE_BINDING_MISMATCH" });
    expect(storeCalled).toBe(false);
    expect(existsSync(keyPathFor(request.id))).toBe(false);
    expect(getIntakeRequest(request.id)).toMatchObject({ status: "failed", errorCode: "INTAKE_BINDING_MISMATCH" });
    expect(state.completes).toEqual([{ status: "failed", code: "INTAKE_BINDING_MISMATCH" }]);
  });

  it("an envelope sealed for another request does not open (request id is bound)", async () => {
    const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
    const request = await opened(state);
    const foreign = await browserSeal("00000000-0000-4000-8000-000000000000", state.publicKey!, omiePlaintext);
    state.envelope = foreign;
    state.submittedBy = CONSOLE_USER;
    await expect(
      reconcileLinkIntake(request.id, {
        ...live,
        console: fakeConsole(state),
        consoleUserForContact: () => CONSOLE_USER,
        keyPath: keyPathFor,
      }),
    ).rejects.toMatchObject({ code: "INTAKE_SECRET_INVALID" });
    expect(getIntakeRequest(request.id)?.status).toBe("failed");
    expect(state.completes).toEqual([{ status: "failed", code: "INTAKE_SECRET_INVALID" }]);
  });

  it("a tampered envelope fails with a fixed code that does not quote the value", async () => {
    const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
    const request = await opened(state);
    const envelope = await browserSeal(request.id, state.publicKey!, omiePlaintext);
    const ct = Buffer.from(envelope.ct, "base64url");
    ct[0] = ct[0]! ^ 0xff;
    state.envelope = { ...envelope, ct: ct.toString("base64url") };
    state.submittedBy = CONSOLE_USER;
    const error = await reconcileLinkIntake(request.id, {
      ...live,
      console: fakeConsole(state),
      consoleUserForContact: () => CONSOLE_USER,
      keyPath: keyPathFor,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(IntakeError);
    expect(String((error as Error).message)).not.toContain("app_secret_value");
  });

  it("asks for each named field of the provider and nothing else", () => {
    expect(linkIntakeFields("connection:omie:convit-pedidos").map((field) => field.name)).toEqual([
      "app_key",
      "app_secret",
    ]);
    expect(linkIntakeFields("env:ANTHROPIC_API_KEY").map((field) => field.name)).toEqual(["value"]);
    const target = "connection:omie:convit-pedidos";
    expect(() => linkSecretFromPlaintext(target, JSON.stringify({ fields: { app_key: "k" } }))).toThrow(
      "INTAKE_SECRET_INVALID",
    );
    expect(() =>
      linkSecretFromPlaintext(target, JSON.stringify({ fields: { app_key: "k", app_secret: "s", extra: "x" } })),
    ).toThrow("INTAKE_SECRET_INVALID");
    expect(() => linkSecretFromPlaintext(target, "not json app_secret_value")).toThrow("INTAKE_SECRET_INVALID");
    expect(linkSecretFromPlaintext("env:ANTHROPIC_API_KEY", JSON.stringify({ fields: { value: " v " } }))).toBe("v");
  });

  it("a recipient without a Console link gets a fixed refusal and no key is written", async () => {
    const request = createIntakeRequest(linkMetadata());
    await expect(
      openLinkIntake(request, {
        console: fakeConsole({ completes: [] }),
        consoleUserForContact: () => null,
        keyPath: keyPathFor,
      }),
    ).rejects.toMatchObject({ code: "INTAKE_RECIPIENT_UNLINKED" });
    expect(existsSync(keyPathFor(request.id))).toBe(false);
  });

  it("goes only to the owner of this installation: another linked person is refused before anything is created", async () => {
    for (const owner of [() => "user_console_someone_else", () => null]) {
      const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
      const request = createIntakeRequest(linkMetadata());
      await expect(
        openLinkIntake(request, {
          console: fakeConsole(state),
          consoleUserForContact: () => CONSOLE_USER,
          installationOwner: owner,
          keyPath: keyPathFor,
        }),
      ).rejects.toMatchObject({ code: "INTAKE_RECIPIENT_NOT_OWNER" });
      expect(state.created).toBeUndefined();
      expect(existsSync(keyPathFor(request.id))).toBe(false);
    }
  });

  it("names the asking agent to the Console and returns the key fingerprint the page shows", async () => {
    const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
    const request = createIntakeRequest(linkMetadata());
    const link = await openLinkIntake(request, {
      console: fakeConsole(state),
      consoleUserForContact: () => CONSOLE_USER,
      installationOwner: () => CONSOLE_USER,
      keyPath: keyPathFor,
    });
    expect(state.agentId).toBe("assistant");
    expect(link.keyFingerprint).toMatch(/^[0-9a-f]{4}( [0-9a-f]{4}){3}$/);
    expect(link.keyFingerprint).toBe(linkIntakeKeyFingerprint(state.publicKey!));
  });

  it("a Console that shows a different key fingerprint is refused and the key removed", async () => {
    const request = createIntakeRequest(linkMetadata());
    await expect(
      openLinkIntake(request, {
        console: fakeConsole({ completes: [], consoleFingerprint: "0000 0000 0000 0000" }),
        consoleUserForContact: () => CONSOLE_USER,
        installationOwner: () => CONSOLE_USER,
        keyPath: keyPathFor,
      }),
    ).rejects.toMatchObject({ code: "INTAKE_LINK_UNAVAILABLE" });
    expect(existsSync(keyPathFor(request.id))).toBe(false);
  });

  it("rechecks the live authority of the agent and the person when storing: a revocation inside the ten minutes wins", async () => {
    for (const revoked of ["contact", "agent"] as const) {
      const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
      const request = await opened(state);
      state.envelope = await browserSeal(request.id, state.publicKey!, omiePlaintext);
      state.submittedBy = CONSOLE_USER;
      const checked: string[] = [];
      let storeCalled = false;
      await expect(
        reconcileLinkIntake(request.id, {
          ...live,
          console: fakeConsole(state),
          consoleUserForContact: () => CONSOLE_USER,
          keyPath: keyPathFor,
          authorize: (current) => {
            checked.push(`${current.issuerAgentId}:${current.recipientContactId}`);
            return false;
          },
          store: async () => {
            storeCalled = true;
            return { fingerprint: "c".repeat(64), daemonReloadRequired: false };
          },
        }),
      ).rejects.toMatchObject({ code: "INTAKE_RECIPIENT_DENIED" });
      expect(checked, revoked).toEqual([`assistant:${RECIPIENT}`]);
      expect(storeCalled).toBe(false);
      expect(existsSync(keyPathFor(request.id))).toBe(false);
      expect(getIntakeRequest(request.id)).toMatchObject({ status: "failed", errorCode: "INTAKE_RECIPIENT_DENIED" });
      expect(state.completes).toEqual([{ status: "failed", code: "INTAKE_RECIPIENT_DENIED" }]);
    }
  });

  it("with the real live check, an agent and a person without the capabilities store nothing", async () => {
    const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
    const request = await opened(state);
    state.envelope = await browserSeal(request.id, state.publicKey!, omiePlaintext);
    state.submittedBy = CONSOLE_USER;
    const { authorize: _ignored, ...ownerOnly } = live;
    await expect(
      reconcileLinkIntake(request.id, {
        ...ownerOnly,
        console: fakeConsole(state),
        consoleUserForContact: () => CONSOLE_USER,
        keyPath: keyPathFor,
      }),
    ).rejects.toMatchObject({ code: "INTAKE_RECIPIENT_DENIED" });
    expect(getIntakeRequest(request.id)?.status).toBe("failed");
  });

  it("the shared live check needs a person, and the issuer when required; a link always requires it", () => {
    const calls: string[] = [];
    const check = (type: "agent" | "contact", id: string, resource: string, target: string) => {
      calls.push(`${type}:${id}:${resource}:${target}`);
      return true;
    };
    const target = "connection:omie:convit-pedidos";
    expect(authorizeIntakeHandoff({ issuerAgentId: "assistant", target }, "", { check })).toBe(false);
    expect(authorizeIntakeHandoff({ issuerAgentId: undefined, target }, RECIPIENT, { check })).toBe(true);
    expect(
      authorizeIntakeHandoff({ issuerAgentId: undefined, target }, RECIPIENT, { issuerRequired: true, check }),
    ).toBe(false);
    const request = createIntakeRequest(linkMetadata());
    calls.length = 0;
    expect(authorizeLinkIntake(request, check)).toBe(true);
    expect(calls).toEqual([
      `agent:assistant:credentials.requests:${target}`,
      `contact:${RECIPIENT}:credentials.secrets:${target}`,
    ]);
    expect(authorizeLinkIntake({ ...request, issuerAgentId: undefined }, check)).toBe(false);
    expect(authorizeLinkIntake(request, (type) => type === "contact")).toBe(false);
    expect(authorizeLinkIntake(request, (type) => type === "agent")).toBe(false);
  });

  it("a value the store refuses closes the request with the store's code and tells the Console", async () => {
    const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
    const request = createIntakeRequest(linkMetadata({ target: "connection:acme:scratch" }));
    await openLinkIntake(request, {
      ...live,
      console: fakeConsole(state),
      consoleUserForContact: () => CONSOLE_USER,
      keyPath: keyPathFor,
    });
    // Too short for the real store (it needs at least 16 characters).
    state.envelope = await browserSeal(request.id, state.publicKey!, JSON.stringify({ fields: { value: "short" } }));
    state.submittedBy = CONSOLE_USER;
    await expect(
      reconcileLinkIntake(request.id, {
        ...live,
        console: fakeConsole(state),
        consoleUserForContact: () => CONSOLE_USER,
        keyPath: keyPathFor,
      }),
    ).rejects.toMatchObject({ code: "INTAKE_SECRET_INVALID" });
    expect(getIntakeRequest(request.id)).toMatchObject({ status: "failed", errorCode: "INTAKE_SECRET_INVALID" });
    expect(state.completes).toEqual([{ status: "failed", code: "INTAKE_SECRET_INVALID" }]);
    expect(existsSync(keyPathFor(request.id))).toBe(false);
  });

  it("an envelope read after the deadline is refused and its key removed, even if it was sent in time", async () => {
    const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
    const request = await opened(state);
    state.envelope = await browserSeal(request.id, state.publicKey!, omiePlaintext);
    state.submittedBy = CONSOLE_USER;
    let storeCalled = false;
    await expect(
      reconcileLinkIntake(request.id, {
        ...live,
        console: fakeConsole(state),
        consoleUserForContact: () => CONSOLE_USER,
        keyPath: keyPathFor,
        now: () => request.expiresAt + 24 * 60 * 60_000,
        store: async () => {
          storeCalled = true;
          return { fingerprint: "c".repeat(64), daemonReloadRequired: false };
        },
      }),
    ).rejects.toMatchObject({ code: "INTAKE_EXPIRED" });
    expect(storeCalled).toBe(false);
    expect(existsSync(keyPathFor(request.id))).toBe(false);
    expect(getIntakeRequest(request.id)).toMatchObject({ status: "failed", errorCode: "INTAKE_EXPIRED" });
    expect(state.completes).toEqual([{ status: "failed", code: "INTAKE_EXPIRED" }]);
  });

  it("the key sweep removes the keys of expired or closed requests and keeps open ones", async () => {
    const old = await opened({ completes: [] });
    const fresh = await opened({ completes: [] });
    sweepLinkIntakeKeys({ keyPath: keyPathFor, now: () => old.expiresAt - 1 });
    expect(existsSync(keyPathFor(old.id))).toBe(true);
    sweepLinkIntakeKeys({
      keyPath: keyPathFor,
      now: () => old.expiresAt + 1,
      get: (id) => {
        const row = getIntakeRequest(id);
        return row && id === fresh.id ? { ...row, expiresAt: old.expiresAt + 60_000 } : row;
      },
    });
    expect(existsSync(keyPathFor(old.id))).toBe(false);
    expect(existsSync(keyPathFor(fresh.id))).toBe(true);
    getDb().prepare("UPDATE credential_intake_requests SET status = 'stored' WHERE id = ?").run(fresh.id);
    sweepLinkIntakeKeys({ keyPath: keyPathFor });
    expect(existsSync(keyPathFor(fresh.id))).toBe(false);
  });

  it("a missing private key closes the request instead of leaving it pending", async () => {
    const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
    const request = await opened(state);
    state.envelope = await browserSeal(request.id, state.publicKey!, omiePlaintext);
    state.submittedBy = CONSOLE_USER;
    rmSync(keyPathFor(request.id));
    await expect(
      reconcileLinkIntake(request.id, {
        ...live,
        console: fakeConsole(state),
        consoleUserForContact: () => CONSOLE_USER,
        keyPath: keyPathFor,
      }),
    ).rejects.toMatchObject({ code: "INTAKE_NOT_AVAILABLE" });
    expect(getIntakeRequest(request.id)).toMatchObject({ status: "failed", errorCode: "INTAKE_NOT_AVAILABLE" });
  });

  it("a request already being stored is not fetched again and answers its persisted state", async () => {
    const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
    const request = await opened(state);
    claimLinkIntakeRequest(request.id, RECIPIENT);
    const base = fakeConsole(state);
    let fetched = false;
    await expect(
      reconcileLinkIntake(request.id, {
        ...live,
        console: {
          ...base,
          async fetch(id) {
            fetched = true;
            return base.fetch(id);
          },
        },
        keyPath: keyPathFor,
      }),
    ).resolves.toEqual({ status: "pending" });
    expect(fetched).toBe(false);
  });

  it("the claim refuses an expired request and a target already being stored", () => {
    const expired = createIntakeRequest(linkMetadata());
    expect(() => claimLinkIntakeRequest(expired.id, RECIPIENT, { now: expired.expiresAt + 1 })).toThrow(
      "INTAKE_EXPIRED",
    );
    const first = createIntakeRequest(linkMetadata({ target: "connection:omie:busy" }));
    const second = createIntakeRequest(linkMetadata({ target: "connection:omie:busy" }));
    claimLinkIntakeRequest(first.id, RECIPIENT);
    expect(() => claimLinkIntakeRequest(second.id, RECIPIENT)).toThrow("INTAKE_TARGET_BUSY");
  });

  it("refuses to open a link for a request that is not a link request", async () => {
    const request = createIntakeRequest(linkMetadata());
    await expect(
      openLinkIntake({ ...request, delivery: "slack" }, { ...live, console: fakeConsole({ completes: [] }) }),
    ).rejects.toMatchObject({ code: "INTAKE_METADATA_INVALID" });
  });

  it("accepts a page only on this installation's Console origin, under /credential/", () => {
    const consoleUrl = "https://console.ravi.bot";
    expect(linkIntakeUrl("https://console.ravi.bot/credential/tok_1-A", consoleUrl)).toBe(
      "https://console.ravi.bot/credential/tok_1-A",
    );
    for (const url of [
      "https://evil.example/credential/tok",
      "http://console.ravi.bot/credential/tok",
      "https://console.ravi.bot.evil.example/credential/tok",
      "https://console.ravi.bot/login?next=/credential/tok",
      "https://console.ravi.bot/credential/tok?x=1",
      "https://console.ravi.bot/credential/tok?",
      "https://console.ravi.bot/credential/tok#",
      "https://console.ravi.bot/connect/tok",
      "https://console.ravi.bot/credential/tok/extra",
      "https://user:pw@console.ravi.bot/credential/tok",
      "not a url",
    ]) {
      expect(() => linkIntakeUrl(url, consoleUrl), url).toThrow("INTAKE_LINK_UNAVAILABLE");
    }
  });

  it("a Console that refuses the request leaves no private key behind", async () => {
    const request = createIntakeRequest(linkMetadata());
    await expect(
      openLinkIntake(request, {
        console: fakeConsole({ completes: [], createError: new IntakeError("INTAKE_LINK_UNAVAILABLE") }),
        consoleUserForContact: () => CONSOLE_USER,
        installationOwner: () => CONSOLE_USER,
        keyPath: keyPathFor,
      }),
    ).rejects.toMatchObject({ code: "INTAKE_LINK_UNAVAILABLE" });
    expect(existsSync(keyPathFor(request.id))).toBe(false);
  });

  it("an open link past its deadline is expired and its key removed", async () => {
    const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
    const request = await opened(state);
    const outcome = await reconcileLinkIntake(request.id, {
      ...live,
      console: fakeConsole(state),
      consoleUserForContact: () => CONSOLE_USER,
      keyPath: keyPathFor,
      now: () => request.expiresAt + 1,
    });
    expect(outcome.status).toBe("expired");
    expect(existsSync(keyPathFor(request.id))).toBe(false);
  });

  it("the private key opens nothing once it is gone (single use)", async () => {
    const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
    const request = await opened(state);
    state.envelope = await browserSeal(request.id, state.publicKey!, omiePlaintext);
    state.submittedBy = CONSOLE_USER;
    const deps = {
      ...live,
      console: fakeConsole(state),
      consoleUserForContact: () => CONSOLE_USER,
      keyPath: keyPathFor,
    };
    // The real store: the value lands in the file backend and the request is completed.
    expect((await reconcileLinkIntake(request.id, deps)).status).toBe("stored");
    // A second fetch answers from the local state, never from a second envelope.
    expect((await reconcileLinkIntake(request.id, deps)).status).toBe("stored");
    expect(() => openLinkEnvelope(request.id, "not a key", state.envelope!)).toThrow("INTAKE_SECRET_INVALID");
  });
  it("an envelope whose answer arrives after the deadline is refused, even if the read started in time", async () => {
    const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
    const request = await opened(state);
    state.envelope = await browserSeal(request.id, state.publicKey!, omiePlaintext);
    state.submittedBy = CONSOLE_USER;
    const base = fakeConsole(state);
    let answered = false;
    let storeCalled = false;
    await expect(
      reconcileLinkIntake(request.id, {
        ...live,
        console: {
          ...base,
          async fetch(id) {
            const answer = await base.fetch(id);
            answered = true;
            return answer;
          },
        },
        consoleUserForContact: () => CONSOLE_USER,
        keyPath: keyPathFor,
        // Before the Console answers the request is in time; the answer lands after the deadline.
        now: () => (answered ? request.expiresAt + 1 : request.expiresAt - 1),
        store: async () => {
          storeCalled = true;
          return { fingerprint: "c".repeat(64), daemonReloadRequired: false };
        },
      }),
    ).rejects.toMatchObject({ code: "INTAKE_EXPIRED" });
    expect(storeCalled).toBe(false);
    expect(getIntakeRequest(request.id)).toMatchObject({ status: "failed", errorCode: "INTAKE_EXPIRED" });
    expect(existsSync(keyPathFor(request.id))).toBe(false);
  });

  it("two status reads: the one the Console answers 'consumed' leaves the key and the row to the one holding the envelope", async () => {
    const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
    const request = await opened(state);
    const envelope = await browserSeal(request.id, state.publicKey!, omiePlaintext);
    // The Console hands the envelope over once, atomically: the first read gets it, every later read gets "consumed".
    let handedOver = false;
    let releaseWinner!: () => void;
    const winnerHeld = new Promise<void>((resolve) => {
      releaseWinner = resolve;
    });
    const atomicConsole: LinkIntakeConsole = {
      ...fakeConsole(state),
      async fetch() {
        if (handedOver) return { status: "consumed" };
        handedOver = true;
        // The winner has its answer but has not run any local step yet.
        await winnerHeld;
        return { status: "submitted", envelope, submittedByConsoleUserId: CONSOLE_USER };
      },
    };
    const stored: string[] = [];
    const deps = {
      ...live,
      console: atomicConsole,
      consoleUserForContact: () => CONSOLE_USER,
      keyPath: keyPathFor,
      store: async (claimed: IntakeRequest, secret: string) => {
        stored.push(secret);
        // The real store moves the claimed row to stored.
        getDb().prepare("UPDATE credential_intake_requests SET status = 'stored' WHERE id = ?").run(claimed.id);
        return { fingerprint: "c".repeat(64), daemonReloadRequired: false };
      },
    };
    const winner = reconcileLinkIntake(request.id, deps);
    const loser = await reconcileLinkIntake(request.id, deps);
    expect(loser).toEqual({ status: "pending" });
    expect(existsSync(keyPathFor(request.id))).toBe(true);
    expect(getIntakeRequest(request.id)?.status).toBe("open");
    releaseWinner();
    await expect(winner).resolves.toEqual({ status: "stored" });
    expect(stored).toHaveLength(1);
    expect(state.completes).toEqual([{ status: "stored" }]);
    // A read after the winner answers the persisted outcome, never failed.
    await expect(reconcileLinkIntake(request.id, deps)).resolves.toEqual({ status: "stored" });
  });

  it("a read answered 'consumed' while the winner is storing answers pending and closes nothing", async () => {
    const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
    const request = await opened(state);
    claimLinkIntakeRequest(request.id, RECIPIENT);
    state.status = "consumed";
    await expect(
      reconcileLinkIntake(request.id, { ...live, console: fakeConsole(state), keyPath: keyPathFor }),
    ).resolves.toEqual({ status: "pending" });
    expect(getIntakeRequest(request.id)?.status).toBe("pending");
    expect(state.completes).toEqual([]);
  });

  it("a close meant for open rows never closes a row another read claimed", async () => {
    const request = createIntakeRequest(linkMetadata());
    claimLinkIntakeRequest(request.id, RECIPIENT);
    closeLinkIntakeRequest(request.id, { status: "failed", errorCode: "INTAKE_EXPIRED" }, { onlyOpen: true });
    expect(getIntakeRequest(request.id)?.status).toBe("pending");
    const open = createIntakeRequest(linkMetadata({ target: "connection:omie:other" }));
    closeLinkIntakeRequest(open.id, { status: "failed", errorCode: "INTAKE_EXPIRED" }, { onlyOpen: true });
    expect(getIntakeRequest(open.id)).toMatchObject({ status: "failed", errorCode: "INTAKE_EXPIRED" });
  });

  it("the read holding the envelope removes the key before claiming: a process that dies mid-store leaves only the row", async () => {
    const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
    const request = await opened(state);
    state.envelope = await browserSeal(request.id, state.publicKey!, omiePlaintext);
    state.submittedBy = CONSOLE_USER;
    let keyOnDiskAtClaim: boolean | undefined;
    let reachedStore = false;
    // The store never returns: the process dies there, so no finally runs.
    void reconcileLinkIntake(request.id, {
      ...live,
      console: fakeConsole(state),
      consoleUserForContact: () => CONSOLE_USER,
      keyPath: keyPathFor,
      claim: (id, contact, options) => {
        keyOnDiskAtClaim = existsSync(keyPathFor(id));
        return claimLinkIntakeRequest(id, contact, options);
      },
      store: () => {
        reachedStore = true;
        return new Promise<never>(() => {});
      },
    });
    for (let i = 0; i < 50 && !reachedStore; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(reachedStore).toBe(true);
    expect(keyOnDiskAtClaim).toBe(false);
    expect(existsSync(keyPathFor(request.id))).toBe(false);
    // Resuming after the crash: the persisted row answers, the target stays blocked.
    expect(getIntakeRequest(request.id)?.status).toBe("pending");
    await expect(
      reconcileLinkIntake(request.id, { ...live, console: fakeConsole(state), keyPath: keyPathFor }),
    ).resolves.toEqual({ status: "pending" });
    const other = createIntakeRequest(linkMetadata());
    expect(() => claimLinkIntakeRequest(other.id, RECIPIENT)).toThrow("INTAKE_TARGET_BUSY");
    expect(existsSync(keyPathFor(request.id))).toBe(false);
  });

  it("a key left on disk for a claimed row by an older process is swept", async () => {
    const request = await opened({ completes: [] });
    claimLinkIntakeRequest(request.id, RECIPIENT);
    expect(existsSync(keyPathFor(request.id))).toBe(true);
    sweepLinkIntakeKeys({ keyPath: keyPathFor });
    expect(existsSync(keyPathFor(request.id))).toBe(false);
    expect(getIntakeRequest(request.id)?.status).toBe("pending");
  });

  it("a key file the sweep cannot remove never hides another request's outcome and is retried later", async () => {
    const stored = await opened({ completes: [] });
    getDb().prepare("UPDATE credential_intake_requests SET status = 'stored' WHERE id = ?").run(stored.id);
    const closed = await opened({ completes: [] });
    getDb().prepare("UPDATE credential_intake_requests SET status = 'cancelled' WHERE id = ?").run(closed.id);
    // A path rmSync cannot remove without recursion: a non-empty directory where a key file would be.
    const stuck = keyPathFor("00000000-0000-4000-8000-0000000000aa");
    mkdirSync(stuck, { recursive: true });
    writeFileSync(join(stuck, "inner"), "x");
    // A terminal request still answers its outcome.
    await expect(
      reconcileLinkIntake(stored.id, { ...live, console: fakeConsole({ completes: [] }), keyPath: keyPathFor }),
    ).resolves.toEqual({ status: "stored" });
    // The other eligible keys are still collected in the same sweep.
    expect(existsSync(keyPathFor(stored.id))).toBe(false);
    expect(existsSync(keyPathFor(closed.id))).toBe(false);
    // Opening another request goes through the same sweep and still works.
    const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
    const next = await opened(state);
    expect(existsSync(keyPathFor(next.id))).toBe(true);
    expect(existsSync(stuck)).toBe(true);
    // Once the obstruction is gone, the next sweep removes the leftover key.
    rmSync(stuck, { recursive: true, force: true });
    writeFileSync(stuck, "leftover");
    sweepLinkIntakeKeys({ keyPath: keyPathFor });
    expect(existsSync(stuck)).toBe(false);
  });

  it("a key directory that cannot be listed is logged with its code, keeps the key and hides no outcome", async () => {
    const stored = await opened({ completes: [] });
    getDb().prepare("UPDATE credential_intake_requests SET status = 'stored' WHERE id = ?").run(stored.id);
    const dir = dirname(keyPathFor(stored.id));
    const lines: string[] = [];
    const spy = spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    });
    const listingErrors = () => lines.filter((line) => line.includes("could not be listed"));
    try {
      chmodSync(dir, 0o300);
      await expect(
        reconcileLinkIntake(stored.id, { ...live, console: fakeConsole({ completes: [] }), keyPath: keyPathFor }),
      ).resolves.toEqual({ status: "stored" });
      expect(listingErrors()).toHaveLength(1);
      expect(listingErrors()[0]).toContain("EACCES on readdir");
      expect(listingErrors()[0]).not.toContain(dir);
      // The key stays while the directory cannot be listed.
      expect(existsSync(keyPathFor(stored.id))).toBe(true);
      // Opening another request goes through the same sweep and still works.
      chmodSync(dir, 0o300);
      const next = await opened({ completes: [] });
      expect(listingErrors()).toHaveLength(2);
      expect(existsSync(keyPathFor(next.id))).toBe(true);
    } finally {
      chmodSync(dir, 0o700);
      spy.mockRestore();
    }
    // Once the directory can be listed again, the next sweep collects the key.
    sweepLinkIntakeKeys({ keyPath: keyPathFor });
    expect(existsSync(keyPathFor(stored.id))).toBe(false);
  });

  it("a key directory that does not exist yet is the first operation and logs nothing", () => {
    const lines: string[] = [];
    const spy = spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      sweepLinkIntakeKeys({ keyPath: (id) => join(stateDir, "no-such-dir", `${id}.key`) });
    } finally {
      spy.mockRestore();
    }
    expect(lines.filter((line) => line.includes("could not be listed"))).toEqual([]);
  });

  it("a key that cannot be removed stops the read before anything is claimed", async () => {
    const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
    const request = await opened(state);
    state.envelope = await browserSeal(request.id, state.publicKey!, omiePlaintext);
    state.submittedBy = CONSOLE_USER;
    const dir = dirname(keyPathFor(request.id));
    let claimCalled = false;
    let storeCalled = false;
    chmodSync(dir, 0o500);
    try {
      await expect(
        reconcileLinkIntake(request.id, {
          ...live,
          console: fakeConsole(state),
          consoleUserForContact: () => CONSOLE_USER,
          keyPath: keyPathFor,
          claim: (...args) => {
            claimCalled = true;
            return claimLinkIntakeRequest(...args);
          },
          store: async () => {
            storeCalled = true;
            return { fingerprint: "c".repeat(64), daemonReloadRequired: false };
          },
        }),
      ).rejects.toMatchObject({ code: "INTAKE_STORE_FAILED" });
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(claimCalled).toBe(false);
    expect(storeCalled).toBe(false);
    expect(getIntakeRequest(request.id)).toMatchObject({ status: "failed", errorCode: "INTAKE_STORE_FAILED" });
    expect(state.completes).toEqual([{ status: "failed", code: "INTAKE_STORE_FAILED" }]);
  });

  it("a write the store cannot confirm stays pending, blocks the target and is never reported as failed", async () => {
    const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
    const request = createIntakeRequest(linkMetadata({ target: "env:ANTHROPIC_API_KEY", backend: undefined }));
    await openLinkIntake(request, {
      ...live,
      console: fakeConsole(state),
      consoleUserForContact: () => CONSOLE_USER,
      keyPath: keyPathFor,
    });
    state.envelope = await browserSeal(
      request.id,
      state.publicKey!,
      JSON.stringify({ fields: { value: "acme_value_long_enough_123" } }),
    );
    state.submittedBy = CONSOLE_USER;
    let fetches = 0;
    const base = fakeConsole(state);
    const deps = {
      ...live,
      console: {
        ...base,
        async fetch(id: string) {
          fetches += 1;
          return base.fetch(id);
        },
      },
      consoleUserForContact: () => CONSOLE_USER,
      keyPath: keyPathFor,
      // The real store, with an env write whose result is unknown.
      store: (claimed: IntakeRequest, secret: string) =>
        storeIntakeSecret(claimed, secret, {
          getEnvKey: () => ({ present: false, processPresent: false }) as never,
          addEnvKey: () => {
            throw new RaviEnvFileError("ENV_WRITE_UNCERTAIN", "ENV_WRITE_UNCERTAIN");
          },
        }),
    };
    await expect(reconcileLinkIntake(request.id, deps)).rejects.toMatchObject({
      code: "INTAKE_RECONCILIATION_REQUIRED",
    });
    expect(getIntakeRequest(request.id)?.status).toBe("pending");
    expect(state.completes).toEqual([]);
    const other = createIntakeRequest(linkMetadata({ target: "env:ANTHROPIC_API_KEY", backend: undefined }));
    expect(() => claimLinkIntakeRequest(other.id, RECIPIENT)).toThrow("INTAKE_TARGET_BUSY");
    // Later reads answer the persisted state and never fetch or write again.
    await expect(reconcileLinkIntake(request.id, deps)).resolves.toEqual({ status: "pending" });
    expect(fetches).toBe(1);
    expect(state.completes).toEqual([]);
  });

  it("the outcome carries the state only, nothing derived from the value", async () => {
    const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
    const request = await opened(state);
    state.envelope = await browserSeal(request.id, state.publicKey!, omiePlaintext);
    state.submittedBy = CONSOLE_USER;
    const outcome = await reconcileLinkIntake(request.id, {
      ...live,
      console: fakeConsole(state),
      consoleUserForContact: () => CONSOLE_USER,
      keyPath: keyPathFor,
      store: async (claimed) => {
        getDb()
          .prepare("UPDATE credential_intake_requests SET status = 'stored', fingerprint = ? WHERE id = ?")
          .run("c".repeat(64), claimed.id);
        return { fingerprint: "c".repeat(64), daemonReloadRequired: false };
      },
    });
    expect(outcome).toEqual({ status: "stored" });
    await expect(
      reconcileLinkIntake(request.id, { ...live, console: fakeConsole(state), keyPath: keyPathFor }),
    ).resolves.toEqual({ status: "stored" });
  });

  it("claims the request before reading the value: a claim refusal never decrypts nor stores", async () => {
    const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
    const request = await opened(state);
    // Not an envelope this key can open: decrypting it would fail with INTAKE_SECRET_INVALID.
    state.envelope = { epk: "AA", iv: "AA", ct: "AA" };
    state.submittedBy = CONSOLE_USER;
    let storeCalled = false;
    await expect(
      reconcileLinkIntake(request.id, {
        ...live,
        console: fakeConsole(state),
        consoleUserForContact: () => CONSOLE_USER,
        keyPath: keyPathFor,
        claim: () => {
          throw new IntakeError("INTAKE_TARGET_BUSY");
        },
        store: async () => {
          storeCalled = true;
          return { fingerprint: "c".repeat(64), daemonReloadRequired: false };
        },
      }),
    ).rejects.toMatchObject({ code: "INTAKE_TARGET_BUSY" });
    expect(storeCalled).toBe(false);
    expect(getIntakeRequest(request.id)).toMatchObject({ status: "failed", errorCode: "INTAKE_TARGET_BUSY" });
  });

  it("a Slack link asks for both tokens and builds what the Slack store parses", () => {
    const target = "connection:slack:workspace-a";
    expect(linkIntakeFields(target).map((f) => f.name)).toEqual(["app_token", "bot_token"]);
    const secret = linkSecretFromPlaintext(
      target,
      JSON.stringify({ fields: { app_token: "xapp-1-test-app-token", bot_token: "xoxb-test-bot-token" } }),
    );
    expect(parseSlackSecretPayload(secret)).toMatchObject({
      appToken: "xapp-1-test-app-token",
      botToken: "xoxb-test-bot-token",
    });
  });

  it("the audit row of a stored link names its delivery, recipient, target and outcome, never the value", async () => {
    const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
    const request = createIntakeRequest(linkMetadata({ target: "env:ANTHROPIC_API_KEY", backend: undefined }));
    await openLinkIntake(request, {
      ...live,
      console: fakeConsole(state),
      consoleUserForContact: () => CONSOLE_USER,
      keyPath: keyPathFor,
    });
    state.envelope = await browserSeal(
      request.id,
      state.publicKey!,
      JSON.stringify({ fields: { value: "acme_audit_value_123456" } }),
    );
    state.submittedBy = CONSOLE_USER;
    await expect(
      reconcileLinkIntake(request.id, {
        ...live,
        console: fakeConsole(state),
        consoleUserForContact: () => CONSOLE_USER,
        keyPath: keyPathFor,
        store: (claimed, secret) =>
          storeIntakeSecret(claimed, secret, {
            getEnvKey: () => ({ present: false, processPresent: false }) as never,
            addEnvKey: () => undefined as never,
          }),
      }),
    ).resolves.toEqual({ status: "stored" });
    const rows = getDb()
      .prepare(
        "SELECT account_id, user_id, actor_contact_id, target, outcome FROM credential_intake_audit WHERE request_id = ? ORDER BY rowid",
      )
      .all(request.id);
    expect(rows.at(-1)).toEqual({
      account_id: "delivery:link",
      user_id: `contact:${RECIPIENT}`,
      actor_contact_id: RECIPIENT,
      target: "env:ANTHROPIC_API_KEY",
      outcome: "stored",
    });
    expect(JSON.stringify(getDb().prepare("SELECT * FROM credential_intake_audit").all())).not.toContain(
      "acme_audit_value",
    );
  });
});
