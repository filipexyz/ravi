import { which } from "bun";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { isFixtureBroker } from "../nats-target.js";
import { pinFixtureNats } from "./nats-fixture.js";

export type ReviewEnv = Record<string, string> & { RAVI_STATE_DIR: string; NATS_URL: string };

function ready(child: ChildProcess, signal?: AbortSignal): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Fixture NATS startup timed out")), 10_000);
    const cancel = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    child.once("exit", () => signal?.removeEventListener("abort", cancel));
    let output = "";
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("Fixture NATS exited before startup"));
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-4096);
      const port = /Listening for client connections on 127\.0\.0\.1:(\d+)/.exec(output)?.[1];
      if (port && output.includes("Server is ready")) {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        resolve(`nats://127.0.0.1:${port}`);
      }
    });
  });
}

/** Fresh state, home and JetStream storage. Never copy a turn's environment into a child. */
export async function withReviewSandbox<T>(run: (env: ReviewEnv) => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const root = mkdtempSync(join(tmpdir(), "ravi-review-"));
  let server: ChildProcess | undefined;
  try {
    // Some installs name process.execPath bun.exe. Keep "bun" available to grandchildren
    // without inheriting the directory containing the operator's installed CLI.
    const bin = join(root, "bin");
    mkdirSync(bin);
    symlinkSync(process.execPath, join(bin, "bun"));
    const env: ReviewEnv = {
      PATH: [bin, "/usr/bin", "/bin"].join(delimiter),
      NODE_ENV: "test",
      HOME: join(root, "home"),
      TMPDIR: join(root, "tmp"),
      RAVI_STATE_DIR: join(root, "state"),
      RAVI_CREDENTIALS_PATH: join(root, "credentials.json"),
      PM2_HOME: join(root, "pm2"),
      NATS_URL: "disabled",
    };
    for (const path of [env.HOME, env.TMPDIR, env.RAVI_STATE_DIR]) mkdirSync(path);
    const binary = process.env.NATS_SERVER_BIN || which("nats-server");
    if (!binary) throw new Error("NATS_ISOLATION_REQUIRED: nats-server unavailable");
    server = spawn(binary, ["-a", "127.0.0.1", "-p", "-1", "-js", "-sd", join(root, "js")], {
      env,
      cwd: root,
      stdio: ["ignore", "ignore", "pipe"],
    });
    env.NATS_URL = await ready(server, signal);
    signal?.throwIfAborted();
    env.NATS_SERVER_BIN = binary;
    pinFixtureNats(env.RAVI_STATE_DIR, env.NATS_URL);
    if (!isFixtureBroker(env.NATS_URL, env.RAVI_STATE_DIR)) throw new Error("NATS_ISOLATION_REQUIRED");
    return await run(env);
  } finally {
    if (server?.pid && server.exitCode === null && server.signalCode === null) {
      const stopped = new Promise<void>((resolve) => server!.once("exit", () => resolve()));
      server.kill("SIGTERM");
      const timer = setTimeout(() => server?.kill("SIGKILL"), 3000);
      await stopped;
      clearTimeout(timer);
    }
    rmSync(root, { recursive: true, force: true });
  }
}
