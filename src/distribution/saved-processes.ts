import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PM2_RELEASE_LAUNCH, type Pm2Process, pm2NodeArgsDigest, readReleaseLaunch } from "../pm2.js";
import { check } from "./artifact.js";
import { releaseId } from "./releases.js";
import { recoverable } from "./journal.js";

export function checkSavedProcesses(
  state: string,
  live: Pm2Process[],
  bun: string,
  dump = join(process.env.PM2_HOME || join(homedir(), ".pm2"), "dump.pm2"),
  // Return of the first hop to a legacy global install: A registers itself in its own launch
  // shape, from its package root, never from a managed release directory.
  legacyRoot?: string,
) {
  const stat = lstatSync(dump);
  check(
    stat.isFile() && stat.uid === process.getuid?.() && stat.size > 0 && stat.size <= 32 * 1024 ** 2,
    "PM2 dump unavailable",
  );
  const entries: unknown = JSON.parse(readFileSync(dump, "utf8"));
  check(
    Array.isArray(entries) && entries.every((item) => item && typeof item === "object" && !Array.isArray(item)),
    "invalid PM2 dump",
  );
  const managed = entries.filter((item) => item.name === "ravi" || item.name === "ravi-channels");
  const expected = live.filter((p) => p.name === "ravi" || p.name === "ravi-channels");
  check(
    managed.length === expected.length &&
      new Set(expected.map((p) => p.name)).size === expected.length &&
      expected.every((p) => {
        const item = managed.find((entry) => entry.name === p.name);
        if (legacyRoot) return legacySaved(state, legacyRoot, p, item);
        const observed = p[PM2_RELEASE_LAUNCH];
        const saved = readReleaseLaunch(p.name, item);
        return (
          p.status === "online" &&
          observed &&
          saved &&
          observed.name === p.name &&
          observed.state === state &&
          saved.state === state &&
          observed.bun === bun &&
          saved.bun === bun &&
          observed.cwd === p.cwd &&
          saved.cwd === p.cwd &&
          releaseId(state, saved.cwd) &&
          item.pm_exec_path === p.execPath &&
          item.exec_interpreter === p.interpreter &&
          JSON.stringify(item.args) === JSON.stringify(p.args) &&
          // B8: the saved registration of B restarts by itself, like the live one.
          item.autorestart !== false
        );
      }),
    "PM2 did not persist the selected runtime",
  );
  // B8: the local broker is part of what a host restart must bring back, for A and for B alike:
  // saved with the same program, arguments and interpreter as the live one, and restartable.
  const broker = live.find((p) => p.name === "ravi-nats" && p.status === "online");
  if (broker) {
    const saved = entries.filter((entry) => entry.name === "ravi-nats");
    check(
      saved.length === 1 &&
        saved[0].pm_exec_path === broker.execPath &&
        JSON.stringify(saved[0].args ?? []) === JSON.stringify(broker.args ?? []) &&
        (saved[0].exec_interpreter ?? null) === (broker.interpreter ?? null) &&
        saved[0].autorestart !== false,
      "PM2 did not persist the broker",
    );
  }
}

// A legacy entry is accepted only as A's own registration: online, rooted at the recorded
// package, the bundle of that package as what runs, and the saved entry equal to the live one.
function legacySaved(state: string, root: string, p: Pm2Process, item: Record<string, unknown> | undefined) {
  if (!item) return false;
  const bundle = join(root, "dist/bundle/index.js");
  const runs = p.name === "ravi" ? p.execPath === bundle : p.args?.[0] === bundle;
  return (
    p.status === "online" &&
    runs &&
    p.cwd === root &&
    item.pm_cwd === root &&
    item.RAVI_STATE_DIR === state &&
    item.pm_exec_path === p.execPath &&
    item.exec_interpreter === p.interpreter &&
    JSON.stringify(item.args) === JSON.stringify(p.args) &&
    // B8: the saved launch command (the shell PM2 runs) and the restart setting are the live ones.
    pm2NodeArgsDigest(item.node_args) === (p.nodeArgsDigest ?? pm2NodeArgsDigest(undefined)) &&
    item.autorestart !== false &&
    (p.autorestart === undefined || p.autorestart === true)
  );
}

/**
 * B8: a save is checked against the roles recorded when the hop began (not only against PM2's live list,
 * which may have lost the same process the dump lost): a local broker must be running AND saved, and when
 * Ravi is expected in this phase, the daemon and (if it existed) the channel runner must be saved too.
 */
export function checkSavedTopology(
  state: string,
  live: Pm2Process[],
  ravi: boolean,
  dump = join(process.env.PM2_HOME || join(homedir(), ".pm2"), "dump.pm2"),
) {
  const topology = recoverable(state)?.topology;
  if (!topology) return;
  const entries: unknown = JSON.parse(readFileSync(dump, "utf8"));
  check(Array.isArray(entries), "invalid PM2 dump");
  const saved = (name: string) =>
    (entries as Array<Record<string, unknown>>).some(
      (entry) => entry && entry.name === name && entry.autorestart !== false,
    );
  if (topology.broker === "local") {
    check(
      live.some((p) => p.name === "ravi-nats" && p.status === "online"),
      "the local broker is not running",
    );
    check(saved("ravi-nats"), "PM2 did not persist the broker");
  }
  if (ravi) {
    check(saved("ravi"), "PM2 did not persist the daemon");
    if (topology.runner) check(saved("ravi-channels"), "PM2 did not persist the channel runner");
  }
}
