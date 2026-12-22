/**
 * One local process writing a saved login, as `ravi login` (role B) or the approval of a restored login (role A) does.
 * Role A decides its activation and then stops at a barrier (a file) while still inside the write, so a test can start
 * the other writer exactly between the decision and the pointer write. Run by `refresh-race.test.ts` as a real process.
 */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeCloudCredentials } from "../storage.js";
import type { CloudCredentials } from "../types.js";

const role = process.env.RAVI_TEST_ROLE ?? "";
const dir = process.env.RAVI_TEST_BARRIER_DIR ?? "";
const credentials = JSON.parse(process.env.RAVI_TEST_CREDENTIALS ?? "null") as CloudCredentials;

function waitFor(file: string): void {
  while (!existsSync(file)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
}

if (role === "A") {
  writeCloudCredentials(credentials, process.env, {
    // The rule of the approved login: active only if nobody else is the saved login, or it already is.
    activateIf: (active) => !active?.user?.id || active.user.id === credentials.user?.id,
    afterActivationDecision: () => {
      writeFileSync(join(dir, "a-decided"), "1");
      waitFor(join(dir, "go"));
    },
  });
} else {
  writeCloudCredentials(credentials);
}
writeFileSync(join(dir, `${role}-done`), "1");
