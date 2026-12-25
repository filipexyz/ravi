/**
 * The environment Ravi hands to `pm2`, built from a list of allowed names.
 *
 * PM2 stores the environment of whoever runs `pm2 start` in the registration, prints it in `pm2 jlist` and writes it
 * to `dump.pm2`. Ravi used to hand PM2 its whole environment, so the values the CLI loads from `<state dir>/.env`
 * (model tokens, channel tokens, provider keys) and whatever the shell exported ended up on disk in plain text.
 *
 * Ravi filters caller-supplied values by name for its managed PM2 calls: an empty object, then each allowed name the
 * caller has. `buildPm2Env` also sends its context keys empty; PM2 constructs the stored registration from that input.
 * Values are not inspected: an allowed name carries whatever value it has. The daemon and the channel runner reload
 * `.env` themselves at boot (`src/cli/env.ts`, with override).
 *
 * Each name is listed in `.ravi/specs/daemon/pm2-env/SPEC.md`; a test refuses a name added
 * here without its line there (`src/pm2-env-allowlist-spec.test.ts`). Dependency-free on purpose: `src/db/state-boundary.ts` ships as a standalone file next
 * to its imports.
 */

/** Behavior flags the channel runner keeps across its PM2 recreations (`src/channels/pm2-env.ts`). */
export const RUNNER_BEHAVIOR_ENV_KEYS = [
  "RAVI_CHANNELS_CONSUME_OUTBOUND",
  "RAVI_LOG_LEVEL",
  "RAVI_SLACK_SUBSCRIPTION_SCOPE",
  "RAVI_SLACK_THREAD_REPLY_MODE",
  "RAVI_SLACK_ROOT_REPLY_MODE",
  "RAVI_SLACK_WORKING_REACTION",
] as const;

/** Read only from the installation file for a new daemon registration. Never forwarded from the caller. */
export const PM2_DAEMON_CA_PATH = "NODE_EXTRA_CA_CERTS";

/** Every name Ravi forwards from the caller to PM2: paths, locale, terminal and Ravi's own launch settings, never a credential name. */
export const PM2_ENV_ALLOWED_NAMES: readonly string[] = [
  // Where things are, and who runs them.
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  // Locale and terminal.
  "LANG",
  "LANGUAGE",
  "TZ",
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "FORCE_COLOR",
  "__CF_USER_TEXT_ENCODING",
  // Capabilities, not secrets: a socket path (agents sign with the operator's SSH keys without reading them) and the
  // operator's declaration that the host is a sandbox (Claude Code needs it to run as root).
  "SSH_AUTH_SOCK",
  "IS_SANDBOX",
  // Directories where tools and providers keep their configuration (paths, read by Ravi and its runtimes).
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "GROK_HOME",
  "PI_CODING_AGENT_DIR",
  "NODE_ENV",
  "BUN_INSTALL",
  "PM2_HOME",
  // Where the broker and Omni listen (locations the daemon reads before or without the file; agents get them too).
  "NATS_URL",
  "NATS_PORT",
  "OMNI_API_URL",
  "OMNI_API_PORT",
  // Ravi's own launch settings, computed by the CLI that starts the process.
  "RAVI_STATE_DIR",
  "RAVI_HOME",
  "RAVI_PM2_EXECUTABLE",
  "RAVI_BUNDLE",
  "RAVI_DAEMON_CWD",
  "RAVI_UPDATE_RESTART_EPOCH",
  "RAVI_REPO",
  ...RUNNER_BEHAVIOR_ENV_KEYS,
];

/** Name prefixes PM2 may receive: locale categories (`LC_ALL`, `LC_CTYPE`). */
export const PM2_ENV_ALLOWED_PREFIXES: readonly string[] = ["LC_"];

const ALLOWED = new Set(PM2_ENV_ALLOWED_NAMES);

/** Whether PM2 may receive `name`. Exact names only, plus the locale prefix; anything else is refused. */
export function isPm2EnvNameAllowed(name: string): boolean {
  if (ALLOWED.has(name)) return true;
  // Locale categories are upper-case words after the prefix (`LC_ALL`, `LC_MESSAGES`).
  return PM2_ENV_ALLOWED_PREFIXES.some(
    (prefix) => name.startsWith(prefix) && /^[A-Z]+$/.test(name.slice(prefix.length)),
  );
}

/**
 * The allowed names of `env` with a value, and nothing else. The environment of Ravi's managed `pm2` calls: a read
 * (`jlist`, `info`, `logs`, `save`, `delete`) starts the PM2 daemon when none is running, and a start stores it.
 */
export function pm2AllowedEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || !isPm2EnvNameAllowed(name)) continue;
    out[name] = value;
  }
  return out;
}

/** The environment for a `pm2` call that starts nothing (reads, `save`, `delete`, `logs`). */
export function pm2ReadEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  return pm2AllowedEnv(env);
}
