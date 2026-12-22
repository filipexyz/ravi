/**
 * One local process using the saved logins, as `ravi login` (role B), the approval of a restored login (role A) or a
 * holder of the store lock that never lets go (role H) does. Role A decides its activation and then stops at a barrier (a
 * file) while still inside the write; role H takes the lock and waits, so a test can kill it. Observable files tell the
 * test what each process reached. Run by `refresh-race.test.ts` as a real process.
 */
import { appendFileSync, existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runSecretHelperForTests, setHelperStartHookForTests } from "../secret-backends.js";
import { acquireStoreWriteLock, writeCloudCredentials } from "../storage.js";
import type { CloudCredentials } from "../types.js";

const role = process.env.RAVI_TEST_ROLE ?? "";
const dir = process.env.RAVI_TEST_BARRIER_DIR ?? "";
const credentials = JSON.parse(process.env.RAVI_TEST_CREDENTIALS ?? "null") as CloudCredentials | null;

function waitFor(file: string): void {
  while (!existsSync(file)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// A helper start that waits at a barrier the test controls (a file): installed here, never read from the environment by
// production code.
const helperBarrier = process.env.RAVI_TEST_HELPER_BARRIER;
if (helperBarrier) {
  setHelperStartHookForTests(() => {
    writeFileSync(`${helperBarrier}.reached`, "1");
    while (!existsSync(`${helperBarrier}.go`)) sleep(20);
  });
}

if (role === "R") {
  // Starts a secret-store helper under a lock the test describes in the environment, and says what became of it.
  const result = runSecretHelperForTests(
    { lockDir: process.env.RAVI_TEST_LOCK_DIR ?? "", nonce: process.env.RAVI_TEST_LOCK_NONCE ?? "" },
    process.env.RAVI_TEST_HELPER_COMMAND ?? "",
    JSON.parse(process.env.RAVI_TEST_HELPER_ARGS ?? "[]") as string[],
  );
  writeFileSync(join(dir, "R-status"), String(result.status));
} else if (role === "C") {
  // A probe of mutual exclusion: inside the lock it makes its own marker, and finding another process's marker is a
  // violation. Many of these run at once; `violations` must stay absent.
  const iterations = Number(process.env.RAVI_TEST_ITERATIONS ?? "5");
  const markers = join(dir, "markers");
  for (let n = 0; n < iterations; n += 1) {
    const lock = acquireStoreWriteLock({ ...process.env, RAVI_CLOUD_AUTH_LOCK_WAIT_MS: "60000" });
    if (!lock) {
      appendFileSync(join(dir, "C-no-lock"), `${process.pid}\n`);
      continue;
    }
    const mine = join(markers, `in-${process.pid}-${n}`);
    writeFileSync(mine, "1");
    sleep(2);
    const others = readdirSync(markers).filter((name) => name !== `in-${process.pid}-${n}`);
    if (others.length > 0) appendFileSync(join(dir, "violations"), `${process.pid} saw ${others.join(",")}\n`);
    rmSync(mine, { force: true });
    lock.release();
  }
  writeFileSync(join(dir, `C-done-${process.pid}`), "1");
} else if (role === "H") {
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
