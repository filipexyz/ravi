import { sleepSync } from "bun";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parsePm2Jlist } from "../pm2-output.js";
import { processExitState } from "../runtime-maintenance.js";

function readPid(file: string): number {
  if (!lstatSync(file).isFile()) throw new Error(`Invalid fixture PID file: ${file}`);
  const pid = Number(readFileSync(file, "utf8"));
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error(`Invalid fixture PID in ${file}`);
  return pid;
}

function waitForExit(pids: number[], home: string) {
  const deadline = Date.now() + 5000;
  while (pids.some((pid) => processExitState(pid) !== "exited")) {
    if (Date.now() >= deadline) throw new Error(`PM2 fixture did not exit, retaining ${home}`);
    sleepSync(25);
  }
}

/** One private manager at a time. Never discover or signal a manager by name or PID. */
export function createIsolatedPm2(executable: string, { trackRegistrations = false } = {}) {
  const pm2Home = mkdtempSync("/tmp/ravi-pm2-");
  const home = lstatSync(pm2Home);
  const pidFile = join(pm2Home, "pm2.pid");
  const socket = join(pm2Home, "rpc.sock");
  const pids = join(pm2Home, "pids");
  let manager: { pid: number; socket: number } | undefined;
  let closed = false;
  let launchPending = false;
  // A delete or restart can remove a PID file before the old app exits.
  const observedApps = new Set<number>();

  function rememberApps(list: string) {
    for (const app of parsePm2Jlist(list)) {
      if (!Number.isSafeInteger(app.pid) || app.pid <= 1) throw new Error(`Unconfirmed PM2 app: ${pm2Home}`);
      observedApps.add(app.pid);
    }
  }

  function verifyHome() {
    const current = lstatSync(pm2Home);
    if (closed || !current.isDirectory() || current.dev !== home.dev || current.ino !== home.ino) {
      throw new Error(`PM2 fixture home changed: ${pm2Home}`);
    }
  }

  function run(args: string[], overrides: Record<string, string> = {}) {
    return spawnSync(executable, args, {
      env: { PATH: process.env.PATH, PM2_SILENT: "true", NO_COLOR: "1", ...overrides, PM2_HOME: pm2Home },
      encoding: "utf8",
      timeout: 20_000,
    });
  }

  function verifyManager() {
    verifyHome();
    const rpc = lstatSync(socket);
    // One regression deliberately removes pm2.pid after ping. Pin the socket across that removal.
    const pid = trackRegistrations || existsSync(pidFile) ? readPid(pidFile) : manager?.pid;
    if (!rpc.isSocket() || !pid || (manager && (pid !== manager.pid || rpc.ino !== manager.socket))) {
      throw new Error(`PM2 fixture manager changed: ${pm2Home}`);
    }
    manager = { pid, socket: rpc.ino };
    return pid;
  }

  function stop() {
    if (!manager) throw new Error(`Unowned PM2 fixture: ${pm2Home}`);
    const pid = verifyManager();
    if (existsSync(pids) && !lstatSync(pids).isDirectory()) throw new Error(`Invalid PM2 PID directory: ${pm2Home}`);
    const children = existsSync(pids)
      ? readdirSync(pids)
          .filter((file) => file.endsWith(".pid"))
          .map((file) => readPid(join(pids, file)))
      : [];
    // Even "kill" can launch a new PM2 when no manager is listening.
    if (processExitState(pid) !== "present") throw new Error(`PM2 fixture manager unavailable: ${pm2Home}`);
    if (trackRegistrations) {
      const list = run(["jlist"]);
      if (list.status !== 0) throw new Error(`Could not confirm PM2 apps, retaining ${pm2Home}`);
      rememberApps(list.stdout);
      verifyManager();
    }
    let result = run(["kill"]);
    // A transient CLI failure may leave the original manager running. Retry
    // only against its pinned endpoint, never a replacement or a missing socket.
    if (result.status !== 0 && processExitState(pid) === "present") {
      verifyManager();
      result = run(["kill"]);
    }
    if (result.status !== 0)
      throw new Error(`PM2 fixture shutdown failed, retaining ${pm2Home} (status ${result.status})`, {
        cause: result.error,
      });
    waitForExit([pid, ...children, ...observedApps], pm2Home);
    if (trackRegistrations) {
      console.log(
        `PM2 fixture ${pm2Home}: stop confirmed, manager ${pid} and apps ${[...observedApps].join(",")} exited`,
      );
    }
    observedApps.clear();
    verifyHome();
    if (existsSync(socket)) {
      const rpc = lstatSync(socket);
      if (!rpc.isSocket() || rpc.ino !== manager.socket) throw new Error(`PM2 socket replaced: ${pm2Home}`);
      rmSync(socket);
    }
    if (existsSync(pidFile)) {
      if (readPid(pidFile) !== pid) throw new Error(`PM2 PID replaced: ${pm2Home}`);
      rmSync(pidFile);
    }
    manager = undefined;
    return result;
  }

  function pm2Command(args: string[], overrides: Record<string, string> = {}) {
    if (args[0] === "kill") return stop();
    verifyHome();
    if (manager) verifyManager();
    else if (existsSync(socket) || existsSync(pidFile)) throw new Error(`Unexpected PM2 fixture: ${pm2Home}`);
    if (!manager) launchPending = true;
    const result = run(args, overrides);
    if (!manager && existsSync(socket)) {
      verifyManager();
      launchPending = false;
    }
    if (trackRegistrations) {
      verifyManager();
      if (args[0] === "jlist" && result.status === 0) rememberApps(result.stdout);
    }
    return result;
  }

  const interrupt = () => process.exit(130);
  const terminate = () => process.exit(143);
  function cleanup() {
    if (closed) return;
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    process.off("exit", cleanup);
    verifyHome();
    if (launchPending) throw new Error(`Unconfirmed PM2 fixture launch, retaining ${pm2Home}`);
    if (manager || existsSync(socket) || existsSync(pidFile)) stop();
    verifyHome();
    rmSync(pm2Home, { recursive: true, force: true });
    closed = true;
  }
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);
  process.once("exit", cleanup);
  return { pm2Home, pm2Command, cleanup };
}
