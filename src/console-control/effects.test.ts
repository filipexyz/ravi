import "reflect-metadata";
import { afterEach, expect, spyOn, test } from "bun:test";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { AgentsCommands } from "../cli/commands/agents.js";
import { ChatsCommands } from "../cli/commands/chats.js";
import { DecisionsCommands } from "../cli/commands/decisions.js";
import { RoutesCommands } from "../cli/commands/instances.js";
import { SessionCommands } from "../cli/commands/sessions.js";
import { TaskCommands } from "../cli/commands/tasks.js";
import { buildRegistry } from "../cli/registry-snapshot.js";
import * as nats from "../nats.js";
import { saveSessionAdapter } from "../adapters/adapter-db.js";
import { SessionAdapterDefinitionSchema } from "../adapters/types.js";
import { createRuntimeContext } from "../runtime/context-registry.js";
import { createGatewayHandlerContext, handleGatewayRequest } from "../sdk/gateway/server.js";
import { getDb } from "../router/router-db.js";
import { getOrCreateSession } from "../router/sessions.js";
import { getRaviStateDir } from "../utils/paths.js";
import { issueConsoleControl, loginBinding, revokeConsoleControl } from "./credential.js";
import { consoleControlRefusal } from "./eligibility.js";

const gateway = createGatewayHandlerContext({
  registry: buildRegistry([
    AgentsCommands,
    ChatsCommands,
    DecisionsCommands,
    RoutesCommands,
    SessionCommands,
    TaskCommands,
  ]),
});

afterEach(() => {
  revokeConsoleControl();
});

/**
 * Every table except the migration markers of `router_meta`. In the context registry only `last_used_at` is left out:
 * authenticating a key touches it by design; creating, revoking or changing a context still counts. A table created
 * empty by a lazy schema initializer is not a change; any row is.
 */
function databaseSnapshot(): Map<string, string> {
  const db = getDb();
  const tables = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'router_meta' ORDER BY name",
    )
    .all();
  const snapshot = new Map<string, string>();
  for (const { name } of tables) {
    const rows = db.query(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all() as Record<string, unknown>[];
    snapshot.set(
      name,
      JSON.stringify(
        name === "contexts" ? rows.map(({ last_used_at: _touchedByAuthentication, ...row }) => row) : rows,
      ),
    );
  }
  return snapshot;
}

/** Tables whose rows changed between two snapshots; a table that appeared empty does not count. */
function changedTables(before: Map<string, string>, after: Map<string, string>): string[] {
  const changed: string[] = [];
  for (const [name, rows] of after) {
    const previous = before.get(name);
    if (previous === undefined ? rows !== "[]" : previous !== rows) changed.push(name);
  }
  return changed;
}

/** Every file of the state directory, its size and mtime, except the router database and its journal. */
function filesSnapshot(): string {
  const root = getRaviStateDir();
  const rows: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (!/ravi\.db(-wal|-shm)?$/.test(entry.name)) {
        const stat = statSync(path);
        rows.push(`${path} ${stat.size} ${stat.mtimeMs}`);
      }
    }
  };
  walk(root);
  return rows.sort().join("\n");
}

test("every allowed read changes nothing, returns no seeded secret and publishes only its audit, through the real gateway", async () => {
  getOrCreateSession("agent:main:effects-probe", "main", "/tmp", { name: "effects-probe" });
  // Secrets seeded where the state keeps them: another context's key, and an adapter's configured environment value.
  const otherKey = createRuntimeContext({
    kind: "agent-runtime",
    agentId: "main",
    capabilities: [],
    ttlMs: 60_000,
  }).contextKey;
  const adapterSecret = "sentinel-adapter-secret-4c1d";
  saveSessionAdapter({
    adapterId: "effects-probe-adapter",
    definition: SessionAdapterDefinitionSchema.parse({
      name: "effects-probe-adapter",
      lifecycle: { start: { command: "bun", args: [], env: { allow: [], set: { PROBE_TOKEN: adapterSecret } } } },
      bindings: {
        sessionKey: "agent:main:effects-probe",
        sessionName: "effects-probe",
        agentId: "main",
        context: { cliName: "effects-probe", kind: "cli-runtime", capabilities: [] },
      },
    }),
  });
  const issued = issueConsoleControl(
    "terminal:test",
    loginBinding({
      version: 1,
      consoleUrl: "https://console.example.test",
      installationId: "inst-1",
      accessToken: "t",
      refreshToken: "r",
      accessTokenExpiresAt: null,
      scopes: [],
      createdAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-30T00:00:00.000Z",
    }),
  );
  const allowed = [...gateway.table.byPath.entries()].filter(([, cmd]) => consoleControlRefusal(cmd) === null);
  expect(allowed.map(([, cmd]) => cmd.fullName).sort()).toEqual([
    "agents.list",
    "chats.list",
    "routes.list",
    "sessions.list",
  ]);
  const published: string[] = [];
  // Both ways code publishes: the `publish` export and the `nats.emit` object the audit uses.
  const record = async (topic: string) => {
    published.push(topic);
  };
  const publishSpy = spyOn(nats, "publish").mockImplementation(record);
  const emitSpy = spyOn(nats.nats, "emit").mockImplementation(record);
  try {
    for (const [path, cmd] of allowed) {
      published.length = 0;
      const beforeDb = databaseSnapshot();
      const beforeFiles = filesSnapshot();
      const response = await handleGatewayRequest(
        new Request(`http://ravi.internal${path}`, {
          method: "POST",
          headers: { authorization: `Bearer ${issued.contextKey}`, "content-type": "application/json" },
          body: "{}",
        }),
        gateway,
      );
      const body = (await response?.text()) ?? "";
      expect([cmd.fullName, response?.status]).toEqual([cmd.fullName, 200]);
      expect([cmd.fullName, body.includes(issued.contextKey)]).toEqual([cmd.fullName, false]);
      expect([cmd.fullName, changedTables(beforeDb, databaseSnapshot())]).toEqual([cmd.fullName, []]);
      expect([cmd.fullName, filesSnapshot()]).toEqual([cmd.fullName, beforeFiles]);
      for (const secret of [otherKey, adapterSecret])
        expect([cmd.fullName, body.includes(secret)]).toEqual([cmd.fullName, false]);
      // The only event is the command's own audit; no trigger reacts to it (next test).
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect([cmd.fullName, published]).toEqual([cmd.fullName, [`ravi._cli.cli.${cmd.fullName}`]]);
    }
  } finally {
    publishSpy.mockRestore();
    emitSpy.mockRestore();
  }
});

test("a command run under the control key is audited, and no trigger turns its audit event into agent work", async () => {
  const { dispatch } = await import("../sdk/gateway/dispatcher.js");
  const { buildCliAuditPayload } = await import("../cli/audit.js");
  const { isTriggerOriginatedEvent } = await import("../triggers/runner.js");
  const { dbGetContext } = await import("../router/router-db.js");
  const issued = issueConsoleControl(
    "terminal:test",
    loginBinding({
      version: 1,
      consoleUrl: "https://console.example.test",
      installationId: "inst-1",
      accessToken: "t",
      refreshToken: "r",
      accessTokenExpiresAt: null,
      scopes: [],
      createdAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-30T00:00:00.000Z",
    }),
  );
  const record = dbGetContext(issued.contextId)!;
  const cmd = gateway.table.byPath.get("/api/v1/sessions/list")!;
  // The payload the real audit emitter publishes, not one built here: the dispatcher has to forward the origin.
  const published: Array<{ topic: string; payload: Record<string, unknown> }> = [];
  const capture = async (topic: string, payload: Record<string, unknown>) => {
    published.push({ topic, payload });
  };
  const publishSpy = spyOn(nats, "publish").mockImplementation(capture as never);
  const emitSpy = spyOn(nats.nats, "emit").mockImplementation(capture as never);
  try {
    await dispatch(cmd, {}, { agentId: record.agentId, context: record } as never, { contextRecord: record });
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    publishSpy.mockRestore();
    emitSpy.mockRestore();
  }
  const audit = published.filter((event) => event.topic === "ravi._cli.cli.sessions.list");
  expect(audit).toHaveLength(1);
  expect(audit[0]!.payload).toEqual(
    expect.objectContaining({
      contextId: issued.contextId,
      _turnProvenance: expect.objectContaining({ origin: "console-control" }),
    }),
  );
  expect(isTriggerOriginatedEvent(audit[0]!.topic, audit[0]!.payload)).toBe(true);
  // Control: the same audit event from the operator still reaches triggers.
  expect(
    isTriggerOriginatedEvent("ravi._cli.cli.sessions.list", buildCliAuditPayload({ group: "sessions", name: "list" })),
  ).toBe(false);
});

test("no read on the list reaches the task schema: on a fresh database, in a process of its own, no task table appears", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { spawnSync } = await import("node:child_process");
  const fresh = mkdtempSync(join(tmpdir(), "ravi-console-reads-"));
  try {
    const run = spawnSync(process.execPath, ["--no-env-file", join(import.meta.dir, "fixtures/reads-task-schema.ts")], {
      env: { PATH: process.env.PATH, HOME: fresh, TMPDIR: fresh, RAVI_STATE_DIR: fresh, NATS_URL: "disabled" },
      encoding: "utf8",
      timeout: 60_000,
    });
    const line = run.stdout.split("\n").find((entry) => entry.startsWith("RESULT "));
    expect([run.status, line === undefined ? run.stderr.slice(-2000) : "ok"]).toEqual([0, "ok"]);
    const result = JSON.parse(line!.slice("RESULT ".length)) as Array<{
      read: string;
      status: number;
      taskTables: string[];
    }>;
    expect(result[0]!.read).toBe("(before)");
    expect(
      result
        .slice(1)
        .map((entry) => entry.read)
        .sort(),
    ).toEqual(["agents.list", "chats.list", "routes.list", "sessions.list"]);
    for (const entry of result) {
      if (entry.read !== "(before)") expect([entry.read, entry.status]).toEqual([entry.read, 200]);
      expect([entry.read, entry.taskTables]).toEqual([entry.read, []]);
    }
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
}, 90_000);
