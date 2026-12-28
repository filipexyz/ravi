import { homedir } from "node:os";
import { join } from "node:path";
import { readDaemonSchemaPhase } from "../db/daemon-schema-owner.js";
import type { Pm2Process } from "../pm2.js";
import { checkSavedProcesses } from "./saved-processes.js";
import { check } from "./artifact.js";
import { requireIdle } from "./journal.js";
import { predecessor } from "./lifecycle.js";
import type { ReleaseStore } from "./releases.js";

export async function prepareSetupEnvironment(live: () => Pm2Process[], configure: () => Promise<void>) {
  // The wizard must never invalidate an existing boot receipt before checking readiness.
  if (!live().some((p) => p.name === "ravi" || p.name === "ravi-channels")) await configure();
}

export function confirmSetup(
  store: ReleaseStore,
  id: string,
  getProcesses: () => Pm2Process[],
  save: () => void,
  dump = join(process.env.PM2_HOME || join(homedir(), ".pm2"), "dump.pm2"),
  phase: (daemon: Pm2Process) => string | null = (p) =>
    readDaemonSchemaPhase({ pid: p.pid, startedAt: p.startedAt ?? undefined }, store.stateDir),
) {
  const target = store.local(id);
  function ready() {
    requireIdle(store.stateDir);
    store.reauthorize(id);
    const all = getProcesses().filter((p) => p.name === "ravi" || p.name === "ravi-channels");
    const running = predecessor(store, all);
    const daemon = all.find((p) => p.name === "ravi")!;
    check(
      store.current()?.sha256 === id &&
        running.id === id &&
        running.root === target.cwd &&
        all.every((p) => p.status === "online" && p.cwd === target.cwd) &&
        phase(daemon) === "ready",
      "setup runtime not ready",
    );
    return all;
  }
  const initial = ready();
  save();
  checkSavedProcesses(store.stateDir, initial, process.execPath, dump);
  const final = ready();
  check(
    final.length === initial.length &&
      initial.every((p) =>
        final.some((q) => p.name === q.name && p.pid === q.pid && p.pm_id === q.pm_id && p.startedAt === q.startedAt),
      ),
    "setup runtime restarted",
  );
}
