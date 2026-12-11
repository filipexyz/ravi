/**
 * The managed `<state dir>/.env`, read structurally: its parser (shared with the CLI loader, `src/cli/env-file.ts`)
 * and the filter that keeps it out of everything handed to PM2.
 *
 * The filter works by key name, never by value. A key is managed when the file names it now (any occurrence) or when
 * a loader in this process tree copied it from the file (`RAVI_ENV_FILE_KEYS`, names only, inherited with the
 * environment). So a value rotated or removed from the file after this process loaded it, a repeated key, and a
 * process that only inherited the environment (the `ravi update` supervisor, a reparented child) are all covered: no
 * value is compared, so none can slip through as "the operator's". The daemon and the runner reload the file with
 * override at boot, so a blanked key costs them nothing. Dependency-light on purpose: `src/db/state-boundary.ts` ships
 * as a standalone file next to its imports.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getRaviStateDir } from "../utils/paths.js";

/** `KEY=value` lines of an env file, in order. Comments, blanks and lines without `=` are skipped; one quote pair is removed. */
export function parseRaviEnvFile(content: string): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex === -1) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    let value = trimmed.slice(eqIndex + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    entries.push([key, value]);
  }
  return entries;
}

/**
 * Names (never values) of the keys a loader copied from the managed file into this environment, as a JSON array of
 * strings. Inherited by every child and handed to PM2, so a process keeps knowing which keys came from the file after
 * the file changes and after it hands its environment on. JSON, not a separator, because a name is whatever text the
 * file has before `=` (`export TOKEN`, `MY-TOKEN`, `my.token`, a name with a space), and every one is recorded.
 */
export const RAVI_ENV_FILE_KEYS_ENV = "RAVI_ENV_FILE_KEYS";

/**
 * The names a file key stands for: exactly as the loader puts it in the environment, and without a leading `export `
 * and spaces. No pattern is required: a key the filter cannot name would keep its inherited value after the file drops
 * it, so every name counts (fail closed).
 */
export function managedNamesOf(key: string): string[] {
  const bare = key.replace(/^export\s+/, "").trim();
  return [...new Set([key, bare])].filter((name) => name !== "");
}

/** The names recorded in `env` (`RAVI_ENV_FILE_KEYS`); an unreadable list records nothing. */
export function recordedKeyNames(env: Record<string, string | undefined>): string[] {
  const raw = env[RAVI_ENV_FILE_KEYS_ENV];
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((name): name is string => typeof name === "string" && name !== "")
      : [];
  } catch {
    // no-cause: a malformed list only records nothing; the names the file holds now are still filtered.
    return [];
  }
}

/** Adds the names of `keys` (`managedNamesOf`) to those recorded in `env`. Names only; the list only grows. */
export function recordRaviEnvFileKeys(env: Record<string, string | undefined>, keys: Iterable<string>): void {
  const names = new Set(recordedKeyNames(env));
  for (const key of keys) for (const name of managedNamesOf(key)) if (name !== RAVI_ENV_FILE_KEYS_ENV) names.add(name);
  if (names.size > 0) env[RAVI_ENV_FILE_KEYS_ENV] = JSON.stringify([...names].sort());
}

/**
 * Carries the recorded `.env` names into `child`, an environment built from `source` by a list of allowed names (an
 * agent runtime, a job, a trigger shell): only the recorded names whose key `child` actually holds, so a name the child
 * never received is not disclosed. Without it the child holds the loaded value but not its origin, and once the file
 * drops the key the value reaches PM2 from that child. Returns `child`.
 */
export function projectRaviEnvFileKeys(
  source: Record<string, string | undefined>,
  child: Record<string, string>,
): Record<string, string> {
  delete child[RAVI_ENV_FILE_KEYS_ENV];
  const held = recordedKeyNames(source).filter((name) => Object.hasOwn(child, name));
  if (held.length > 0) child[RAVI_ENV_FILE_KEYS_ENV] = JSON.stringify(held.sort());
  return child;
}

/**
 * `env` without its `RAVI_*` runtime context, for a child that must start clean (the restart handoff, `/restart`, the
 * detached update): only the keys in `keep` and the recorded names (`RAVI_ENV_FILE_KEYS`) survive. The names must
 * survive with the values: the child still inherits every value loaded from the managed file, and without the names a
 * key the file dropped since would reach PM2 with its old value. The one place that strips `RAVI_*` for a child; a scan
 * in `src/pm2.test.ts` refuses any other.
 */
export function withoutRaviRuntimeContext(
  env: Record<string, string | undefined>,
  keep: Iterable<string> = [],
): Record<string, string> {
  const kept = new Set([...keep, RAVI_ENV_FILE_KEYS_ENV]);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (key.startsWith("RAVI_") && !kept.has(key)) continue;
    out[key] = value;
  }
  return out;
}

/** Runner behavior flags the channel runner carries into its PM2 registration (`src/channels/pm2-env.ts`). */
export const RUNNER_BEHAVIOR_ENV_KEYS = [
  "RAVI_CHANNELS_CONSUME_OUTBOUND",
  "RAVI_LOG_LEVEL",
  "RAVI_SLACK_SUBSCRIPTION_SCOPE",
  "RAVI_SLACK_THREAD_REPLY_MODE",
  "RAVI_SLACK_ROOT_REPLY_MODE",
  "RAVI_SLACK_WORKING_REACTION",
] as const;

/**
 * Keys Ravi itself computes and hands to PM2: never filtered, even when the managed file names them, so the filter
 * cannot blank the executable or the paths Ravi just resolved (the launcher `exec`s `RAVI_PM2_EXECUTABLE` before Bun
 * can read the file). These are the documented exceptions to "no managed `.env` value reaches PM2".
 */
export const RAVI_COMPUTED_PM2_KEYS: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "RAVI_STATE_DIR",
  "PM2_HOME",
  "RAVI_PM2_EXECUTABLE",
  "RAVI_BUNDLE",
  "RAVI_DAEMON_CWD",
  "RAVI_REPO",
  RAVI_ENV_FILE_KEYS_ENV,
  ...RUNNER_BEHAVIOR_ENV_KEYS,
]);

export class ManagedEnvUnreadableError extends Error {
  readonly code = "PM2_ENV_FILE_UNREADABLE";
}

/**
 * The managed keys for `env`: every name the file holds (a repeated key counts once, whatever occurrence the loader
 * kept) plus every name a loader recorded in `RAVI_ENV_FILE_KEYS`, minus the keys Ravi computes.
 */
function managedKeys(env: Record<string, string | undefined>): Set<string> {
  const keys = new Set(recordedKeyNames(env));
  const file = join(getRaviStateDir(env as NodeJS.ProcessEnv), ".env");
  let content = "";
  try {
    content = readFileSync(file, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      // Fail closed before PM2 is called. The OS error names the path only, never the file's contents.
      throw new ManagedEnvUnreadableError(
        `Não consegui ler ${file} para tirar os valores dele do ambiente entregue ao PM2, então nada foi enviado ao PM2. Confira o arquivo com: ls -l ${JSON.stringify(file)} e rode o comando de novo.`,
        { cause: error },
      );
    }
  }
  for (const [key] of parseRaviEnvFile(content)) for (const name of managedNamesOf(key)) keys.add(name);
  for (const key of RAVI_COMPUTED_PM2_KEYS) keys.delete(key);
  return keys;
}

/**
 * The environment for starting or restarting a PM2 process, given the environment fully composed by the caller
 * (applied last, after every spread and override). Every managed key is blanked, whatever its value: PM2 stores a
 * started process's environment, writes it to `dump.pm2`, and on a restart merges the new environment with the stored
 * one, so a blank (not an omitted key) is what clears an old copy. The managed names go along in `RAVI_ENV_FILE_KEYS`,
 * so the started process keeps blanking them after the file changes. Keys Ravi computes (`RAVI_COMPUTED_PM2_KEYS`) are
 * never touched. An unreadable file fails closed.
 */
export function pm2LaunchEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined) out[key] = value;
  const managed = managedKeys(out);
  for (const key of managed) out[key] = "";
  recordRaviEnvFileKeys(out, managed);
  return out;
}

/**
 * The environment for every other `pm2` call (`jlist`, `info`, `save`, `delete`, `logs`; sync, async or streaming):
 * `env` without the managed keys. The single helper for spawning `pm2`; a scan in `src/pm2.test.ts` refuses a `pm2`
 * spawn that does not use it, `pm2JlistOptions` or `buildPm2Env`.
 */
export function pm2ReadEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const managed = managedKeys(env);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || managed.has(key)) continue;
    out[key] = value;
  }
  return out;
}
