import "reflect-metadata";
import { beforeAll, afterEach, expect, spyOn, test } from "bun:test";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { AgentsCommands } from "../cli/commands/agents.js";
import { ChatReadingListCommands, ChatsCommands } from "../cli/commands/chats.js";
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
import { ensureTagSchema } from "../tags/tag-db.js";
import {
  dbCreateAgent,
  dbCreateRoute,
  dbUpsertChat,
  dbUpsertChatMessage,
  dbUpsertInstance,
  getDb,
} from "../router/router-db.js";
import { getOrCreateSession } from "../router/sessions.js";
import { getRaviStateDir } from "../utils/paths.js";
import { issueConsoleControl, loginBinding, revokeConsoleControl } from "./credential.js";
import { CONSOLE_CONTROL_READS, consoleControlRefusal } from "./eligibility.js";
import { projectReadAnswer } from "./reads.js";

const gateway = createGatewayHandlerContext({
  registry: buildRegistry([
    AgentsCommands,
    ChatsCommands,
    ChatReadingListCommands,
    DecisionsCommands,
    RoutesCommands,
    SessionCommands,
    TaskCommands,
  ]),
});

// The daemon prepares the tag store at boot, before the relay or the gateway serve a control read.
beforeAll(() => {
  ensureTagSchema();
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

const LOGIN = {
  version: 1 as const,
  consoleUrl: "https://console.example.test",
  installationId: "inst-1",
  accessToken: "t",
  refreshToken: "r",
  accessTokenExpiresAt: null,
  scopes: [],
  createdAt: "2026-12-30T00:00:00.000Z",
  updatedAt: "2026-12-30T00:00:00.000Z",
};
const PROMPT_SENTINEL = "sentinel-agent-prompt-7a2e";
const MESSAGE_SENTINEL = "https://chat.whatsapp.com/SentinelEffects7a2e";

/**
 * A state with a row in every table a listed read reads, and secrets where the state keeps them. Synthetic only.
 * Returns what each read must give back (an id of the seeded row) and the secrets that must never come back.
 */
async function seedState(): Promise<{ secrets: string[]; expected: Record<string, string> }> {
  // The stores the daemon prepares at boot, before its gateway and the relay serve: the reads run on a prepared state,
  // as they do in production.
  await (await import("../db/runtime-state.js")).initializeRuntimeState();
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
  dbCreateAgent({ id: "effects-agent", cwd: "/tmp/effects-agent", systemPromptAppend: PROMPT_SENTINEL });
  dbUpsertInstance({ name: "effects-inst", channel: "whatsapp", agent: "main" });
  dbCreateRoute({ pattern: "effects-route-*", accountId: "effects-inst", agent: "main", channel: "whatsapp" });
  const chat = dbUpsertChat({
    channel: "whatsapp",
    instanceId: "effects-inst",
    platformChatId: "effects-probe@g.us",
    chatType: "group",
    title: `group ${MESSAGE_SENTINEL}`,
    rawProvenance: { provider: "omni", rawChatId: "effects-probe@g.us" },
  });
  dbUpsertChatMessage({
    chatId: chat.id,
    channel: "whatsapp",
    instanceId: "effects-inst",
    providerMessageId: "effects-probe-1",
    rawChatId: "effects-probe@g.us",
    actorType: "contact",
    contactId: "contact_effects_probe",
    content: { type: "text", text: `join ${MESSAGE_SENTINEL}` },
    providerTimestamp: 1_700_000_000_000,
    ingestedAt: 1_700_000_000_100,
  });
  return {
    secrets: [otherKey, adapterSecret],
    expected: {
      "agents.list": "effects-agent",
      "chats.list": chat.id,
      "routes.list": "effects-route-*",
      "sessions.list": "effects-probe",
    },
  };
}

/** Every input key the contract admits, set to a value of the seeded state: the reads run with their filters too. */
const FULL_FILTERS: Record<string, Record<string, string | boolean>> = {
  "agents.list": { limit: "5", offset: "0", tag: "effects-tag" },
  "chats.list": {
    limit: "5",
    offset: "0",
    agent: "main",
    type: "group",
    channel: "whatsapp",
    instance: "effects-inst",
  },
  "routes.list": { name: "effects-inst", limit: "5", offset: "0", tag: "effects-tag" },
  "sessions.list": { limit: "5", offset: "0", tag: "effects-tag", ephemeral: true, agent: "main" },
};

async function runRead(path: string, key: string, body: string): Promise<{ status: number; body: string }> {
  const response = await handleGatewayRequest(
    new Request(`http://ravi.internal${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body,
    }),
    gateway,
  );
  return { status: response?.status ?? 0, body: (await response?.text()) ?? "" };
}

test("every allowed read, on populated tables and with every filter its contract admits, changes nothing, returns no seeded secret and publishes only its audit, through the real gateway", async () => {
  const { secrets, expected } = await seedState();
  const issued = issueConsoleControl("terminal:test", loginBinding(LOGIN));
  const allowed = [...gateway.table.byPath.entries()].filter(([, cmd]) => consoleControlRefusal(cmd) === null);
  expect(allowed.map(([, cmd]) => cmd.fullName).sort()).toEqual([
    "agents.list",
    "chats.list",
    "routes.list",
    "sessions.list",
  ]);
  // Every input key the contract admits is exercised.
  for (const [name, read] of Object.entries(CONSOLE_CONTROL_READS))
    expect([name, Object.keys(FULL_FILTERS[name] ?? {}).sort()]).toEqual([name, [...read.input].sort()]);
  const published: string[] = [];
  // Both ways code publishes: the `publish` export and the `nats.emit` object the audit uses.
  const record = async (topic: string) => {
    published.push(topic);
  };
  const publishSpy = spyOn(nats, "publish").mockImplementation(record);
  const emitSpy = spyOn(nats.nats, "emit").mockImplementation(record);
  try {
    for (const [path, cmd] of allowed) {
      const name = cmd.fullName;
      for (const body of ["{}", JSON.stringify(FULL_FILTERS[name])]) {
        const label = `${name} ${body}`;
        published.length = 0;
        const beforeDb = databaseSnapshot();
        const beforeFiles = filesSnapshot();
        const answer = await runRead(path, issued.contextKey, body);
        expect([label, answer.status]).toEqual([label, 200]);
        expect([label, answer.body.includes(issued.contextKey)]).toEqual([label, false]);
        expect([label, changedTables(beforeDb, databaseSnapshot())]).toEqual([label, []]);
        expect([label, filesSnapshot()]).toEqual([label, beforeFiles]);
        for (const secret of secrets) expect([label, answer.body.includes(secret)]).toEqual([label, false]);
        // What leaves the host is the contract's cut: no prompt, no message text, no invite link.
        const relayed = projectReadAnswer(CONSOLE_CONTROL_READS[name]!, answer.status, answer.body);
        for (const sentinel of [PROMPT_SENTINEL, MESSAGE_SENTINEL, ...secrets])
          expect([label, relayed.body.includes(sentinel)]).toEqual([label, false]);
        // Positive: on the unfiltered read the seeded row does come back, so an empty answer cannot pass for clean.
        if (body === "{}") expect([label, relayed.body.includes(expected[name]!)]).toEqual([label, true]);
        // The only event is the command's own audit; no trigger reacts to it (next test).
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect([label, published]).toEqual([label, [`ravi._cli.cli.${name}`]]);
      }
    }
  } finally {
    publishSpy.mockRestore();
    emitSpy.mockRestore();
  }
});

test("control: the same comparison catches a command that writes, run through the same gateway", async () => {
  await (await import("../db/runtime-state.js")).initializeRuntimeState();
  const admin = createRuntimeContext({
    kind: "agent-runtime",
    agentId: "main",
    capabilities: [{ permission: "admin", objectType: "system", objectId: "*", source: "test:effects-control" }],
    ttlMs: 60_000,
  }).contextKey;
  // A known write that needs no live daemon: creating a chat reading list.
  const path = [...gateway.table.byPath.entries()].find(([, cmd]) => cmd.fullName === "chats.lists.create")?.[0];
  expect(path).toBeDefined();
  const beforeDb = databaseSnapshot();
  const answer = await runRead(path!, admin, JSON.stringify({ name: "effects-control-list" }));
  expect([answer.status, answer.body.slice(0, 300)]).toEqual([200, expect.any(String)]);
  // The very comparison the reads pass is the one that catches this write.
  expect(changedTables(beforeDb, databaseSnapshot())).toEqual(["chat_reading_lists"]);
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

test("a daemon whose boot did not prepare the tag store: control reads refuse and leave the tag store as it was", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { spawnSync } = await import("node:child_process");
  const fresh = mkdtempSync(join(tmpdir(), "ravi-console-tags-"));
  try {
    const run = spawnSync(
      process.execPath,
      ["--no-env-file", join(import.meta.dir, "fixtures/reads-tags-unprepared.ts")],
      {
        env: { PATH: process.env.PATH, HOME: fresh, TMPDIR: fresh, RAVI_STATE_DIR: fresh, NATS_URL: "disabled" },
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    const line = run.stdout.split("\n").find((entry) => entry.startsWith("RESULT "));
    expect([run.status, line === undefined ? run.stderr.slice(-2000) : "ok"]).toEqual([0, "ok"]);
    const result = JSON.parse(line!.slice("RESULT ".length)) as {
      readyBefore: boolean;
      before: string;
      after: string;
      unprepared: Array<{ read: string; body: string; status: number; answer: string }>;
      prepared: Array<[string, string, number]>;
    };
    expect(result.readyBefore).toBe(false);
    // Every read, with and without the tag filter, is refused, and the tag store (schema, marker, definitions,
    // events) is byte for byte what it was.
    expect(result.unprepared.length).toBe(7);
    for (const entry of result.unprepared)
      expect([entry.read, entry.body, entry.status, entry.answer]).toEqual([
        entry.read,
        entry.body,
        503,
        JSON.stringify({ success: false, error: { code: "STATE_NOT_READY" } }),
      ]);
    expect(result.after).toBe(result.before);
    // Once the store is prepared (the boot's step), the same reads answer.
    for (const [read, body, status] of result.prepared) expect([read, body, status]).toEqual([read, body, 200]);
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
}, 90_000);
