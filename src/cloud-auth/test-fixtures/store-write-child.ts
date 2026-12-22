/**
 * One local process using the saved logins, as `ravi login` (role B), the approval of a restored login (role A) or a
 * holder of the store lock that never lets go (role H) does. Role A decides its activation and then stops at a barrier (a
 * file) while still inside the write; role H takes the lock and waits, so a test can kill it. Observable files tell the
 * test what each process reached. Run by `refresh-race.test.ts` as a real process.
 */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acquireStoreWriteLock, writeCloudCredentials } from "../storage.js";
import type { CloudCredentials } from "../types.js";

const role = process.env.RAVI_TEST_ROLE ?? "";
const dir = process.env.RAVI_TEST_BARRIER_DIR ?? "";
const credentials = JSON.parse(process.env.RAVI_TEST_CREDENTIALS ?? "null") as CloudCredentials | null;

function waitFor(file: string): void {
  while (!existsSync(file)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
}

if (role === "H") {
  const lock = acquireStoreWriteLock(process.env);
  writeFileSync(join(dir, "H-holding"), lock ? "1" : "0");
  waitFor(join(dir, "never"));
} else if (role === "A" && credentials) {
  writeCloudCredentials(credentials, process.env, {
    // The rule of the approved login: active only if nobody else is the saved login, or it already is.
    activateIf: (active) => !active?.user?.id || active.user.id === credentials.user?.id,
    afterActivationDecision: () => {
      writeFileSync(join(dir, "a-decided"), "1");
      waitFor(join(dir, "go"));
    },
  });
  writeFileSync(join(dir, "A-done"), "1");
} else if (credentials) {
  writeFileSync(join(dir, "B-started"), "1");
  try {
    writeCloudCredentials(credentials);
    writeFileSync(join(dir, "B-done"), "1");
  } catch (error) {
    writeFileSync(join(dir, "B-error"), String(error));
  }
}
