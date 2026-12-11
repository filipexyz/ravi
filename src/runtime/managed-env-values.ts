/**
 * The managed `<state dir>/.env`, read structurally: its parser (shared with the CLI loader, `src/cli/env-file.ts`)
 * and the filter that keeps its values out of everything handed to PM2.
 *
 * The filter does not depend on who loaded the file. A process that inherited the environment (the `ravi update`
 * supervisor, a reparented child) has the same values without any in-memory record of where they came from, so the
 * file is re-read and compared by value. Dependency-light on purpose: `src/db/state-boundary.ts` ships as a standalone
 * file next to its imports.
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
  ...RUNNER_BEHAVIOR_ENV_KEYS,
]);

export class ManagedEnvUnreadableError extends Error {
  readonly code = "PM2_ENV_FILE_UNREADABLE";
}

function managedValues(env: Record<string, string | undefined>): Map<string, string> {
  const file = join(getRaviStateDir(env as NodeJS.ProcessEnv), ".env");
  let content: string;
  try {
    content = readFileSync(file, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    // Fail closed before PM2 is called. The OS error names the path only, never the file's contents.
    throw new ManagedEnvUnreadableError(
      `Não consegui ler ${file} para tirar os valores dele do ambiente entregue ao PM2, então nada foi enviado ao PM2. Confira o arquivo com: ls -l ${JSON.stringify(file)} e rode o comando de novo.`,
      { cause: error },
    );
  }
  const values = new Map<string, string>();
  for (const [key, value] of parseRaviEnvFile(content)) {
    if (!RAVI_COMPUTED_PM2_KEYS.has(key)) values.set(key, value);
  }
  return values;
}

/**
 * The environment for starting or restarting a PM2 process, given the environment fully composed by the caller
 * (applied last, after every spread and override). Each key named in the managed `.env` is blanked when its value
 * here is the file's or absent: PM2 stores a started process's environment, writes it to `dump.pm2`, and on a restart
 * merges the new environment with the stored one, so a blank (not an omitted key) is what clears an old copy. A value
 * that differs from the file (the operator's own) passes; the daemon and the runner reload the file with override
 * anyway. Keys Ravi computes (`RAVI_COMPUTED_PM2_KEYS`) are never touched. An unreadable file fails closed.
 */
export function pm2LaunchEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined) out[key] = value;
  for (const [key, fileValue] of managedValues(out)) {
    if (out[key] === undefined || out[key] === fileValue) out[key] = "";
  }
  return out;
}

/**
 * The environment for every other `pm2` call (`jlist`, `info`, `save`, `delete`, `logs`; sync, async or streaming):
 * `env` without the values equal to the managed file's. The single helper for spawning `pm2`; a scan in
 * `src/pm2.test.ts` refuses a `pm2` spawn that does not use it, `pm2JlistOptions` or `buildPm2Env`.
 */
export function pm2ReadEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const managed = managedValues(env);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || managed.get(key) === value) continue;
    out[key] = value;
  }
  return out;
}
