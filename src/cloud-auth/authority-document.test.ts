import { beforeAll, describe, expect, test } from "bun:test";

import {
  AuthorityDocumentRefused,
  compareWithHeld,
  publicVerificationKeys,
  verifyAuthorityDocument,
  type AuthorityDocument,
  type AuthorityRefusal,
} from "./authority-document.js";
import {
  seconds,
  signTestDocument,
  testContent,
  testSigner,
  TEST_INSTALLATION,
  type TestSigner,
} from "./authority-test-helpers.js";

const NOW = Date.parse("2026-11-28T15:00:00Z");
const ISSUED = seconds(NOW) - 60;

let console1: TestSigner;
let stranger: TestSigner;

beforeAll(async () => {
  console1 = await testSigner("console-key");
  // Another key under the same key id: a forgery that names a published key.
  stranger = await testSigner("console-key");
});

async function verify(jws: string, options: { now?: number; allowExpired?: boolean } = {}) {
  return verifyAuthorityDocument({
    jws,
    keys: [console1.jwk],
    installationId: TEST_INSTALLATION,
    now: options.now ?? NOW,
    allowExpired: options.allowExpired,
  });
}

async function refusal(promise: Promise<unknown>): Promise<AuthorityRefusal> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AuthorityDocumentRefused) return error.reason;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("verifyAuthorityDocument", () => {
  test("accepts a document signed like the Console, for this installation", async () => {
    const document = await verify(await signTestDocument(console1, { version: 7, epoch: 2, issuedAt: ISSUED }));
    expect(document).toMatchObject({
      kid: "console-key",
      installationId: TEST_INSTALLATION,
      version: 7,
      epoch: 2,
      issuedAt: ISSUED,
      expiresAt: ISSUED + 3600,
    });
    expect(document.content.people.map((person) => person.actions)).toEqual([["ravi.exec", "ravi.admin"]]);
    expect(document.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  test("refuses a document issued for another installation", async () => {
    const other = "33333333-3333-4333-8333-333333333333";
    expect(await refusal(verify(await signTestDocument(console1, { issuedAt: ISSUED, audience: other })))).toBe(
      "wrong_installation",
    );
    const content = testContent({ installationId: other });
    expect(await refusal(verify(await signTestDocument(console1, { issuedAt: ISSUED, content })))).toBe(
      "wrong_installation",
    );
  });

  test("refuses a forged signature, a key the Console does not publish and a wrong type or issuer", async () => {
    expect(await refusal(verify(await signTestDocument(stranger, { issuedAt: ISSUED })))).toBe("bad_signature");
    const unpublished = await testSigner("other-key");
    expect(await refusal(verify(await signTestDocument(unpublished, { issuedAt: ISSUED })))).toBe("unknown_key");
    expect(await refusal(verify(await signTestDocument(console1, { issuedAt: ISSUED, typ: "JWT" })))).toBe(
      "wrong_type",
    );
    expect(await refusal(verify(await signTestDocument(console1, { issuedAt: ISSUED, issuer: "someone" })))).toBe(
      "wrong_issuer",
    );
    expect(await refusal(verify("not.a.document"))).toBe("malformed");
  });

  test("refuses an expired document, unless asked for the version floor of a kept copy", async () => {
    const jws = await signTestDocument(console1, { version: 4, issuedAt: ISSUED });
    const after = (ISSUED + 3600) * 1000;
    expect(await refusal(verify(jws, { now: after }))).toBe("expired");
    expect((await verify(jws, { now: after, allowExpired: true })).version).toBe(4);
  });

  test("refuses a document valid for more than one hour", async () => {
    const jws = await signTestDocument(console1, { issuedAt: ISSUED, expiresAt: ISSUED + 3601 });
    expect(await refusal(verify(jws))).toBe("validity_too_long");
  });

  test("refuses a document issued ahead of this daemon's clock beyond five minutes", async () => {
    // Issued a day ahead, it would otherwise stay valid for a day and an hour from now.
    const dayAhead = seconds(NOW) + 24 * 60 * 60;
    expect(await refusal(verify(await signTestDocument(console1, { issuedAt: dayAhead })))).toBe("issued_in_future");
    expect(await refusal(verify(await signTestDocument(console1, { issuedAt: seconds(NOW) + 301 })))).toBe(
      "issued_in_future",
    );
    const withinSkew = seconds(NOW) + 300;
    expect((await verify(await signTestDocument(console1, { issuedAt: withinSkew }))).issuedAt).toBe(withinSkew);
  });

  test("the refusal of a document issued ahead says how far, and to check this machine's clock", async () => {
    const error = await verify(await signTestDocument(console1, { issuedAt: seconds(NOW) + 600 })).catch((e) => e);
    expect(error).toBeInstanceOf(AuthorityDocumentRefused);
    expect(error.message).toBe(
      "The document was issued 600 s ahead of this machine's clock (at most 300 s allowed): check this machine's clock.",
    );
  });

  test("refuses a document issued to one person's ravi login session (subject)", async () => {
    const content = testContent({ subject: "user-1" });
    expect(await refusal(verify(await signTestDocument(console1, { issuedAt: ISSUED, content })))).toBe(
      "subject_document",
    );
  });

  test("refuses content it does not understand, and versions that are not positive integers", async () => {
    const extra = testContent({ revokeNow: true });
    expect(await refusal(verify(await signTestDocument(console1, { issuedAt: ISSUED, content: extra })))).toBe(
      "bad_content",
    );
    const person = testContent({
      people: [{ contactId: "c", consoleUserId: "u", platformIdentities: {}, actions: [], x: 1 }],
    });
    expect(await refusal(verify(await signTestDocument(console1, { issuedAt: ISSUED, content: person })))).toBe(
      "bad_content",
    );
    expect(await refusal(verify(await signTestDocument(console1, { issuedAt: ISSUED, version: 0 })))).toBe("malformed");
    expect(await refusal(verify(await signTestDocument(console1, { issuedAt: ISSUED, epoch: 1.5 })))).toBe("malformed");
  });
});

describe("compareWithHeld", () => {
  async function document(input: { version: number; epoch?: number; issuedAt?: number; people?: unknown[] }) {
    const content = input.people ? testContent({ people: input.people }) : undefined;
    return verify(
      await signTestDocument(console1, {
        version: input.version,
        epoch: input.epoch,
        issuedAt: input.issuedAt ?? ISSUED,
        content,
      }),
    );
  }

  test("a higher version replaces; a lower one is refused", async () => {
    const held = await document({ version: 5 });
    expect(compareWithHeld(held, await document({ version: 6 }))).toBe("replace");
    expect(compareWithHeld(held, await document({ version: 4 }))).toBe("older_version");
    expect(compareWithHeld(null, await document({ version: 1 }))).toBe("replace");
  });

  test("a lower version is accepted only with a higher epoch (a restore from backup)", async () => {
    const held = await document({ version: 5, epoch: 1 });
    expect(compareWithHeld(held, await document({ version: 2, epoch: 2 }))).toBe("replace");
    expect(compareWithHeld(await document({ version: 2, epoch: 2 }), await document({ version: 9, epoch: 1 }))).toBe(
      "older_version",
    );
  });

  test("the same version keeps its content; a re-signature replaces only with a later expiry", async () => {
    // Signed ten minutes ago; the re-signatures below are later (one minute ago) and earlier (twenty minutes ago).
    const held: AuthorityDocument = await document({ version: 5, issuedAt: ISSUED - 540 });
    expect(compareWithHeld(held, await document({ version: 5, issuedAt: ISSUED - 540, people: [] }))).toBe(
      "version_reused",
    );
    expect(compareWithHeld(held, await document({ version: 5, issuedAt: ISSUED }))).toBe("replace");
    expect(compareWithHeld(held, await document({ version: 5, issuedAt: ISSUED - 1140 }))).toBe("keep");
  });
});

test("publicVerificationKeys keeps only Ed25519 public keys with a key id", () => {
  const keys = publicVerificationKeys({
    keys: [
      { kty: "OKP", crv: "Ed25519", x: "abc", kid: "k1", d: "private" },
      { kty: "OKP", crv: "Ed25519", x: "abc" },
      { kty: "RSA", n: "x", e: "AQAB", kid: "k2" },
      null,
    ],
  });
  expect(keys).toEqual([{ kty: "OKP", crv: "Ed25519", x: "abc", kid: "k1", alg: "EdDSA", use: "sig" }]);
  expect(publicVerificationKeys(null)).toEqual([]);
});
