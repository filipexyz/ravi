#!/usr/bin/env node
// Is the Ravi daemon that PM2 runs right now ready, and is it the expected release? Used by e2e/daemon.sh:
//
//   node deploy/standalone/e2e/daemon-state.mjs <pm2 jlist file> <`ravi daemon status --json` file> <Ravi state dir> <version>
//
// Prints one JSON line. Exit 0: ready, with the pids of nats and ravi. Exit 1: not ready (yet), with the reason. Exit 2: an
// input could not be read or parsed at all.
//
// "Ready" is proven for the current process, not by a log line: the daemon writes
// <state dir>/runtime-processes/schema-owner-<pid>.json with phase "ready" right before it logs "Daemon ready"
// (src/db/daemon-schema-owner.ts). The receipt counts only if it names the pid PM2 runs now and was written after PM2 started
// that pid, so a receipt or a log line left by an earlier process of the same name does not count.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

/**
 * The process list of `pm2 jlist`, which may print warnings and `[PM2]` diagnostics (with terminal colors) before the JSON.
 * Throws when there is no list; truncated JSON or trailing garbage also throws. Same rule as src/pm2-output.ts.
 */
export function parseJlist(text) {
  const output = stripVTControlCharacters(text);
  const start = output.search(/^[ \t]*(?!\[PM2\])[[{]/m);
  if (start < 0) throw new Error("pm2 jlist printed no JSON list");
  const list = JSON.parse(output.slice(start));
  if (!Array.isArray(list) || list.some((p) => !p || typeof p !== "object" || Array.isArray(p)))
    throw new Error("pm2 jlist did not print a list of processes");
  return list;
}

/** The object of `ravi daemon status --json`. Throws when there is none. */
export function parseStatus(text) {
  const start = text.indexOf("{");
  if (start < 0) throw new Error("ravi daemon status printed no JSON object");
  const status = JSON.parse(text.slice(start));
  if (status === null || typeof status !== "object" || Array.isArray(status)) throw new Error("ravi daemon status is not an object");
  return status;
}

const positiveInt = (value) => Number.isInteger(value) && value > 0;

function one(list, name) {
  const found = list.filter((p) => p && p.name === name);
  if (found.length !== 1) return { reason: `PM2 holds ${found.length} processes named ${name}` };
  const p = found[0];
  const status = p.pm2_env?.status;
  if (status !== "online") return { reason: `${name} is ${status ?? "without a status"} in PM2` };
  if (!positiveInt(p.pid)) return { reason: `PM2 gives no pid for ${name}` };
  const startedAt = p.pm2_env?.pm_uptime;
  if (!Number.isFinite(startedAt) || startedAt <= 0) return { reason: `PM2 gives no start time for ${name}` };
  return { pid: p.pid, startedAt };
}

/**
 * The verdict for one observation. `receiptOf(pid)` returns the parsed receipt of that pid, or null when there is none or
 * it cannot be read.
 */
export function judge({ jlist, status, receiptOf, version }) {
  const nats = one(jlist, "nats");
  if (nats.reason) return { ready: false, reason: nats.reason };
  const ravi = one(jlist, "ravi");
  if (ravi.reason) return { ready: false, reason: ravi.reason };

  const d = status.ravi;
  if (!d || typeof d !== "object") return { ready: false, reason: "ravi daemon status has no ravi entry" };
  if (d.pid !== ravi.pid) return { ready: false, reason: `ravi daemon status names pid ${d.pid}, PM2 runs ${ravi.pid}` };
  if (d.runningVersion !== version) return { ready: false, reason: `the daemon runs ${d.runningVersion ?? "an unknown version"}, expected ${version}` };
  if (d.identityVerified !== true) return { ready: false, reason: `the daemon's identity is not verified (identityVerified ${d.identityVerified})` };
  if (d.matchesCli !== true) return { ready: false, reason: `the daemon does not match the CLI (matchesCli ${d.matchesCli})` };
  if (d.stale !== false) return { ready: false, reason: `the daemon is not current (stale ${d.stale})` };

  const receipt = receiptOf(ravi.pid);
  if (!receipt || typeof receipt !== "object") return { ready: false, reason: `no readiness receipt for pid ${ravi.pid}` };
  if (receipt.protocol !== 1 || receipt.pid !== ravi.pid) return { ready: false, reason: `the readiness receipt is not the one of pid ${ravi.pid}` };
  if (receipt.phase !== "ready") return { ready: false, reason: `pid ${ravi.pid} is in phase ${receipt.phase}, not ready` };
  if (!Number.isFinite(receipt.observedAt) || receipt.observedAt < ravi.startedAt)
    return { ready: false, reason: `the readiness receipt of pid ${ravi.pid} is older than the process` };

  return { ready: true, nats: nats.pid, ravi: ravi.pid, raviStartedAt: ravi.startedAt };
}

export function receiptReader(stateDir) {
  return (pid) => {
    try {
      return JSON.parse(readFileSync(join(stateDir, "runtime-processes", `schema-owner-${pid}.json`), "utf8"));
    } catch {
      return null;
    }
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [jlistFile, statusFile, stateDir, version] = process.argv.slice(2);
  if (!jlistFile || !statusFile || !stateDir || !version) {
    console.error("usage: daemon-state.mjs <pm2 jlist file> <daemon status file> <state dir> <version>");
    process.exit(2);
  }
  let jlist;
  let status;
  try {
    jlist = parseJlist(readFileSync(jlistFile, "utf8"));
    status = parseStatus(readFileSync(statusFile, "utf8"));
  } catch (error) {
    console.log(JSON.stringify({ ready: false, reason: `unreadable input: ${error.message}` }));
    process.exit(2);
  }
  const verdict = judge({ jlist, status, receiptOf: receiptReader(stateDir), version });
  console.log(JSON.stringify(verdict));
  process.exit(verdict.ready ? 0 : 1);
}
