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
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { checkSavedProcesses, checkSavedTopology } from "./distribution/saved-processes.js";
import { agreedStores } from "./distribution/stores.js";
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
import { pm2ReadEnv } from "./pm2-env-allowlist.js";
import {
  CHANNELS_PM2_PROCESS_NAME,
  clearedPm2ContextEnv,
  guardedPm2Delete,
  PM2_PROCESS_NAME,
  type Pm2Process,
} from "./pm2.js";
import { readRuntimeBootReceipt } from "./runtime-process-identity.js";
import { legacyStoreBinding } from "./distribution/legacy-proof.js";
import { restoreLegacyPath } from "./distribution/legacy-path.js";
import { observeStableManagedRuntime } from "./runtime-stability.js";
import { compareRaviVersions } from "./update-preflight.js";
import { settleThreadFenceLeftovers } from "./threads/fence-adoption.js";
import {
  SNAPSHOT_ID_PATTERN,
  acquireStateStoreOwnership,
  readUpdateSnapshot,
  restoreUpdateSnapshot,
  restoreSpaceShortfall,
  storesChangedSinceSnapshot,
  UpdateSnapshotRestoreError,
  updateSnapshotManualRestoreCommands,
  updateSnapshotsDir,
  updateSnapshotUnusable,
  type UpdateSnapshotManifest,
} from "./update-snapshot.js";

import { check } from "./distribution/artifact.js";
import {
  advance,
  approvalToken,
  begin,
  finish,
  journalLegacyHop,
  markRepairPending,
  markReturnStarted,
  migratedPredecessor,
  pending,
  recoverable,
  requireIdle,
} from "./distribution/journal.js";
import { currentId, releaseId, ReleaseStore, type Transition } from "./distribution/releases.js";
import {
  launchEnv,
  legacyRunnerEvidence,
  settledLegacyRunnerEvidence,
  type RunnerProbe,
  planTransition,
  predecessor,
  rollbackPackage,
} from "./distribution/lifecycle.js";

export type GlobalInstallMethod = "bun" | "npm";

export type UpdateRollbackPlan = {
  /** The release the daemon was running: the one that wrote the state. */
  previousRelease: string;
  method: GlobalInstallMethod | "github";
  distribution?: Transition;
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
  const to = releaseId(input.stateDir, input.target.cwd);
  if (to) return planTransition(new ReleaseStore(input.stateDir), to, input.processes);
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
 * The launchd agent and the systemd unit Ravi ran under before PM2. Every release's `ravi daemon start` stops and
 * deletes them when it finds them, and a rollback starts the previous release through its own `ravi daemon start`: an
 * update that can roll back, and `ravi update --rollback`, refuse first while one is there.
 */
export function legacyServiceFiles(
  home: string = homedir(),
  paths: readonly string[] = [
    join(home, "Library", "LaunchAgents", "sh.ravi.daemon.plist"),
    "/etc/systemd/system/ravi.service",
  ],
): string[] {
  // Absent only when the filesystem says so (ENOENT, ENOTDIR): a path that cannot be inspected counts as present, so
  // the caller refuses (fail closed) instead of taking an unreadable directory for no service.
  const found: string[] = [];
  for (const path of paths) {
    try {
      statSync(path);
      found.push(path);
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      found.push(`${path} (não foi possível verificar: ${code ?? describe(cause)})`);
    }
  }
  return found;
}

/** The refusal while a pre-PM2 service is present: in Portuguese, with what to do. */
export function legacyServiceRefusal(files: string[], alreadyStopped: string | null = null): string {
  return (
    `${UPDATE_LEGACY_SERVICE}: existe um serviço do Ravi anterior ao PM2 (${files.join(", ")}). O \`ravi daemon ` +
    "start` da release anterior, que um rollback usa, para e apaga esse serviço. " +
    (alreadyStopped
      ? `${alreadyStopped} antes desta checagem; os processos da nova versão podem estar ` +
        "online. O rollback não continuou: não removeu nem iniciou nada. Veja o que roda com `ravi daemon status` e " +
        "`pm2 jlist`, remova esse serviço você mesmo e escale ao operador antes de iniciar ou parar qualquer coisa."
      : "Nada foi parado. Remova esse serviço você mesmo (ou confirme que não está em uso e apague o arquivo) e " +
        "rode o comando de novo.")
  );
}

export class UpdateLegacyServiceError extends Error {
  readonly code = UPDATE_LEGACY_SERVICE;
  constructor(files: string[]) {
    super(legacyServiceRefusal(files));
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

const SNAPSHOT_ID = SNAPSHOT_ID_PATTERN;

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
  const legacy = (input.legacyServices ?? legacyServiceFiles)();
  if (legacy.length > 0) throw new UpdateLegacyServiceError(legacy);
  requireIdle(input.stateDir);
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
  const distribution = manifest.distribution;
  const id = releaseId(input.stateDir, packageRoot);
  if (id || distribution || currentId(input.stateDir)) {
    if (!distribution || !id || id !== distribution.to || currentId(input.stateDir) !== id)
      throw new UpdateRollbackUnavailableError("Snapshot does not match this GitHub installation.");
    const store = new ReleaseStore(input.stateDir);
    const live = predecessor(store, input.processes);
    if (live.id !== id || live.root !== store.local(id).cwd)
      throw new UpdateRollbackUnavailableError("The running release differs from the snapshot.");
    rollbackPackage(store, distribution, manifest.previousRelease, manifest.targetRelease);
  }
  const method = id ? "github" : packageRoot ? globalInstallMethodOf(packageRoot) : null;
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
      ...(distribution && { distribution }),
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
  if (manifest.distribution)
    return "Interrupted local restore. Inspect restore.json and both retained releases. Start nothing.";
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
  // The RUNBOOK's rule: these commands are not for the operator to run as printed (a snapshot copy may change after
  // this check); they are kept for whoever recovers the host, after checking every copy again.
  return (
    `${head}, these are the commands, in order${kept ? ` (also kept in ${file})` : ""}. Do not run them yourself: ` +
    "keep the state directory as it is (copy it aside), start nothing, and escalate; whoever recovers the host " +
    `checks every snapshot copy again before any of them:\n${commands.join("\n")}\n`
  );
}

export type OperatorRollbackSupervisorDependencies = {
  stateDir: string;
  /** The pre-PM2 service files present (`legacyServiceFiles`; tests). */
  legacyServices?: () => string[];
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
    legacyServices: deps.legacyServices,
  });
  if (manifest.id !== deps.snapshotId)
    throw new UpdateRollbackUnavailableError(
      `the last snapshot is now ${manifest.id} (${manifest.createdAt}), not the ${deps.snapshotId} the preview ` +
        "named; preview again.",
    );
  // The same probe as an update's, before any stop: the rollback installs that release again.
  const available =
    plan.method === "github"
      ? { ok: true as const }
      : await (deps.releaseAvailable ?? releaseInRegistry)(plan.previousRelease, plan.method);
  if (!available.ok)
    throw new UpdateRollbackUnavailableError(
      `${available.reason}, and the rollback installs Ravi ${plan.previousRelease} again, so it cannot run now.`,
      { cause: available.cause },
    );
  // Checked again after the probe, which can take seconds: a pre-PM2 service that appeared meanwhile refuses here,
  // recorded as the supervisor's refusal, before anything stops.
  const legacy = (deps.legacyServices ?? legacyServiceFiles)();
  if (legacy.length > 0) throw new UpdateLegacyServiceError(legacy);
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
      legacyServices: deps.legacyServices,
    });
  } catch (cause) {
    // A pre-PM2 service found as the rollback begins is a refusal, recorded with its own code, not a failed rollback.
    if (cause instanceof UpdateLegacyServiceError) throw cause;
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
  recoveryId?: string;
};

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

/** Keys the supervisor carries for the target that must not reach the previous release's CLI. */
const TARGET_ONLY_ENV = new Set([
  "RAVI_BUNDLE",
  "RAVI_DAEMON_CWD",
  "RAVI_DAEMON_CMD",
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
  /** Legacy first hop: the operator approved discarding (moving aside) what the target wrote. */
  discardWritesApproved?: boolean;
  /** Health probe of a legacy runner (tests); the PID-scoped NATS request otherwise. */
  runnerProbe?: RunnerProbe;
  /** B11: the room check of a copy-back (tests). */
  restoreSpaceShortfall?: (stateDir: string, manifest: UpdateSnapshotManifest) => string | null;
  /** B12: the monotonic clock of the first-hop window (tests); `performance.now` otherwise. */
  monotonic?: () => number;
  /** The floor of the stability window on a first-hop return (tests set 0). */
  minimumStabilityWindowMs?: number;
  /** The proof that a legacy daemon holds this state's stores (tests). */
  legacyStoreBinding?: typeof legacyStoreBinding;
  /** What the update already stopped before this rollback, for its messages (an automatic rollback); null otherwise. */
  updateStopped?: string | null;
  /** The pre-PM2 service files present (`legacyServiceFiles`; tests). */
  legacyServices?: () => string[];
  plan: UpdateRollbackPlan;
  releaseStore?: ReleaseStore;
  expectedLive?: ManagedRuntimeProcessSnapshot[];
  /**
   * The snapshot to put back. Null when the update stopped both processes but took no snapshot: the state is the
   * previous release's own, untouched, so nothing is restored and that release only comes back on it.
   */
  manifest: UpdateSnapshotManifest | null;
  /** Processes the update already stopped: nothing starts until they have exited. */
  stoppedPids?: number[];
  /** An isolated PM2 dump in filesystem fixtures. */
  dumpPath?: string;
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
/** B12: the return to a legacy A is never confirmed on a shorter window (an env set to 0 does not shorten it). */
export const FIRST_HOP_MINIMUM_STABILITY_WINDOW_MS = 10_000;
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
  const { plan, stateDir } = deps;
  const pair = plan.distribution;
  // The return to a recorded legacy A reads only local facts: never the catalog (B6), and its
  // first-hop treatment is decided by the local legacy record, not by the catalog's contents (B13).
  // V4: the journal's record of a legacy first hop decides when there is one; the record file otherwise.
  const recordedLegacy = journalLegacyHop(stateDir, pair);
  const legacyPair = Boolean(
    pair && pair.active === null && (recordedLegacy ?? ReleaseStore.recovery(stateDir).legacy(pair.from)),
  );
  const store =
    plan.method === "github"
      ? (deps.releaseStore ?? (legacyPair ? ReleaseStore.recovery(stateDir) : new ReleaseStore(stateDir)))
      : null;
  // First hop from a legacy global install (A is a local record, never a catalog release).
  // A comes back BY ITSELF only when B never wrote the stores: they are byte-identical to the
  // snapshot, so there is nothing to restore. If B wrote, nothing is stopped, restored or
  // discarded here: B's writes stay and the return needs the operator's explicit approval.
  const legacyHop = Boolean(store && legacyPair);
  const writtenSince = legacyHop && deps.manifest ? storesChangedSinceSnapshot(deps.manifest) : null;
  // A restore that already started is finished, never skipped (its journal decides, not the bytes).
  const copyStarted = Boolean(store && pending(stateDir)?.restore === "copy");
  let manifest = legacyHop && deps.manifest && !writtenSince && !copyStarted ? null : deps.manifest;
  // B3/B1: A was already being started by an earlier attempt of this return. A resumed return never
  // removes, restores or reapplies anything: it only makes sure A is up, saved and verified.
  const resumeAfterStart = Boolean(legacyHop && pending(stateDir)?.aStart);
  // B1: the snapshot stays the transaction's binding even when nothing is restored from it.
  const binding = deps.manifest;
  const restoreMode: "none" | "copy" | undefined = legacyHop ? (copyStarted || manifest ? "copy" : "none") : undefined;
  // N15: the approval names this transaction.
  // B19: the transaction that motivated the refusal, pending OR committed (an explicit return after the
  // hop was committed has no pending yet): the command printed is exactly the one R accepts.
  const approveCommand = () => {
    const tx = store ? recoverable(stateDir) : null;
    return `bun ravi-bootstrap.js --recover --execute --accept-discard${tx ? `=${approvalToken(tx)}` : ""}`;
  };
  const now = deps.now ?? Date.now;
  const wait = deps.wait ?? ((ms: number) => delay(ms));
  const log = deps.log ?? ((line: string) => console.error(`ravi update rollback: ${line}`));
  const env = previousReleaseCliEnv(deps.env ?? process.env);
  const phase = deps.schemaPhase ?? ((process: ManagedDaemonProcess) => readDaemonSchemaPhase(process, stateDir));
  const snapshotDir = manifest ? join(updateSnapshotsDir(stateDir), manifest.id) : null;
  const onState = manifest ? "the restored state" : "its untouched state";
  const stateIs = manifest ? "The state is restored" : "The state is untouched";
  const install =
    plan.method === "github"
      ? "Check the retained local package against the trusted manifest before resuming."
      : plan.method === "bun"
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
      commands: store
        ? ["Inspect distribution/pending.json and the restore journal before resuming offline."]
        : commands,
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

  const outcome = await attempt();
  // A legacy A that came back stays in PM2's saved list even when a later check failed: a host
  // restart must bring A back, never an empty list (B is gone, and A is what runs on the state).
  if (legacyHop && !outcome.ok && pair) await keepLegacyInDump(store!.legacy(pair.from)?.root);
  return outcome;

  async function keepLegacyInDump(root: string | undefined) {
    if (!root) return;
    try {
      const bundle = join(root, "dist/bundle/index.js");
      const live = deps.getProcesses().filter((p) => p.name === "ravi" || p.name === "ravi-channels");
      const daemon = live.find((p) => p.name === "ravi");
      if (!daemon || daemon.status !== "online" || daemon.execPath !== bundle) return;
      if (live.some((p) => p.cwd !== root)) return;
      const save = await deps.run("pm2", ["save", "--force"], { env: pm2ReadEnv(env), stream: false });
      // B8: the save is proven by reading the list back, never assumed.
      if (save.success) {
        checkSavedProcesses(stateDir, deps.getProcesses(), deps.bunPath, deps.dumpPath, root);
        checkSavedTopology(stateDir, deps.getProcesses(), true, deps.dumpPath);
      } else throw new Error("PM2 could not save its list");
      log(`kept Ravi ${plan.previousRelease} in PM2's saved list`);
    } catch (cause) {
      log(`could not keep Ravi ${plan.previousRelease} in PM2's saved list (${describe(cause)}); repair pending`);
      try {
        markRepairPending(stateDir);
      } catch {
        // no-cause: the outcome already says the return did not finish; the journal stays pending.
      }
    }
  }

  async function attempt(): Promise<UpdateRollbackOutcome> {
    try {
      return await rollBackSteps();
    } catch (cause) {
      // The typed refusal of `ravi update --rollback`, before any removal, goes to its supervisor as it is.
      if (cause instanceof UpdateLegacyServiceError) throw cause;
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
      if (store) agreedStores(stateDir, env, pending(stateDir)?.storeHash, manifest.stores);
      restored = deps.restore
        ? deps.restore({ stateDir, manifest })
        : restoreUpdateSnapshot({ stateDir, manifest, resume: Boolean(store && deps.expectedLive) });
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
    if (store || manifest?.distribution || plan.distribution) {
      const pair = plan.distribution;
      check(
        store &&
          pair &&
          (!manifest ||
            (manifest.distribution?.to === pair.to &&
              manifest.distribution.from === pair.from &&
              manifest.previousRelease === plan.previousRelease)),
        "missing or inconsistent local rollback identity",
      );
      agreedStores(stateDir, env, pending(stateDir)?.storeHash, manifest?.stores);
      rollbackPackage(store, pair, plan.previousRelease, manifest?.targetRelease);
    }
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

    if (legacyHop && writtenSince && !deps.discardWritesApproved) {
      return failed(
        "snapshot",
        `Ravi ${deps.manifest?.targetRelease} already wrote the state (${writtenSince}). Returning to the legacy ` +
          `Ravi ${plan.previousRelease} would discard those writes, so nothing was stopped, restored or discarded. ` +
          "The return needs the operator's explicit approval; the snapshot stays in " +
          snapshotDir +
          ". " +
          `To approve it (B's writes are moved aside, not deleted): ${approveCommand()}`,
        [
          "ravi daemon status",
          approveCommand(),
          ...(deps.manifest ? updateSnapshotManualRestoreCommands(stateDir, deps.manifest) : []),
        ],
      );
    }
    // B11: the room a copy-back needs on each disk is checked BEFORE anything is removed. On a legacy hop
    // with a snapshot it is reserved even when no copy is planned: a late write by B (B2, found only after
    // B exits) turns the return into a copy, and by then B is already gone.
    const reserve = manifest ?? (legacyHop && binding ? binding : null);
    if (reserve && !resumeAfterStart) {
      const short = (deps.restoreSpaceShortfall ?? restoreSpaceShortfall)(stateDir, reserve);
      if (short)
        return failed(
          "snapshot",
          `Nothing was stopped: restoring Ravi ${plan.previousRelease}'s state needs more room (${short}). ` +
            "Free space on that disk, then run the return again.",
          ["df -h"],
        );
    }
    // 1. Stop the target. Only a process that is gone cannot write after the restore.
    step = "stop";
    // The previous release's `ravi daemon start` stops and deletes a pre-PM2 service: checked again as the rollback
    // begins (best effort: the PM2 reads below run after this check), and nothing is removed while one is there.
    const legacy = (deps.legacyServices ?? legacyServiceFiles)();
    if (legacy.length > 0) {
      // `ravi update --rollback` (nothing stopped yet): the typed refusal, which its supervisor records with its code.
      // An automatic rollback (the update already removed processes): a failure that says what the update did.
      if (!deps.updateStopped) throw new UpdateLegacyServiceError(legacy);
      return failed("stop", legacyServiceRefusal(legacy, deps.updateStopped), ["ravi daemon status", "pm2 jlist"]);
    }
    log(
      manifest
        ? `stopping Ravi ${manifest.targetRelease} to restore the state Ravi ${plan.previousRelease} wrote`
        : `bringing Ravi ${plan.previousRelease} back on its untouched state`,
    );
    const pids = waited;
    // Every pid PM2 lists before the first removal: a removal that fails must not leave one out of the guidance.
    const beforeRemoval = deps.getProcesses();
    const entries = resumeAfterStart
      ? []
      : [CHANNELS_PM2_PROCESS_NAME, PM2_PROCESS_NAME].flatMap((name) =>
          beforeRemoval.filter((process) => process.name === name),
        );
    if (deps.expectedLive && !resumeAfterStart) {
      const { sameProcesses } = await import("./distribution/recovery.js");
      check(sameProcesses(deps.expectedLive, entries), "recovery identity changed before stop");
    }
    for (const entry of entries) if (entry.pid > 0) pids.add(entry.pid);
    if (store && plan.distribution) {
      const tx = pending(stateDir);
      store.reauthorize(plan.distribution.from);
      if (!tx) {
        check(binding, "rollback without a recovery journal or snapshot");
        begin(stateDir, plan.distribution, deps.previousProcesses, entries, binding);
        if (restoreMode) advance(stateDir, "rollback", binding, entries, restoreMode);
      } else {
        check(JSON.stringify(tx.pair) === JSON.stringify(plan.distribution), "different rollback in progress");
        advance(
          stateDir,
          tx.phase === "restored" ? "restored" : "rollback",
          binding ?? undefined,
          entries,
          restoreMode,
        );
      }
    }
    // B4 (narrowed): on a first-hop return only B's own release, or A's global package, is ever removed;
    // a registration that now runs anything else (a substitute under the same name) is left alone.
    const removable =
      legacyHop && store && pair
        ? [
            join(store.base, "releases", pair.to, "package/dist/bundle/index.js"),
            join(store.legacy(pair.from)!.root, "dist/bundle/index.js"),
          ]
        : null;
    // The registration is PM2's entry (pm_id, its creation time, the bundle it launches). A target that crashes while
    // it is removed is started again by PM2 under the SAME registration, with a new pid and start time (seen on the
    // work: three kills of the new daemon during the rebind left `rollback-failed`). That process is still the target:
    // it is removed by the same pm_id and its new pid is awaited and journaled too. Anything else (another pm_id, a new
    // registration, another bundle, two entries, no creation time) is refused. "process": the exact process recorded
    // before the first removal (the rule before this change, also without a creation time).
    const registrationOf = (entry: Pm2Process, observed: Pm2Process[]): "process" | "registration" | null => {
      const listed = observed.filter((p) => p.name === entry.name);
      const current = listed[0];
      if (
        listed.length !== 1 ||
        current.pm_id !== entry.pm_id ||
        current.createdAt !== entry.createdAt ||
        managedRuntimeBundlePath(current) !== managedRuntimeBundlePath(entry)
      )
        return null;
      if (current.pid === entry.pid && current.startedAt === entry.startedAt) return "process";
      const created = entry.createdAt !== null && entry.createdAt !== undefined;
      return created && Number.isSafeInteger(current.pid) && current.pid >= 0 ? "registration" : null;
    };
    // The whole set is checked before the first removal: a changed registration refuses with nothing removed.
    if (store) {
      const observed = deps.getProcesses();
      check(
        entries.every((entry) => registrationOf(entry, observed) !== null),
        "registration changed before removal",
      );
    }
    const removedEntries: Pm2Process[] = [];
    for (const name of [CHANNELS_PM2_PROCESS_NAME, PM2_PROCESS_NAME]) {
      for (const entry of entries.filter((process) => process.name === name)) {
        if (removable && !removable.includes(managedRuntimeBundlePath(entry) ?? "")) {
          return failed(
            "stop",
            unrestored(
              `${name} (pm_id ${entry.pm_id}) runs neither Ravi ${plan.previousRelease} nor the update; not removed.`,
            ),
            ["pm2 jlist"],
          );
        }
        if (store) {
          // And each entry again right before its own removal.
          const observed = deps.getProcesses();
          const match = registrationOf(entry, observed);
          if (!match) {
            check(removedEntries.length > 0, "registration changed before removal");
            const gone = removedEntries.map((removed) => `${removed.name} (pm_id ${removed.pm_id})`).join(", ");
            return failed(
              "stop",
              `A remoção parou no meio: ${gone} já saiu do PM2, mas o registro de ${name} (pm_id ${entry.pm_id}) ` +
                "mudou antes da sua remoção (outro processo, outra criação ou outro bundle) e ficou onde estava. " +
                (manifest
                  ? `Nada foi restaurado: o estado continua o que Ravi ${manifest.targetRelease} escreveu, e o ` +
                    `snapshot de Ravi ${plan.previousRelease} segue intacto em ${snapshotDir}. `
                  : "Nada foi restaurado. ") +
                "O journal (distribution/pending.json) guarda o que saiu e o que falta. Confira `pm2 jlist` e " +
                (legacyHop
                  ? "`ravi daemon status`; `bun ravi-bootstrap.js --recover` mostra a retomada, e " +
                    "`bun ravi-bootstrap.js --recover --execute` a executa a partir daí."
                  : "`ravi daemon status`; `ravi update --rollback` mostra a retomada, e `ravi update --rollback " +
                    "--execute` a executa a partir daí."),
              manualRestore(),
            );
          }
          const current = observed.find((p) => p.name === name)!;
          if (match === "registration" && current.pid > 0) {
            pids.add(current.pid);
            // The new pid is journaled in the CURRENT phase: a rollback that already restored stays `restored`
            // (the journal allows nothing else from there) and never restores twice.
            if (plan.distribution) {
              const phase = pending(stateDir)?.phase === "restored" ? "restored" : "rollback";
              advance(stateDir, phase, undefined, [current]);
            }
          }
        }
        let output = "";
        const removal = await guardedPm2Delete(entry.pm_id, name, deps.getProcesses, async () => {
          const result = await deps.run("pm2", ["delete", String(entry.pm_id)], {
            env: pm2ReadEnv(env),
            stream: false,
          });
          output = result.output.trim();
          return result.success;
        });
        if (!removal.ok) {
          return failed(
            "stop",
            unrestored(
              removal.reason === "remove_refused"
                ? `PM2 could not remove ${name} (pm_id ${entry.pm_id}): ${output}.`
                : `PM2 removal of ${name} (pm_id ${entry.pm_id}) was refused (${removal.reason}` +
                    `${removal.missing ? `: ${removal.missing.join(", ")}` : ""}).`,
            ),
            manualRestore(),
          );
        }
        removedEntries.push(entry);
      }
    }
    if (!(await waitFor(() => [...pids].every((pid) => !deps.pidAlive(pid)), deps.exitTimeoutMs ?? 30_000))) {
      return failed("stop", unrestored("A removed process did not exit."), manualRestore());
    }

    // PM2's saved list holds no Ravi from here until the previous release is up again (the return window): nothing
    // it lists may open a state under restore.
    if (store && !resumeAfterStart) {
      const saved = await deps.run("pm2", ["save", "--force"], { env: pm2ReadEnv(env), stream: false });
      check(saved.success, "cannot persist stopped PM2 state before restore");
      checkSavedProcesses(stateDir, [], deps.bunPath, deps.dumpPath);
      checkSavedTopology(stateDir, deps.getProcesses(), false, deps.dumpPath);
    }
    // B2 (any pair): when the return decided that nothing needs restoring (the stores were identical to the
    // snapshot), the target is gone now (its exit is proven above): under the store locks the stores are compared
    // AGAIN before the previous release gets them, and a write the target made after the first comparison is never
    // handed over (nor restored away) without the operator's approval. Today only the first hop decides "none": for a
    // managed pair `manifest` IS the binding, so this guard is unreachable there (kept for a future "none" decision,
    // which would need its own test of a write after the first comparison).
    if (binding && !manifest && !resumeAfterStart) {
      const ownership = (deps.acquireOwnership ?? acquireStateStoreOwnership)(
        stateDir,
        binding.stores,
        deps.lockTimeoutMs ?? 30_000,
      );
      let late: string | null;
      try {
        late = storesChangedSinceSnapshot(binding);
      } finally {
        ownership.release();
      }
      if (late && !deps.discardWritesApproved) {
        return failed(
          "snapshot",
          `Ravi ${binding.targetRelease} wrote the state before it stopped (${late}). It is stopped now; nothing was ` +
            `restored or discarded, and Ravi ${plan.previousRelease} was not started on that state. The return needs ` +
            `the operator's explicit approval; the snapshot stays in ${join(updateSnapshotsDir(stateDir), binding.id)}. ` +
            `To approve it (B's writes are moved aside, not deleted): ${approveCommand()}`,
          [approveCommand()],
        );
      }
      if (late) {
        const short = restoreSpaceShortfall(stateDir, binding);
        if (short)
          return failed(
            "snapshot",
            `Ravi ${binding.targetRelease} is stopped and wrote the state; restoring needs more room (${short}). ` +
              "Free space on that disk, then run the return again.",
            ["df -h"],
          );
        // Approved: the late write is moved aside like any other, from the snapshot.
        manifest = binding;
        if (store) advance(stateDir, "rollback", binding, [], "copy");
      }
    }
    // 2. Restore under the store locks, then settle what an adoption the target started left behind. Without a
    // snapshot the state is untouched: nothing ran on it after the previous release.
    if (manifest) {
      if (store && plan.distribution) store.reauthorize(plan.distribution.from);
      const failure = await restoreSnapshot(manifest);
      if (failure) return failure;
    }

    // 3. The release that wrote the state, in the same install.
    if (store) {
      advance(stateDir, "restored");
      check((deps.settleLeftovers ?? settleThreadFenceLeftovers)(stateDir) !== "running", "state adoption active");
    }
    step = "reinstall";
    if (plan.method === "bun") {
      try {
        unlinkSync(join(dirname(dirname(plan.packageRoot)), "bun.lock"));
      } catch {
        // no-cause: The global lockfile may not exist; the update removes it the same way before installing.
      }
    }
    const local =
      store && plan.distribution
        ? rollbackPackage(store, plan.distribution, plan.previousRelease, manifest?.targetRelease)
        : null;
    const reinstall =
      plan.method === "github"
        ? { success: Boolean(local), output: "Offline package unavailable" }
        : await deps.run(
            plan.method,
            plan.method === "bun"
              ? ["install", "-g", "--force", `ravi.bot@${plan.previousRelease}`]
              : ["install", "-g", `ravi.bot@${plan.previousRelease}`],
            // Not the supervisor's cwd: that is the package directory this install replaces.
            { cwd: homedir(), env, stream: false },
          );
    const target = local ?? (deps.resolveTarget ?? resolveManagedRuntimeTargetFromPackageRoot)(plan.packageRoot);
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
    let legacyRunner: { pid: number; startedAt: number } | undefined;
    const matches = (processes: Pm2Process[]) =>
      receipted
        ? managedRuntimeMatchesTarget(deps.previousProcesses, processes, target, { stateDir, legacyRunner })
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
    log(`starting the daemon with Ravi ${plan.previousRelease}`);
    if (store) {
      const clean = launchEnv(target, stateDir, deps.bunPath, env);
      for (const key of Object.keys(env)) if (!(key in clean)) delete env[key];
      Object.assign(env, clean);
    }
    const launcher = store ? ["--no-install", "--no-env-file", "--config=/dev/null"] : [];
    // Recorded BEFORE A starts (B3): from here on a resumed return only finishes bringing A up.
    if (legacyHop && !resumeAfterStart) markReturnStarted(stateDir);
    const alreadyUp = resumeAfterStart && member(PM2_PROCESS_NAME);
    const daemonStart = alreadyUp
      ? { success: true, output: `Ravi ${plan.previousRelease} is already up from the earlier attempt` }
      : await deps.run(deps.bunPath, [...launcher, target.bundlePath, "daemon", "start"], {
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
      started = resumeAfterStart && member(CHANNELS_PM2_PROCESS_NAME);
      for (let attempt = 1; attempt <= attempts && !started; attempt += 1) {
        log(`starting the channel runner with Ravi ${plan.previousRelease} (attempt ${attempt})`);
        const channelsStart = await deps.run(deps.bunPath, [...launcher, target.bundlePath, "channels", "start"], {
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

    if (
      plan.distribution &&
      plan.channelsOnline &&
      (plan.distribution.active === null || migratedPredecessor(stateDir, plan.distribution.from))
    ) {
      legacyRunner = await settledLegacyRunnerEvidence(stateDir, deps.getProcesses, {
        now,
        wait,
        probe: deps.runnerProbe,
      });
    }
    // 5. Saved and checked like an update, then held for the stability window.
    step = "verify";
    const save = await deps.run("pm2", ["save", "--force"], { env: pm2ReadEnv(env), stream: false });
    if (!save.success || !matches(deps.getProcesses())) {
      return failed(
        "verify",
        `Ravi ${plan.previousRelease} was started on ${onState}, but ${save.success ? "its processes do not match it" : "PM2 could not save its process list"}.`,
        ["ravi daemon status", "ravi channels status", "pm2 save --force"],
      );
    }
    if (store) {
      const legacyRoot = legacyHop && pair ? store.legacy(pair.from)?.root : undefined;
      checkSavedProcesses(stateDir, deps.getProcesses(), deps.bunPath, deps.dumpPath, legacyRoot);
      if (legacyHop) checkSavedTopology(stateDir, deps.getProcesses(), true, deps.dumpPath);
    }
    const converged = (processes: Pm2Process[]) => daemonReady(processes) && matches(processes);
    // B12: back on a legacy A, the new daemon PID must hold THIS state's stores, proven like the hop did.
    if (legacyHop && store) {
      const tx = pending(stateDir);
      const daemon = deps.getProcesses().find((p) => p.name === PM2_PROCESS_NAME && p.status === "online");
      const receipt = daemon && readRuntimeBootReceipt(daemon, stateDir);
      check(
        tx &&
          receipt &&
          (receipt.storeHash === undefined
            ? (deps.legacyStoreBinding ?? legacyStoreBinding)(stateDir, receipt) === tx.storeHash
            : receipt.storeHash === tx.storeHash),
        "the returned daemon does not hold this state's stores",
      );
    }
    const windowMs = Math.max(
      deps.stabilityWindowMs ?? DEFAULT_ROLLBACK_STABILITY_WINDOW_MS,
      legacyHop ? (deps.minimumStabilityWindowMs ?? FIRST_HOP_MINIMUM_STABILITY_WINDOW_MS) : 0,
    );
    // B12 (round 3): on the first hop the window is measured on a monotonic clock and must REALLY last
    // `windowMs`, with health samples all along it (identity unchanged, daemon ready, runner answering)
    // and a final one at its end. A read that eats the budget never shortens it.
    let stable: boolean;
    if (legacyHop) {
      const clock = deps.monotonic ?? (() => performance.now());
      const identity = (processes: Pm2Process[]) =>
        processes
          .filter((p) => p.name === PM2_PROCESS_NAME || p.name === CHANNELS_PM2_PROCESS_NAME)
          .map((p) => `${p.name}:${p.pm_id}:${p.pid}`)
          .sort()
          .join(",");
      const initial = identity(deps.getProcesses());
      const started = clock();
      let samples = 0;
      stable = true;
      for (;;) {
        const elapsed = clock() - started;
        if (elapsed >= windowMs && samples >= 2) break;
        await wait(Math.max(0, Math.min(1_000, windowMs - elapsed)));
        const processes = deps.getProcesses();
        if (identity(processes) !== initial || !converged(processes)) {
          stable = false;
          break;
        }
        if (legacyRunner) {
          try {
            legacyRunner = await legacyRunnerEvidence(stateDir, deps.getProcesses(), deps.runnerProbe);
          } catch {
            // no-cause: a failed health sample inside the window is a window that did not hold.
            stable = false;
            break;
          }
        }
        samples++;
      }
    } else {
      stable = await observeStableManagedRuntime({
        getProcesses: deps.getProcesses,
        isConverged: converged,
        windowMs,
        now,
        wait,
      });
    }

    if (!stable) {
      return failed(
        "verify",
        `Ravi ${plan.previousRelease} came up on ${onState}, but did not stay up for the stability window ` +
          "(a process restarted, or the daemon left ready).",
        ["ravi daemon status", "ravi channels status", "pm2 logs ravi --lines 200 --nostream"],
      );
    }
    if (store && plan.distribution) {
      const pair = plan.distribution;
      if (legacyRunner) legacyRunner = await legacyRunnerEvidence(stateDir, deps.getProcesses(), deps.runnerProbe);
      const active = currentId(stateDir);
      check(active === pair.to || active === pair.active || active === pair.from, "rollback pointer changed");
      store.activate(
        pair.from,
        active,
        (bundle) => bundle === target.bundlePath && converged(deps.getProcesses()),
        true,
      );
      // The PATH goes back to A first: if closing the transaction fails, `ravi` still reaches A.
      if (legacyHop) restoreLegacyPath(stateDir);
      finish(stateDir, legacyHop ? null : pair.from, undefined, legacyHop);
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
