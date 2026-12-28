import { beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from "jose";

import { RAVI_ACTIONS } from "@/server/console/authorization/catalog";

import {
  AUTHORITY_DOCUMENT_TTL_MS,
  AUTHORITY_ISSUER,
  AUTHORITY_JWS_TYPE,
  AuthorityNotConfiguredError,
  authorityContentHash,
  authorityEtag,
  buildAuthorityContent,
  canonicalJson,
  issueAuthorityDocumentFromMemory,
  rememberServedDocument,
  resetAuthorityMemoryForTests,
  signAuthorityDocument,
} from "./document";
import {
  AUTHORITY_SIGNING_KEY_ENV,
  AUTHORITY_SIGNING_KEY_NEXT_ENV,
  AuthorityKeyError,
  authorityJwks,
  loadAuthorityKeys,
  resetAuthorityKeysForTests,
} from "./keys";

function ed25519Der(): string {
  const { privateKey } = generateKeyPairSync("ed25519");
  return privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
}

function ed25519Pem(): string {
  const { privateKey } = generateKeyPairSync("ed25519");
  return privateKey.export({ format: "pem", type: "pkcs8" }).toString();
}

const INSTALLATION = "11111111-1111-4111-8111-111111111111";
const ORGANIZATION = "22222222-2222-4222-8222-222222222222";

beforeEach(() => {
  resetAuthorityKeysForTests();
  resetAuthorityMemoryForTests();
});

describe("authority content", () => {
  test("is the same for the same facts, whatever their order", () => {
    const people = [
      { contactId: "c-b", consoleUserId: "u-b", platformIdentities: { slack: "U2" }, actions: ["ravi.apps.use", "ravi.exec"] },
      { contactId: "c-a", consoleUserId: "u-a", platformIdentities: null, actions: ["ravi.admin"] },
    ];
    const one = buildAuthorityContent({ installationId: INSTALLATION, organizationId: ORGANIZATION, people });
    const two = buildAuthorityContent({ installationId: INSTALLATION, organizationId: ORGANIZATION, people: [...people].reverse() });
    expect(canonicalJson(one)).toBe(canonicalJson(two));
    expect(authorityContentHash(one)).toBe(authorityContentHash(two));
    expect(one.people.map((person) => person.contactId)).toEqual(["c-a", "c-b"]);
  });

  test("keeps only Ravi actions, in catalog order", () => {
    const content = buildAuthorityContent({
      installationId: INSTALLATION,
      organizationId: ORGANIZATION,
      people: [
        {
          contactId: "c",
          consoleUserId: "u",
          platformIdentities: {},
          actions: ["project.read", "ravi.apps.use", "organization.members.manage", "ravi.exec", "ravi.unknown"],
        },
      ],
    });
    expect(content.people[0]!.actions).toEqual(["ravi.exec", "ravi.apps.use"]);
  });

  test("lists a linked person with no Ravi action, so the daemon knows them", () => {
    const content = buildAuthorityContent({
      installationId: INSTALLATION,
      organizationId: ORGANIZATION,
      people: [{ contactId: "viewer", consoleUserId: "u", platformIdentities: {}, actions: ["console.projects.access"] }],
    });
    expect(content.people).toEqual([{ contactId: "viewer", consoleUserId: "u", platformIdentities: {}, actions: [] }]);
  });

  test("a different role changes the hash; the same role does not", () => {
    const base = { installationId: INSTALLATION, organizationId: ORGANIZATION };
    const exec = buildAuthorityContent({ ...base, people: [{ contactId: "c", consoleUserId: "u", platformIdentities: {}, actions: ["ravi.exec"] }] });
    const same = buildAuthorityContent({ ...base, people: [{ contactId: "c", consoleUserId: "u", platformIdentities: {}, actions: ["ravi.exec"] }] });
    const none = buildAuthorityContent({ ...base, people: [{ contactId: "c", consoleUserId: "u", platformIdentities: {}, actions: [] }] });
    expect(authorityContentHash(exec)).toBe(authorityContentHash(same));
    expect(authorityContentHash(exec)).not.toBe(authorityContentHash(none));
  });

  test("names its installation and organization, and carries empty agents and surfaces", () => {
    const content = buildAuthorityContent({ installationId: INSTALLATION, organizationId: ORGANIZATION, people: [] });
    expect(content).toEqual({
      typ: "ravi.authority",
      v: 1,
      installationId: INSTALLATION,
      organizationId: ORGANIZATION,
      people: [],
      agents: [],
      surfaces: [],
    });
  });
});

describe("signing keys", () => {
  test("read base64 DER and PEM, derive a stable key id, publish NEXT", async () => {
    const der = ed25519Der();
    const pem = ed25519Pem();
    const keys = loadAuthorityKeys({ [AUTHORITY_SIGNING_KEY_ENV]: der, [AUTHORITY_SIGNING_KEY_NEXT_ENV]: pem });
    expect(keys.active).not.toBeNull();
    expect(keys.published.map((key) => key.kid)).toHaveLength(2);
    resetAuthorityKeysForTests();
    expect(loadAuthorityKeys({ [AUTHORITY_SIGNING_KEY_ENV]: der }).active!.kid).toBe(keys.active!.kid);
    const jwks = await authorityJwks(keys);
    expect(jwks.keys.map((key) => key.kid)).toEqual(keys.published.map((key) => key.kid));
    expect(jwks.keys.every((key) => key.kty === "OKP" && key.crv === "Ed25519" && !("d" in key))).toBe(true);
  });

  test("no key: nothing is active and the JWKS is empty", async () => {
    const keys = loadAuthorityKeys({});
    expect(keys.active).toBeNull();
    expect((await authorityJwks(keys)).keys).toEqual([]);
  });

  test("refuse a key that is not Ed25519 or not a key", () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const ec = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
    expect(() => loadAuthorityKeys({ [AUTHORITY_SIGNING_KEY_ENV]: ec })).toThrow(AuthorityKeyError);
    resetAuthorityKeysForTests();
    expect(() => loadAuthorityKeys({ [AUTHORITY_SIGNING_KEY_ENV]: "not-a-key" })).toThrow(AuthorityKeyError);
  });

  test("accept the key the standalone installer writes: the RFC 8410 header and 32 random bytes", () => {
    const der = Buffer.concat([Buffer.from("302e0201003005" + "06032b657004220420", "hex"), Buffer.alloc(32, 7)]);
    const keys = loadAuthorityKeys({ [AUTHORITY_SIGNING_KEY_ENV]: der.toString("base64") });
    expect(keys.active?.privateKey.asymmetricKeyType).toBe("ed25519");
  });

  test("the same key as active and NEXT is published once", () => {
    const der = ed25519Der();
    expect(loadAuthorityKeys({ [AUTHORITY_SIGNING_KEY_ENV]: der, [AUTHORITY_SIGNING_KEY_NEXT_ENV]: der }).published).toHaveLength(1);
  });
});

describe("signed document", () => {
  test("verifies against the published keys, for its installation only, for one hour", async () => {
    const keys = loadAuthorityKeys({ [AUTHORITY_SIGNING_KEY_ENV]: ed25519Der() });
    const content = buildAuthorityContent({
      installationId: INSTALLATION,
      organizationId: ORGANIZATION,
      people: [{ contactId: "c", consoleUserId: "u", platformIdentities: {}, actions: [...RAVI_ACTIONS] }],
    });
    const now = new Date("2026-11-28T12:00:00Z");
    const signed = await signAuthorityDocument({ content, version: 7, epoch: 1, key: keys.active!, now });

    expect(decodeProtectedHeader(signed.jws)).toEqual({ alg: "EdDSA", kid: keys.active!.kid, typ: AUTHORITY_JWS_TYPE });
    const jwks = createLocalJWKSet(await authorityJwks(keys));
    const { payload } = await jwtVerify(signed.jws, jwks, {
      issuer: AUTHORITY_ISSUER,
      audience: INSTALLATION,
      currentDate: new Date(now.getTime() + 30 * 60 * 1000),
    });
    expect(payload.ver).toBe(7);
    expect(payload.epoch).toBe(1);
    expect(payload.doc).toEqual(JSON.parse(canonicalJson(content)));
    expect(signed.expiresAt.getTime() - now.getTime()).toBe(AUTHORITY_DOCUMENT_TTL_MS);

    await expect(jwtVerify(signed.jws, jwks, { issuer: AUTHORITY_ISSUER, audience: "another-installation", currentDate: now })).rejects.toThrow();
    await expect(
      jwtVerify(signed.jws, jwks, { issuer: AUTHORITY_ISSUER, audience: INSTALLATION, currentDate: new Date(now.getTime() + AUTHORITY_DOCUMENT_TTL_MS + 1000) }),
    ).rejects.toThrow();
  });

  test("is refused under another key", async () => {
    const signer = loadAuthorityKeys({ [AUTHORITY_SIGNING_KEY_ENV]: ed25519Der() });
    const content = buildAuthorityContent({ installationId: INSTALLATION, organizationId: ORGANIZATION, people: [] });
    const signed = await signAuthorityDocument({ content, version: 1, epoch: 1, key: signer.active!, now: new Date() });
    resetAuthorityKeysForTests();
    const other = loadAuthorityKeys({ [AUTHORITY_SIGNING_KEY_ENV]: ed25519Der() });
    await expect(jwtVerify(signed.jws, createLocalJWKSet(await authorityJwks(other)), { audience: INSTALLATION })).rejects.toThrow();
  });

  test("the ETag changes with the version and with the signed bytes", () => {
    expect(authorityEtag(3, "a.b.c")).toBe(authorityEtag(3, "a.b.c"));
    expect(authorityEtag(3, "a.b.c")).not.toBe(authorityEtag(4, "a.b.c"));
    expect(authorityEtag(3, "a.b.c")).not.toBe(authorityEtag(3, "a.b.d"));
  });
});

describe("memory copy", () => {
  test("is null for an installation this process never built", () => {
    expect(issueAuthorityDocumentFromMemory({ installationId: INSTALLATION })).toBeNull();
  });

  test("keeps the newest document when two reads finish out of order", () => {
    const now = new Date();
    const entry = (version: number, epoch = 1) => ({
      version,
      epoch,
      verifiedAt: now,
      signed: { jws: `jws-${epoch}-${version}`, kid: "k", expiresAt: new Date(now.getTime() + AUTHORITY_DOCUMENT_TTL_MS) },
    });
    rememberServedDocument(INSTALLATION, entry(5));
    // The older read finishes last: it must not replace the newer one.
    rememberServedDocument(INSTALLATION, entry(4));
    expect(issueAuthorityDocumentFromMemory({ installationId: INSTALLATION, now })?.version).toBe(5);
    rememberServedDocument(INSTALLATION, entry(6));
    expect(issueAuthorityDocumentFromMemory({ installationId: INSTALLATION, now })?.version).toBe(6);
    // A restore raises the epoch: a lower version of a higher epoch is newer.
    rememberServedDocument(INSTALLATION, entry(2, 2));
    expect(issueAuthorityDocumentFromMemory({ installationId: INSTALLATION, now })?.jws).toBe("jws-2-2");
    rememberServedDocument(INSTALLATION, entry(9, 1));
    expect(issueAuthorityDocumentFromMemory({ installationId: INSTALLATION, now })?.jws).toBe("jws-2-2");
  });

  test("signing without a key is refused", async () => {
    const { issueAuthorityDocument } = await import("./document");
    await expect(issueAuthorityDocument({ installation: { id: INSTALLATION, organizationId: ORGANIZATION }, keys: { active: null, published: [] } })).rejects.toBeInstanceOf(
      AuthorityNotConfiguredError,
    );
  });
});
