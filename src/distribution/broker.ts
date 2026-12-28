// B9/N17: the broker a migration or a recovery talks to is THIS installation's. A shell NATS_URL that
// differs from the one in `<state>/.env` would win under the CLI's precedence (another installation,
// perhaps with this state's credential): refused before PM2 is touched. The value checked is the one
// that will actually be USED (after normalization and the .env merge), not only the shell's.
import { join } from "node:path";
import { applyRaviEnvFile } from "../cli/env-file.js";
import { check } from "./artifact.js";

export function stateBrokerUrl(state: string): string | undefined {
  const file: NodeJS.ProcessEnv = {};
  applyRaviEnvFile(file, join(state, ".env"), true);
  return file.NATS_URL?.trim() || undefined;
}

/** B9: a shell value made only of spaces is no value at all; any other is trimmed. Mutates `env`. */
export function normalizeShellBroker(env: NodeJS.ProcessEnv) {
  if (env.NATS_URL === undefined) return;
  const trimmed = env.NATS_URL.trim();
  if (trimmed) env.NATS_URL = trimmed;
  else delete env.NATS_URL;
}

/**
 * Throws when the broker that will be used disagrees with the installation's. `effective` is the
 * process's NATS_URL as it will be used (after any .env merge); unset means the installation default.
 */
export function requireStateBroker(state: string, effective: string | undefined) {
  const own = stateBrokerUrl(state);
  check(
    !own || effective === undefined || effective === own,
    // B24: no value is ever shown (a list can carry several credentials): only the two SOURCES that differ.
    `NATS_URL of this shell differs from this installation's (${join(state, ".env")}): unset it or use the same`,
  );
}
