/**
 * Default preload for every `bun test` (bunfig.toml). Test-only: never import from runtime code.
 * Gives the process a private state directory when the caller did not choose an isolated one.
 */
import { afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { isFixtureBroker } from "../nats-target.js";
import { hasReviewContext } from "./review-context.js";
import { needsIsolatedState } from "./state-isolation.js";

if (hasReviewContext(process.env)) {
  // Bun can treat a thrown preload error as a failure of just the first test file.
  // Stop the whole runner, even if the diagnostic cannot be written.
  try {
    writeSync(2, "REVIEW_CONTEXT_REFUSED: use static review. An isolated service does not isolate the reviewer.\n");
  } finally {
    process.exit(1);
  }
}

if (needsIsolatedState(process.env, homedir())) {
  const stateDir = mkdtempSync(join(tmpdir(), "ravi-test-state-"));
  process.env.RAVI_STATE_DIR = stateDir;
  // Under `bun test` (1.3.x) the `exit` and `beforeExit` events never fire; `afterAll` is the hook that does.
  afterAll(() => {
    try {
      rmSync(stateDir, { recursive: true, force: true });
    } catch {
      // Windows can retain SQLite mappings until teardown. Only this generated directory is ever removed.
    }
  });
}

// Never propagate a shell/.env broker to helpers. A broker-backed suite must
// select a listener it started and pin it in the fixture before connecting.
if (!isFixtureBroker(process.env.NATS_URL ?? "", process.env.RAVI_STATE_DIR)) process.env.NATS_URL = "disabled";
