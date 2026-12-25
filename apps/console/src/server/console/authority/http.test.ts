import { describe, expect, test } from "bun:test";

import { CliApiError } from "@/server/cli/errors";

import { AuthorityNotConfiguredError, type IssuedAuthorityDocument } from "./document";
import { readAuthorityDocument, type AuthorityReadDeps } from "./http";

const INSTALLATION = { id: "11111111-1111-4111-8111-111111111111", organizationId: "22222222-2222-4222-8222-222222222222" };

const issuedDoc = (fromMemory = false): IssuedAuthorityDocument => ({
  jws: "a.b.c",
  etag: '"1.x"',
  version: 1,
  epoch: 1,
  kid: "k",
  expiresAt: new Date("2026-11-28T13:00:00Z"),
  fromMemory,
});

function request() {
  return new Request("https://console.test/api/cli/authority/document", { headers: { authorization: "Bearer token" } });
}

function deps(subjectType: "installation" | "user", overrides: Partial<AuthorityReadDeps> = {}) {
  const calls: Array<Parameters<AuthorityReadDeps["issue"]>[0]> = [];
  const value: AuthorityReadDeps = {
    secret: () => "secret",
    verifyToken: async () => ({ subjectType, localInstallationId: INSTALLATION.id }),
    authenticateInstallation: async () => INSTALLATION,
    authenticateUser: async () => ({ installation: INSTALLATION, consoleUserId: "user-1", holdsRaviAdmin: false }),
    issue: async (input) => {
      calls.push(input);
      return issuedDoc();
    },
    issueFromMemory: () => issuedDoc(true),
    ...overrides,
  };
  return { value, calls };
}

function unavailable(): Error {
  return Object.assign(new Error("query failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
}

async function refusal(promise: Promise<unknown>): Promise<CliApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof CliApiError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("who reads the authority document", () => {
  test("the installation credential reads the installation's full document", async () => {
    const { value, calls } = deps("installation");
    await readAuthorityDocument(request(), "req", value);
    expect(calls).toEqual([{ installation: INSTALLATION }]);
  });

  test("a ravi login session without ravi.admin reads only its own user's entry", async () => {
    const { value, calls } = deps("user");
    await readAuthorityDocument(request(), "req", value);
    expect(calls).toEqual([{ installation: INSTALLATION, subject: { consoleUserId: "user-1" } }]);
  });

  test("a ravi login session whose role holds ravi.admin reads the installation's full document", async () => {
    const { value, calls } = deps("user", {
      authenticateUser: async () => ({ installation: INSTALLATION, consoleUserId: "owner-1", holdsRaviAdmin: true }),
    });
    await readAuthorityDocument(request(), "req", value);
    expect(calls).toEqual([{ installation: INSTALLATION }]);
  });

  test("no token, or a token that does not verify, is refused", async () => {
    const { value } = deps("installation");
    expect((await refusal(readAuthorityDocument(new Request("https://console.test/x"), "req", value))).status).toBe(401);
    const bad = deps("installation", { verifyToken: async () => Promise.reject(new Error("bad")) }).value;
    expect((await refusal(readAuthorityDocument(request(), "req", bad))).code).toBe("AUTH_EXPIRED");
  });

  test("no signing key answers 503 authority_not_configured", async () => {
    const { value } = deps("installation", { issue: async () => Promise.reject(new AuthorityNotConfiguredError()) });
    const error = await refusal(readAuthorityDocument(request(), "req", value));
    expect(error.status).toBe(503);
    expect(error.details).toEqual({ reason: "authority_not_configured" });
  });
});

describe("when the database is unavailable", () => {
  test("the installation credential gets the recent copy of this process", async () => {
    const { value } = deps("installation", { authenticateInstallation: async () => Promise.reject(unavailable()) });
    expect((await readAuthorityDocument(request(), "req", value)).fromMemory).toBe(true);
  });

  test("with no recent copy it fails closed", async () => {
    const { value } = deps("installation", {
      authenticateInstallation: async () => Promise.reject(unavailable()),
      issueFromMemory: () => null,
    });
    const error = await refusal(readAuthorityDocument(request(), "req", value));
    expect(error.status).toBe(503);
    expect(error.details).toEqual({ reason: "authority_unavailable" });
  });

  test("a ravi login session never gets a copy", async () => {
    let asked = false;
    const { value } = deps("user", {
      authenticateUser: async () => Promise.reject(unavailable()),
      issueFromMemory: () => {
        asked = true;
        return issuedDoc(true);
      },
    });
    expect((await refusal(readAuthorityDocument(request(), "req", value))).status).toBe(503);
    expect(asked).toBe(false);
  });

  test("any other error is not a reason to serve a copy", async () => {
    const { value } = deps("installation", { issue: async () => Promise.reject(new TypeError("bug")) });
    await expect(readAuthorityDocument(request(), "req", value)).rejects.toBeInstanceOf(TypeError);
  });
});

describe("which ravi login sessions read the full document", () => {
  test("owner and admin do (they hold ravi.admin); developer, viewer and billing do not", async () => {
    const { testRole } = await import("@/server/console/authorization/test-helpers");
    const { sessionReadsWholeDocument } = await import("./http");
    expect(
      Object.fromEntries(["owner", "admin", "developer", "viewer", "billing"].map((key) => [key, sessionReadsWholeDocument(testRole(key))])),
    ).toEqual({ owner: true, admin: true, developer: false, viewer: false, billing: false });
    expect(sessionReadsWholeDocument(null)).toBe(false);
  });
});
