import { writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A fake `pm2` for tests. Ravi hands `pm2` only the allowed names (`src/pm2-env-allowlist.ts`), so a fake cannot read
 * its test settings from the environment: its first line after the shebang sources them from a file next to it.
 */
export const FAKE_PM2_ENV_PRELUDE = '[ -f "$(dirname "$0")/fake-pm2.env" ] && . "$(dirname "$0")/fake-pm2.env"';

/** `value` as one single-quoted shell word. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Writes the test settings of `env` (names with `TEST_` in them) next to the fake `pm2` in `binDir`. */
export function writeFakePm2Env(binDir: string, env: Record<string, string | undefined>): void {
  const lines = Object.entries(env)
    .filter((entry): entry is [string, string] => entry[1] !== undefined && /(^|_)TEST_/.test(entry[0]))
    .map(([name, value]) => `export ${name}=${shellQuote(value)}`);
  writeFileSync(join(binDir, "fake-pm2.env"), `${lines.join("\n")}\n`);
}
