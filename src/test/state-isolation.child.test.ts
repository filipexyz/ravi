/**
 * Run as a child by state-isolation.test.ts with a controlled environment, and harmless on its own:
 * the invariant holds under any caller environment because bunfig.toml preloads the isolation.
 */
import { expect, it } from "bun:test";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { canonicalPath, isWithin } from "./state-isolation.js";

const marker = process.env.RAVI_STATE_ISOLATION_MARKER;
if (marker) appendFileSync(`${marker}.events`, "child-module\n");

it("runs with a state directory that is not the real one", () => {
  const dir = process.env.RAVI_STATE_DIR;
  expect(dir).toBeTruthy();
  expect(isWithin(canonicalPath(dir!), canonicalPath(join(homedir(), ".ravi")))).toBe(false);
  // CI picks a directory that tests create lazily, so existence is reported to the parent, never asserted here.
  if (marker) {
    appendFileSync(`${marker}.events`, "child-test\n");
    expect(process.env.NATS_URL).toBe("disabled");
    writeFileSync(marker, JSON.stringify({ dir, existed: existsSync(dir!) }));
  }
});
