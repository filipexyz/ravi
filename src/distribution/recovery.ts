import { agreedStores } from "./stores.js";
import { legacyTransaction } from "./legacy-transaction.js";
import { removalEvidence } from "./journal.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { managedRuntimeBundlePath, type ManagedRuntimeProcessSnapshot } from "../managed-runtime.js";
import type { Pm2Process } from "../pm2.js";
import { readRuntimeBootReceipt } from "../runtime-process-identity.js";
import {
  inspectRestore,
  readUpdateSnapshot,
  updateSnapshotUnusable,
  updateSnapshotsDir,
  updateStorePaths,
} from "../update-snapshot.js";
import { recordUpdateSupervisorResult, rollBackUpdate, type UpdateRollbackDependencies } from "../update-rollback.js";
import { check, digest } from "./artifact.js";
import { blockedCandidate, pending, recoverable, snapshotDigest, type Pending } from "./journal.js";
import { verifiedCli, rollbackPackage } from "./lifecycle.js";
import { legacyStoreBinding } from "./legacy-proof.js";
import { currentId, releaseId, type ReleaseStore } from "./releases.js";

export function sameProcesses(
  a: (ManagedRuntimeProcessSnapshot & { pmId?: number; startedAt?: number | null; bundle?: string | null })[],
  b: Pm2Process[],
) {
  const live = b.filter((p) => ["ravi", "ravi-channels"].includes(p.name));
  return (
    a.length === live.length &&
    a.every((p) =>
      live.some(
        (q) =>
          q.name === p.name &&
          q.pid === p.pid &&
          q.status === p.status &&
          (q.createdAt ?? null) === p.createdAt &&
          q.pm_id === p.pmId &&
          (q.startedAt ?? null) === p.startedAt &&
          managedRuntimeBundlePath(q) === p.bundle,
      ),
    )
  );
}

// Only explicit recovery can discard B's writes. Never infer a snapshot by newest timestamp.
export function recoveryPlan(store: ReleaseStore, processes: Pm2Process[], env: NodeJS.ProcessEnv) {
  const state = store.stateDir;
  const tx = recoverable(state);
  check(tx, "no interrupted transaction");
  const { pair, phase } = tx;
  agreedStores(state, env, tx.storeHash);
  // B21: the modality comes from the journal (a legacy journal without its local record refuses, in Portuguese).
  const legacyFrom = legacyTransaction(state, tx);
  const old = store.local(pair.from);
  // Descriptive evidence only. Recovery never resolves or runs B, even if it has been removed.
  const candidate = {
    pin: tx.candidate.pin,
    version: tx.candidate.pin.version,
    bundlePath: join(store.base, "releases", pair.to, "package/dist/bundle/index.js"),
  };
  store.reauthorize(pair.from);
  const restored = phase === "restored";
  const pointer = currentId(state);
  check(
    pointer === pair.active ||
      (["promoting", "rollback", "restored"].includes(phase) && pointer === pair.to) ||
      (restored && pointer === pair.from),
    "unexpected recovery pointer",
  );
  if (!restored) rollbackPackage(store, pair, old.version, candidate.version);
  const snapshot = tx.snapshot && readUpdateSnapshot(state, tx.snapshot.id);
  if (snapshot) {
    check(
      snapshotDigest(snapshot) === tx.snapshot!.digest &&
        snapshot.previousRelease === old.version &&
        snapshot.targetRelease === candidate.version &&
        JSON.stringify(snapshot.distribution) === JSON.stringify(pair) &&
        JSON.stringify(snapshot.stores) === JSON.stringify(updateStorePaths(state, env)),
      "snapshot identity mismatch",
    );
    const journal = join(updateSnapshotsDir(state), snapshot.id, "restore.json");
    check(pending(state) || !existsSync(journal), "committed snapshot already restored");
    if (!restored) {
      if (existsSync(journal)) {
        check(phase === "rollback", "restore interrupted during file moves outside rollback");
        inspectRestore(state, snapshot);
      }
      check(!updateSnapshotUnusable(state, snapshot), "snapshot files damaged");
    } else check(tx.restore === "none" || existsSync(journal), "missing completed restore journal");
  }
  if (!pending(state)) check(phase === "promoting" && pointer === pair.to, "invalid committed release");
  const live = processes.filter((p) => ["ravi", "ravi-channels"].includes(p.name));
  check(new Set(live.map((p) => p.name)).size === live.length, "duplicate managed processes");
  if (pending(state)) removalEvidence(live, tx.removing);
  for (const process of live) {
    const receipt = readRuntimeBootReceipt(process, state);
    const target = restored || !snapshot ? old : candidate;
    const hash =
      restored || !snapshot
        ? old.manifest.files.find((f) => f.path === "dist/bundle/index.js")!.sha256
        : tx.candidate.bundleHash;
    const path = managedRuntimeBundlePath(process);
    // B10: the controller's own evidence that this registration of B runs nothing: no PID, stopped or
    // errored (e.g. a B that died before its entry guard, so it never wrote a receipt). Removed by
    // pm_id with the guarded delete later; never by name.
    if (
      // B18: ONLY on a legacy first hop, for the target, in the phases where B may be registered: a managed
      // pair keeps requiring the exact denial evidence (nonce, pm_id, creation) before any delete.
      legacyFrom &&
      ["switching", "saved", "promoting", "rollback"].includes(phase) &&
      !receipt &&
      process.pid === 0 &&
      (process.status === "errored" || process.status === "stopped") &&
      path === candidate.bundlePath
    )
      continue;
    // V5 (Codex): A was already being started (restored + aStart) and PM2 now lists A's OWN registration
    // stopped or errored with no PID (a stop, or a boot that failed): it runs nothing, it is A's recorded
    // global bundle, and the resumed return starts A again without removing or restoring anything.
    if (
      legacyFrom &&
      restored &&
      tx.aStart === true &&
      !receipt &&
      process.pid === 0 &&
      (process.status === "errored" || process.status === "stopped") &&
      path === old.bundlePath
    )
      continue;
    if (
      !receipt &&
      path === candidate.bundlePath &&
      blockedCandidate(state, tx, process, path, tx.candidate.bundleHash)
    )
      continue;
    if (
      !receipt &&
      !snapshot &&
      path &&
      (path === old.bundlePath || path === tx.globalBundle) &&
      blockedCandidate(state, tx, process, path, hash)
    )
      continue;
    const global =
      !snapshot &&
      pair.active === null &&
      path &&
      path === tx.globalBundle &&
      tx.previous.some((p) => p.pid === process.pid && p.name === process.name && p.createdAt === process.createdAt);
    check(
      (path === target.bundlePath || global) &&
        receipt?.bundlePath === path &&
        receipt.runningVersion === target.version &&
        receipt.bundle?.sha256 === hash &&
        (receipt.storeHash === tx.storeHash ||
          // The legacy predecessor (first hop) never writes storeHash: prove its databases outside it.
          (legacyFrom &&
            path === old.bundlePath &&
            receipt.storeHash === undefined &&
            legacyStoreBinding(state, receipt) === tx.storeHash)) &&
        tx.previous.some((p) => p.name === process.name && p.status === "online"),
      "unrecognized recovery process",
    );
  }
  return { tx, old, candidate, snapshot: restored ? null : snapshot, live };
}

type RecoveryDeps = Pick<
  UpdateRollbackDependencies,
  | "discardWritesApproved"
  | "runnerProbe"
  | "dumpPath"
  | "run"
  | "getProcesses"
  | "pidAlive"
  | "bunPath"
  | "env"
  | "schemaPhase"
  | "legacyServices"
  | "stabilityWindowMs"
  | "now"
  | "wait"
  | "settleLeftovers"
  | "log"
  | "startTimeoutMs"
>;

// Caller holds update.lock and runs outside the daemon tree. Recheck the preview under the lock.
export async function recoverInterrupted(store: ReleaseStore, preview: Pending, deps: RecoveryDeps) {
  const { tx, old, snapshot, live } = recoveryPlan(store, deps.getProcesses(), deps.env ?? process.env);
  check(JSON.stringify(tx) === JSON.stringify(preview), "recovery changed after preview");
  const committed = !pending(store.stateDir);
  const observed = live.map((p) => ({
    name: p.name,
    status: p.status,
    pid: p.pid,
    createdAt: p.createdAt ?? null,
    pmId: p.pm_id,
    startedAt: p.startedAt ?? null,
    bundle: managedRuntimeBundlePath(p),
  }));
  check(sameProcesses(observed, deps.getProcesses()), "recovery processes changed");
  return rollBackUpdate({
    ...deps,
    stateDir: store.stateDir,
    releaseStore: store,
    previousProcesses: tx.previous,
    manifest: snapshot,
    stoppedPids: committed ? [] : tx.removing.map((r) => r.pid),
    plan: {
      method: "github",
      previousRelease: old.version,
      packageRoot: old.cwd,
      distribution: tx.pair,
      channelsOnline: tx.previous.some((p) => p.name === "ravi-channels" && p.status === "online"),
    },
    expectedLive: observed,
  });
}

export const recoveryId = (tx: Pending) => digest(Buffer.from(JSON.stringify(tx)));

// Executed only inside the detached supervisor, after acquisition of update.lock.
export async function superviseRecovery(
  store: ReleaseStore,
  expected: string,
  target: import("../managed-runtime.js").ManagedRuntimeTarget,
  observation: import("../runtime-process-identity.js").RuntimeBootObservation | null,
  deps: RecoveryDeps,
) {
  const state = store.stateDir;
  const tx = recoverable(state);
  check(tx && recoveryId(tx) === expected, "stale recovery request");
  const ref = {
    recoveryId: expected,
    snapshotId: tx.snapshot?.id ?? null,
    snapshotAt: tx.snapshot ? readUpdateSnapshot(state, tx.snapshot.id).createdAt : null,
    previousRelease: store.pin(tx.pair.from).version,
    targetRelease: tx.candidate.pin.version,
    warnings: [],
    commands: ["Inspect distribution/pending.json, restore.json and supervisor.log before retrying."],
  };
  try {
    const id = releaseId(state, target.cwd);
    check(id && (id === tx.pair.from || id === tx.pair.to), "unexpected recovery supervisor");
    const cli = verifiedCli(store, id, target.bundlePath, observation);
    check(cli.version === target.version, "supervisor version mismatch");
    store.reauthorize(id);
    const outcome = await recoverInterrupted(store, tx, deps);
    recordUpdateSupervisorResult(state, {
      ...ref,
      commands: outcome.ok ? [] : outcome.commands,
      outcome: outcome.ok ? "rolled-back" : "rollback-failed",
      restoredAt: outcome.restoredAt,
      candidateDir: outcome.candidateDir,
      message: outcome.ok ? "Recovered verified local release " + ref.previousRelease : outcome.message,
    });
    return outcome;
  } catch (cause) {
    recordUpdateSupervisorResult(state, {
      ...ref,
      outcome: "rollback-failed",
      restoredAt: null,
      candidateDir: null,
      message: "Offline recovery refused or interrupted. Check the retained journal.",
    });
    throw cause;
  }
}
