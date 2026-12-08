import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { closeCredentialsDb } from "./store.js";
import { authorizeIntakeHandoff } from "./intake-authorization.js";
import {
  bindIntakeView,
  claimIntakeRequest,
  claimLinkIntakeRequest,
  createIntakeRequest,
  getIntakeRequest,
  IntakeError,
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
    claimLinkIntakeRequest(fresh.id, RECIPIENT);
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

  it("a request already being stored is not fetched again", async () => {
    const state: Parameters<typeof fakeConsole>[0] = { completes: [] };
    const request = await opened(state);
    claimLinkIntakeRequest(request.id, RECIPIENT);
    await expect(
      reconcileLinkIntake(request.id, { ...live, console: fakeConsole(state), keyPath: keyPathFor }),
    ).rejects.toMatchObject({ code: "INTAKE_RECONCILIATION_REQUIRED" });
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
});
