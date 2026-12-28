/**
 * Preload for the distribution suites (`bun run test:distribution`). Never import it from runtime code.
 *
 * The distribution suites must never touch real state: this preload points every state location into a disposable
 * directory before any suite loads. It makes
 * `<temporary base>/ravi-dist-fixtures.<random>` and aims TMPDIR, HOME, PM2_HOME and RAVI_STATE_DIR at it, with NATS and
 * the Bun auto-installer off, before any suite loads. Running the suites without it still stops at the fixture's own
 * check, so the check stays the thing that protects real state; this file only supplies a directory that is safe to use.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { safeRealpathSync } from "../fs/safe-realpath.js";

const temp = mkdtempSync(join(safeRealpathSync("/tmp"), "ravi-dist-fixtures."));
for (const name of ["home", "pm2", "state"]) mkdirSync(join(temp, name), { recursive: true, mode: 0o700 });

for (const key of Object.keys(process.env)) {
  if (key.startsWith("RAVI_")) delete process.env[key];
}
process.env.TMPDIR = temp;
process.env.HOME = join(temp, "home");
process.env.PM2_HOME = join(temp, "pm2");
process.env.RAVI_STATE_DIR = join(temp, "state");
process.env.NATS_URL = "disabled";
process.env.BUN_CONFIG_INSTALL_AUTO = "disable";

process.once("exit", () => {
  try {
    rmSync(temp, { recursive: true, force: true });
  } catch {
    // no-cause: Only the directory made above is ever removed; a failed cleanup leaves a disposable temp directory.
  }
});
