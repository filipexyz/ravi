import "reflect-metadata";
import { afterEach, expect, test } from "bun:test";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { AgentsCommands } from "../cli/commands/agents.js";
import { ChatsCommands } from "../cli/commands/chats.js";
import { CronCommands } from "../cli/commands/cron.js";
import { DecisionsCommands } from "../cli/commands/decisions.js";
import { SessionCommands } from "../cli/commands/sessions.js";
import { TaskCommands } from "../cli/commands/tasks.js";
import { TriggersCommands } from "../cli/commands/triggers.js";
import { buildRegistry } from "../cli/registry-snapshot.js";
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
    CronCommands,
    DecisionsCommands,
    SessionCommands,
    TaskCommands,
    TriggersCommands,
  ]),
});

afterEach(() => {
  revokeConsoleControl();
});

/**
 * Every table except the context registry (a resolved key touches `last_used_at` by design) and the migration markers
 * of `router_meta`. A table created empty by a lazy schema initializer is not a change; any row is.
 */
function databaseSnapshot(): Map<string, string> {
  const db = getDb();
  const tables = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('contexts', 'router_meta') ORDER BY name",
    )
    .all();
  const snapshot = new Map<string, string>();
  for (const { name } of tables) {
    snapshot.set(name, JSON.stringify(db.query(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()));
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

test("every allowed read changes nothing through the real gateway under the control key", async () => {
  getOrCreateSession("agent:main:effects-probe", "main", "/tmp", { name: "effects-probe" });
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
    "cron.list",
    "decisions.list",
    "sessions.list",
    "tasks.list",
    "triggers.list",
  ]);
  for (const [path, cmd] of allowed) {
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
  const events: Array<{ fromConsoleControl?: boolean; contextId: string | null }> = [];
  await dispatch(cmd, {}, { agentId: record.agentId, context: record } as never, {
    contextRecord: record,
    emitAudit: (event) => {
      events.push(event);
    },
  });
  expect(events).toEqual([expect.objectContaining({ fromConsoleControl: true, contextId: issued.contextId })]);
  const payload = buildCliAuditPayload({ group: "sessions", name: "list", fromConsoleControl: true });
  expect(isTriggerOriginatedEvent("ravi._cli.cli.sessions.list", payload)).toBe(true);
  // Control: the same audit event from the operator still reaches triggers.
  expect(
    isTriggerOriginatedEvent("ravi._cli.cli.sessions.list", buildCliAuditPayload({ group: "sessions", name: "list" })),
  ).toBe(false);
});
