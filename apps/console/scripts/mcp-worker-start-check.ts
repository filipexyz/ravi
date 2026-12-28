/**
 * Starts the MCP Worker (workers/mcp) in workerd, locally, and asks it `GET /`. Exit 0 only when it answered 200 as
 * `ravi-mcp`; any other outcome (workerd refusing the entry module, a crash, no answer within the time limit) prints the end
 * of wrangler's output and exits 1. Nothing is deployed and nothing outside a temporary directory is written.
 *
 * Why: `wrangler deploy --dry-run` only bundles, and `wrangler check startup` only profiles the module's top level; neither
 * loads the entry the way workerd serves it. workerd refuses an entry module that exports anything but handlers, classes and
 * functions ("Incorrect type for map entry …"), so a stray exported constant passed both and would have taken mcp.ravi.so
 * down at deploy. Only a real start catches that.
 *
 *   bun scripts/mcp-worker-start-check.ts [--main <entry.ts>] [--port <n>] [--timeout <seconds>]
 *
 * The configuration is `wrangler.mcp.toml` copied to the temporary directory with `main` made absolute (or `--main`), without
 * the production route and account, and with a Hyperdrive connection string that points nowhere (`GET /` reads no database).
 * The compatibility date is lowered to the newest the installed workerd knows when the configured one is newer: the date
 * changes runtime behaviours, never which exports workerd accepts.
 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const CONFIG = join(ROOT, "wrangler.mcp.toml");
const WRANGLER = join(ROOT, "node_modules", ".bin", "wrangler");

/** The newest compatibility date of the workerd wrangler runs (the package wrangler's miniflare installs). */
const WORKERD_COMPATIBILITY_DATE = (createRequire(import.meta.url)("workerd") as { compatibilityDate: string }).compatibilityDate;

function option(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

/** A port nothing listens on right now. */
async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => done(port));
    });
  });
}

/** `wrangler.mcp.toml` for a local start: absolute `main`, no route and no account (both only matter to a deploy). */
export function localConfig(source: string, main: string, newestDate: string): string {
  const withoutRoutes = source.replace(/^routes = \[[\s\S]*?^\]\n/m, "").replace(/^account_id = .*\n/m, "");
  if (!/^main = .*$/m.test(withoutRoutes)) throw new Error("wrangler.mcp.toml has no main");
  const date = /^compatibility_date = "(\d{4}-\d{2}-\d{2})"$/m.exec(withoutRoutes)?.[1];
  if (!date) throw new Error("wrangler.mcp.toml has no compatibility_date");
  return withoutRoutes
    .replace(/^main = .*$/m, `main = ${JSON.stringify(main)}`)
    .replace(/^compatibility_date = .*$/m, `compatibility_date = ${JSON.stringify(date > newestDate ? newestDate : date)}`);
}

async function main() {
  const entry = resolve(option("main") ?? join(ROOT, "workers", "mcp", "src", "index.ts"));
  const timeoutMs = Number(option("timeout") ?? 120) * 1000;
  const port = Number(option("port") ?? (await freePort()));
  const inspectorPort = await freePort();
  const dir = await mkdtemp(join(tmpdir(), "mcp-worker-start-"));
  const output: string[] = [];
  let exited: number | null = null;
  const config = join(dir, "wrangler.toml");
  await writeFile(config, localConfig(await readFile(CONFIG, "utf8"), entry, WORKERD_COMPATIBILITY_DATE));

  // Only what wrangler needs: none of this shell's credentials reach the Worker or its logs.
  const childEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? dir,
    TMPDIR: tmpdir(),
    WRANGLER_SEND_METRICS: "false",
    CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_RAVI_CONSOLE_DB: "postgres://start-check:start-check@127.0.0.1:9/start-check",
  };
  const child = spawn(
    WRANGLER,
    [
      "dev",
      "--local",
      "--config",
      config,
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--inspector-port",
      String(inspectorPort),
      "--persist-to",
      join(dir, "state"),
      "--show-interactive-dev-session=false",
    ],
    {
      cwd: dir,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnv as NodeJS.ProcessEnv,
    },
  );
  const keep = (chunk: Buffer) => output.push(...chunk.toString("utf8").split("\n"));
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  child.on("exit", (code) => {
    exited = code ?? 1;
  });

  const deadline = Date.now() + timeoutMs;
  let answer: { status: number; service: unknown } | null = null;
  while (Date.now() < deadline && exited === null && !answer) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) });
      const body = (await response.json().catch(() => ({}))) as { service?: unknown };
      if (response.status === 200) answer = { status: response.status, service: body.service };
    } catch {
      // Not listening yet.
    }
    if (!answer) await Bun.sleep(500);
  }

  if (child.pid !== undefined && exited === null) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      // Already gone.
    }
    const stopBy = Date.now() + 10_000;
    while (exited === null && Date.now() < stopBy) await Bun.sleep(200);
    if (exited === null) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  await rm(dir, { recursive: true, force: true });

  if (answer && answer.service === "ravi-mcp") {
    console.log(`MCP Worker started in workerd: GET / answered ${answer.status} (${entry.replace(`${ROOT}/`, "")})`);
    return;
  }
  const why = exited !== null ? `wrangler exited (${exited}) before GET / answered` : `GET / did not answer 200 within ${timeoutMs / 1000} s`;
  console.error(`MCP Worker did not start in workerd: ${why}. The end of wrangler's output:`);
  console.error(
    output
      .filter((line) => line.trim() !== "")
      .slice(-40)
      .join("\n"),
  );
  process.exit(1);
}

if (import.meta.main) await main();
