import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { configuredWorkOSRedirectUri } from "@/lib/auth/config";
import { configuredConsoleOriginUrl } from "@/lib/console-origin-config";
import { getCliAuthPublicConfig } from "@/server/cli/config";
import { libraryOrigin } from "@/server/console/library/cli";
import { raviLinkConsoleOrigin } from "@/server/console/ravi-link-requests";

// Every place that turns the configured Console origin into a URL reads it through `src/lib/console-origin-config.ts`, so
// one value gives one answer everywhere. Before they did, four of them had a parser of their own and each was wrong in its
// own way: an uppercase scheme (`HTTPS://host:8443`) became the host `https` (`https://https`), and a value without a
// scheme (`localhost:3000`) became the origin `"null"` or the request's origin. This table is the guard: a value, and what
// each caller has to make of it. The meeting citations are the one caller that is private to its module, they are covered in
// `operations/knowledge-meetings.test.ts`.
const REQUEST_URL = "http://127.0.0.1:3000/api/cli/auth/config";
const REQUEST_ORIGIN = "http://127.0.0.1:3000";

const ORIGIN_VARIABLES = [
  "RAVI_CONSOLE_ORIGIN",
  "NEXT_PUBLIC_CONSOLE_URL",
  "NEXT_PUBLIC_WORKOS_REDIRECT_URI",
  "WORKOS_REDIRECT_URI",
  "VERCEL_PROJECT_PRODUCTION_URL",
  "VERCEL_BRANCH_URL",
  "VERCEL_URL",
  "WORKOS_CLI_AUTH_MODE",
  "WORKOS_CLI_DEVICE_AUTHORIZATION_URL",
  "WORKOS_CLI_TOKEN_URL",
  "RAVI_AUTH_MODE",
];

const originalEnv = { ...process.env };

beforeEach(() => {
  for (const key of ORIGIN_VARIABLES) delete process.env[key];
});

afterEach(() => {
  process.env = { ...originalEnv };
});

function cliExchange() {
  return getCliAuthPublicConfig(REQUEST_URL, { flow: "console_device" }).endpoints.exchange;
}

/** The value as configured, and the origin every caller has to get from it. */
const VALID: Array<[string, string]> = [
  ["https://console.example.test", "https://console.example.test"],
  ["HTTPS://console.example.test:8443", "https://console.example.test:8443"],
  ["Http://10.0.0.7:8080/a/b", "http://10.0.0.7:8080"],
  ["console.example.test", "https://console.example.test"],
  ["localhost:3000", "https://localhost:3000"],
  ["  https://console.example.test/  ", "https://console.example.test"],
  // A typo of the separator: `new URL`, and so the OIDC config, reads these as `https://host`. A rule that wants `//` read the
  // first as the host `https` and the second as no origin.
  ["https:/console.example.test", "https://console.example.test"],
  ["https:console.example.test", "https://console.example.test"],
  ["HTTP:/10.0.0.7:8080", "http://10.0.0.7:8080"],
  // A host that only starts with those letters is a host.
  ["https.example.test:8443", "https://https.example.test:8443"],
  ["httpsfoo.test", "https://httpsfoo.test"],
];

/** Not set, or not an origin: each caller keeps the fallback it had. */
const NO_ORIGIN: Array<string | undefined> = [undefined, "", "https://", "https:", "not an origin at all %%"];

describe("one configured origin, one answer at every caller", () => {
  for (const [value, origin] of VALID) {
    test(`RAVI_CONSOLE_ORIGIN=${JSON.stringify(value)} is ${origin}`, () => {
      process.env.RAVI_CONSOLE_ORIGIN = value;
      expect(configuredConsoleOriginUrl()).toBe(origin);
      expect(cliExchange()).toBe(`${origin}/api/cli/auth/exchange`);
      expect(libraryOrigin(REQUEST_URL)).toBe(origin);
      expect(raviLinkConsoleOrigin(REQUEST_URL)).toBe(origin);
      expect(configuredWorkOSRedirectUri()).toBe(`${origin}/callback`);
    });
  }

  test("the older name is read the same way when the new one is not set", () => {
    process.env.NEXT_PUBLIC_CONSOLE_URL = "HTTPS://Legacy.example.test:9443";
    expect(configuredConsoleOriginUrl()).toBe("https://legacy.example.test:9443");
    expect(cliExchange()).toBe("https://legacy.example.test:9443/api/cli/auth/exchange");
    expect(libraryOrigin(REQUEST_URL)).toBe("https://legacy.example.test:9443");
    expect(raviLinkConsoleOrigin(REQUEST_URL)).toBe("https://legacy.example.test:9443");
    expect(configuredWorkOSRedirectUri()).toBe("https://legacy.example.test:9443/callback");
  });

  for (const value of NO_ORIGIN) {
    test(`RAVI_CONSOLE_ORIGIN=${JSON.stringify(value)} is no origin: the CLI, the library and ravi link use the request's, WorkOS has none`, () => {
      if (value !== undefined) process.env.RAVI_CONSOLE_ORIGIN = value;
      expect(configuredConsoleOriginUrl()).toBeUndefined();
      expect(cliExchange()).toBe(`${REQUEST_ORIGIN}/api/cli/auth/exchange`);
      expect(libraryOrigin(REQUEST_URL)).toBe(REQUEST_ORIGIN);
      expect(raviLinkConsoleOrigin(REQUEST_URL)).toBe(REQUEST_ORIGIN);
      expect(configuredWorkOSRedirectUri()).toBeUndefined();
    });
  }
});

describe("the other URLs the CLI config and the WorkOS redirect read use the same scheme rule", () => {
  test("WORKOS_CLI_*_URL with an uppercase scheme is that URL, not a host called https", () => {
    process.env.WORKOS_CLIENT_ID = "client_authkit";
    process.env.WORKOS_CLI_DEVICE_AUTHORIZATION_URL = "HTTPS://auth.example.test/device";
    process.env.WORKOS_CLI_TOKEN_URL = "Https://auth.example.test/token";
    const { endpoints } = getCliAuthPublicConfig(REQUEST_URL);
    expect(endpoints.deviceAuthorization).toBe("https://auth.example.test/device");
    expect(endpoints.token).toBe("https://auth.example.test/token");
  });

  test("WORKOS_REDIRECT_URI with an uppercase scheme is that URL", () => {
    process.env.WORKOS_REDIRECT_URI = "HTTPS://console.example.test/callback";
    expect(configuredWorkOSRedirectUri()).toBe("https://console.example.test/callback");
  });

  test("a bare host in either is read as https, as before", () => {
    process.env.WORKOS_CLIENT_ID = "client_authkit";
    process.env.WORKOS_CLI_TOKEN_URL = "auth.example.test/token";
    process.env.WORKOS_REDIRECT_URI = "console.example.test";
    expect(getCliAuthPublicConfig(REQUEST_URL).endpoints.token).toBe("https://auth.example.test/token");
    expect(configuredWorkOSRedirectUri()).toBe("https://console.example.test/callback");
  });
});
