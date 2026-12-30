import { LEGACY_RUNNER_EVIDENCE_TIMEOUT_MS } from "../update-budget.js";
import { agreedStores } from "./stores.js";
import { legacyStoreBinding } from "./legacy-proof.js";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, lstatSync, readdirSync } from "node:fs";
import { safeRealpathSync } from "../fs/safe-realpath.js";
import { join, resolve } from "node:path";
import { recentReady, runnerReady } from "../channels/runner-ready.js";
import { runtimeStateDatabasePaths } from "../db/state-paths.js";
import { buildManagedRuntimeIdentity, findRaviPackageRoot, managedRuntimeBundlePath } from "../managed-runtime.js";
import { type Pm2Process } from "../pm2.js";
import { ELIGIBLE_LEGACY_VERSIONS } from "./first-hop-eligibility.js";
import {
  readRuntimeBootReceipt,
  type RuntimeBootObservation,
  type RuntimeBootReceipt,
} from "../runtime-process-identity.js";
import { migratedPredecessor, recoverable, requireIdle } from "./journal.js";
import { check, selectPin } from "./artifact.js";
import {
  currentId,
  legacyId,
  type LegacyRecord,
  type ReleaseStore,
  type Transition,
  verifyPredecessor,
} from "./releases.js";

// No PATH lookup: migration starts from the daemon's live boot record. A cached
// previous package must match it before any PM2 mutation, even on the first hop.
export function predecessor(
  store: ReleaseStore,
  processes: Pm2Process[],
  eligible: readonly string[] = ELIGIBLE_LEGACY_VERSIONS,
) {
  const daemon = processes.find((p) => p.name === "ravi");
  const bundle = managedRuntimeBundlePath(daemon);
  const identity = buildManagedRuntimeIdentity(processes, bundle, -1, { stateDir: store.stateDir });
  const receipt = daemon && readRuntimeBootReceipt(daemon, store.stateDir);
  // First hop only: a global npm/Bun release that is not (and will not be) in the catalog.
  const legacyRoot =
    !currentId(store.stateDir) && Boolean(findRaviPackageRoot(bundle)?.endsWith("/node_modules/ravi.bot"));
  const catalogPin = store.policy.releases.find((p) => p.version === receipt?.runningVersion);
  // Decided by the installation, never by the catalog's contents (B13): a global install of an
  // eligible legacy version is ALWAYS the local record; the same version also pinned in the
  // catalog is ambiguous and refused before anything stops.
  // B13 (round 3): EVERY global install without a managed pointer is a legacy first hop: its version must
  // be an eligible one AND not pinned in the catalog, whatever the catalog holds.
  // (Without a boot receipt the predecessor is refused below, as "no authorized, current boot record".)
  if (legacyRoot && receipt) {
    check(eligible.includes(receipt.runningVersion), "legacy version not eligible for the first hop");
    check(!catalogPin, "legacy install version collides with a catalog release");
  }
  const legacyRecord: LegacyRecord | null =
    !catalogPin && legacyRoot && receipt?.bundle
      ? {
          kind: "ravi.legacy-global.v1",
          version: receipt.runningVersion,
          root: findRaviPackageRoot(bundle)!,
          bundleSha256: receipt.bundle.sha256,
          bundleBytes: receipt.bundle.size,
        }
      : null;
  check(!legacyRecord || eligible.includes(legacyRecord.version), "legacy version not eligible for the first hop");
  const pin =
    catalogPin ?? (legacyRecord ? { sha256: legacyId(legacyRecord), version: legacyRecord.version } : undefined);
  check(
    daemon &&
      pin &&
      receipt?.bundle &&
      identity.daemon.identityVerified &&
      identity.daemon.matchesCli &&
      identity.daemon.runningVersion === identity.daemon.diskVersion &&
      !identity.daemon.stale,
    "previous release has no authorized, current boot record",
  );
  const binding = agreedStores(store.stateDir, process.env);
  // A global npm/Bun release older than storeHash cannot state its databases: prove them outside it.
  const owns = (r: RuntimeBootReceipt) =>
    r.storeHash === binding ||
    (legacyRoot && r.storeHash === undefined && legacyStoreBinding(store.stateDir, r) === binding);
  check(owns(receipt), "daemon database ownership unproven");
  check(
    processes.filter((p) => p.name === "ravi").length === 1 &&
      processes.filter((p) => p.name === "ravi-channels").length <= 1,
    "ambiguous managed processes",
  );
  if (identity.channels.online) {
    const runner = processes.find((p) => p.name === "ravi-channels")!;
    const runnerReceipt = readRuntimeBootReceipt(runner, store.stateDir);
    check(runnerReceipt && owns(runnerReceipt), "runner database selection unproven");
    const active = currentId(store.stateDir);
    const legacy =
      runnerReceipt?.runnerReady === undefined &&
      ((!active && findRaviPackageRoot(bundle)?.endsWith("/node_modules/ravi.bot")) ||
        (active === pin.sha256 &&
          migratedPredecessor(store.stateDir, active) &&
          findRaviPackageRoot(bundle) === store.local(active).cwd));
    check(
      runnerReceipt?.bundle?.sha256 === receipt.bundle.sha256 && (legacy || recentReady(runnerReceipt)),
      "runner readiness is unverified",
    );
    check(
      identity.channels.identityVerified &&
        identity.channels.matchesCli &&
        identity.channels.runningVersion === pin.version &&
        !identity.channels.stale,
      "runner identity mismatch",
    );
  }
  return {
    id: pin.sha256,
    version: pin.version,
    bundleHash: receipt.bundle.sha256,
    root: findRaviPackageRoot(bundle),
    aligned: true,
    channelsOnline: identity.channels.online,
    legacy: legacyRecord,
  };
}

export type RunnerProbe = (args: { pid: number }) => Promise<{
  reachable: boolean;
  snapshot?: Parameters<typeof runnerReady>[0] & { pid: number; observedAt: number; startedAt: number | null };
}>;

// The prior release cannot write the new readiness fields. Its live PID-scoped responder is
// independent of its boot receipt. Both pieces of evidence are mandatory for a legacy migration.
export async function legacyRunnerEvidence(state: string, processes: Pm2Process[], probe?: RunnerProbe) {
  const p = processes.find((p) => p.name === "ravi-channels" && p.status === "online");
  if (!p) return;
  const receipt = readRuntimeBootReceipt(p, state);
  if (recentReady(receipt)) return;
  check(receipt?.bundle && receipt.runnerReady === undefined && p.startedAt, "runner is not ready");
  const startedAt = p.startedAt;
  const sample = await (probe ?? (await import("../channels/health.js")).probeChannelRunnerHealth)({ pid: p.pid });
  const status = sample.reachable && "snapshot" in sample ? sample.snapshot : undefined;
  check(
    status &&
      status.pid === p.pid &&
      status.startedAt &&
      status.startedAt >= startedAt &&
      status.observedAt >= status.startedAt &&
      Math.abs(Date.now() - status.observedAt) < 5000 &&
      runnerReady(status),
    "legacy runner health not proven",
  );
  return { pid: p.pid, startedAt };
}

// A runner that was just started by the return has not subscribed its health subject yet:
// ask again for a bounded time. The evidence itself is unchanged; only the wait is.
export async function settledLegacyRunnerEvidence(
  state: string,
  getProcesses: () => Pm2Process[],
  options: { timeoutMs?: number; wait?: (ms: number) => Promise<void>; now?: () => number; probe?: RunnerProbe } = {},
) {
  const now = options.now ?? Date.now;
  const wait = options.wait ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const deadline = now() + (options.timeoutMs ?? LEGACY_RUNNER_EVIDENCE_TIMEOUT_MS);
  for (;;) {
    try {
      return await legacyRunnerEvidence(state, getProcesses(), options.probe);
    } catch (error) {
      if (now() >= deadline) throw error;
      await wait(2_000);
    }
  }
}

export function planTransition(
  store: ReleaseStore,
  to: string,
  processes: Pm2Process[],
  eligible: readonly string[] = ELIGIBLE_LEGACY_VERSIONS,
) {
  const running = predecessor(store, processes, eligible);
  // The legacy predecessor is recorded before anything stops, so the return can find it.
  if (running.legacy) check(store.rememberLegacy(running.legacy) === running.id, "legacy identity mismatch");
  const candidate = store.local(to);
  selectPin(store.policy, candidate.pin.channel, candidate.version);
  const pair = { from: running.id, to, active: currentId(store.stateDir) };
  const previous = verifyPredecessor(store, pair, running);
  return {
    method: "github" as const,
    distribution: pair,
    packageRoot: previous.cwd,
    previousRelease: previous.version,
    channelsOnline: running.channelsOnline,
    evidence: "receipt" as const,
  };
}

export function rollbackPackage(store: ReleaseStore, pair: Transition, previous: string, target?: string) {
  const active = currentId(store.stateDir);
  check(
    pair &&
      (pair.active === null || pair.active === pair.from) &&
      (active === pair.active || active === pair.to || active === pair.from) &&
      (pair.from !== pair.to || pair.active === null),
    "rollback pointer mismatch",
  );
  store.reauthorize(pair.from);
  const local = store.local(pair.from);
  const tx = recoverable(store.stateDir);
  const version = tx && tx.pair.to === pair.to ? tx.candidate.pin.version : store.historical(pair.to).version;
  check(local.version === previous && (!target || version === target), "rollback version mismatch");
  return local;
}

// No schema or existing state can be adopted by the CLI-only bootstrap.
export function activateFresh(
  store: ReleaseStore,
  id: string,
  processes: () => Pm2Process[],
  healthy: (bundle: string) => boolean,
  expected: string | null = null,
) {
  const empty = () => {
    requireIdle(store.stateDir);
    check(
      !processes().some((p) => p.name === "ravi" || p.name === "ravi-channels"),
      "managed installation requires migration",
    );
    agreedStores(store.stateDir, process.env);
    const databases = runtimeStateDatabasePaths({ ...process.env, RAVI_STATE_DIR: store.stateDir });
    check(
      !databases.some((db) => ["", "-wal", "-journal", "-shm"].some((s) => existsSync(db + s))) &&
        !existsSync(join(store.stateDir, "runtime-processes")),
      "existing state requires verified migration",
    );
  };
  empty();
  if (expected) store.local(expected);
  store.activate(id, expected, (bundle) => {
    const ok = healthy(bundle);
    empty();
    return ok;
  });
}

export const RECOVERY_PROBE = "--ravi-github-recovery-probe-v1";
export const recoveryAnswer = (id: string) => "ravi.recovery.v3/" + id;

type Probe = (
  bin: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeout: number;
    encoding: "utf8";
    maxBuffer: number;
  },
) => { status: number | null; stdout: string | null };

// The target's version probe cannot prove A will be able to recover after B is revoked.
// Require both authenticated bundles to recognize the recovery-only protocol before stopping A.
export function requireRecoveryCapabilities(
  store: ReleaseStore,
  pair: Transition,
  bun: string,
  probe: Probe = spawnSync,
) {
  for (const id of new Set([pair.from, pair.to])) {
    // First hop from a global npm/Bun install (no active pointer): A predates protocol v3 and
    // cannot answer. That hop is recovered by the independent bootstrap (R), never by A; until
    // R implements it, `bootstrap --recover` refuses (fail closed) and the snapshot is retained.
    if (id === pair.from && pair.active === null && id !== pair.to) continue;
    const release = store.local(id);
    store.reauthorize(id, id === pair.to);
    const result = probe(
      bun,
      ["--no-install", "--no-env-file", "--config=/dev/null", release.bundlePath, RECOVERY_PROBE, id],
      {
        cwd: release.cwd,
        env: launchEnv(release, store.stateDir, bun, process.env),
        timeout: 30000,
        encoding: "utf8",
        maxBuffer: 16384,
      },
    );
    check(
      result.status === 0 && result.stdout?.trim() === recoveryAnswer(id),
      (id === pair.from ? "predecessor" : "candidate") + " lacks verified schema 3 recovery support",
    );
  }
}

// Independent bootstrap entry. Do not resolve current, the global PATH wrapper or a revoked B.
export function recoveryInvocation(store: ReleaseStore, bun: string, execute: boolean, probe: Probe = spawnSync) {
  const tx = recoverable(store.stateDir);
  check(tx, "no retained transaction");
  const id = tx.pair.from;
  const release = store.local(id);
  store.reauthorize(id);
  const env = launchEnv(release, store.stateDir, bun, process.env);
  const flags = ["--no-install", "--no-env-file", "--config=/dev/null", release.bundlePath];
  const result = probe(bun, [...flags, RECOVERY_PROBE, id], {
    cwd: release.cwd,
    env,
    timeout: 30000,
    encoding: "utf8",
    maxBuffer: 16384,
  });
  check(result.status === 0 && result.stdout?.trim() === recoveryAnswer(id), "predecessor cannot recover");
  store.reauthorize(id);
  return { cwd: release.cwd, env, args: [...flags, "update", "--rollback", ...(execute ? ["--execute"] : [])] };
}

export const BOOTSTRAP = "--ravi-github-bootstrap-v1";
export function bootstrapArgs(bundle: string, id: string, selector: string, mode: string) {
  check(["--stable", "--next"].includes(selector) && ["fresh", "managed"].includes(mode), "invalid bootstrap mode");
  return ["--no-install", "--no-env-file", "--config=/dev/null", bundle, BOOTSTRAP, id, selector, mode];
}

export function verifiedCli(
  store: ReleaseStore,
  id: string,
  executable: string,
  observation: RuntimeBootObservation | null,
) {
  const target = store.local(id);
  const digest = target.manifest.files.find((f) => f.path === "dist/bundle/index.js")!.sha256;
  check(
    safeRealpathSync(executable) === target.bundlePath &&
      observation?.bundlePath === target.bundlePath &&
      observation.runningVersion === target.version &&
      observation.bundle?.sha256 === digest,
    "CLI boot does not match authorized executable",
  );
  return target;
}

export function launchEnv(
  target: { cwd: string; bundlePath: string },
  state: string,
  bun: string,
  source: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const file = join(state, ".env");
  if (existsSync(file)) {
    check(
      !/^\s*(?:RAVI_(?:BUNDLE|DAEMON_CMD|DAEMON_CWD|PM2_EXECUTABLE|REPO|STATE_DIR)|BUN_OPTIONS)\s*=/m.test(
        readFileSync(file, "utf8"),
      ),
      "state file overrides release routing",
    );
  }
  const env = { ...source };
  for (const key of [
    "RAVI_REPO",
    "RAVI_DAEMON_CMD",
    "RAVI_INTERNAL_UPDATE_RUNTIME_REBIND",
    "BUN_OPTIONS",
    "NODE_OPTIONS",
    "NODE_PATH",
    "BUN_CONFIG_PRELOAD",
  ])
    delete env[key];
  return {
    ...env,
    RAVI_STATE_DIR: resolve(state),
    RAVI_BUNDLE: target.bundlePath,
    RAVI_DAEMON_CWD: target.cwd,
    RAVI_PM2_EXECUTABLE: bun,
    BUN_CONFIG_INSTALL_AUTO: "disable",
  };
}

export function setupDaemonArgs(store: ReleaseStore, executable: string, observation: RuntimeBootObservation | null) {
  const active = store.current();
  check(active, "no active installation for setup");
  const target = verifiedCli(store, active.sha256, executable, observation);
  const args = ["--no-install", "--no-env-file", "--config=/dev/null", target.bundlePath, "daemon", "start"];
  return { target, args, env: launchEnv(target, store.stateDir, process.execPath, process.env) };
}

// A missing PM2 is allowed only for an explicitly CLI-only, pristine account.
// Missing binaries, timeouts or malformed jlist on a managed machine never count as an empty list.
export function installationProcesses(
  store: ReleaseStore,
  cliOnly: boolean,
  hasPm2: boolean,
  strictRead: () => Pm2Process[],
  accountHome: string | null,
  env = process.env,
) {
  if (hasPm2) return strictRead();
  check(
    cliOnly &&
      accountHome &&
      env.HOME === accountHome &&
      !env.PM2_HOME &&
      !env.RAVI_CREDENTIALS_DB_PATH &&
      resolve(store.stateDir) === join(accountHome, ".ravi") &&
      !lstatSync(join(accountHome, ".pm2"), { throwIfNoEntry: false }),
    "PM2 unavailable or state indeterminate",
  );
  for (const name of readdirSync(store.stateDir)) {
    check(name === "distribution" || name === "updates", "nonempty state requires PM2 inspection");
    if (name === "updates") {
      check(
        readdirSync(join(store.stateDir, name)).every((child) => child === "update.lock"),
        "prior update state requires PM2 inspection",
      );
    }
  }
  return [];
}
