import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_INSTALLATION_NATS_URL, NATS_REFUSAL, recoveryBroker, recoveryNatsUrl } from "./bootstrap-env.js";
import { ANCHOR_RECOVERY_WARNING, anchorNotice } from "../src/distribution/anchor-notice.js";
import { resolveAccountHome } from "../src/utils/account-home.js";
import { hostPlatform, trustFileNames } from "../src/distribution/artifact.js";

// The account lookup by UID (read-only) that finds the trust anchor; R never redirects it by HOME (B2).
const ACCOUNT_LOOKUP = (attempt: string) =>
  ["/usr/bin/getent", "/usr/bin/dscacheutil"].some(
    (command) => attempt === `spawn ${command}` || attempt.startsWith(`spawn {"cmd":["${command}",`),
  );
// What R must print first on this host: read-only, the same function R uses, on the same account file.
const hostAnchor = () => anchorNotice(resolveAccountHome());

// N1 (30/12): the first hop compares HOME with the account's home from the password database, so a fixture HOME is
// refused before the branches under test. This TEST-ONLY preload answers the account lookup (/usr/bin/getent passwd
// <uid>) with the fixture's home, and the fixture holds a valid anchor there: R then reaches the eligibility's later
// branches on any Linux x64 host, with or without an operator anchor. Nothing in production reads this.
const ACCOUNT_PRELOAD = `
import cp from "node:child_process";
const real = cp.spawnSync;
cp.spawnSync = function (command, args, ...rest) {
  if (command === "/usr/bin/getent" && Array.isArray(args) && args[0] === "passwd" && args[1] === String(process.getuid()))
    return { status: 0, stdout: "t:x:" + process.getuid() + ":" + process.getgid() + "::" + process.env.FAKE_ACCOUNT_HOME + ":/bin/sh\\n", stderr: "", output: [], pid: 0, signal: null };
  return real.call(this, command, args, ...rest);
};
`;
const linuxX64 = process.platform === "linux" && process.arch === "x64";
/** The fixture account: the preload, and a valid anchor in `home` (mode 600) so B2 passes and the eligibility runs. */
function fixtureAccount(home: string) {
  const preload = join(home, "account.ts");
  writeFileSync(preload, ACCOUNT_PRELOAD);
  writeFileSync(join(home, trustFileNames(hostPlatform()).anchor), JSON.stringify({ publicKey: "ab".repeat(32), epoch: 1 }), {
    mode: 0o600,
  });
  return preload;
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Records every outbound connection a child process attempts (node:net, node:tls, Bun.connect),
// then lets it fail. Port 4222 is not bound here: on the lab host it belongs to another
// account, so the proof is the attempt log, not a listener on that port.
const SPY = `
import net from "node:net";
import tls from "node:tls";
import { appendFileSync } from "node:fs";
const log = (what) => appendFileSync(process.env.CONNECT_LOG, what + "\\n");
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) { log("net " + JSON.stringify(args[0])); return connect.apply(this, args); };
const tlsConnect = tls.connect;
tls.connect = function (...args) { log("tls"); return tlsConnect.apply(this, args); };
const bunConnect = Bun.connect;
Bun.connect = function (...args) { log("bun " + JSON.stringify(args[0]?.port)); return bunConnect.apply(this, args); };
const realFetch = globalThis.fetch;
globalThis.fetch = function (...args) { log("fetch " + String(args[0])); return realFetch.apply(this, args); };
import cp from "node:child_process";
// node:child_process runs on Bun.spawn*: a process started through cp is logged once, not again by the Bun wrappers.
let insideCp = 0;
for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync"]) {
  const real = cp[name];
  cp[name] = function (...args) {
    log("spawn " + String(args[0]));
    insideCp++;
    try { return real.apply(this, args); } finally { insideCp--; }
  };
}
const bunSpawn = Bun.spawn, bunSpawnSync = Bun.spawnSync;
Bun.spawn = function (...args) { if (!insideCp) log("spawn " + JSON.stringify(args[0])); return bunSpawn.apply(this, args); };
Bun.spawnSync = function (...args) { if (!insideCp) log("spawn " + JSON.stringify(args[0])); return bunSpawnSync.apply(this, args); };
`;

function home() {
  const root = mkdtempSync(join(tmpdir(), "ravi-bootstrap-env-"));
  dirs.push(root);
  const state = join(root, "lab-state");
  mkdirSync(state, { mode: 0o700 });
  writeFileSync(join(root, "spy.ts"), SPY);
  const log = join(root, "connect.log");
  const run = (args: string[], extra: Record<string, string> = {}) => {
    const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, RAVI_STATE_DIR: state, CONNECT_LOG: log, ...extra };
    return spawnSync(process.execPath, ["--preload", join(root, "spy.ts"), ...args], { env, encoding: "utf8", timeout: 30_000 });
  };
  const attempts = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);
  return { root, state, run, attempts };
}

describe("recovery broker selection", () => {
  test("a non-default state without NATS_URL is refused; the default installation keeps its own default", () => {
    expect(recoveryNatsUrl({ NATS_URL: "nats://127.0.0.1:14222" }, "/srv/lab/.ravi", "/home/u")).toBe("nats://127.0.0.1:14222");
    expect(recoveryNatsUrl({}, "/home/u/.ravi", "/home/u")).toBeUndefined();
    expect(() => recoveryNatsUrl({}, "/srv/lab/.ravi", "/home/u")).toThrow(NATS_REFUSAL);
    expect(() => recoveryNatsUrl({ NATS_URL: "  " }, "/srv/lab/.ravi", "/home/u")).toThrow(NATS_REFUSAL);
    // The probe's broker is always explicit: the installation's own, or its default port for the default state.
    expect(recoveryBroker({ NATS_URL: "nats://127.0.0.1:14222" }, "/home/u/.ravi", "/home/u")).toBe("nats://127.0.0.1:14222");
    expect(recoveryBroker({}, "/home/u/.ravi", "/home/u")).toBe(DEFAULT_INSTALLATION_NATS_URL);
    expect(() => recoveryBroker({}, "/srv/lab/.ravi", "/home/u")).toThrow(NATS_REFUSAL);
  });

  test("the connection spy sees an attempt (control: the proof below is not vacuous)", () => {
    const { root, run, attempts } = home();
    writeFileSync(join(root, "dial.ts"), `import net from "node:net"; const s = net.connect(9, "127.0.0.1"); s.on("error", () => {});`);
    run([join(root, "dial.ts")]);
    expect(attempts().length).toBeGreaterThan(0);
  });

  test("--recover with no resolvable NATS_URL refuses before any connection is attempted", () => {
    const { run, attempts } = home();
    const result = run([join(import.meta.dir, "bootstrap-github-release.ts"), "--recover", "--execute"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(NATS_REFUSAL);
    expect(attempts()).toEqual([]);
  });

  test("the state's .env is read first: with NATS_URL there, the guard does not refuse", () => {
    const { state, run } = home();
    writeFileSync(join(state, ".env"), "NATS_URL=nats://127.0.0.1:14222\n");
    const result = run([join(import.meta.dir, "bootstrap-github-release.ts"), "--recover"]);
    expect(result.stderr).not.toContain(NATS_REFUSAL);
  });
});

describe("first hop refused before any effect (N16)", () => {
  test("an ineligible installation is refused with no fetch, connection or write, and no process but the account lookup", () => {
    const { state, run, attempts } = home();
    // A broker for this state, so the refusal is the eligibility's and not the broker preflight's.
    writeFileSync(join(state, ".env"), "NATS_URL=nats://127.0.0.1:14999\n");
    const before = readdirSync(state, { recursive: true }).sort();
    const result = run([join(import.meta.dir, "bootstrap-github-release.ts"), "--next", "--execute"]);
    expect(result.status).toBe(1);
    // On a host without an operator anchor the refusal is the anchor's (B2), which also comes before any effect.
    expect(result.stderr).toContain(hostAnchor().ok ? "não pode migrar por aqui" : "não consegui ler a âncora de confiança");
    expect(result.stderr).toContain("Nada foi mudado");
    // B28: the only process is the account lookup by UID (read only), counted apart and at most once.
    expect(attempts().filter((attempt) => !ACCOUNT_LOOKUP(attempt))).toEqual([]);
    expect(attempts().filter(ACCOUNT_LOOKUP).length).toBeLessThanOrEqual(1);
    expect(readdirSync(state, { recursive: true }).sort()).toEqual(before);
  });
});

describe("N16 through the eligibility itself (fixture account, 30/12)", () => {
  test("a fixture whose HOME is the account's home reaches the eligibility past HOME: refused with no effect", () => {
    if (!linuxX64) return;
    const { root, state, run, attempts } = home();
    const preload = fixtureAccount(root);
    writeFileSync(join(state, ".env"), "NATS_URL=nats://127.0.0.1:14999\n");
    const before = readdirSync(state, { recursive: true }).sort();
    const result = run(["--preload", preload, join(import.meta.dir, "bootstrap-github-release.ts"), "--next", "--execute"], {
      FAKE_ACCOUNT_HOME: root,
    });
    expect(result.status).toBe(1);
    // The state is not ~/.ravi of this account: the eligibility's own refusal, after the HOME comparison passed.
    expect(result.stderr).toContain(`o estado não é o padrão ${join(root, ".ravi")}`);
    expect(result.stderr).not.toContain("não é a pasta do usuário que está rodando");
    expect(result.stderr).toContain("Nada foi mudado");
    expect(attempts().filter((attempt) => !ACCOUNT_LOOKUP(attempt))).toEqual([]);
    expect(readdirSync(state, { recursive: true }).sort()).toEqual(before);
  });

  test("a HOME that is not the account's home is refused by name, before PM2 (control: the fixture lookup is used)", () => {
    if (!linuxX64) return;
    const { root, state, run, attempts } = home();
    const preload = fixtureAccount(root);
    const other = join(root, "other-home");
    mkdirSync(other);
    writeFileSync(join(other, trustFileNames(hostPlatform()).anchor), JSON.stringify({ publicKey: "ab".repeat(32), epoch: 1 }), {
      mode: 0o600,
    });
    writeFileSync(join(state, ".env"), "NATS_URL=nats://127.0.0.1:14999\n");
    const result = run(["--preload", preload, join(import.meta.dir, "bootstrap-github-release.ts"), "--next", "--execute"], {
      FAKE_ACCOUNT_HOME: other,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`o HOME (${root}) não é a pasta do usuário que está rodando (${other})`);
    expect(attempts().filter((attempt) => !ACCOUNT_LOOKUP(attempt))).toEqual([]);
  });
});

describe("B24: no NATS_URL value reaches any output of R", () => {
  test("a shell list with two credentials differs from the installation's: stderr and stdout name sources only", () => {
    const { state, run } = home();
    writeFileSync(join(state, ".env"), "NATS_URL=nats://127.0.0.1:14222\n");
    const one = "T1" + Math.random().toString(36).slice(2);
    const two = "T2" + Math.random().toString(36).slice(2);
    for (const selector of ["--recover", "--next"]) {
      const result = run([join(import.meta.dir, "bootstrap-github-release.ts"), selector, "--execute"], {
        NATS_URL: `nats://u:${one}@a:4222,nats://u:${two}@b:4222`,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("é diferente do NATS_URL de");
      for (const text of [result.stderr, result.stdout]) for (const value of [one, two, "a:4222", "b:4222"]) expect(text).not.toContain(value);
    }
  });
});

describe("broker preflight at both entries (B9, N17)", () => {
  test("a shell NATS_URL that differs from the installation's is refused before anything, in both entries", () => {
    const { state, run, attempts } = home();
    writeFileSync(join(state, ".env"), "NATS_URL=nats://127.0.0.1:14222\n");
    for (const args of [["--recover", "--execute"], ["--next", "--execute"]]) {
      const result = run([join(import.meta.dir, "bootstrap-github-release.ts"), ...args], { NATS_URL: "nats://127.0.0.1:4222" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("é diferente do NATS_URL de");
    }
    expect(attempts()).toEqual([]);
    // The same URL, or none in the shell, passes the preflight (it fails later for other reasons).
    const same = run([join(import.meta.dir, "bootstrap-github-release.ts"), "--recover"], { NATS_URL: "nats://127.0.0.1:14222" });
    expect(same.stderr).not.toContain("é diferente do NATS_URL de");
  });
});

describe("B2 (3rd security re-read): R prints the trust anchor's fingerprint before anything else", () => {
  test("--next, --stable and --recover print the fingerprint first (an unreadable anchor: install refuses, recover warns)", () => {
    const { state, run } = home();
    writeFileSync(join(state, ".env"), "NATS_URL=nats://127.0.0.1:14999\n");
    const expected = hostAnchor();
    for (const selector of ["--next", "--stable", "--recover"]) {
      const result = run([join(import.meta.dir, "bootstrap-github-release.ts"), selector]);
      if (expected.ok) expect(result.stderr.startsWith(expected.text)).toBe(true);
      else if (selector === "--recover") expect(result.stderr.startsWith(ANCHOR_RECOVERY_WARNING)).toBe(true);
      else {
        expect(result.stderr.startsWith(expected.text)).toBe(true);
        expect(result.status).toBe(1);
      }
    }
  });
});

describe("B15: R reads PM2 at most ONCE before the eligibility (real executions, counted by a stand-in pm2)", () => {
  // A stand-in `pm2` first in PATH counts its real executions; a stand-in "God Daemon" (bash exec -a) holds the pid file.
  function host(jlist: string) {
    const root = mkdtempSync(join(tmpdir(), "ravi-b15-"));
    dirs.push(root);
    mkdirSync(join(root, ".ravi"), { mode: 0o700 });
    mkdirSync(join(root, "bin"));
    const count = join(root, "pm2-count");
    writeFileSync(join(root, "bin/pm2"), `#!/bin/sh\necho x >> ${count}\n${jlist}\n`, { mode: 0o755 });
    const pm2Home = join(root, ".pm2");
    mkdirSync(pm2Home);
    const daemon = spawn("bash", ["-c", `exec -a "PM2 v6.0.14: God Daemon (${pm2Home})" sleep 60`], { stdio: "ignore" });
    const preload = fixtureAccount(root);
    const run = (withPidFile: boolean) => {
      if (withPidFile) writeFileSync(join(pm2Home, "pm2.pid"), String(daemon.pid));
      return spawnSync(process.execPath, ["--preload", preload, join(import.meta.dir, "bootstrap-github-release.ts"), "--next", "--execute"], {
        env: {
          PATH: `${join(root, "bin")}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          HOME: root,
          PM2_HOME: pm2Home,
          FAKE_ACCOUNT_HOME: root,
        },
        encoding: "utf8",
        timeout: 30_000,
      });
    };
    const executions = () => (existsSync(count) ? readFileSync(count, "utf8").trim().split("\n").filter(Boolean).length : 0);
    return { run, executions, stop: () => daemon.kill() };
  }
  const ravi = (pid: number) =>
    `{"name":"ravi","pid":${pid},"pm_id":${pid},"pm2_env":{"status":"online","pm_exec_path":"/x/node_modules/ravi.bot/dist/bundle/index.js"}}`;
  test("no pid file: zero executions; an incomplete first read: one, refused; two daemons: one, refused", () => {
    if (!linuxX64) return; // elsewhere the platform refuses first, before PM2 is read.
    const absent = host(`echo '[${ravi(10)}]'`);
    try {
      const result = absent.run(false);
      expect(result.status).toBe(1);
      // Reached the PM2 branch: not the HOME refusal, not the anchor's.
      expect(result.stderr).toContain("o PM2 deste usuário não está no ar");
      expect(absent.executions()).toBe(0);
    } finally {
      absent.stop();
    }
    const incomplete = host(`printf '[{"name":"ravi"'; exit 1`);
    try {
      const result = incomplete.run(true);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("não consegui ler o PM2");
      expect(incomplete.executions()).toBe(1);
    } finally {
      incomplete.stop();
    }
    const two = host(`echo '[${ravi(10)},${ravi(11)}]'`);
    try {
      const result = two.run(true);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("exatamente um processo ravi");
      expect(two.executions()).toBe(1);
    } finally {
      two.stop();
    }
  });
});
