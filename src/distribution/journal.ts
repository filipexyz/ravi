import { agreedStores } from "./stores.js";
import { managedRuntimeBundlePath } from "../managed-runtime.js";
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Pm2Process } from "../pm2.js";
import type { RuntimeBootObservation } from "../runtime-process-identity.js";
import type { ManagedRuntimeProcessSnapshot } from "../managed-runtime.js";
import { SNAPSHOT_ID_PATTERN, type UpdateSnapshotManifest } from "../update-snapshot.js";
import { check, digest, type Pin } from "./artifact.js";
import { currentId, distributionRoot, flush, releaseId, ReleaseStore, type Transition } from "./releases.js";

const phases = ["stopping", "switching", "saved", "promoting", "rollback", "restored"] as const;
export type Phase = (typeof phases)[number];
export type Pending = {
  schema: 1;
  nonce: string;
  pair: Transition;
  candidate: { pin: Pin; bundleHash: string };
  phase: Phase;
  previous: ManagedRuntimeProcessSnapshot[];
  storeHash: string;
  globalBundle: string | null;
  removing: Removal[];
  snapshot: { id: string; digest: string } | null;
  /**
   * How the return treats the state (B1): "none" when the stores were byte-identical to the snapshot
   * (no copy, no restore journal, the snapshot stays the binding), "copy" once a restore starts.
   * Absent before a return decides. A "copy" never goes back to "none".
   */
  restore?: "none" | "copy";
  /** Set once, before the return to a legacy A starts it (B3): a resumed return never removes or restores again. */
  aStart?: true;
  /** B8: A is up but PM2 could not save a list that brings it back; the next recovery saves it again. */
  repair?: "pm2-save";
  /**
   * V4: the first hop from a recorded legacy install, decided ONCE at `begin` and read from here
   * afterwards, so a legacy record that becomes unreadable mid-hop cannot turn the first hop's rules off.
   */
  legacy?: true;
  /**
   * B5: B is active (promoting) but the user's `ravi` could not be moved to it. The hop is NOT
   * committed; R's recovery finishes the move (or accepts a link the operator changed) and closes it.
   */
  pathPending?: true;
  /**
   * B8: the roles that were online when the hop began, so every save is checked against them (an omission
   * from both PM2's live list and its dump is still caught): the channel runner, and a broker run by this
   * user's PM2 (`local`) or elsewhere (`external`).
   */
  topology?: { runner: boolean; broker: "local" | "external" };
};

const location = (state: string) => join(distributionRoot(state), "pending.json");
export const snapshotDigest = (manifest: UpdateSnapshotManifest) => digest(Buffer.from(JSON.stringify(manifest)));

const committed = (state: string) => join(distributionRoot(state), "committed.json");
export function pending(state: string): Pending | null {
  return readRecord(location(state));
}

export function recoverable(state: string) {
  const active = pending(state);
  if (active) return active;
  const last = readRecord(committed(state));
  if (!last) return null;
  check(last.phase === "promoting" && last.snapshot && last.pair.to === currentId(state), "stale recovery receipt");
  return last;
}

function readRecord(file: string): Pending | null {
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return null;
  check(
    info.isFile() && info.uid === process.getuid?.() && !(info.mode & 0o077) && info.nlink === 1 && info.size < 16384,
    "unsafe transaction journal",
  );
  const record: Pending = JSON.parse(readFileSync(file, "utf8"));
  const { pair, previous, snapshot, phase } = record;
  check(
    record.candidate?.pin?.sha256 === pair.to &&
      /^[a-f0-9]{64}$/.test(record.candidate.bundleHash) &&
      record.schema === 1 &&
      typeof record.nonce === "string" &&
      phases.includes(phase) &&
      [pair.from, pair.to].every((id) => typeof id === "string" && /^[a-f0-9]{64}$/.test(id)) &&
      (pair.active === null || pair.active === pair.from) &&
      /^[a-f0-9]{64}$/.test(record.storeHash) &&
      (record.globalBundle === null ||
        (pair.active === null &&
          typeof record.globalBundle === "string" &&
          record.globalBundle.endsWith("/node_modules/ravi.bot/dist/bundle/index.js"))) &&
      (record.restore === undefined || record.restore === "none" || record.restore === "copy") &&
      (record.aStart === undefined || (record.aStart === true && phase === "restored")) &&
      (record.repair === undefined || record.repair === "pm2-save") &&
      (record.legacy === undefined || (record.legacy === true && pair.active === null)) &&
      (record.topology === undefined ||
        (typeof record.topology.runner === "boolean" && ["local", "external"].includes(record.topology.broker))) &&
      (record.pathPending === undefined ||
        (record.pathPending === true && phase === "promoting" && record.legacy === true)) &&
      Array.isArray(record.removing) &&
      record.removing.every(validRemoval) &&
      Array.isArray(previous) &&
      previous.length >= 1 &&
      previous.length <= 2 &&
      previous.filter((p) => p.name === "ravi" && p.status === "online" && p.pid > 0).length === 1 &&
      previous.every((p) => ["ravi", "ravi-channels"].includes(p.name) && Number.isSafeInteger(p.pid)) &&
      (snapshot
        ? SNAPSHOT_ID_PATTERN.test(snapshot.id) && /^[a-f0-9]{64}$/.test(snapshot.digest)
        : ["stopping", "rollback", "restored"].includes(phase)),
    "invalid transaction journal",
  );
  return record;
}

type Denial = {
  name: string;
  pid: number;
  pmId: number;
  startedAt: number;
  createdAt: number | null;
  bundle: string;
  hash: string;
  nonce: string;
};

// A refusal is evidence for removing just that registration. It never proves readiness or grants execution.
function deniedFile(state: string, name: string) {
  check(name === "ravi" || name === "ravi-channels", "unexpected refusal name");
  return join(distributionRoot(state), "denied-" + name + ".json");
}

export function recordDenial(state: string, registration: Pm2Process, pid: number, boot: RuntimeBootObservation) {
  const tx = recoverable(state);
  check(
    tx &&
      registration.pid === pid &&
      pid > 0 &&
      registration.startedAt &&
      registration.startedAt <= boot.capturedAt &&
      boot.bundle,
    "unbound refusal",
  );
  const record: Denial = {
    name: registration.name,
    pid,
    pmId: registration.pm_id,
    startedAt: registration.startedAt,
    createdAt: registration.createdAt ?? null,
    bundle: boot.bundlePath,
    hash: boot.bundle.sha256,
    nonce: tx.nonce,
  };
  const path = deniedFile(state, registration.name);
  const tmp = path + "." + randomUUID();
  writeFileSync(tmp, JSON.stringify(record), { mode: 0o600, flag: "wx" });
  flush(tmp);
  renameSync(tmp, path);
  flush(distributionRoot(state));
}

export function blockedCandidate(state: string, tx: Pending, p: Pm2Process, bundle: string, hash: string) {
  const path = deniedFile(state, p.name);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return false;
  check(
    info.isFile() && info.uid === process.getuid?.() && !(info.mode & 0o077) && info.nlink === 1 && info.size < 4096,
    "unsafe admission evidence",
  );
  const record: Denial = JSON.parse(readFileSync(path, "utf8"));
  const samePid = p.pid > 0 && record.pid === p.pid;
  return (
    record.nonce === tx.nonce &&
    record.pmId === p.pm_id &&
    record.name === p.name &&
    record.startedAt === p.startedAt &&
    record.createdAt === (p.createdAt ?? null) &&
    record.bundle === bundle &&
    record.hash === hash &&
    p.cwd === dirname(dirname(dirname(bundle))) &&
    (samePid || (p.pid === 0 && ["stopped", "errored"].includes(p.status)))
  );
}

// Check the loaded module, independent of PM2's argv[1] and environment bundle overrides.
// During the rollback barrier neither version may open a store.
export function guardedEntry(
  state: string,
  boot: RuntimeBootObservation,
  pid: number,
  registration: () => Pm2Process | undefined | null,
  store?: ReleaseStore,
) {
  try {
    admitRelease(state, boot.bundlePath, store);
  } catch (denied) {
    try {
      const entry = registration();
      if (entry) recordDenial(state, entry, pid, boot);
    } catch {
      // no-cause: The refusal remains effective. Without evidence recovery cannot delete an unknown registration.
    }
    throw denied;
  }
}

export function admitRelease(state: string, bundle: string, store?: ReleaseStore) {
  const tx = pending(state);
  const active = currentId(state);
  const id = releaseId(state, dirname(dirname(dirname(bundle))));
  if (!tx && !active && !id) return;
  const allowed = !tx
    ? active
    : tx.phase === "restored"
      ? tx.pair.from
      : ["switching", "saved", "promoting"].includes(tx.phase)
        ? tx.pair.to
        : null;
  check(id && id === allowed, "release blocked by state transaction");
  agreedStores(state, process.env, tx?.storeHash);
  const releases = store ?? new ReleaseStore(state);
  releases.reauthorize(id);
  check(releases.local(id).bundlePath === bundle, "unverified runtime entry");
}

const restoredFile = (state: string) => join(distributionRoot(state), "restored.json");

export function migratedPredecessor(state: string, id: string | null) {
  if (!id) return false;
  const prior = readRecord(restoredFile(state));
  return prior?.phase === "restored" && prior.pair.active === null && prior.pair.from === id;
}

export function requireIdle(state: string) {
  check(!pending(state), "interrupted update: preview recovery with the verified candidate and update --rollback");
}

// All writes require the host's existing update.lock. No mutation of PM2 precedes begin().
function persist(state: string, record: Pending) {
  const tmp = location(state) + "." + randomUUID();
  check(Buffer.byteLength(JSON.stringify(record)) < 16384, "transaction exceeds journal limit");
  writeFileSync(tmp, JSON.stringify(record), { flag: "wx", mode: 0o600 });
  flush(tmp);
  renameSync(tmp, location(state));
  flush(distributionRoot(state));
  return record;
}

export function begin(
  state: string,
  pair: Transition,
  previous: ManagedRuntimeProcessSnapshot[],
  live: Pm2Process[],
  rollback?: UpdateSnapshotManifest,
  legacy = false,
): Pending {
  requireIdle(state);
  check(currentId(state) === (rollback ? pair.to : pair.active), "unexpected pointer at transaction start");
  const prior = rollback ? recoverable(state) : null;
  if (prior)
    check(
      prior.pair.to === pair.to &&
        prior.pair.from === pair.from &&
        prior.snapshot?.digest === snapshotDigest(rollback!),
      "rollback differs from receipt",
    );
  const candidate =
    prior?.candidate ??
    (() => {
      const { pin, manifest } = ReleaseStore.historical(state, pair.to);
      return { pin, bundleHash: manifest.files.find((f) => f.path === "dist/bundle/index.js")!.sha256 };
    })();
  return persist(state, {
    schema: 1,
    nonce: prior?.nonce ?? randomUUID(),
    pair,
    candidate,
    previous,
    storeHash: agreedStores(state, process.env, prior?.storeHash, rollback?.stores),
    globalBundle:
      prior?.globalBundle ??
      (!rollback && pair.active === null ? managedRuntimeBundlePath(live.find((p) => p.name === "ravi")) : null),
    phase: rollback ? "rollback" : "stopping",
    removing: removalEvidence(live),
    snapshot: rollback ? { id: rollback.id, digest: snapshotDigest(rollback) } : null,
    ...((legacy || prior?.legacy) && pair.active === null ? { legacy: true as const } : {}),
    topology: prior?.topology ?? {
      runner: live.some((p) => p.name === "ravi-channels" && p.status === "online"),
      broker: live.some((p) => p.name === "ravi-nats" && p.status === "online") ? "local" : "external",
    },
  });
}

/** V4: whether the journal of this pair recorded a legacy first hop at its start. */
export function journalLegacyHop(state: string, pair: Transition | undefined | null): boolean | null {
  const tx = recoverable(state);
  if (!tx || !pair || JSON.stringify(tx.pair) !== JSON.stringify(pair)) return null;
  return tx.legacy === true;
}

type Removal = { name: string; pmId: number; pid: number; startedAt: number; createdAt: number | null; bundle: string };

function validRemoval(r: Removal) {
  return (
    ["ravi", "ravi-channels"].includes(r.name) &&
    Number.isSafeInteger(r.pid) &&
    r.pid > 0 &&
    Number.isSafeInteger(r.pmId) &&
    r.pmId >= 0 &&
    Number.isSafeInteger(r.startedAt) &&
    r.startedAt > 0 &&
    (r.createdAt === null || Number.isSafeInteger(r.createdAt)) &&
    typeof r.bundle === "string" &&
    r.bundle.startsWith("/")
  );
}

export function removalEvidence(live: Pm2Process[], prior: Removal[] = []) {
  const evidence = new Map(prior.map((p) => [p.pid, p]));
  for (const p of live) {
    if (!["ravi", "ravi-channels"].includes(p.name) || p.pid === 0) continue;
    const item = {
      name: p.name,
      pmId: p.pm_id,
      pid: p.pid,
      startedAt: p.startedAt ?? 0,
      createdAt: p.createdAt ?? null,
      bundle: managedRuntimeBundlePath(p) ?? "",
    };
    check(validRemoval(item), "missing process start evidence");
    const seen = evidence.get(p.pid);
    check(!seen || JSON.stringify(item) === JSON.stringify(seen), "PID reused during removal");
    evidence.set(p.pid, item);
  }
  return [...evidence.values()];
}

export function advance(
  state: string,
  phase: Phase,
  snapshot?: UpdateSnapshotManifest,
  removing?: Pm2Process[],
  restore?: "none" | "copy",
) {
  const tx = pending(state);
  check(tx, "missing transaction");
  check(!(tx.restore === "copy" && restore === "none"), "a started restore cannot be skipped");
  if (restore) check(phase === "rollback" || phase === "restored", "restore mode outside a return");
  const allowed: Record<Phase, Phase[]> = {
    stopping: ["switching", "rollback"],
    switching: ["saved", "rollback"],
    saved: ["promoting", "rollback"],
    promoting: ["rollback"],
    rollback: ["rollback", "restored"],
    restored: ["restored"],
  };
  check(allowed[tx.phase].includes(phase), "invalid transaction phase");
  if (snapshot) {
    check(
      snapshot.distribution?.from === tx.pair.from &&
        snapshot.distribution.to === tx.pair.to &&
        snapshot.distribution.active === tx.pair.active,
      "snapshot transaction mismatch",
    );
    const hash = snapshotDigest(snapshot);
    check(!tx.snapshot || tx.snapshot.digest === hash, "changed transaction snapshot");
    tx.snapshot = { id: snapshot.id, digest: hash };
  }
  check(phase !== "switching" || tx.snapshot, "missing transaction snapshot");
  // Publish the barrier and the complete set of PIDs to await in one durable rename.
  if (phase === "rollback") check(removing, "rollback requires process evidence");
  const pids = removing
    ? removalEvidence(removing, tx.removing)
    : phase === "switching" || phase === "restored"
      ? []
      : tx.removing;
  // B22: the PATH-move mark belongs to `promoting` only; leaving that phase drops it (a record with the mark
  // in any other phase is refused when read).
  const { pathPending: _pathPending, ...rest } = tx;
  return persist(state, {
    ...(phase === "promoting" ? tx : rest),
    phase,
    removing: pids,
    ...(restore ? { restore } : {}),
  });
}

export function markPathPending(state: string) {
  const tx = pending(state);
  check(tx && tx.phase === "promoting" && tx.legacy === true, "a PATH move is pending only on a promoting first hop");
  if (!tx.pathPending) persist(state, { ...tx, pathPending: true });
}

export function markRepairPending(state: string) {
  const tx = pending(state);
  if (tx && tx.repair !== "pm2-save") persist(state, { ...tx, repair: "pm2-save" });
}

export function markReturnStarted(state: string) {
  const tx = pending(state);
  check(tx && tx.phase === "restored", "the return starts A only once the state is restored");
  if (!tx.aStart) persist(state, { ...tx, aStart: true });
}

// `legacyReturn`: the caller proved the predecessor is a recorded legacy global install. Its
// return leaves no managed pointer at all (A is not a release), so the expected pointer is null.
export function finish(
  state: string,
  expected: string | null,
  live?: ManagedRuntimeProcessSnapshot[],
  legacyReturn = false,
) {
  const tx = pending(state);
  check(
    tx &&
      currentId(state) === expected &&
      // N24: a legacy return is decided FIRST: it closes only from its proven end (restored, A started), never from
      // `stopping` or `promoting` (which would write a success record for a return that did not happen).
      (legacyReturn
        ? tx.phase === "restored" && tx.aStart === true && expected === null && tx.pair.active === null
        : tx.phase === "promoting"
          ? expected === tx.pair.to
          : tx.phase === "stopping"
            ? expected === tx.pair.active
            : expected === tx.pair.from),
    "unconfirmed transaction",
  );
  if (tx.phase === "promoting") {
    const online = tx.previous.filter((p) => p.status === "online");
    check(
      live &&
        live.length === online.length &&
        online.every((p) =>
          live.some((q) => p.name === q.name && q.status === "online" && Number.isSafeInteger(q.pid) && q.pid > 0),
        ),
      "cannot commit incomplete live receipt",
    );
    // B22: the receipt is a confirmed B, never one that still needs its PATH repaired: the mark is consumed in the
    // same persistence that turns the transaction into the receipt.
    const { pathPending: _pathPending, ...rest } = tx;
    persist(state, { ...rest, previous: live, removing: [] });
    // Retain the exact snapshot binding for an explicit rollback, even after B is revoked.
    renameSync(location(state), committed(state));
  } else {
    // A failed B -> C must not consume the preceding A -> B rollback receipt.
    if (tx.phase === "restored" && readRecord(committed(state))?.nonce === tx.nonce) unlinkSync(committed(state));
    // A restored receipt marks a staged predecessor as migrated; a legacy install is never one.
    if (tx.phase === "restored" && tx.pair.active === null && !legacyReturn)
      renameSync(location(state), restoredFile(state));
    else {
      // N14: a verifiable outcome, so a repeated recovery confirms instead of failing.
      if (legacyReturn) {
        const done = join(distributionRoot(state), "legacy-returned.json");
        writeFileSync(done + ".tmp", JSON.stringify({ nonce: tx.nonce, pair: tx.pair, at: new Date().toISOString() }), {
          mode: 0o600,
        });
        flush(done + ".tmp");
        renameSync(done + ".tmp", done);
      }
      unlinkSync(location(state));
    }
  }
  flush(distributionRoot(state));
}

/**
 * N15: an approval to discard B's writes names the transaction it was shown for. The token changes
 * with every transaction, so a command copied from an earlier preview never approves another one.
 */
export function approvalToken(tx: Pick<Pending, "nonce">): string {
  // N24: the WHOLE identifier (a UUID's 32 hex digits): two transactions never share an approval.
  return tx.nonce.replace(/[^a-f0-9]/gi, "").toLowerCase();
}

export function approvalMatches(tx: Pick<Pending, "nonce">, arg: string | undefined): boolean {
  return arg === `--accept-discard=${approvalToken(tx)}`;
}

/** The last completed return to a legacy A (N14), or null. */
export function legacyReturned(state: string): { nonce: string; pair: Transition; at: string } | null {
  const path = join(distributionRoot(state), "legacy-returned.json");
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return null;
  // N12: the same file checks as every other distribution record.
  check(
    info.isFile() && info.uid === process.getuid?.() && !(info.mode & 0o077) && info.nlink === 1 && info.size <= 4096,
    "unsafe legacy return record",
  );
  return JSON.parse(readFileSync(path, "utf8"));
}
