import { admitDaemonEntry, assertRuntimeMaintenanceInactive } from "../runtime-maintenance.js";
/**
 * Load environment from ~/.ravi/.env
 * This file must be imported FIRST before any other modules.
 */

import { sleepSync } from "bun";
import { join } from "node:path";
import { getRaviStateDir } from "../utils/paths.js";
import { applyRaviEnvFile } from "./env-file.js";
import { bootTestCut } from "../update-test-cut.js";

import { getPm2Process } from "../pm2.js";
import { guardEntryStates } from "./entry-guard.js";
import { captureRuntimeBootObservation, getRuntimeBootObservation } from "../runtime-process-identity.js";
import { acquireDaemonSchemaOwnership } from "../db/daemon-schema-owner.js";

captureRuntimeBootObservation();

// Read before the .env is applied: the directory the process was launched with.
const launcherState = getRaviStateDir();
const envFile = join(launcherState, ".env");
const isChannelRunner = process.argv[2] === "channels" && process.argv[3] === "run";
const isDaemon = process.argv[2] === "daemon" && process.argv[3] === "run";
/** Same pause as a refused upgrade at the daemon entry (fence-adoption-live). */
const DAEMON_REFUSAL_PAUSE_MS = 30_000;

applyRaviEnvFile(process.env, envFile, isChannelRunner || isDaemon);

// The state directory the runtime will actually use: the managed .env may select another one than the launcher's.
// The guard checks both when they differ (src/cli/entry-guard.ts) and proves this one did not move between its two
// runs (before and after the schema ownership is taken).
const effectiveState = getRaviStateDir();

// Lab rehearsal only: a candidate that never boots (src/update-test-cut.ts).
if (isDaemon) {
  bootTestCut(effectiveState, (code) => {
    if (process.env.pm_id !== undefined) sleepSync(2_000);
    process.exit(code);
  });
}

// Before command authorization/config reads can lazily initialize a database.
// A replacement stays PM2-supervised here without opening SQLite or NATS.
if (isChannelRunner) assertRuntimeMaintenanceInactive();
// Under a thread fence adoption only the authorized successor bundle is admitted.
// A refusal here is one line, then a pause before exiting, so PM2 does not spin
// (synchronous: PM2 require()s this bundle, so no top-level await).
let daemonAdmission: "normal" | "successor" = "normal";
try {
  const guard = () =>
    guardEntryStates({
      launcherState,
      effectiveState,
      currentState: getRaviStateDir,
      boot: getRuntimeBootObservation()!,
      pid: process.pid,
      registration: () => getPm2Process(isDaemon ? "ravi" : "ravi-channels"),
    });
  if (isDaemon || isChannelRunner) guard();
  daemonAdmission = isDaemon ? admitDaemonEntry() : "normal";
  if (isDaemon) {
    acquireDaemonSchemaOwnership();
    guard();
  }
  // The successor installs the fence before the command graph can open a store,
  // then releases the interlock; startDaemon's own guard sees ordinary state.
  if (daemonAdmission === "successor") {
    const { adoptThreadFenceAtEntry } =
      require("../threads/fence-adoption-live.js") as typeof import("../threads/fence-adoption-live.js");
    adoptThreadFenceAtEntry();
  }
} catch (cause) {
  if (!isDaemon) throw cause;
  process.stderr.write(`${cause instanceof Error ? cause.message : String(cause)}\n`);
  // Only a launcher restarts at once; PM2 marks its children with pm_id.
  if (process.env.pm_id !== undefined) sleepSync(DAEMON_REFUSAL_PAUSE_MS);
  process.exit(1);
}
// A pre-fence database is adopted by the daemon itself, at the start of
// bootstrapCli (src/cli/index.ts): it needs the broker, so it cannot run in
// this synchronous prologue that PM2 loads with require().
