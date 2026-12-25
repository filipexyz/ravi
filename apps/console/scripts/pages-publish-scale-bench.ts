/**
 * Scale proof for Pages release publication, on a throwaway PostgreSQL.
 *
 * What it does: starts its own cluster (initdb + pg_ctl from RAVI_PAGES_BENCH_PG_BIN, a directory with the PostgreSQL
 * binaries), reachable only through a private unix socket in a fresh /tmp directory (no TCP listener, no existing
 * database, no production data, no storage or provider credentials), applies the real migrations, seeds a synthetic
 * site with N routes and publishes through the real `createPageSiteRelease`. A pass-through proxy on a second unix
 * socket reads the PostgreSQL wire protocol, so statement counts, per-stage times and advisory-lock waits come from the
 * wire and are the same for any version of the code. `--rtt-ms` makes every round trip that long (simulated network
 * latency between the application and the database; it is a parameter, not a measurement of Vercel).
 *
 *   RAVI_PAGES_BENCH_PG_BIN=/opt/homebrew/opt/postgresql@17/bin \
 *     bun scripts/pages-publish-scale-bench.ts --label after --out /tmp/pages-bench/after.json
 *   bun scripts/pages-publish-scale-bench.ts --report /tmp/pages-bench/before.json /tmp/pages-bench/after.json
 *
 * Not measured: the manifest PUT to R2 (the metadata storage driver is used), Vercel/Neon latency, the CLI timeout.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { loadavg, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";

type Args = {
  concurrency: number;
  label: string;
  out: string | null;
  reps: number;
  rtts: number[];
  routes: number[];
};

function parseArgs(argv: string[]): Args {
  const args: Args = { concurrency: 4, label: "run", out: null, reps: 5, rtts: [0, 11], routes: [1500, 10] };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index + 1] ?? "";
    switch (argv[index]) {
      case "--label": args.label = value; index += 1; break;
      case "--out": args.out = value; index += 1; break;
      case "--reps": args.reps = Number(value); index += 1; break;
      case "--concurrency": args.concurrency = Number(value); index += 1; break;
      case "--routes": args.routes = value.split(",").map(Number); index += 1; break;
      case "--rtt-ms": args.rtts = value.split(",").map(Number); index += 1; break;
      default: break;
    }
  }
  return args;
}

// ---------------------------------------------------------------------------------------------------------------------
// Report mode: bun scripts/pages-publish-scale-bench.ts --report before.json after.json
// ---------------------------------------------------------------------------------------------------------------------

type StageStat = { count: number; ms: number };
type Rep = {
  wallMs: number;
  txMs: number;
  postTxMs: number;
  lockWaitMs: number;
  sqlTotal: number;
  stages: Record<string, StageStat>;
};
type ScenarioResult = {
  routes: number;
  rttMs: number;
  scenario: string;
  reps: Rep[];
  concurrent?: { wallMs: number; lockWaitMs: number[] };
};
type BenchOutput = {
  label: string;
  postgres: string;
  loadAverage: number[];
  git: string;
  /** sha256 of this script and of the synthetic-site helper it imports, so a comparison can prove both sides ran the same ones. */
  files?: { script: string; helper: string };
  results: ScenarioResult[];
  equivalence: Record<string, { sha256: string; routeCount: number; manifestBytes: number }>;
};

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length === 0 ? 0 : sorted[Math.floor((sorted.length - 1) / 2)]!;
};
const p90 = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.9) - 1)]!;
};
const fmt = (value: number) => (value >= 100 ? value.toFixed(0) : value.toFixed(1));

async function report(beforePath: string, afterPath: string) {
  const before = JSON.parse(await readFile(beforePath, "utf8")) as BenchOutput;
  const after = JSON.parse(await readFile(afterPath, "utf8")) as BenchOutput;
  if (before.files && after.files && (before.files.script !== after.files.script || before.files.helper !== after.files.helper)) {
    console.error("refusing to compare: the runs used different versions of the bench script or of its helper (see `files` in each result)");
    process.exit(1);
  }
  const lines: string[] = [];
  lines.push(`PostgreSQL: ${after.postgres}`);
  lines.push(`bench files sha256 (script/helper): before ${before.files ? `${before.files.script.slice(0, 12)}/${before.files.helper.slice(0, 12)}` : "not recorded"}, after ${after.files ? `${after.files.script.slice(0, 12)}/${after.files.helper.slice(0, 12)}` : "not recorded"}`);
  lines.push(`before: ${before.label} (${before.git}), load average ${before.loadAverage.map((v) => v.toFixed(0)).join("/")}`);
  lines.push(`after:  ${after.label} (${after.git}), load average ${after.loadAverage.map((v) => v.toFixed(0)).join("/")}`);
  lines.push("");
  lines.push("| routes | rtt ms | scenario | SQL before | SQL after | wall ms before (median / p90) | wall ms after | tx ms before | tx ms after | post-tx ms before | post-tx ms after |");
  lines.push("|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const b of before.results) {
    const a = after.results.find((r) => r.routes === b.routes && r.rttMs === b.rttMs && r.scenario === b.scenario);
    if (!a || b.reps.length === 0 || a.reps.length === 0) continue;
    const cell = (reps: Rep[], pick: (rep: Rep) => number) => `${fmt(median(reps.map(pick)))} / ${fmt(p90(reps.map(pick)))}`;
    lines.push(
      `| ${b.routes} | ${b.rttMs} | ${b.scenario} | ${median(b.reps.map((r) => r.sqlTotal))} | ${median(a.reps.map((r) => r.sqlTotal))} | ${cell(b.reps, (r) => r.wallMs)} | ${cell(a.reps, (r) => r.wallMs)} | ${fmt(median(b.reps.map((r) => r.txMs)))} | ${fmt(median(a.reps.map((r) => r.txMs)))} | ${fmt(median(b.reps.map((r) => r.postTxMs)))} | ${fmt(median(a.reps.map((r) => r.postTxMs)))} |`,
    );
  }
  lines.push("");
  lines.push("Statements by stage, median of the repetitions (count, then ms):");
  lines.push("");
  lines.push("| routes | rtt ms | scenario | stage | count before | count after | ms before | ms after |");
  lines.push("|---:|---:|---|---|---:|---:|---:|---:|");
  for (const b of before.results.filter((r) => r.scenario === "replace")) {
    const a = after.results.find((r) => r.routes === b.routes && r.rttMs === b.rttMs && r.scenario === b.scenario);
    if (!a || b.reps.length === 0 || a.reps.length === 0) continue;
    const stages = new Set([...b.reps.flatMap((r) => Object.keys(r.stages)), ...a.reps.flatMap((r) => Object.keys(r.stages))]);
    for (const stage of [...stages].sort()) {
      const pick = (reps: Rep[], key: keyof StageStat) => median(reps.map((r) => r.stages[stage]?.[key] ?? 0));
      lines.push(
        `| ${b.routes} | ${b.rttMs} | ${b.scenario} | ${stage} | ${pick(b.reps, "count")} | ${pick(a.reps, "count")} | ${fmt(pick(b.reps, "ms"))} | ${fmt(pick(a.reps, "ms"))} |`,
      );
    }
  }
  lines.push("");
  lines.push("Concurrent publishes of different routes on the same site (lock wait of each, wall of the whole group):");
  lines.push("");
  lines.push("| routes | rtt ms | wall ms before | wall ms after | lock waits ms before | lock waits ms after |");
  lines.push("|---:|---:|---:|---:|---|---|");
  for (const b of before.results.filter((r) => r.scenario === "concurrent")) {
    const a = after.results.find((r) => r.routes === b.routes && r.rttMs === b.rttMs && r.scenario === "concurrent");
    if (!a?.concurrent || !b.concurrent) continue;
    lines.push(
      `| ${b.routes} | ${b.rttMs} | ${fmt(b.concurrent.wallMs)} | ${fmt(a.concurrent.wallMs)} | ${b.concurrent.lockWaitMs.map(fmt).join(", ")} | ${a.concurrent.lockWaitMs.map(fmt).join(", ")} |`,
    );
  }
  lines.push("");
  lines.push("Equivalence of the result (normalized manifest, route order and release rows):");
  lines.push("");
  lines.push("| case | routes | manifest bytes | before sha256 | after sha256 | equal |");
  lines.push("|---|---:|---:|---|---|---|");
  for (const [key, entry] of Object.entries(before.equivalence)) {
    const other = after.equivalence[key];
    lines.push(
      `| ${key} | ${entry.routeCount} | ${entry.manifestBytes} | ${entry.sha256.slice(0, 16)} | ${other?.sha256.slice(0, 16) ?? "missing"} | ${other?.sha256 === entry.sha256 ? "yes" : "NO"} |`,
    );
  }
  console.log(lines.join("\n"));
}

const argv = process.argv.slice(2);
if (argv[0] === "--report") {
  await report(argv[1]!, argv[2]!);
  process.exit(0);
}
const args = parseArgs(argv);

// ---------------------------------------------------------------------------------------------------------------------
// Isolated PostgreSQL
// ---------------------------------------------------------------------------------------------------------------------

const bin = process.env.RAVI_PAGES_BENCH_PG_BIN;
if (!bin) throw new Error("Set RAVI_PAGES_BENCH_PG_BIN to a directory containing initdb, pg_ctl and createdb.");
const root = await mkdtemp("/tmp/rpb-");
const data = join(root, "data");
const sockDir = join(root, "sock");
const proxyDir = join(root, "px");
await mkdir(sockDir);
await mkdir(proxyDir);

const run = (cmd: string[]) =>
  new Promise<string>((resolvePromise, reject) => {
    const child = spawn(cmd[0]!, cmd.slice(1), { env: { ...process.env, PGHOST: sockDir } });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    child.on("close", (code) => (code === 0 ? resolvePromise(out) : reject(new Error(`${cmd[0]} failed (${code}): ${out.slice(-400)}`))));
  });

await run([join(bin, "initdb"), "-D", data, "--auth=trust", "--no-locale", "--encoding=UTF8"]);
await run([
  join(bin, "pg_ctl"), "-D", data, "-l", join(root, "postgres.log"), "-w", "start", "-o",
  `-k ${sockDir} -c listen_addresses='' -c shared_buffers=128MB -c max_connections=60 -c fsync=on`,
]);
const pgUser = userInfo().username;

Object.assign(process.env, {
  // The unused global client of src/server/db must resolve to the private socket, never to a TCP listener.
  DATABASE_URL: "postgres:///postgres",
  PGHOST: sockDir,
  PGPORT: "5432",
  PGUSER: pgUser,
  RAVI_CONSOLE_DISABLE_LOCAL_DB_FALLBACK: "true",
  RAVI_PAGES_STORAGE_DRIVER: "metadata",
});
for (const key of ["POSTGRES_URL", "POSTGRES_PRISMA_URL", "DATABASE_URL_UNPOOLED", "POSTGRES_URL_NON_POOLING", "PGPASSWORD", "PGSSLMODE", "RAVI_AUTH_MODE"]) {
  delete process.env[key];
}

const { default: postgres } = await import("postgres");
const { drizzle } = await import("drizzle-orm/postgres-js");
const { migrate } = await import("drizzle-orm/postgres-js/migrator");
const { schema } = await import("../src/server/db");
const { createPageObjectStorageFromEnv, createPageSiteRelease, pagePublishRepositoryForDb } = await import("../src/server/console/pages/publish");
const { pagesPasswordAccessRepositoryForDb } = await import("../src/server/console/pages/password-access");
const { testRole } = await import("../src/server/console/authorization/test-helpers");
const { seedSyntheticPagesSite, syntheticUuid } = await import("../src/server/console/pages/publish-scale.test-helpers");

const connect = (dir: string, database: string, max = 10) =>
  postgres({ host: dir, port: 5432, username: pgUser, database, max, prepare: false, ssl: false, onnotice: () => undefined });

async function version() {
  const admin = connect(sockDir, "postgres", 1);
  const [row] = await admin`select version() as v`;
  await admin.end();
  return String(row!.v);
}
const pgVersion = await version();
if (!/PostgreSQL 17\./.test(pgVersion)) console.warn(`warning: expected PostgreSQL 17, got ${pgVersion}`);

// ---------------------------------------------------------------------------------------------------------------------
// Wire-level tap: counts and times every statement without touching the code under test
// ---------------------------------------------------------------------------------------------------------------------

type Stmt = { conn: number; sql: string; start: number; end: number };
const wire: Stmt[] = [];
let connectionSeq = 0;
const cstring = (buffer: Buffer, offset: number) => {
  const end = buffer.indexOf(0, offset);
  return buffer.toString("utf8", offset, end < 0 ? buffer.length : end);
};

class Tap {
  private clientBuffer: Buffer = Buffer.alloc(0);
  private serverBuffer: Buffer = Buffer.alloc(0);
  private started = false;
  private current: Stmt | null = null;
  private readonly queue: Stmt[] = [];
  constructor(private readonly conn: number) {}

  fromClient(chunk: Buffer, now: number) {
    this.clientBuffer = Buffer.concat([this.clientBuffer, chunk]);
    for (;;) {
      if (!this.started) {
        if (this.clientBuffer.length < 4) return;
        const length = this.clientBuffer.readInt32BE(0);
        if (this.clientBuffer.length < length) return;
        this.clientBuffer = this.clientBuffer.subarray(length);
        this.started = true;
        continue;
      }
      if (this.clientBuffer.length < 5) return;
      const type = String.fromCharCode(this.clientBuffer[0]!);
      const length = this.clientBuffer.readInt32BE(1);
      if (this.clientBuffer.length < 1 + length) return;
      const payload = this.clientBuffer.subarray(5, 1 + length);
      this.clientBuffer = this.clientBuffer.subarray(1 + length);
      if (type === "Q") {
        this.queue.push({ conn: this.conn, sql: cstring(payload, 0), start: now, end: 0 });
      } else if (type === "P" || type === "B" || type === "E" || type === "D") {
        this.current ??= { conn: this.conn, sql: "", start: now, end: 0 };
        if (type === "P") {
          const nameEnd = payload.indexOf(0);
          const text = cstring(payload, nameEnd + 1);
          if (text) this.current.sql = text;
        }
      } else if (type === "S" && this.current) {
        this.queue.push(this.current);
        this.current = null;
      }
    }
  }

  fromServer(chunk: Buffer, now: number) {
    this.serverBuffer = Buffer.concat([this.serverBuffer, chunk]);
    for (;;) {
      if (this.serverBuffer.length < 5) return;
      const type = String.fromCharCode(this.serverBuffer[0]!);
      const length = this.serverBuffer.readInt32BE(1);
      if (this.serverBuffer.length < 1 + length) return;
      this.serverBuffer = this.serverBuffer.subarray(1 + length);
      if (type === "Z") {
        const stmt = this.queue.shift();
        if (stmt) {
          stmt.end = now;
          wire.push(stmt);
        }
      }
    }
  }
}

/** Listens on `.s.PGSQL.5432` inside `proxyDir` and forwards to the real socket; each direction waits rtt/2. */
function startProxy(rttMs: number) {
  const half = rttMs / 2;
  const server = net.createServer((client) => {
    const upstream = net.connect(join(sockDir, ".s.PGSQL.5432"));
    const tap = new Tap(++connectionSeq);
    const later = (fn: () => void) => (half > 0 ? setTimeout(fn, half) : fn());
    client.on("data", (chunk: Buffer) => {
      tap.fromClient(chunk, performance.now());
      later(() => upstream.write(chunk));
    });
    upstream.on("data", (chunk: Buffer) =>
      later(() => {
        client.write(chunk);
        tap.fromServer(chunk, performance.now());
      }),
    );
    client.on("end", () => later(() => upstream.end()));
    upstream.on("end", () => later(() => client.end()));
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
  });
  return new Promise<net.Server>((resolvePromise) => {
    server.listen(join(proxyDir, ".s.PGSQL.5432"), () => resolvePromise(server));
  });
}

const stageOf = (statement: string) => {
  const s = statement.trim().toLowerCase().replace(/\s+/g, " ");
  if (s.startsWith("begin")) return "tx.begin";
  if (s.startsWith("commit")) return "tx.commit";
  if (s.startsWith("rollback")) return "tx.rollback";
  if (s.includes("pg_advisory_xact_lock")) return "lock";
  if (s.startsWith('insert into "page_release_routes"')) return "copy.release_routes";
  if (s.startsWith('insert into "page_site_releases"')) return "release.insert";
  if (s.includes('from "assets"')) return "manifest.files";
  if (s.includes('from "page_release_routes"')) return "read.release_routes";
  if (s.startsWith('update "page_site')) return "activate_or_edge_state";
  if (s.startsWith('insert into "audit_events"')) return "audit";
  if (s.includes('from "artifact_versions"')) return "artifact_version.read";
  if (s.includes('from "page_routes"')) return "route.read";
  if (s.startsWith('insert into "page_routes"')) return "route.insert";
  return "other";
};

// ---------------------------------------------------------------------------------------------------------------------
// Synthetic site
// ---------------------------------------------------------------------------------------------------------------------

const uuidOf = (kind: string, index: number) => syntheticUuid("", kind, index);
const ids = {
  org: uuidOf("org", 0),
  user: uuidOf("user", 0),
  project: uuidOf("project", 0),
  site: uuidOf("site", 0),
  release: uuidOf("release", 1),
};

type Database = ReturnType<typeof drizzle<typeof schema>>;

/** N active routes; about 10% share the artifact version of the previous route. Extra versions are candidates to publish. */
async function seedTemplate(name: string, routeCount: number, candidateCount: number) {
  const admin = connect(sockDir, "postgres", 1);
  await admin.unsafe(`create database ${name}`);
  await admin.end();
  const client = connect(sockDir, name, 4);
  const database = drizzle(client, { schema });
  await migrate(database, { migrationsFolder: resolve(import.meta.dir, "../drizzle") });
  await seedSyntheticPagesSite(database as never, { namespace: "", routeCount, candidateCount });
  await client.unsafe("analyze");
  await client.end();
}

// ---------------------------------------------------------------------------------------------------------------------
// Publishing
// ---------------------------------------------------------------------------------------------------------------------

const context = { actorId: ids.user, actorType: "system" as const, membershipRole: testRole("owner"), organizationId: ids.org };

type Captured = { manifests: Array<Record<string, unknown>> };

async function publishOnce(
  repository: ReturnType<typeof pagePublishRepositoryForDb>,
  passwordRepository: ReturnType<typeof pagesPasswordAccessRepositoryForDb>,
  captured: Captured,
  route: { path: string; artifactIndex: number },
) {
  const baseStorage = createPageObjectStorageFromEnv();
  const storage = {
    ...baseStorage,
    async writeSiteManifest(input: { hostname: string; manifest: Record<string, unknown> }) {
      captured.manifests.push(JSON.parse(JSON.stringify(input.manifest)));
      return baseStorage.writeSiteManifest(input);
    },
  };
  return createPageSiteRelease({
    context,
    input: {
      projectRef: ids.project, siteRef: ids.site, activate: true, reason: "bench",
      routes: [{ path: route.path, matchType: "exact", artifactVersionId: uuidOf("version", route.artifactIndex), visibility: "private" }],
    },
    passwordRepository,
    repository,
    requestId: `bench-${route.path}-${route.artifactIndex}`,
    knowledgeHook: () => undefined,
    storage,
  });
}

function summarize(from: number, to: number, windowStmts: Stmt[]): Rep {
  const stages: Record<string, StageStat> = {};
  for (const stmt of windowStmts) {
    const stage = stageOf(stmt.sql);
    const entry = (stages[stage] ??= { count: 0, ms: 0 });
    entry.count += 1;
    entry.ms += stmt.end - stmt.start;
  }
  // The release transaction is the one that takes the advisory lock.
  const lock = windowStmts.find((stmt) => stageOf(stmt.sql) === "lock");
  let txMs = 0;
  let postTxMs = 0;
  if (lock) {
    const begin = [...windowStmts].reverse().find((stmt) => stmt.conn === lock.conn && stageOf(stmt.sql) === "tx.begin" && stmt.start <= lock.start);
    const commit = windowStmts.find((stmt) => stmt.conn === lock.conn && stageOf(stmt.sql) === "tx.commit" && stmt.start >= lock.start);
    if (begin && commit) {
      txMs = commit.end - begin.start;
      postTxMs = to - commit.end;
    }
  }
  return {
    wallMs: to - from,
    txMs,
    postTxMs,
    lockWaitMs: lock ? lock.end - lock.start : 0,
    sqlTotal: windowStmts.length,
    stages,
  };
}

function normalizeManifest(manifest: Record<string, unknown>, releaseId: string) {
  const copy = JSON.parse(JSON.stringify(manifest)) as Record<string, any>;
  delete copy.generatedAt;
  copy.site.activeReleaseId = copy.site.activeReleaseId === releaseId ? "<release>" : copy.site.activeReleaseId;
  copy.release.id = "<release>";
  delete copy.release.activatedAt;
  // A route created by the publication gets a random id, as does every release row binding (`bindingId`).
  for (const route of copy.routes ?? []) {
    delete route.bindingId;
    if (String(route.path).startsWith("/new/")) route.id = "<new route>";
  }
  return copy;
}

async function runScenarios(routeCount: number, rttMs: number, output: BenchOutput) {
  const candidates = args.reps + args.concurrency + 6;
  const template = `bench_t${routeCount}`;
  const templateReady = (globalThis as { __templates?: Set<string> }).__templates ?? new Set<string>();
  (globalThis as { __templates?: Set<string> }).__templates = templateReady;
  if (!templateReady.has(template)) {
    await seedTemplate(template, routeCount, candidates);
    templateReady.add(template);
  }
  const proxy = await startProxy(rttMs);
  try {
    for (const scenario of ["replace", "add", "concurrent"] as const) {
      const dbName = `b_${routeCount}_${rttMs}_${scenario}`;
      const admin = connect(sockDir, "postgres", 1);
      await admin.unsafe(`create database ${dbName} template ${template}`);
      await admin.end();
      const client = connect(proxyDir, dbName, 12);
      const database = drizzle(client, { schema }) as unknown as Parameters<typeof pagePublishRepositoryForDb>[0];
      const repository = pagePublishRepositoryForDb(database, database as never);
      const passwordRepository = pagesPasswordAccessRepositoryForDb(database);
      const captured: Captured = { manifests: [] };
      const result: ScenarioResult = { routes: routeCount, rttMs, scenario, reps: [] };

      // Warm-up (not counted): connections, plan caches.
      await publishOnce(repository, passwordRepository, captured, { path: `/p/0`, artifactIndex: routeCount + candidates - 1 });
      captured.manifests.length = 0;

      if (scenario === "concurrent") {
        const startedAt = performance.now();
        const mark = wire.length;
        const runs = Array.from({ length: args.concurrency }, (_, i) =>
          publishOnce(repository, passwordRepository, captured, { path: `/p/${i + 1}`, artifactIndex: routeCount + 1 + i }),
        );
        await Promise.all(runs);
        const endedAt = performance.now();
        const group = wire.slice(mark);
        const locks = group.filter((stmt) => stageOf(stmt.sql) === "lock").map((stmt) => stmt.end - stmt.start);
        result.concurrent = { wallMs: endedAt - startedAt, lockWaitMs: locks.sort((a, b) => a - b) };
      } else {
        for (let rep = 0; rep < args.reps; rep += 1) {
          const route = scenario === "replace"
            ? { path: `/p/${rep + 1}`, artifactIndex: routeCount + 1 + rep }
            : { path: `/new/${rep}`, artifactIndex: routeCount + 1 + rep };
          const mark = wire.length;
          captured.manifests.length = 0;
          const startedAt = performance.now();
          const published = await publishOnce(repository, passwordRepository, captured, route);
          const endedAt = performance.now();
          result.reps.push(summarize(startedAt, endedAt, wire.slice(mark)));

          if (rep === 0) {
            // Equivalence capture on a fixed state: the first publication after the warm-up of a fresh clone.
            const manifest = normalizeManifest(captured.manifests.at(-1)!, published.release.id);
            const rawRows = await client`select route_id, path, match_type, priority, artifact_id, artifact_version_id, entrypoint, asset_base, visibility, route_config_json from page_release_routes where release_id = ${published.release.id} order by path, route_id`;
            const isNew = (path: unknown) => String(path).startsWith("/new/");
            const rows = rawRows.map((row) => (isNew(row.path) ? { ...row, route_id: "<new route>" } : row));
            const releaseRow = { number: published.release.releaseNumber, manifestHash: published.release.manifestHash, status: published.release.status, reason: published.release.reason };
            const returned = published.routes.map((r) => (isNew(r.path) ? "<new route>" : r.routeId));
            const canonical = JSON.stringify({ manifest, rows, releaseRow, returned });
            output.equivalence[`${scenario}@${routeCount}`] = {
              sha256: createHash("sha256").update(canonical).digest("hex"),
              routeCount: published.routes.length,
              manifestBytes: Buffer.byteLength(JSON.stringify(captured.manifests.at(-1))),
            };
          }
        }
      }
      output.results.push(result);
      await client.end();
    }
  } finally {
    await new Promise((resolvePromise) => proxy.close(resolvePromise));
  }
}

async function gitDescription() {
  try {
    const head = await run(["git", "rev-parse", "--short", "HEAD"]);
    const dirty = await run(["git", "status", "--porcelain", "--", "src/server/console/pages"]);
    return `${head.trim()}${dirty.trim() ? "+changes" : ""}`;
  } catch {
    return "unknown";
  }
}

const sha256OfFile = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");
const output: BenchOutput = {
  label: args.label,
  postgres: pgVersion,
  loadAverage: loadavg(),
  git: await gitDescription(),
  files: {
    script: await sha256OfFile(import.meta.path),
    helper: await sha256OfFile(resolve(import.meta.dir, "../src/server/console/pages/publish-scale.test-helpers.ts")),
  },
  results: [],
  equivalence: {},
};
try {
  for (const routeCount of args.routes) {
    for (const rttMs of args.rtts) {
      await runScenarios(routeCount, rttMs, output);
      console.error(`done routes=${routeCount} rtt=${rttMs}ms`);
    }
  }
  if (args.out) {
    await mkdir(dirname(args.out), { recursive: true });
    await writeFile(args.out, JSON.stringify(output, null, 2));
  }
  console.log(JSON.stringify({ label: output.label, git: output.git, postgres: output.postgres, out: args.out }));
} finally {
  await run([join(bin, "pg_ctl"), "-D", data, "-m", "immediate", "stop"]).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
}
process.exit(0);
