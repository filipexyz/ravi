/**
 * Automatic rollback of a `ravi update` whose target did not converge.
 *
 * Package and state always move together: the state stores go back to the
 * snapshot taken before the target started (`update-snapshot.ts`), and the
 * exact release that wrote them is reinstalled and started through its own
 * CLI. What the target wrote during the attempt is kept aside, never deleted.
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ManagedDaemonProcess } from "./cli/daemon-restart-supervision.js";
import { readDaemonSchemaPhase } from "./db/daemon-schema-owner.js";
import {
  buildManagedRuntimeIdentity,
  findRaviPackageRoot,
  managedRuntimeBundlePath,
  managedRuntimeMatchesTarget,
  normalizeRuntimePath,
  resolveManagedRuntimeTargetFromPackageRoot,
  type ManagedRuntimeProcessSnapshot,
  type ManagedRuntimeTarget,
} from "./managed-runtime.js";
import {
  CHANNELS_PM2_PROCESS_NAME,
  clearedPm2ContextEnv,
  PM2_PROCESS_NAME,
  type Pm2Process,
  pm2StartRefusal,
  runVerifiedPm2Action,
  stableWorkingDirectory,
} from "./pm2.js";
import { readRuntimeBootReceipt } from "./runtime-process-identity.js";
import { observeStableManagedRuntime } from "./runtime-stability.js";
import { compareRaviVersions } from "./update-preflight.js";
import { updateNoticeKeys, updateSupervisorResultSeenPath } from "./update-result-notice.js";
import { settleThreadFenceLeftovers } from "./threads/fence-adoption.js";
import {
  acquireStateStoreOwnership,
  readUpdateSnapshot,
  restoreUpdateSnapshot,
  UpdateSnapshotRestoreError,
  updateSnapshotManualRestoreCommands,
  updateSnapshotsDir,
  updateSnapshotUnusable,
  type UpdateSnapshotManifest,
} from "./update-snapshot.js";

export type GlobalInstallMethod = "bun" | "npm";

export type UpdateRollbackPlan = {
  /** The release the daemon was running: the one that wrote the state. */
  previousRelease: string;
  method: GlobalInstallMethod;
  /** The global install the target went into; the previous release goes back to the same place. */
  packageRoot: string;
  channelsOnline: boolean;
  /**
   * How `previousRelease` is known: the daemon's boot receipt, with the bundle's digest; for a daemon that writes
   * none, the version PM2 recorded when it launched it, or the operator's `--running-release`. Absent means
   * `receipt`. The rollback proves the release runs again the same way: by its receipt, or by PM2's record.
   */
  evidence?: "receipt" | "pm2" | "declared";
};

/** The first release whose processes write a boot receipt; an older one is known by PM2's record or its operator. */
export const BOOT_RECEIPTS_RELEASE = "3.261104.2";

/** A Ravi release number, such as 3.261101.3. */
export function isRaviRelease(value: string): boolean {
  return /^\d+\.\d{6}\.\d+$/.test(value);
}

/** `askOperator`: the operator's `--running-release` can settle what stopped the plan. */
export type UnreceiptedRelease = { plan: UpdateRollbackPlan } | { reason: string; askOperator: boolean };

/**
 * The release of an online daemon that wrote no boot receipt (a release before 3.261104.2), so the update can take
 * the waypoint with a rollback to it. Null when this does not apply: no global install, no daemon online, or a daemon
 * with a receipt, which decides by itself (`resolveUpdateRollbackPlan`).
 *
 * Weaker evidence than a receipt, which carries the bundle's digest: PM2 reads `pm2_env.version` from the
 * package.json nearest the script it launches, each time it launches it. That counts only when the script is inside
 * this install's package (not a launcher or another install), and only as a release that writes no receipt: a later
 * one would have written one, so PM2 and the state would disagree. The operator's `--running-release` stands in when
 * PM2's record is not usable, and must agree with it when it is. Whatever fails gives the reason, and the update
 * refuses: it never guesses.
 */
export function resolveUnreceiptedRollbackPlan(input: {
  target: ManagedRuntimeTarget;
  processes: Pm2Process[];
  stateDir: string;
  declaredRelease?: string | null;
}): UnreceiptedRelease | null {
  const method = globalInstallMethodOf(input.target.cwd);
  const daemon = input.processes.find((process) => process.name === PM2_PROCESS_NAME);
  // An online registration with no process (PM2 keeps one when a launcher fails) is no running release at all.
  const running = daemon?.status === "online" && Number.isInteger(daemon.pid) && daemon.pid > 0;
  if (!method || !daemon || !running || readRuntimeBootReceipt(daemon, input.stateDir)) return null;
  const channelsOnline = input.processes.some(
    (process) => process.name === CHANNELS_PM2_PROCESS_NAME && process.status === "online",
  );
  const plan = (previousRelease: string, evidence: "pm2" | "declared"): UnreceiptedRelease => ({
    plan: { previousRelease, method, packageRoot: input.target.cwd, channelsOnline, evidence },
  });
  const writesReceipts = (release: string) => compareRaviVersions(release, BOOT_RECEIPTS_RELEASE) >= 0;

  // PM2's record, when it is the daemon's: launched from a script of this install's package.
  const recorded = daemon.version && daemon.version !== "N/A" ? daemon.version : null;
  const pm2Problem = !insidePackage(daemon.execPath, input.target.cwd)
    ? "PM2 launches the daemon from a script outside this install's package (a launcher, or another install), so " +
      "the version it recorded is not the daemon's release"
    : !recorded
      ? "PM2 recorded no version for the daemon"
      : !isRaviRelease(recorded)
        ? `PM2 recorded ${recorded} for the daemon, which is not a Ravi release`
        : null;
  const pm2Release = pm2Problem ? null : recorded;

  const declared = input.declaredRelease;
  if (declared) {
    if (!isRaviRelease(declared))
      return { reason: `--running-release ${declared} is not a Ravi release`, askOperator: false };
    if (writesReceipts(declared))
      return {
        reason: `--running-release says Ravi ${declared}, a release that writes a boot record`,
        askOperator: false,
      };
    if (pm2Release && pm2Release !== declared)
      return {
        reason: `PM2 recorded Ravi ${pm2Release} for the daemon, not the ${declared} given with --running-release`,
        askOperator: false,
      };
    return plan(declared, "declared");
  }
  if (!pm2Release) return { reason: pm2Problem ?? "PM2 recorded no version for the daemon", askOperator: true };
  if (writesReceipts(pm2Release))
    return {
      reason: `PM2 recorded Ravi ${pm2Release} for the daemon, a release that writes a boot record`,
      askOperator: false,
    };
  return plan(pm2Release, "pm2");
}

function insidePackage(path: string | null | undefined, packageRoot: string): boolean {
  return Boolean(path) && normalizeRuntimePath(findRaviPackageRoot(path!)) === normalizeRuntimePath(packageRoot);
}

/**
 * Whether PM2 runs `release` from this install, for a release that writes no receipt: online, launched from a script
 * of the install's package and, for the daemon, with that version recorded. The runner may run through bun (its
 * bundle is then the first argument), and PM2 records bun's version for it instead.
 */
function pm2RunsRelease(
  processes: Pm2Process[],
  name: typeof PM2_PROCESS_NAME | typeof CHANNELS_PM2_PROCESS_NAME,
  target: ManagedRuntimeTarget,
  release: string,
): boolean {
  const current = processes.find((process) => process.name === name);
  // PM2 keeps an online registration with PID 0 when a launcher fails: that runs nothing.
  if (!current || current.status !== "online" || !Number.isInteger(current.pid) || current.pid <= 0) return false;
  if (name === CHANNELS_PM2_PROCESS_NAME)
    return insidePackage(current.execPath, target.cwd) || insidePackage(current.args?.[0], target.cwd);
  return insidePackage(current.execPath, target.cwd) && current.version === release;
}

/** `managedRuntimeMatchesTarget` for a release that writes no receipt, from what PM2 records. */
function pm2MatchesRelease(
  previousProcesses: ManagedRuntimeProcessSnapshot[],
  processes: Pm2Process[],
  target: ManagedRuntimeTarget,
  release: string,
): boolean {
  for (const name of [PM2_PROCESS_NAME, CHANNELS_PM2_PROCESS_NAME] as const) {
    const previous = previousProcesses.find((process) => process.name === name);
    if (!previous) continue;
    if (previous.status !== "online") {
      if (processes.some((process) => process.name === name)) return false;
      continue;
    }
    if (!pm2RunsRelease(processes, name, target, release)) return false;
  }
  return true;
}

/** Which global installer owns this package directory; null for a source checkout or anything else. */
export function globalInstallMethodOf(packageRoot: string): GlobalInstallMethod | null {
  const normalized = (normalizeRuntimePath(packageRoot) ?? packageRoot).toLowerCase();
  if (normalized.includes("/.bun/")) return "bun";
  if (normalized.includes("/node_modules/")) return "npm";
  return null;
}

/**
 * Whether this update can roll back on its own, decided before any stop. It
 * can when the target is a global install, the daemon that was running proved
 * its release with a boot receipt, ran from that same install, and that
 * release is not the target. Anything else keeps the update without a
 * snapshot or rollback.
 */
export function resolveUpdateRollbackPlan(input: {
  target: ManagedRuntimeTarget;
  processes: Pm2Process[];
  stateDir: string;
}): UpdateRollbackPlan | null {
  const method = globalInstallMethodOf(input.target.cwd);
  if (!method) return null;
  const identity = buildManagedRuntimeIdentity(input.processes, input.target.bundlePath, -1, {
    stateDir: input.stateDir,
  });
  const daemon = identity.daemon;
  if (!daemon.online || !daemon.identityVerified || !daemon.runningVersion) return null;
  if (daemon.runningVersion === input.target.version) return null;
  if (normalizeRuntimePath(findRaviPackageRoot(daemon.bundlePath)) !== normalizeRuntimePath(input.target.cwd))
    return null;
  return {
    previousRelease: daemon.runningVersion,
    method,
    packageRoot: input.target.cwd,
    channelsOnline: identity.channels.online,
    evidence: "receipt",
  };
}

export const UPDATE_ROLLBACK_UNAVAILABLE = "UPDATE_ROLLBACK_UNAVAILABLE";

export const UPDATE_LEGACY_SERVICE = "UPDATE_LEGACY_SERVICE";

/**
 * The launchd agent and the systemd unit of Ravi before PM2. Every release's `ravi daemon start` stops and deletes
 * them when it finds them (`cleanupLegacyServices`), so an update or a rollback that runs another release's CLI refuses
 * first while one is there: removing a service is the operator's call.
 */
export function legacyServiceFiles(home: string = homedir()): string[] {
  return [join(home, "Library", "LaunchAgents", "sh.ravi.daemon.plist"), "/etc/systemd/system/ravi.service"].filter(
    (path) => existsSync(path),
  );
}

export class UpdateLegacyServiceError extends Error {
  readonly code = UPDATE_LEGACY_SERVICE;
  constructor(files: string[], what: string) {
    super(
      `${UPDATE_LEGACY_SERVICE}: ${what} runs another release's \`ravi daemon start\`, which stops and deletes the ` +
        `service Ravi ran under before PM2 (${files.join(", ")}). Nothing was stopped. Remove that service yourself ` +
        "(or confirm it is not in use and delete the file), then run it again.",
    );
    this.name = "UpdateLegacyServiceError";
  }
}

export const UPDATE_PREVIOUS_RELEASE_UNAVAILABLE = "UPDATE_PREVIOUS_RELEASE_UNAVAILABLE";

/** Whether the npm registry answers for `ravi.bot@<release>`: a rollback installs it again. */
export type ReleaseAvailability = { ok: true } | { ok: false; reason: string; cause?: unknown };

/**
 * A probe before any stop: the release a rollback would install again must be in the registry now. Found out after
 * the stop (a release that does not exist, a typo in `--running-release`), the host stays down; on a host with no
 * shell access nobody can fix that by hand.
 */
export async function releaseInRegistry(
  release: string,
  method: GlobalInstallMethod = "bun",
  options: { env?: NodeJS.ProcessEnv; home?: string; fetchRelease?: typeof fetch } = {},
): Promise<ReleaseAvailability> {
  const registry = readInstallerRegistry(method, options.env ?? process.env, options.home ?? homedir());
  if (registry.problem) return { ok: false, reason: `${registry.problem}, so ravi.bot@${release} cannot be looked up` };
  // Only an http or https registry is asked; any other value is refused without being echoed.
  if (!httpRegistry(registry.url))
    return { ok: false, reason: `${NOT_AN_HTTP_REGISTRY} cannot be asked for ravi.bot@${release}` };
  const url = `${registry.url}/ravi.bot/${encodeURIComponent(release)}`;
  // Every message and record names the registry this way; the address the request goes to is never shown.
  const shown = displayedRegistry(registry.url);
  let response: Response;
  try {
    response = await (options.fetchRelease ?? fetch)(url, {
      headers: registry.headers,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (cause) {
    return registryUnanswered(release, shown, [url, registry.url, registry.address], registry.secrets, cause);
  }
  if (response.status === 404) return { ok: false, reason: `ravi.bot@${release} is not in the registry at ${shown}` };
  if (response.status === 401 || response.status === 403)
    return {
      ok: false,
      reason:
        `the registry at ${shown} answered ${response.status} for ravi.bot@${release}, asked with ` +
        `${registry.credential ? `the ${registry.credential}` : "no credential"}. The check sends what the installer ` +
        "would: for that host, `_authToken`, `_auth` or `username` and `_password` in ~/.npmrc, the token or user " +
        "and password of bun's install registry in bunfig.toml, or a `user:password@` in the address",
    };
  if (!response.ok)
    return { ok: false, reason: `the registry at ${shown} answered ${response.status} for ravi.bot@${release}` };
  return { ok: true };
}

const NOT_AN_HTTP_REGISTRY = "the configured registry (not an http(s) URL)";

/**
 * The registry as an http or https URL, or null. Any other value is neither shown nor asked: a URL parser reads
 * `user:password@host/path` as the scheme `user:`, so its password would pass for a path.
 */
function httpRegistry(url: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // no-cause: A value that does not parse is not an http(s) URL; it is neither shown nor asked.
    return null;
  }
  return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
}

/**
 * The registry as a message or a record names it: without user, password, query and fragment, any of which can carry
 * a credential (`https://user:password@host/`). A value that is not an http or https URL is not shown at all.
 */
export function displayedRegistry(url: string): string {
  const shown = httpRegistry(url);
  if (!shown) return NOT_AN_HTTP_REGISTRY;
  shown.username = "";
  shown.password = "";
  shown.search = "";
  shown.hash = "";
  return shown.toString().replace(/\/+$/, "");
}

/**
 * A registry that does not answer is a reason to refuse too. Its error goes on only as its name, its code and its
 * message with the request's addresses (and a password in them) taken out: the raw error of `fetch` can carry the
 * address the request went to, credentials included.
 */
function registryUnanswered(
  release: string,
  shown: string,
  addresses: string[],
  secrets: string[],
  cause: unknown,
): ReleaseAvailability {
  const error = cause instanceof Error ? cause : null;
  // The whole addresses first (they become the shown one), then the credentials in any form left (they become ***).
  const credentials = [
    ...secrets,
    ...addresses.flatMap((address) => {
      try {
        const { password, username } = new URL(address);
        return [password, safeDecode(password), ...(username.length >= 3 ? [username, safeDecode(username)] : [])];
      } catch {
        // no-cause: An address that is not a URL has no credential to take apart; it is taken out as a whole.
        return [];
      }
    }),
  ];
  const longestFirst = (values: string[]) =>
    values.filter((value) => value.length > 0).sort((a, b) => b.length - a.length);
  let message = error ? error.message : String(cause);
  for (const address of longestFirst(addresses)) message = message.split(address).join(shown);
  for (const credential of longestFirst(credentials)) message = message.split(credential).join("***");
  const code = (error as { code?: unknown } | null)?.code;
  const sanitized = new Error(`${typeof code === "string" ? `${code}: ` : ""}${message}`);
  sanitized.name = error?.name ?? "Error";
  if (typeof code === "string") (sanitized as Error & { code?: string }).code = code;
  return {
    ok: false,
    reason: `the registry at ${shown} did not answer for ravi.bot@${release} (${sanitized.message})`,
    cause: sanitized,
  };
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    // no-cause: A value that does not decode is taken out as written.
    return value;
  }
}

const PUBLIC_REGISTRY = "https://registry.npmjs.org";

/**
 * The registry the installer reads ravi.bot from, so the probe sees what the install sees (a mirror included): its
 * environment first (`BUN_CONFIG_REGISTRY` for bun, `npm_config_registry`), then `~/.npmrc` (both read it, and bun
 * prefers it to its own config; the last `registry=` line wins), then bun's `bunfig.toml` `[install] registry`, then
 * the public registry. With it, the credential the installer would send there, and to that host only: what `~/.npmrc`
 * gives that host (`_authToken`, `_auth`, `username` and `_password`), else the token or the user and password of
 * bun's registry entry, else a `user:password@` in the address (taken off the address); `${VAR}` expanded from the
 * environment. Never printed, logged or recorded.
 */
export function installerRegistry(
  method: GlobalInstallMethod,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): { url: string; headers: Record<string, string> } {
  const { url, headers } = readInstallerRegistry(method, env, home);
  return { url, headers };
}

type InstallerRegistry = {
  url: string;
  /** The address as configured, credentials included: taken out of any text that could quote it. */
  address: string;
  headers: Record<string, string>;
  /** Which credential goes along, by its source (never its value), or null. */
  credential: string | null;
  /** Every credential value, to take out of any text that could quote them. */
  secrets: string[];
  /** Why the installer's configuration cannot be read as the installer would (the check refuses), or null. */
  problem: string | null;
};

function readInstallerRegistry(method: GlobalInstallMethod, env: NodeJS.ProcessEnv, home: string): InstallerRegistry {
  const read = (path: string): string | null => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      // no-cause: A config file that does not exist (or cannot be read) does not set the registry.
      return null;
    }
  };
  const expand = (value: string) => value.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_, name: string) => env[name] ?? "");
  const npmrc = read(join(home, ".npmrc"));
  // The last line for a key wins, as in npm's ini reading. Cut at the first `=` (linear, whatever the line holds),
  // and a value in quotes loses them, as npm and bun read `_authToken="${NPM_TOKEN}"`.
  const unquote = (value: string): string => {
    const quote = value[0];
    if (value.length < 2 || (quote !== '"' && quote !== "'") || value[value.length - 1] !== quote) return value;
    if (quote === '"') {
      try {
        const parsed: unknown = JSON.parse(value);
        if (typeof parsed === "string") return parsed;
      } catch {
        // no-cause: Not a JSON string: the text between the quotes is the value.
      }
    }
    return value.slice(1, -1);
  };
  const npmrcValue = (key: string): string | null => {
    let value: string | null = null;
    for (const line of (npmrc ?? "").split("\n")) {
      const entry = line.trim();
      if (!entry || entry[0] === "#" || entry[0] === ";") continue;
      const equals = entry.indexOf("=");
      if (equals <= 0 || entry.slice(0, equals).trim() !== key) continue;
      value = expand(unquote(entry.slice(equals + 1).trim()));
    }
    return value;
  };
  type BunRegistry = { url: string; token: string | null; username: string | null; password: string | null };
  // A TOML string: basic, in double quotes, with its escapes, or literal, in single quotes.
  const tomlString = "\"((?:[^\"\\\\]|\\\\.)*)\"|'([^']*)'";
  // A code point outside Unicode (`\UFFFFFFFF`) or a lone surrogate is not a character: bun refuses the file, and so
  // does the check, with a reason instead of a thrown RangeError.
  let problem: string | null = null;
  const unescape = (basic: string): string =>
    basic.replace(/\\(u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|.)/g, (_, escape: string) => {
      if (escape.length > 1) {
        const code = Number.parseInt(escape.slice(1), 16);
        if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
          problem = "bun's install registry in bunfig.toml has an escape that is not a character";
          return "";
        }
        return String.fromCodePoint(code);
      }
      return ({ b: "\b", t: "\t", n: "\n", f: "\f", r: "\r" } as Record<string, string>)[escape] ?? escape;
    });
  // bun reads a whole value `$NAME` (or `${NAME}`) from the environment, as its `getAuto` does.
  const bunValue = (basic: string | undefined, literal: string | undefined): string => {
    const value = basic !== undefined ? unescape(basic) : (literal ?? "");
    const whole = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(value);
    return whole ? (env[whole[1]!] ?? "") : expand(value);
  };
  const bunfigRegistry = (): BunRegistry | null => {
    const bunfig =
      read(join(env.XDG_CONFIG_HOME ?? join(home, ".config"), ".bunfig.toml")) ?? read(join(home, ".bunfig.toml"));
    const install = bunfig ? /\[install\]([\s\S]*?)(?:\n\[|$)/.exec(bunfig)?.[1] : undefined;
    if (!install) return null;
    const plain = new RegExp(`\\bregistry\\s*=\\s*(?:${tomlString})`).exec(install);
    if (plain) return { url: bunValue(plain[1], plain[2]), token: null, username: null, password: null };
    // A quoted value may hold a brace (`"${TOKEN}"`): the entry ends at the first brace outside quotes.
    const entry = /\bregistry\s*=\s*\{((?:"(?:[^"\\]|\\.)*"|'[^']*'|[^}"'])*)\}/.exec(install)?.[1];
    const field = (name: string): string | null => {
      const match = entry ? new RegExp(`\\b${name}\\s*=\\s*(?:${tomlString})`).exec(entry) : null;
      return match ? bunValue(match[1], match[2]) : null;
    };
    const url = field("url");
    return url ? { url, token: field("token"), username: field("username"), password: field("password") } : null;
  };
  const bun = method === "bun" ? bunfigRegistry() : null;
  // bun reads `~/.npmrc` over its own `bunfig.toml` for the registry.
  const configured =
    (method === "bun" ? env.BUN_CONFIG_REGISTRY : undefined) ??
    env.npm_config_registry ??
    env.NPM_CONFIG_REGISTRY ??
    npmrcValue("registry") ??
    bun?.url ??
    null;
  const raw = (configured?.trim() || PUBLIC_REGISTRY).replace(/\/+$/, "");
  const secrets: string[] = [];
  const basic = (user: string, password: string) => {
    const encoded = Buffer.from(`${user}:${password}`, "utf8").toString("base64");
    secrets.push(user, password, encoded);
    return `Basic ${encoded}`;
  };
  let url = raw;
  let parsed: URL | null = null;
  try {
    parsed = new URL(raw);
  } catch {
    // no-cause: A registry that is not a URL gets no credential; the probe refuses to ask it.
  }
  // A `user:password@` goes as Basic, never in the address the request goes to (or that an error could quote).
  let userinfo: { user: string; password: string } | null = null;
  if (parsed && (parsed.protocol === "http:" || parsed.protocol === "https:") && (parsed.username || parsed.password)) {
    userinfo = { user: safeDecode(parsed.username), password: safeDecode(parsed.password) };
    secrets.push(parsed.username, parsed.password);
    parsed.username = "";
    parsed.password = "";
    url = parsed.toString().replace(/\/+$/, "");
  }
  // Every scope of that host, most specific first, as npm and bun look a credential up: `//host/a/b/`, `//host/a/`,
  // `//host/`.
  const segments = parsed ? parsed.pathname.split("/").filter(Boolean) : [];
  const scopes = parsed
    ? segments
        .map((_, index) => `//${parsed!.host}/${segments.slice(0, segments.length - index).join("/")}/`)
        .concat(`//${parsed.host}/`)
    : [];
  const scoped = (key: string): string | null => {
    for (const scope of scopes) {
      const value = npmrcValue(`${scope}:${key}`);
      if (value) return value;
    }
    return null;
  };
  let authorization: string | null = null;
  let credential: string | null = null;
  // ~/.npmrc's credential for that host comes first: bun applies it over its own registry entry, and it is what this
  // check sent before it read the other forms.
  const token = scoped("_authToken");
  const auth = scoped("_auth");
  const username = scoped("username");
  const password = scoped("_password");
  const bunEntry = bun && configured?.trim() === bun.url ? bun : null;
  if (token) {
    authorization = `Bearer ${token}`;
    secrets.push(token);
    credential = "_authToken of ~/.npmrc";
  } else if (auth) {
    authorization = `Basic ${auth}`;
    secrets.push(auth, Buffer.from(auth, "base64").toString("utf8"));
    credential = "_auth of ~/.npmrc";
  } else if (username && password) {
    secrets.push(password);
    authorization = basic(username, Buffer.from(password, "base64").toString("utf8"));
    credential = "username and _password of ~/.npmrc";
  } else if (bunEntry?.token) {
    authorization = `Bearer ${bunEntry.token}`;
    secrets.push(bunEntry.token);
    credential = "token of bun's install registry";
  } else if (bunEntry?.username && bunEntry.password !== null) {
    authorization = basic(bunEntry.username, bunEntry.password);
    credential = "user and password of bun's install registry";
  } else if (userinfo) {
    authorization = basic(userinfo.user, userinfo.password);
    credential = "user and password in the registry's address";
  }
  return {
    url,
    address: raw,
    headers: authorization ? { authorization } : {},
    credential,
    secrets: secrets.filter((value) => value.length >= 3),
    problem,
  };
}

/** The update would have no way back: the release it rolls back to cannot be installed now. Nothing was stopped. */
export class UpdatePreviousReleaseUnavailableError extends Error {
  readonly code = UPDATE_PREVIOUS_RELEASE_UNAVAILABLE;
  constructor(
    input: { reason: string; previousRelease: string; targetVersion: string; declared: boolean },
    options?: ErrorOptions,
  ) {
    super(
      `${UPDATE_PREVIOUS_RELEASE_UNAVAILABLE}: ${input.reason}, and this update goes back to Ravi ` +
        `${input.previousRelease} only by installing it again. Nothing was stopped: Ravi ${input.previousRelease} keeps ` +
        `serving, but the installed package is already Ravi ${input.targetVersion}. ` +
        (input.declared
          ? "That release came from --running-release: check it and run the same `ravi update` again."
          : "Run the same `ravi update` again once the registry has it; `ravi daemon status` shows what runs meanwhile."),
      options,
    );
    this.name = "UpdatePreviousReleaseUnavailableError";
  }
}

/** `ravi update --rollback` cannot go back from here; nothing was stopped. */
export class UpdateRollbackUnavailableError extends Error {
  readonly code = UPDATE_ROLLBACK_UNAVAILABLE;
  constructor(reason: string, options?: ErrorOptions) {
    super(
      `${UPDATE_ROLLBACK_UNAVAILABLE}: ${reason}${reason.endsWith("\n") ? "" : " "}This run stopped nothing.`,
      options,
    );
    this.name = "UpdateRollbackUnavailableError";
  }
}

const SNAPSHOT_ID = /^\d{8}T\d{6}Z-[0-9a-f]{6}$/;

/** The newest snapshot with a readable manifest, or null. */
export function latestUpdateSnapshot(stateDir: string): UpdateSnapshotManifest | null {
  let ids: string[];
  try {
    ids = readdirSync(updateSnapshotsDir(stateDir));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw cause;
  }
  for (const id of ids
    .filter((entry) => SNAPSHOT_ID.test(entry))
    .sort()
    .reverse()) {
    try {
      return readUpdateSnapshot(stateDir, id);
    } catch {
      // no-cause: A snapshot without a readable manifest is incomplete; the next older one is checked.
    }
  }
  return null;
}

export type OperatorRollbackPlan = {
  manifest: UpdateSnapshotManifest;
  plan: UpdateRollbackPlan;
  /** The release the daemon runs now: the last update's target. */
  runningRelease: string;
  /** What runs now; the rollback brings back the processes that are online. */
  previousProcesses: ManagedRuntimeProcessSnapshot[];
};

/**
 * `ravi update --rollback`: back to the release before the last update, with its state as of that update's snapshot.
 * Only from the release that update installed (its target, proven by the daemon's boot receipt), from a global
 * install, with a snapshot that was not restored yet. It reads the state and PM2 and writes nothing, except that a
 * run that executes (`keepCommands`) and finds a rollback cut short keeps the commands that finish it in
 * `finish-by-hand.txt` next to the snapshot. The preview writes nothing.
 */
export function planOperatorRollback(input: {
  stateDir: string;
  processes: Pm2Process[];
  /** How this Ravi was installed, for the commands when nothing runs (the daemon's install is unknown then). */
  installMethod?: GlobalInstallMethod | null;
  /** Keep the commands of a rollback cut short in `finish-by-hand.txt` (an executing run; never the preview). */
  keepCommands?: boolean;
  /** The pre-PM2 service files present (`legacyServiceFiles`; tests). */
  legacyServices?: () => string[];
}): OperatorRollbackPlan {
  // An update that halted part way is recovered by hand, from its record: this command would pick the newest
  // snapshot (after a waypoint, the waypoint's) and decide a destination the record does not.
  const halted = readHaltedUpdate(input.stateDir);
  if (halted)
    throw new UpdateRollbackUnavailableError(
      `the update to Ravi ${halted.targetRelease} halted part way (${halted.at}); it is recovered by hand: ` +
        `\`ravi update --status\` prints the steps, also kept in ${recoveryRunbookPath(input.stateDir)}.`,
    );
  const legacy = (input.legacyServices ?? legacyServiceFiles)();
  if (legacy.length > 0)
    throw new UpdateRollbackUnavailableError(
      `the previous release's \`ravi daemon start\` would stop and delete the pre-PM2 service (${legacy.join(", ")}): ` +
        "remove it yourself first.",
    );
  const manifest = latestUpdateSnapshot(input.stateDir);
  if (!manifest)
    throw new UpdateRollbackUnavailableError(
      "there is no update snapshot to go back to; only an update that could roll back keeps one.",
    );
  // Nothing under PM2 next to an unused snapshot: a rollback (or an update) stopped both processes and was cut.
  if (
    !input.processes.some((process) => process.name === PM2_PROCESS_NAME || process.name === CHANNELS_PM2_PROCESS_NAME)
  )
    throw new UpdateRollbackUnavailableError(
      cutShort(input.stateDir, manifest, input.installMethod ?? null, input.keepCommands === true),
    );
  if (existsSync(join(updateSnapshotsDir(input.stateDir), manifest.id, "restore.json")))
    throw new UpdateRollbackUnavailableError(
      `the snapshot of ${manifest.createdAt} was already restored, or a restore of it was cut short (see its ` +
        "restore.json).",
    );
  const unusable = updateSnapshotUnusable(input.stateDir, manifest);
  if (unusable)
    throw new UpdateRollbackUnavailableError(
      `the snapshot of ${manifest.createdAt} cannot be put back: it ${unusable} ` +
        `(${join(updateSnapshotsDir(input.stateDir), manifest.id, "files")}).`,
    );
  const bundlePath = managedRuntimeBundlePath(input.processes.find((process) => process.name === PM2_PROCESS_NAME));
  const packageRoot = findRaviPackageRoot(bundlePath);
  const method = packageRoot ? globalInstallMethodOf(packageRoot) : null;
  if (!bundlePath || !packageRoot || !method)
    throw new UpdateRollbackUnavailableError(
      "the daemon does not run from a global install of Ravi (bun or npm); a source checkout is switched by hand.",
    );
  const identity = buildManagedRuntimeIdentity(input.processes, bundlePath, -1, { stateDir: input.stateDir });
  const running = identity.daemon.online && identity.daemon.identityVerified ? identity.daemon.runningVersion : null;
  if (running !== manifest.targetRelease)
    throw new UpdateRollbackUnavailableError(
      `the last snapshot belongs to the update from Ravi ${manifest.previousRelease} to Ravi ` +
        `${manifest.targetRelease}, and the daemon runs ${running ? `Ravi ${running}` : "no verified release"}.`,
    );
  return {
    manifest,
    runningRelease: running,
    plan: {
      previousRelease: manifest.previousRelease,
      method,
      packageRoot,
      channelsOnline: identity.channels.online,
    },
    previousProcesses: input.processes
      .filter((process) => process.name === PM2_PROCESS_NAME || process.name === CHANNELS_PM2_PROCESS_NAME)
      .map(({ name, status, pid, createdAt }) => ({ name, status, pid, createdAt: createdAt ?? null })),
  };
}

/** What to tell when neither process runs: the state may be the target's, half restored, or restored. */
function cutShort(
  stateDir: string,
  manifest: UpdateSnapshotManifest,
  method: GlobalInstallMethod | null,
  keep: boolean,
): string {
  const directory = join(updateSnapshotsDir(stateDir), manifest.id);
  const install = method
    ? `${method} install -g ravi.bot@${manifest.previousRelease}`
    : `bun install -g ravi.bot@${manifest.previousRelease} (npm install -g for an npm install)`;
  const start = [install, "ravi daemon start", "ravi channels start", "ravi daemon status"];
  const restored = existsSync(join(directory, "restore.json"));
  // Without its copies the snapshot cannot come back, and its restore never began: the state and the installed
  // package are the ones the update left, so the release that wrote the state starts again on it.
  const unusable = restored ? null : updateSnapshotUnusable(stateDir, manifest);
  const commands = restored
    ? start
    : unusable
      ? ["ravi daemon start", "ravi channels start", "ravi daemon status"]
      : [...updateSnapshotManualRestoreCommands(stateDir, manifest), ...start];
  // One command per line, and, by a run that executes, kept next to the snapshot: a message line past 2048
  // characters reaches the operator as "[redacted:oversize]", and a long message is cut.
  const file = join(directory, "finish-by-hand.txt");
  let kept = false;
  if (keep) {
    try {
      writeFileSync(file, `${commands.join("\n")}\n`, { mode: 0o600 });
      kept = true;
    } catch {
      // no-cause: The same commands follow in the message; the file is only their durable copy.
    }
  }
  const head = restored
    ? `Ravi is not running under PM2, and a restore of the snapshot of ${manifest.createdAt} ran: a rollback ` +
      `stopped after it. ${directory}/restore.json lists every move and whether it was done; once all are done, ` +
      `bring Ravi ${manifest.previousRelease} back`
    : unusable
      ? `Ravi is not running under PM2, and the snapshot of ${manifest.createdAt} cannot be put back (it ` +
        `${unusable}), so no rollback can restore it: the state is still the one Ravi ${manifest.targetRelease} ` +
        "wrote. To start Ravi again on it"
      : `Ravi is not running under PM2, and the snapshot of ${manifest.createdAt} (Ravi ${manifest.previousRelease}'s ` +
        `state, before the update to Ravi ${manifest.targetRelease}) was not restored: a rollback may have stopped ` +
        "both processes and been cut. To go back by hand, with nothing started meanwhile";
  return `${head}, run in order${kept ? ` (the commands are also in ${file})` : ""}:\n${commands.join("\n")}\n`;
}

export type OperatorRollbackSupervisorDependencies = {
  stateDir: string;
  /** The snapshot the operator's preview named: under the lock, the plan must still be about it. */
  snapshotId: string;
  getProcesses: () => Pm2Process[];
  run: UpdateRollbackDependencies["run"];
  bunPath: string;
  pidAlive: (pid: number) => boolean;
  env?: NodeJS.ProcessEnv;
  stabilityWindowMs?: number;
  installMethod?: GlobalInstallMethod | null;
  rollBack?: typeof rollBackUpdate;
  recordResult?: typeof recordUpdateSupervisorResult;
  /** `releaseInRegistry` (tests). */
  releaseAvailable?: (release: string, method: GlobalInstallMethod) => Promise<ReleaseAvailability>;
};

/** A result that cannot be written (a full disk) does not undo the rollback that ran: say so, and go on. */
function warnUnrecorded(cause: unknown): void {
  console.error(`ravi update --rollback: could not record the supervisor result: ${describe(cause)}`);
}

/**
 * `ravi update --rollback --execute`, in the update supervisor: a detached process that holds the update lock and
 * outlives the CLI, so a closed terminal or a Ctrl-C after the first stop cuts nothing. The plan is made again under
 * the lock (the operator previewed it without one) and must be about the snapshot the preview named. The outcome goes
 * to `supervisor-result.json`, where the CLI, or the operator after a cut, reads it.
 */
export async function superviseOperatorRollback(deps: OperatorRollbackSupervisorDependencies): Promise<boolean> {
  const { stateDir } = deps;
  const { manifest, plan, previousProcesses, runningRelease } = planOperatorRollback({
    stateDir,
    keepCommands: true,
    processes: deps.getProcesses(),
    installMethod: deps.installMethod ?? null,
  });
  if (manifest.id !== deps.snapshotId)
    throw new UpdateRollbackUnavailableError(
      `the last snapshot is now ${manifest.id} (${manifest.createdAt}), not the ${deps.snapshotId} the preview ` +
        "named; preview again.",
    );
  // The same probe as an update's, before any stop: the rollback installs that release again.
  const available = await (deps.releaseAvailable ?? releaseInRegistry)(plan.previousRelease, plan.method);
  if (!available.ok)
    throw new UpdateRollbackUnavailableError(
      `${available.reason}, and the rollback installs Ravi ${plan.previousRelease} again, so it cannot run now.`,
      { cause: available.cause },
    );
  let outcome: UpdateRollbackOutcome;
  try {
    outcome = await (deps.rollBack ?? rollBackUpdate)({
      stateDir,
      plan,
      manifest,
      previousProcesses,
      bunPath: deps.bunPath,
      run: deps.run,
      getProcesses: deps.getProcesses,
      pidAlive: deps.pidAlive,
      env: deps.env,
      stabilityWindowMs: deps.stabilityWindowMs,
    });
  } catch (cause) {
    outcome = {
      ok: false,
      step: "unknown",
      message: `the rollback threw (${describe(cause)}); ${join(updateSnapshotsDir(stateDir), manifest.id, "restore.json")} says what was restored.`,
      commands: ["ravi daemon status", "pm2 jlist"],
      restoredAt: null,
      candidateDir: null,
    };
  }
  try {
    (deps.recordResult ?? recordUpdateSupervisorResult)(stateDir, {
      outcome: outcome.ok ? "rolled-back" : "rollback-failed",
      targetRelease: runningRelease,
      previousRelease: plan.previousRelease,
      snapshotId: manifest.id,
      snapshotAt: manifest.createdAt,
      restoredAt: outcome.restoredAt,
      candidateDir: outcome.candidateDir,
      message: outcome.ok
        ? `Ravi ${plan.previousRelease} runs again on its state as of ${manifest.createdAt}. What Ravi ` +
          `${runningRelease} wrote since then is kept in ${outcome.candidateDir}.`
        : `ravi update --rollback stopped at ${outcome.step}: ${outcome.message}`,
      commands: outcome.ok ? [] : outcome.commands,
      warnings: [],
    });
  } catch (cause) {
    warnUnrecorded(cause);
  }
  return outcome.ok;
}

const SUPERVISOR_RESULT_FILE = "supervisor-result.json";
const SUPERVISOR_RESULT_PROTOCOL = "ravi.update-supervisor-result/v1";

export type UpdateSupervisorOutcome = "converged" | "rolled-back" | "rollback-failed" | "failed";

export type UpdateSupervisorResult = {
  protocol: typeof SUPERVISOR_RESULT_PROTOCOL;
  pid: number;
  at: string;
  outcome: UpdateSupervisorOutcome;
  targetRelease: string;
  previousRelease: string | null;
  snapshotId: string | null;
  /** Writes after this moment were the target's: a rollback does not keep them in the live state. */
  snapshotAt: string | null;
  restoredAt: string | null;
  /** Where the files the target wrote were moved by the rollback. */
  candidateDir: string | null;
  message: string;
  commands: string[];
  warnings: string[];
  /** An update that stopped part way: what `ravi update --rollback` recovers from (no automatic rollback). */
  recovery?: UpdateRecovery;
};

/** A PM2 entry as the update saw it: enough to tell the same incarnation again, nothing of its environment. */
export type ManagedProcessIdentity = {
  name: string;
  pmId: number;
  pid: number;
  namespace: string | null;
  createdAt: number | null;
  status: string;
};

export function managedProcessIdentity(process: Pm2Process): ManagedProcessIdentity {
  return {
    name: process.name,
    pmId: process.pm_id,
    pid: process.pid,
    namespace: process.namespace ?? null,
    createdAt: process.createdAt ?? null,
    status: process.status,
  };
}

/**
 * What an update that stopped part way leaves for its recovery. The supervisor never rolls back by itself: it freezes
 * where it is, and the operator recovers with `ravi update --rollback`, which plans from this record.
 */
export type UpdateRecovery = {
  /** Where it stopped: `stop`, `snapshot`, `waypoint`, `second-pass`, `target`. */
  phase: string;
  /** The release to go back to (before the waypoint, if one was taken), and how it was installed. */
  previousRelease: string;
  method: GlobalInstallMethod;
  packageRoot: string;
  /** Whether the runner was online before the update. */
  channelsOnline: boolean;
  /** The snapshot of `previousRelease`'s state (before the waypoint), or null when none was taken. */
  snapshotId: string | null;
  /** When the update began (ms), and the release that had prepared the state then (`readPreparedStateRelease`). */
  startedAt: number;
  preparedRelease: string | null;
  /** The Ravi processes measured before the first stop. */
  inventory: ManagedProcessIdentity[];
  /** What this update's own deletes removed and confirmed. */
  removed: string[];
  /** The Ravi processes PM2 listed when the update stopped, or null when PM2 could not be read then. */
  listedAtHalt: ManagedProcessIdentity[] | null;
  /** Processes PM2 no longer lists that had not exited yet (a removed runner still alive). */
  pendingExitPids?: number[];
};

/**
 * An update that halted part way, kept apart from `supervisor-result.json` (which every later supervisor overwrites):
 * the first halt's record and recovery stay as they were, a later halt is only appended to `attempts`, until an
 * update converges.
 */
export type HaltedUpdate = {
  protocol: "ravi.update-halted/v1";
  at: string;
  targetRelease: string;
  message: string;
  recovery: UpdateRecovery;
  attempts: Array<{ at: string; targetRelease: string; phase: string; message: string }>;
};

export function haltedUpdatePath(stateDir: string): string {
  return join(stateDir, "updates", "halted.json");
}

/** The recovery steps of a halted update, in plain text: readable with `cat` when the installed `ravi` predates them. */
export function recoveryRunbookPath(stateDir: string): string {
  return join(stateDir, "updates", "RECOVERY.txt");
}

export function readHaltedUpdate(stateDir: string): HaltedUpdate | null {
  try {
    const halted = JSON.parse(readFileSync(haltedUpdatePath(stateDir), "utf8")) as HaltedUpdate;
    return halted.protocol === "ravi.update-halted/v1" && halted.recovery && Array.isArray(halted.attempts)
      ? halted
      : null;
  } catch {
    // no-cause: No halted record (or an unreadable one): no update waits for a recovery by hand.
    return null;
  }
}

function writeDurably(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, text, { mode: 0o600 });
  const fd = openSync(temporary, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
}

/**
 * Records a halt. The first one is kept as it is for good (its recovery is the way back to what ran before any of
 * these updates); a later one is appended as an attempt. The runbook is written next to it, from the first record.
 */
export function recordHaltedUpdate(
  stateDir: string,
  input: { at: string; targetRelease: string; message: string; recovery: UpdateRecovery },
): HaltedUpdate {
  const earlier = readHaltedUpdate(stateDir);
  const attempt = {
    at: input.at,
    targetRelease: input.targetRelease,
    phase: input.recovery.phase,
    message: input.message,
  };
  const halted: HaltedUpdate = earlier
    ? { ...earlier, attempts: [...earlier.attempts, attempt] }
    : { protocol: "ravi.update-halted/v1", ...input, attempts: [] };
  writeDurably(haltedUpdatePath(stateDir), `${JSON.stringify(halted, null, 2)}\n`);
  writeDurably(recoveryRunbookPath(stateDir), `${haltRunbook(stateDir, halted).join("\n")}\n`);
  return halted;
}

/** An update converged: the halted record and its runbook are kept aside, named by the halt's time. */
export function resolveHaltedUpdate(stateDir: string): void {
  const halted = readHaltedUpdate(stateDir);
  if (!halted) return;
  const stamp = halted.at.replace(/[^0-9A-Za-z]/g, "");
  renameSync(haltedUpdatePath(stateDir), join(stateDir, "updates", `halted-${stamp}.resolved.json`));
  try {
    renameSync(recoveryRunbookPath(stateDir), join(stateDir, "updates", `RECOVERY-${stamp}.resolved.txt`));
  } catch {
    // no-cause: A runbook already gone needs no keeping aside; the record is.
  }
}

/**
 * The recovery by hand of a halted update, as plain lines: what to look at, what to stop (each by its pm_id, after
 * checking it), how to put the snapshot back and start the release from before. No step decides for the operator,
 * and without a snapshot none starts an older release on the state.
 */
export function haltRunbook(stateDir: string, halted: HaltedUpdate): string[] {
  const r = halted.recovery;
  const lines = [
    `Ravi: the update to Ravi ${halted.targetRelease} halted at "${r.phase}" on ${halted.at}.`,
    "It did not roll back and will not: recover by hand, in this order, or keep what runs and escalate.",
    ...(halted.attempts.length
      ? [`Later attempts also halted: ${halted.attempts.map((a) => `${a.at} (${a.phase})`).join(", ")}.`]
      : []),
    "",
    "1. Look. Run `pm2 jlist`.",
    `   When it halted, PM2 listed: ${
      r.listedAtHalt
        ? r.listedAtHalt.map((p) => `${p.name} pm_id ${p.pmId} pid ${p.pid} ${p.status}`).join("; ") ||
          "no Ravi process"
        : "unknown (PM2 could not be read)"
    }.`,
    `   The update removed: ${r.removed.join(", ") || "nothing"}.`,
    ...(r.pendingExitPids?.length
      ? [
          `   Wait until \`ps -p ${r.pendingExitPids.join(",")}\` lists none: those processes left PM2 but had not exited.`,
        ]
      : []),
    "2. Stop each Ravi process, one at a time, only after `pm2 jlist` shows that pm_id with that name and pid, and no",
    "   other app whose name, namespace or script path is that number:",
    ...(r.listedAtHalt ?? []).map((p) => `   pm2 delete ${p.pmId}   # ${p.name}, pid ${p.pid}`),
    "   Anything else PM2 lists was not left by the update: find out what started it before touching it.",
  ];
  let manifest: UpdateSnapshotManifest | null = null;
  try {
    manifest = r.snapshotId ? readUpdateSnapshot(stateDir, r.snapshotId) : null;
  } catch {
    // no-cause: An unreadable snapshot is reported as such below; nothing is restored from it.
    manifest = null;
  }
  if (!manifest) {
    lines.push(
      r.snapshotId
        ? `3. The snapshot ${r.snapshotId} cannot be read. Do not start an older release on this state: copy`
        : "3. No snapshot was taken. Do not start an older release on this state: copy",
      `   ${stateDir} aside as it is and escalate.`,
    );
    return lines;
  }
  lines.push(
    `3. With nothing running, put back the state of Ravi ${r.previousRelease} from ${join(updateSnapshotsDir(stateDir), manifest.id)}`,
    "   (the live files move to its candidate directory; `mv -n` never replaces a file):",
    ...updateSnapshotManualRestoreCommands(stateDir, manifest).map((command) => `   ${command}`),
    `4. Install and start Ravi ${r.previousRelease}:`,
    `   ${r.method} install -g ravi.bot@${r.previousRelease}`,
    "   ravi daemon start",
    ...(r.channelsOnline ? ["   ravi channels start"] : []),
    "   ravi daemon status",
    "5. Report the failure with the supervisor log before trying that target again.",
  );
  return lines;
}

export function updateSupervisorResultPath(stateDir: string): string {
  return join(stateDir, "updates", SUPERVISOR_RESULT_FILE);
}

/** Left for whoever started the supervisor: an older CLI stops waiting before a rollback ends. */
export function recordUpdateSupervisorResult(
  stateDir: string,
  result: Omit<UpdateSupervisorResult, "protocol" | "pid" | "at">,
  now = new Date(),
): void {
  const path = updateSupervisorResultPath(stateDir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const record: UpdateSupervisorResult = {
    protocol: SUPERVISOR_RESULT_PROTOCOL,
    pid: process.pid,
    at: now.toISOString(),
    ...result,
  };
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  const fd = openSync(temporary, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
}

/** The result a supervisor recorded at or after `sinceMs`, if any. */
export function readUpdateSupervisorResult(sinceMs: number, stateDir: string): UpdateSupervisorResult | null {
  try {
    const result = JSON.parse(readFileSync(updateSupervisorResultPath(stateDir), "utf8")) as UpdateSupervisorResult;
    const at = typeof result.at === "string" ? Date.parse(result.at) : Number.NaN;
    if (result.protocol !== SUPERVISOR_RESULT_PROTOCOL || !Number.isFinite(at) || at < sinceMs) return null;
    if (typeof result.message !== "string" || !Array.isArray(result.commands)) return null;
    return result;
  } catch {
    // no-cause: No result file (or an unreadable one) means this supervisor recorded no outcome.
    return null;
  }
}

/**
 * The last result any supervisor recorded, as `ravi update --status` prints it: the outcome, the message, the
 * commands in order and where they are kept. An older CLI may return to the terminal before the supervisor ends and
 * print only a generic failure; this file is what outlives it.
 */
export function formatUpdateSupervisorResult(result: UpdateSupervisorResult, stateDir: string): string {
  const lines = [
    `Last update: ${result.outcome} at ${result.at} (Ravi ${result.previousRelease ?? "?"} -> Ravi ${result.targetRelease}).`,
    result.message,
  ];
  const recovery = result.recovery;
  if (recovery) {
    const listed = recovery.listedAtHalt
      ? recovery.listedAtHalt.length
        ? recovery.listedAtHalt
            .map((entry) => `${entry.name} pm_id ${entry.pmId} pid ${entry.pid} ${entry.status}`)
            .join("; ")
        : "no Ravi process"
      : "unknown (PM2 could not be read)";
    lines.push(
      `Stopped at: ${recovery.phase}. Removed by the update: ${recovery.removed.join(", ") || "nothing"}.`,
      `PM2 listed then: ${listed}.`,
      recovery.snapshotId
        ? `Snapshot to go back to: ${join(updateSnapshotsDir(stateDir), recovery.snapshotId)} (Ravi ${recovery.previousRelease}).`
        : "No snapshot was taken.",
    );
  }
  if (result.commands.length > 0) lines.push("Next, in order:", ...result.commands.map((command) => `  ${command}`));
  lines.push(
    `Recorded in ${updateSupervisorResultPath(stateDir)}; the supervisor log is ${join(stateDir, "updates", "supervisor.log")}.`,
  );
  return lines.join("\n");
}

/** Marks what `ravi update --status` showed as read: the next commands stop pointing to it until something new. */
export function acknowledgeUpdateSupervisorResult(stateDir: string): void {
  const keys = updateNoticeKeys(stateDir);
  writeFileSync(
    updateSupervisorResultSeenPath(stateDir),
    `${keys.halted ? `halted ${keys.halted}\n` : ""}${keys.result ? `result ${keys.result}\n` : ""}`,
    { mode: 0o600 },
  );
}

/** Keys the supervisor carries for the target that must not reach the previous release's CLI. */
const TARGET_ONLY_ENV = new Set([
  "RAVI_BUNDLE",
  "RAVI_DAEMON_CWD",
  "RAVI_PM2_EXECUTABLE",
  "RAVI_REPO",
  "RAVI_UPDATE_SUPERVISOR_BUDGET_MS",
  "RAVI_UPDATE_STABILITY_WINDOW_MS",
]);

/** The supervisor's environment without target routing and runtime context (removed, not emptied). */
export function previousReleaseCliEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const context = new Set(Object.keys(clearedPm2ContextEnv()));
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || TARGET_ONLY_ENV.has(key) || context.has(key)) continue;
    result[key] = value;
  }
  return result;
}

type RunResult = { success: boolean; output: string };
type RunOptions = { cwd?: string; env?: NodeJS.ProcessEnv; stream?: boolean };

/**
 * `snapshot`: the snapshot cannot be put back, and the rollback stopped nothing. `unknown`: the rollback itself
 * threw, outside any step it tracks.
 */
export type UpdateRollbackStep = "snapshot" | "stop" | "restore" | "reinstall" | "start" | "verify" | "unknown";

export type UpdateRollbackOutcome =
  /** `restoredAt`/`candidateDir` are null when there was no snapshot to restore (`manifest: null`). */
  | { ok: true; target: ManagedRuntimeTarget; restoredAt: string | null; candidateDir: string | null }
  | {
      ok: false;
      step: UpdateRollbackStep;
      message: string;
      commands: string[];
      restoredAt: string | null;
      candidateDir: string | null;
    };

export type UpdateRollbackDependencies = {
  stateDir: string;
  /** Where the reinstall runs: a directory no install replaces (tests). */
  workingDirectory?: () => string;
  plan: UpdateRollbackPlan;
  /**
   * The snapshot to put back. Null when the update stopped both processes but took no snapshot: the state is the
   * previous release's own, untouched, so nothing is restored and that release only comes back on it.
   */
  manifest: UpdateSnapshotManifest | null;
  /** Processes the update already stopped: nothing starts until they have exited. */
  stoppedPids?: number[];
  /** The processes before the update: the rollback brings back the ones that were online. */
  previousProcesses: ManagedRuntimeProcessSnapshot[];
  bunPath: string;
  run: (command: string, args: string[], options?: RunOptions) => Promise<RunResult>;
  getProcesses: () => Pm2Process[];
  pidAlive: (pid: number) => boolean;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  env?: NodeJS.ProcessEnv;
  acquireOwnership?: (stateDir: string, stores: string[], timeoutMs: number) => { release(): void };
  restore?: (input: { stateDir: string; manifest: UpdateSnapshotManifest }) => {
    candidateDir: string;
    restoredAt: string;
  };
  settleLeftovers?: (stateDir: string) => "none" | "settled" | "running";
  resolveTarget?: (packageRoot: string) => ManagedRuntimeTarget | null;
  log?: (line: string) => void;
  exitTimeoutMs?: number;
  lockTimeoutMs?: number;
  startTimeoutMs?: number;
  channelStartAttempts?: number;
  /** Schema phase of a daemon (`readDaemonSchemaPhase`): only a daemon that reached `ready` counts as up. */
  schemaPhase?: (process: ManagedDaemonProcess) => "waiting" | "owned" | "ready" | null;
  /** How long the restored release must stay up before the rollback counts, as the update's window (30 s). */
  stabilityWindowMs?: number;
};

const DEFAULT_ROLLBACK_STABILITY_WINDOW_MS = 30_000;
/**
 * The first release whose daemon records its schema phase (`runtime-processes/schema-owner-<pid>.json`, #817).
 * An older release writes no phase: its boot receipt and the stability window are the proof it is up.
 */
export const SCHEMA_PHASE_RECEIPTS_RELEASE = "3.261109.1";

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * Stops the target, restores the snapshot under the store locks, reinstalls
 * the previous release and starts the processes that were online through that
 * release's own CLI. Every failure names the step and the manual commands for
 * the state it leaves.
 */
export async function rollBackUpdate(deps: UpdateRollbackDependencies): Promise<UpdateRollbackOutcome> {
  const { plan, manifest, stateDir } = deps;
  const now = deps.now ?? Date.now;
  const wait = deps.wait ?? ((ms: number) => delay(ms));
  const log = deps.log ?? ((line: string) => console.error(`ravi update rollback: ${line}`));
  const env = previousReleaseCliEnv(deps.env ?? process.env);
  const phase = deps.schemaPhase ?? ((process: ManagedDaemonProcess) => readDaemonSchemaPhase(process, stateDir));
  const snapshotDir = manifest ? join(updateSnapshotsDir(stateDir), manifest.id) : null;
  const onState = manifest ? "the restored state" : "its untouched state";
  const stateIs = manifest ? "The state is restored" : "The state is untouched";
  const install =
    plan.method === "bun"
      ? `bun install -g ravi.bot@${plan.previousRelease}`
      : `npm install -g ravi.bot@${plan.previousRelease}`;
  const startCommands = [
    "ravi daemon start",
    ...(plan.channelsOnline ? ["ravi channels start"] : []),
    "ravi daemon status",
  ];
  // Every live file of each store goes aside (WAL and shared memory included) before a snapshot file comes back.
  const manualRestore = () =>
    manifest
      ? [
          "pm2 delete ravi-channels",
          "pm2 delete ravi",
          ...updateSnapshotManualRestoreCommands(stateDir, manifest),
          install,
          ...startCommands,
        ]
      : // Nothing to restore: only what PM2 still lists goes, before that release comes back.
        ["pm2 delete ravi-channels", "pm2 delete ravi", install, ...startCommands];
  let restored: { candidateDir: string; restoredAt: string } | null = null;
  // Every process the rollback waits for: the ones the update stopped, and the ones it removes from PM2 itself.
  const waited = new Set<number>((deps.stoppedPids ?? []).filter((pid) => pid > 0));
  const exitCheck = () => (waited.size ? ` (\`ps -p ${[...waited].join(",")}\` lists none)` : "");
  let step = "snapshot" as UpdateRollbackStep;
  const failed = (failedStep: UpdateRollbackStep, message: string, commands: string[]): UpdateRollbackOutcome => {
    log(`failed at ${failedStep}: ${message}`);
    return {
      ok: false,
      step: failedStep,
      message,
      commands,
      restoredAt: restored?.restoredAt ?? null,
      candidateDir: restored?.candidateDir ?? null,
    };
  };
  const waitFor = async (check: () => boolean, timeoutMs: number): Promise<boolean> => {
    const deadline = now() + timeoutMs;
    for (;;) {
      if (check()) return true;
      if (now() >= deadline) return false;
      const before = now();
      await wait(250);
      if (now() <= before) return check();
    }
  };
  const unrestored = (reason: string) =>
    manifest
      ? unrestoredSnapshot(reason, manifest)
      : `${reason} The state is untouched: no snapshot was taken and nothing ran on it after Ravi ` +
        `${plan.previousRelease}. Remove what PM2 still lists, wait until every stopped process has exited` +
        `${exitCheck()}, then install and start Ravi ${plan.previousRelease}: nothing may start beside a live one.`;
  const unrestoredSnapshot = (reason: string, manifest: UpdateSnapshotManifest) =>
    `${reason} Nothing was restored: the state is still what Ravi ${manifest.targetRelease} wrote. ` +
    `The snapshot of Ravi ${plan.previousRelease}'s state is intact in ${snapshotDir}. The commands stop both ` +
    "processes, move every live file of each store aside (its WAL and shared memory too, so none is left next " +
    `to a restored database), put the snapshot files back, then install and start Ravi ${plan.previousRelease}. ` +
    `Do not start Ravi ${plan.previousRelease} on the current state.`;

  try {
    return await rollBackSteps();
  } catch (cause) {
    // Whatever escapes a step still ends as a recorded failure that names the step and the commands.
    let commands: string[];
    try {
      commands =
        step === "snapshot"
          ? ["ravi daemon status"]
          : step === "stop"
            ? manualRestore()
            : step === "restore"
              ? cause instanceof UpdateSnapshotRestoreError
                ? [...cause.commands, install, ...startCommands]
                : []
              : step === "reinstall"
                ? [install, ...startCommands]
                : step === "start"
                  ? startCommands
                  : ["ravi daemon status", "ravi channels status", "pm2 save --force"];
    } catch {
      // no-cause: The failure below already carries the cause; these commands only need to be safe to print.
      commands = ["ravi daemon status", "pm2 jlist"];
    }
    return failed(
      step,
      `The rollback stopped at ${step} on an unexpected error (${describe(cause)}). ` +
        (restored && manifest
          ? `The state is restored to the snapshot of ${manifest.createdAt}.`
          : manifest
            ? `The state may still be what Ravi ${manifest.targetRelease} wrote; the snapshot is in ${snapshotDir}.`
            : `The state is untouched; remove what PM2 still lists, wait until every stopped process has exited` +
              `${exitCheck()}, then install and start Ravi ${plan.previousRelease}.`),
      commands,
    );
  }

  async function restoreSnapshot(manifest: UpdateSnapshotManifest): Promise<UpdateRollbackOutcome | null> {
    let ownership: { release(): void };
    try {
      ownership = (deps.acquireOwnership ?? acquireStateStoreOwnership)(
        stateDir,
        manifest.stores,
        deps.lockTimeoutMs ?? 30_000,
      );
    } catch (cause) {
      return failed("stop", unrestored(`A process still owns the state stores (${describe(cause)}).`), manualRestore());
    }
    step = "restore";
    try {
      restored = (deps.restore ?? restoreUpdateSnapshot)({ stateDir, manifest });
    } catch (cause) {
      // A restore that stopped knows what it moved: its commands finish it, then the previous release comes back.
      return failed(
        "restore",
        `The snapshot could not be put back (${describe(cause)}). Do not start any release before the restore is ` +
          `finished: ${snapshotDir}/restore.json lists every move and whether it was done, and the commands finish ` +
          `it, then install and start Ravi ${plan.previousRelease}.`,
        cause instanceof UpdateSnapshotRestoreError ? [...cause.commands, install, ...startCommands] : [],
      );
    } finally {
      ownership.release();
    }
    log(`state restored to the snapshot of ${manifest.createdAt}; the target's files are in ${restored.candidateDir}`);
    try {
      if ((deps.settleLeftovers ?? settleThreadFenceLeftovers)(stateDir) === "running") {
        return failed(
          "restore",
          "The state is restored, but a thread fence adoption still holds its lease, so nothing was started.",
          [install, ...startCommands],
        );
      }
    } catch (cause) {
      return failed(
        "restore",
        `The state is restored, but the leftovers of the target's thread fence adoption could not be settled (${describe(cause)}).`,
        [install, ...startCommands],
      );
    }
    return null;
  }

  async function rollBackSteps(): Promise<UpdateRollbackOutcome> {
    // 0. A snapshot that cannot be put back stops nothing: what runs keeps the state it has.
    step = "snapshot";
    const unusable = manifest ? updateSnapshotUnusable(stateDir, manifest) : null;
    if (manifest && unusable)
      return failed(
        "snapshot",
        `The snapshot of ${manifest.createdAt} cannot be put back: it ${unusable} (${snapshotDir}/files). The ` +
          `rollback stopped nothing: what PM2 runs stays, on the state Ravi ${manifest.targetRelease} wrote.`,
        ["ravi daemon status"],
      );

    // 1. Stop the target. Only a process that is gone cannot write after the restore.
    step = "stop";
    log(
      manifest
        ? `stopping Ravi ${manifest.targetRelease} to restore the state Ravi ${plan.previousRelease} wrote`
        : `bringing Ravi ${plan.previousRelease} back on its untouched state`,
    );
    const pids = waited;
    // Every pid PM2 lists before the first removal: a removal that fails must not leave one out of the guidance. A PM2
    // that cannot be read removes nothing: no name is ever a target, it may be another process or a namespace.
    let listed: Pm2Process[];
    try {
      listed = deps.getProcesses();
    } catch (cause) {
      return failed(
        "stop",
        unrestored(`PM2 could not be read (${describe(cause)}), so nothing was removed.`),
        manualRestore(),
      );
    }
    const entries = [CHANNELS_PM2_PROCESS_NAME, PM2_PROCESS_NAME].flatMap((name) =>
      listed.filter((process) => process.name === name),
    );
    for (const entry of entries) if (entry.pid > 0) pids.add(entry.pid);
    for (const entry of entries) {
      const outcome = await runVerifiedPm2Action({
        action: "delete",
        expected: entry,
        list: deps.getProcesses,
        run: (args) => deps.run("pm2", args, { env, stream: false }),
      });
      if (outcome.collateral.length > 0)
        return failed(
          "stop",
          unrestored(`PM2 also removed ${outcome.collateral.join(", ")} while removing ${entry.name}.`),
          manualRestore(),
        );
      if (outcome.status === "done" || outcome.status === "absent") continue;
      return failed(
        "stop",
        unrestored(`${outcome.reason ?? `PM2 could not remove ${entry.name} (pm_id ${entry.pm_id})`}.`),
        manualRestore(),
      );
    }
    if (!(await waitFor(() => [...pids].every((pid) => !deps.pidAlive(pid)), deps.exitTimeoutMs ?? 30_000))) {
      return failed("stop", unrestored("A removed process did not exit."), manualRestore());
    }

    // 2. Restore under the store locks, then settle what an adoption the target started left behind. Without a
    // snapshot the state is untouched: nothing ran on it after the previous release.
    if (manifest) {
      const failure = await restoreSnapshot(manifest);
      if (failure) return failure;
    }

    // 3. The release that wrote the state, in the same install.
    step = "reinstall";
    if (plan.method === "bun") {
      try {
        unlinkSync(join(dirname(dirname(plan.packageRoot)), "bun.lock"));
      } catch {
        // no-cause: The global lockfile may not exist; the update removes it the same way before installing.
      }
    }
    log(`installing Ravi ${plan.previousRelease} with ${plan.method}`);
    const reinstall = await deps.run(
      plan.method,
      plan.method === "bun"
        ? ["install", "-g", "--force", `ravi.bot@${plan.previousRelease}`]
        : ["install", "-g", `ravi.bot@${plan.previousRelease}`],
      // Not the supervisor's cwd: that is the package directory this install replaces.
      { cwd: (deps.workingDirectory ?? stableWorkingDirectory)(), env, stream: false },
    );
    const target = (deps.resolveTarget ?? resolveManagedRuntimeTargetFromPackageRoot)(plan.packageRoot);
    if (!reinstall.success || !target || target.version !== plan.previousRelease) {
      return failed(
        "reinstall",
        `${stateIs}, but Ravi ${plan.previousRelease} could not be installed ` +
          `(${reinstall.success ? `the install resolved to ${target?.version ?? "no runnable bundle"}` : reinstall.output.trim().split("\n").slice(-3).join(" ")}). ` +
          "Nothing is running.",
        [install, ...startCommands],
      );
    }

    // 4. Started by that release's own CLI, with its own launcher and registration.
    step = "start";
    // A release known by PM2's record or by its operator writes no receipt: PM2's record proves it runs again.
    const receipted = (plan.evidence ?? "receipt") === "receipt";
    const matches = (processes: Pm2Process[]) =>
      receipted
        ? managedRuntimeMatchesTarget(deps.previousProcesses, processes, target, { stateDir })
        : pm2MatchesRelease(deps.previousProcesses, processes, target, plan.previousRelease);
    const member = (name: typeof PM2_PROCESS_NAME | typeof CHANNELS_PM2_PROCESS_NAME) => {
      if (!receipted) return pm2RunsRelease(deps.getProcesses(), name, target, plan.previousRelease);
      const identity = buildManagedRuntimeIdentity(deps.getProcesses(), target.bundlePath, -1, { stateDir });
      const current = name === PM2_PROCESS_NAME ? identity.daemon : identity.channels;
      return (
        current.online && current.identityVerified && !current.stale && current.runningVersion === plan.previousRelease
      );
    };
    // Like the update: the daemon counts once it reached `ready` (its boot receipt is written before that), and the
    // same process must stay ready for the window. A release older than the schema phase records has no `ready` to
    // read; there the receipt and the window decide.
    const phaseRecorded = compareRaviVersions(plan.previousRelease, SCHEMA_PHASE_RECEIPTS_RELEASE) >= 0;
    let readyDaemon: ManagedDaemonProcess | null = null;
    const asManaged = (process: Pm2Process): ManagedDaemonProcess => ({
      name: process.name,
      pmId: process.pm_id,
      pid: process.pid,
      status: process.status,
      startedAt: process.startedAt ?? undefined,
    });
    const daemonReady = (processes: Pm2Process[]): boolean => {
      const current = processes.find((process) => process.name === PM2_PROCESS_NAME && process.status === "online");
      if (!current) return false;
      const managed = asManaged(current);
      if (
        readyDaemon &&
        (managed.pmId !== readyDaemon.pmId ||
          managed.pid !== readyDaemon.pid ||
          managed.startedAt !== readyDaemon.startedAt)
      )
        return false;
      return !phaseRecorded || phase(managed) === "ready";
    };
    const startTimeoutMs = deps.startTimeoutMs ?? 60_000;
    // The previous release's own CLI starts it, and that code is not this one's: it must find nothing to remove or
    // reuse. A name still registered, or an app or namespace named like the script it starts (`bun`, for a runner of
    // a release before 3.261113.3), stops the rollback here, before that CLI runs.
    const startRefusal = (name: string, script: string | null): string | null => {
      let listed: Pm2Process[];
      try {
        listed = deps.getProcesses();
      } catch (cause) {
        return `PM2 could not be read (${describe(cause)})`;
      }
      // The previous release's CLI runs PM2 from its package directory.
      return script
        ? pm2StartRefusal(listed, script, name, target.cwd)
        : pm2StartRefusal(listed, name, name, target.cwd);
    };
    const daemonRefusal = startRefusal(PM2_PROCESS_NAME, null);
    if (daemonRefusal)
      return failed(
        "start",
        `Ravi ${plan.previousRelease} is installed and ${stateIs.toLowerCase()}, but its daemon was not started: ` +
          `${daemonRefusal}.`,
        ["pm2 jlist", ...startCommands],
      );
    log(`starting the daemon with Ravi ${plan.previousRelease}`);
    const daemonStart = await deps.run(deps.bunPath, [target.bundlePath, "daemon", "start"], {
      cwd: target.cwd,
      env,
      stream: false,
    });
    log(daemonStart.output.trim());
    if (
      !daemonStart.success ||
      !(await waitFor(() => member(PM2_PROCESS_NAME) && daemonReady(deps.getProcesses()), startTimeoutMs))
    ) {
      return failed(
        "start",
        `Ravi ${plan.previousRelease} is installed and ${stateIs.toLowerCase()}, but its daemon did not come up ` +
          "running it and ready on that state.",
        [...startCommands, "pm2 logs ravi --lines 200 --nostream"],
      );
    }
    const daemonNow = deps.getProcesses().find((process) => process.name === PM2_PROCESS_NAME);
    readyDaemon = daemonNow ? asManaged(daemonNow) : null;
    if (plan.channelsOnline) {
      let started = false;
      const attempts = deps.channelStartAttempts ?? 3;
      for (let attempt = 1; attempt <= attempts && !started; attempt += 1) {
        const runnerRefusal = attempt === 1 ? startRefusal(CHANNELS_PM2_PROCESS_NAME, "bun") : startRefusal("", "bun");
        if (runnerRefusal)
          return failed(
            "start",
            `The daemon runs Ravi ${plan.previousRelease} on ${onState}, but the channel runner was not started: ` +
              `${runnerRefusal}.`,
            ["pm2 jlist", "ravi channels start", "ravi channels status"],
          );
        log(`starting the channel runner with Ravi ${plan.previousRelease} (attempt ${attempt})`);
        const channelsStart = await deps.run(deps.bunPath, [target.bundlePath, "channels", "start"], {
          cwd: target.cwd,
          env,
          stream: false,
        });
        log(channelsStart.output.trim());
        started =
          channelsStart.success && (await waitFor(() => member(CHANNELS_PM2_PROCESS_NAME), startTimeoutMs / attempts));
        if (!started && attempt < attempts) await wait(5_000);
      }
      if (!started) {
        return failed(
          "start",
          `The daemon runs Ravi ${plan.previousRelease} on ${onState}, but the channel runner did not come up.`,
          ["ravi channels start", "ravi channels status"],
        );
      }
    }

    // 5. Saved and checked like an update, then held for the stability window.
    step = "verify";
    const save = await deps.run("pm2", ["save", "--force"], { env, stream: false });
    if (!save.success || !matches(deps.getProcesses())) {
      return failed(
        "verify",
        `Ravi ${plan.previousRelease} was started on ${onState}, but ${save.success ? "its processes do not match it" : "PM2 could not save its process list"}.`,
        ["ravi daemon status", "ravi channels status", "pm2 save --force"],
      );
    }
    const converged = (processes: Pm2Process[]) => daemonReady(processes) && matches(processes);
    const stable = await observeStableManagedRuntime({
      getProcesses: deps.getProcesses,
      isConverged: converged,
      windowMs: deps.stabilityWindowMs ?? DEFAULT_ROLLBACK_STABILITY_WINDOW_MS,
      now,
      wait,
    });
    if (!stable) {
      return failed(
        "verify",
        `Ravi ${plan.previousRelease} came up on ${onState}, but did not stay up for the stability window ` +
          "(a process restarted, or the daemon left ready).",
        ["ravi daemon status", "ravi channels status", "pm2 logs ravi --lines 200 --nostream"],
      );
    }
    log(`rolled back to Ravi ${plan.previousRelease}`);
    return {
      ok: true,
      target,
      restoredAt: restored?.restoredAt ?? null,
      candidateDir: restored?.candidateDir ?? null,
    };
  }
}
