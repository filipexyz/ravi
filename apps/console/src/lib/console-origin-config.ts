// Where the installation's public origin comes from, read when the server RUNS and never when it is built.
//
// One image serves whichever origin the installer gives it (an IP, a hostname, a port), and the installer does not
// know that origin until it runs. A static `process.env.NEXT_PUBLIC_CONSOLE_URL` is inlined by the bundler with the value
// the build saw, so an image built with one origin would answer with it forever, whatever its environment says. The
// keys below are read through a variable on purpose: a computed member is never inlined. The CI job "Open image" builds
// the image with a probe origin in the build environment and fails when that string is anywhere in the output. Do not
// write the name `NEXT_PUBLIC_CONSOLE_URL` anywhere else in code that ships: `src/lib/console-origin-config.test.ts`
// reads the sources and fails when it appears.

/** The hosted Console. Only the hosted (WorkOS) distribution may fall back to it. */
export const HOSTED_CONSOLE_ORIGIN = "https://console.ravi.bot";

/**
 * Names the origin may be set under, strongest first. `RAVI_CONSOLE_ORIGIN` is the name of the standalone installation;
 * `NEXT_PUBLIC_CONSOLE_URL` is the name the hosted Console and the self-host pilot already set at runtime.
 */
export const STANDALONE_ORIGIN_KEY = "RAVI_CONSOLE_ORIGIN";
const ORIGIN_KEYS = [STANDALONE_ORIGIN_KEY, "NEXT_PUBLIC_CONSOLE_URL"] as const;

export type OriginEnv = Readonly<Record<string, string | undefined>>;

/** The configured value, trimmed and untouched otherwise, or `undefined` when no key carries one. */
export function configuredConsoleOrigin(env: OriginEnv = process.env): string | undefined {
  for (const key of ORIGIN_KEYS) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

/**
 * A standalone installation has no hosted Console to send people to, so an origin that is missing there is an error
 * and never `console.ravi.bot`. The same test as `oidcModeEnabled()`, kept here so this file imports nothing.
 */
export function isStandaloneInstallation(env: OriginEnv = process.env) {
  return env.RAVI_AUTH_MODE === "oidc";
}

/** The origin to put in links, without a trailing slash: the configured one, else the hosted Console when that is allowed. */
export function consoleLinkBase(env: OriginEnv = process.env): string {
  const configured = configuredConsoleOrigin(env)?.replace(/\/+$/, "");
  if (configured) return configured;
  return hostedFallback(env);
}

/**
 * `value` with a scheme: one that starts with `http:` or `https:` is kept and a value without one is read as https. A scheme is
 * case-insensitive (`HTTPS://host:8443` is https) and how many slashes follow it is left to `new URL`, which reads
 * `https:/host` and `https:host` as `https://host`, as the OIDC config does. This is the one place the rule is written: a copy
 * of it that wants `//` or matches the scheme case-sensitively prefixes a second `https://` and reads the original scheme as
 * the host (`https://https`). A host that only starts with those letters (`https.example.test:8443`) is not a scheme.
 *
 * `new URL` reads the scheme of the value after it has dropped the C0 control characters and spaces at both ends and every tab
 * and newline, so the check looks at the value the same way: a tab inside `https` is still https for the OIDC config, and
 * would otherwise get a second `https://` here.
 */
export function withDefaultScheme(value: string): string {
  // The control characters in these patterns are the point: they are what the URL standard drops.
  const seen = value.replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, "").replace(/[\t\n\r]/g, "");
  return /^https?:/i.test(seen) ? value : `https://${value}`;
}

/**
 * The configured origin as `scheme://host[:port]`, a value without a scheme read as https. `undefined` when none is
 * configured or it does not parse; callers choose their own fallback (the request, the hosted Console, nothing). Every
 * caller that needs an origin reads it here: `configuredConsoleOrigin` is the raw string, for the one reader that validates
 * it with a schema of its own (`src/lib/auth/oidc-config.ts`).
 */
export function configuredConsoleOriginUrl(env: OriginEnv = process.env): string | undefined {
  const configured = configuredConsoleOrigin(env);
  if (!configured) return undefined;
  try {
    return new URL(withDefaultScheme(configured)).origin;
  } catch {
    return undefined;
  }
}

/** `consoleLinkBase` for callers that need an origin: the configured one when valid, else the hosted Console when allowed. */
export function consoleOriginOrHosted(env: OriginEnv = process.env): string {
  return configuredConsoleOriginUrl(env) ?? hostedFallback(env);
}

function hostedFallback(env: OriginEnv): string {
  if (isStandaloneInstallation(env)) {
    throw new Error("The Console origin is not configured: set RAVI_CONSOLE_ORIGIN.");
  }
  return HOSTED_CONSOLE_ORIGIN;
}
