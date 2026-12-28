import { describe, expect, test } from "bun:test";

import type { ConsoleWorkspace } from "./workspace";
import { testRole } from "@/server/console/authorization/test-helpers";

process.env.RAVI_GITHUB_APP_STATE_SECRET = "github-app-unit-test-secret";
process.env.RAVI_GITHUB_APP_CLIENT_ID = "Iv1.test";
process.env.RAVI_GITHUB_APP_CLIENT_SECRET = "test-secret";

const { openGithubUserSession, readGithubAppState, sealGithubUserSession, startGithubUserAuthorization } = await import("./github-app");

const workspace = (role: string) => ({
  membership: { role: testRole(role) },
  organization: { id: "org-1" },
  user: { id: "user-1" },
}) as unknown as ConsoleWorkspace;

/**
 * Flips one whole byte of the ciphertext (the third part of `iv.tag.ciphertext`) and encodes it again, so GCM has to refuse it.
 * Replacing the last two characters with "AA" is not a tamper: a seal that already ends in "AA" (1 in 4096, the nonce is random)
 * comes back as it was and opens.
 */
function tamperSealed(sealed: string): string {
  const [iv, tag, ciphertext] = sealed.split(".") as [string, string, string];
  const bytes = Buffer.from(ciphertext, "base64url");
  const middle = bytes.length >> 1;
  bytes[middle] = (bytes[middle] as number) ^ 0xff;
  return [iv, tag, bytes.toString("base64url")].join(".");
}

describe("GitHub sign-in", () => {
  test("sends people to GitHub with a signed state that names them and the installation", () => {
    const url = new URL(startGithubUserAuthorization(workspace("developer"), "123"));
    expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe("Iv1.test");
    expect(url.searchParams.get("redirect_uri")).toBe("https://console.ravi.bot/github/callback");

    const state = readGithubAppState(url.searchParams.get("state"));
    expect(state).toMatchObject({ installationId: "123", organizationId: "org-1", userId: "user-1" });
  });

  test("rejects a state someone changed", () => {
    const url = new URL(startGithubUserAuthorization(workspace("owner")));
    const [encoded, signature] = url.searchParams.get("state")!.split(".");
    const forged = Buffer.from(JSON.stringify({
      ...JSON.parse(Buffer.from(encoded!, "base64url").toString("utf8")),
      installationId: "999",
    })).toString("base64url");
    expect(readGithubAppState(`${forged}.${signature}`)).toBeNull();
  });

  test("only owners, admins and developers start it", () => {
    expect(() => startGithubUserAuthorization(workspace("viewer"))).toThrow("github_manage_forbidden");
  });

  test("the sealed sign-in opens only for the same person, untouched and unexpired", () => {
    const sealed = sealGithubUserSession({ exp: Date.now() + 60_000, token: "ghu_abc", userId: "user-1" });
    expect(sealed).not.toContain("ghu_abc");
    expect(openGithubUserSession(sealed, "user-1")?.token).toBe("ghu_abc");
    expect(openGithubUserSession(sealed, "user-2")).toBeNull();
    expect(openGithubUserSession(tamperSealed(sealed), "user-1")).toBeNull();

    const expired = sealGithubUserSession({ exp: Date.now() - 1, token: "ghu_abc", userId: "user-1" });
    expect(openGithubUserSession(expired, "user-1")).toBeNull();
  });

  test("a seal that ends in AA is refused once tampered, though replacing its last two characters with AA changes nothing", () => {
    // The search for a seal that ends in "AA" takes about 4096 tries (about ten milliseconds); 200000 tries fail to find one
    // with a chance of about 1 in 10^21.
    const session = { exp: Date.now() + 60_000, token: "ghu_abc", userId: "user-1" };
    let sealed = sealGithubUserSession(session);
    for (let tries = 1; !sealed.endsWith("AA"); tries += 1) {
      if (tries > 200_000) throw new Error("no seal ending in AA in 200000 tries");
      sealed = sealGithubUserSession(session);
    }
    const rewritten = `${sealed.slice(0, -2)}AA`;
    expect(rewritten).toBe(sealed);
    expect(openGithubUserSession(rewritten, "user-1")?.token).toBe("ghu_abc");
    expect(tamperSealed(sealed)).not.toBe(sealed);
    expect(openGithubUserSession(tamperSealed(sealed), "user-1")).toBeNull();
  });

  test("a seal rewritten to name another person does not open for them", () => {
    // Without the authentication of GCM the ciphertext is malleable: flipping a byte of it flips the same byte of the JSON, and
    // the "1" of "user-1" can be turned into a "2". `tamperSealed` flips a byte in the middle, which only breaks the JSON, so
    // the tests above would pass without the authentication too; this one would open the session as user-2.
    const sealed = sealGithubUserSession({ exp: Date.now() + 60_000, token: "ghu_abc", userId: "user-1" });
    const [iv, tag, ciphertext] = sealed.split(".") as [string, string, string];
    const bytes = Buffer.from(ciphertext, "base64url");
    const at = bytes.length - 3; // the "1" of "user-1" in {"exp":...,"token":"ghu_abc","userId":"user-1"}
    bytes[at] = (bytes[at] as number) ^ ("1".charCodeAt(0) ^ "2".charCodeAt(0));
    const forged = [iv, tag, bytes.toString("base64url")].join(".");
    expect(openGithubUserSession(forged, "user-2")).toBeNull();
  });
});
