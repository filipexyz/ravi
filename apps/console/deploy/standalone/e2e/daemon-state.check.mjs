// node --test deploy/standalone/e2e/daemon-state.check.mjs
//
// The readiness verdict of e2e/daemon-state.mjs, and the wait of e2e/daemon.sh --wait against stand-in `pm2` and `ravi`
// commands: a process PM2 just started is not ready until it wrote its own receipt, whatever an earlier process left.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { judge, parseJlist, parseStatus } from "./daemon-state.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const VERSION = "3.261222.4";
const START = 1_800_000_000_000;

const jlist = (overrides = {}) => [
  { name: "nats", pid: 101, pm2_env: { status: "online", pm_uptime: START } },
  { name: "ravi", pid: 202, pm2_env: { status: "online", pm_uptime: START }, ...overrides.ravi },
];
const status = (ravi = {}) => ({
  ravi: { pid: 202, runningVersion: VERSION, identityVerified: true, matchesCli: true, stale: false, ...ravi },
});
const receipt = (fields = {}) => ({ protocol: 1, pid: 202, phase: "ready", observedAt: START + 5_000, ...fields });
const verdict = (args = {}) =>
  judge({
    jlist: args.jlist ?? jlist(),
    status: args.status ?? status(),
    receiptOf: (pid) => (args.receipts ?? { 202: receipt() })[pid] ?? null,
    version: args.version ?? VERSION,
  });

test("the current process with its own ready receipt is ready", () => {
  assert.deepEqual(verdict(), { ready: true, nats: 101, ravi: 202, raviStartedAt: START });
});

test("a receipt written before PM2 started the current pid does not count", () => {
  const v = verdict({ receipts: { 202: receipt({ observedAt: START - 1 }) } });
  assert.equal(v.ready, false);
  assert.match(v.reason, /older than the process/);
});

test("only an earlier process's receipt, under its own pid, does not count", () => {
  const v = verdict({ receipts: { 150: receipt({ pid: 150 }) } });
  assert.equal(v.ready, false);
  assert.match(v.reason, /no readiness receipt for pid 202/);
});

for (const [name, fields, pattern] of [
  ["a receipt still in phase owned", { phase: "owned" }, /phase owned/],
  ["a receipt naming another pid", { pid: 150 }, /not the one of pid 202/],
  ["a receipt of another protocol", { protocol: 2 }, /not the one of pid 202/],
  ["a receipt without a time", { observedAt: undefined }, /older than the process/],
]) {
  test(`${name} is not ready`, () => {
    const v = verdict({ receipts: { 202: receipt(fields) } });
    assert.equal(v.ready, false);
    assert.match(v.reason, pattern);
  });
}

for (const [name, fields, pattern] of [
  ["a version that only contains the expected one", { runningVersion: `${VERSION}0` }, /expected 3\.261222\.4/],
  ["an unknown running version", { runningVersion: null }, /unknown version/],
  ["an unverified identity", { identityVerified: false }, /identityVerified false/],
  ["a missing identity", { identityVerified: undefined }, /identityVerified undefined/],
  ["a daemon that does not match the CLI", { matchesCli: false }, /matchesCli false/],
  ["an unknown match with the CLI", { matchesCli: null }, /matchesCli null/],
  ["a stale daemon", { stale: true }, /stale true/],
  ["a missing stale flag", { stale: undefined }, /stale undefined/],
  ["a status naming another pid", { pid: 999 }, /names pid 999, PM2 runs 202/],
]) {
  test(`${name} is not ready`, () => {
    const v = verdict({ status: status(fields) });
    assert.equal(v.ready, false);
    assert.match(v.reason, pattern);
  });
}

test("a status without a ravi entry is not ready", () => {
  assert.equal(verdict({ status: {} }).ready, false);
});

test("PM2 must hold exactly one online nats and one online ravi with a pid and a start time", () => {
  assert.match(verdict({ jlist: jlist().filter((p) => p.name !== "nats") }).reason, /0 processes named nats/);
  assert.match(verdict({ jlist: [...jlist(), jlist()[1]] }).reason, /2 processes named ravi/);
  assert.match(verdict({ jlist: jlist({ ravi: { pm2_env: { status: "launching", pm_uptime: START } } }) }).reason, /ravi is launching/);
  assert.match(verdict({ jlist: jlist({ ravi: { pid: 0 } }) }).reason, /no pid for ravi/);
  assert.match(verdict({ jlist: jlist({ ravi: { pm2_env: { status: "online" } } }) }).reason, /no start time for ravi/);
});

test("unreadable pm2 or status output is an error, not an empty list", () => {
  assert.throws(() => parseJlist("PM2 daemon not running"));
  assert.throws(() => parseJlist("[not json"));
  assert.throws(() => parseStatus(""));
  assert.throws(() => parseStatus("[]"));
  assert.deepEqual(parseJlist("banner\n[]"), []);
  assert.throws(() => parseJlist("[]trailing"));
  assert.throws(() => parseJlist("[{"));
});

test("PM2 warnings in color and [PM2] lines before the list are skipped", () => {
  const list = jlist();
  const noisy = `\x1b[31m>>>> In-memory PM2 is out-of-date\x1b[39m\n[PM2] Spawning PM2 daemon\n[PM2] PM2 Successfully daemonized\n${JSON.stringify(list)}`;
  assert.deepEqual(parseJlist(noisy), list);
});

// e2e/daemon.sh --wait with stand-in commands: the real wait loop, a fresh PM2 process, and the receipts on disk.
function waitWith(receipts) {
  const root = mkdtempSync(join(tmpdir(), "daemon-state-"));
  try {
    const bin = join(root, "bin");
    const state = join(root, "state");
    mkdirSync(bin);
    mkdirSync(join(state, "runtime-processes"), { recursive: true });
    writeFileSync(join(root, "jlist.json"), JSON.stringify(jlist()));
    writeFileSync(join(root, "status.json"), JSON.stringify(status()));
    for (const [pid, body] of Object.entries(receipts)) {
      writeFileSync(join(state, "runtime-processes", `schema-owner-${pid}.json`), JSON.stringify(body));
    }
    writeFileSync(join(bin, "pm2"), `#!/bin/sh\n[ "$1" = jlist ] && exec cat "${join(root, "jlist.json")}"\nexit 1\n`);
    writeFileSync(join(bin, "ravi"), `#!/bin/sh\n[ "$1 $2" = "daemon status" ] && exec cat "${join(root, "status.json")}"\nexit 1\n`);
    chmodSync(join(bin, "pm2"), 0o755);
    chmodSync(join(bin, "ravi"), 0o755);
    return spawnSync("bash", [join(here, "daemon.sh"), "--wait", VERSION], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: root,
        RAVI_STATE_DIR: state,
        DAEMON_WAIT_TRIES: "3",
        DAEMON_WAIT_INTERVAL: "0",
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("daemon.sh --wait: a new online process without a new ready receipt runs out the wait and fails", () => {
  const oldIncarnation = waitWith({ 150: receipt({ pid: 150, observedAt: START - 60_000 }) });
  assert.equal(oldIncarnation.status, 1, oldIncarnation.stderr);
  assert.match(oldIncarnation.stderr, /no readiness receipt for pid 202/);

  const staleReceipt = waitWith({ 202: receipt({ observedAt: START - 1 }) });
  assert.equal(staleReceipt.status, 1, staleReceipt.stderr);
  assert.match(staleReceipt.stderr, /older than the process/);
});

test("daemon.sh --wait: the process's own ready receipt ends the wait", () => {
  const ready = waitWith({ 202: receipt() });
  assert.equal(ready.status, 0, ready.stderr);
  assert.match(ready.stdout, /"ready":true/);
});
