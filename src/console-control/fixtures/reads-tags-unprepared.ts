/**
 * Inert test executable for `effects.test.ts`: a daemon whose boot did not prepare the tag store. In a process of its
 * own, on the fresh state directory it is given, it leaves a legacy tag table (the shape a tag migration rewrites),
 * turns control on and runs every read under the control key, with and without the `tag` filter. It prints the state
 * of the tag store (schema, migration marker, definitions, events) before and after, and each answer. The tag store is
 * then prepared, as the boot does, and the reads run again.
 */
import "reflect-metadata";
import { AgentsCommands } from "../../cli/commands/agents.js";
import { ChatsCommands } from "../../cli/commands/chats.js";
import { RoutesCommands } from "../../cli/commands/instances.js";
import { SessionCommands } from "../../cli/commands/sessions.js";
import { buildRegistry } from "../../cli/registry-snapshot.js";
import { getDb } from "../../router/router-db.js";
import { createGatewayHandlerContext, handleGatewayRequest } from "../../sdk/gateway/server.js";
import { ensureTagSchema, isTagSchemaReady } from "../../tags/tag-db.js";
import { issueConsoleControl, loginBinding, revokeConsoleControl } from "../credential.js";
import { consoleControlRefusal } from "../eligibility.js";

// The stores the daemon prepares in `initializeRuntimeState`; the tag store is prepared later, and here it was not.
await (await import("../../db/runtime-state.js")).initializeRuntimeState();
const db = getDb();
// A legacy tag table: a tag migration adds columns and writes its marker.
db.exec(`CREATE TABLE IF NOT EXISTS tag_definitions (
  id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, label TEXT NOT NULL, description TEXT,
  kind TEXT NOT NULL DEFAULT 'user', metadata_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
db.query(
  "INSERT OR IGNORE INTO tag_definitions (id, slug, label, kind, metadata_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
).run("tag-legacy", "legacy-probe", "Legacy probe", "system", JSON.stringify({ permissions: ["view:agents:*"] }), 1, 1);

const tagState = () => {
  const tables = db
    .query<{ name: string; sql: string | null }, []>(
      "SELECT name, sql FROM sqlite_master WHERE name LIKE 'tag%' OR name LIKE 'idx_tag%' ORDER BY name",
    )
    .all();
  const columns = db
    .query<{ name: string }, []>("PRAGMA table_info(tag_definitions)")
    .all()
    .map((row) => row.name);
  const marker = db
    .query("SELECT key, value FROM router_meta WHERE key LIKE '%permission%tag%' OR key LIKE '%tag%'")
    .all();
  const definitions = db.query("SELECT * FROM tag_definitions ORDER BY id").all();
  const events = tables.some((table) => table.name === "tag_events")
    ? db.query("SELECT * FROM tag_events ORDER BY id").all()
    : null;
  return JSON.stringify({ tables, columns, marker, definitions, events });
};

const gateway = createGatewayHandlerContext({
  registry: buildRegistry([AgentsCommands, ChatsCommands, RoutesCommands, SessionCommands]),
});
const issued = issueConsoleControl(
  "terminal:fixture",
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
const reads = async () => {
  const out: Array<{ read: string; body: string; status: number; answer: string }> = [];
  for (const [path, cmd] of gateway.table.byPath.entries()) {
    if (consoleControlRefusal(cmd) !== null) continue;
    for (const body of cmd.fullName === "chats.list" ? ["{}"] : ["{}", JSON.stringify({ tag: "legacy-probe" })]) {
      const response = await handleGatewayRequest(
        new Request(`http://ravi.internal${path}`, {
          method: "POST",
          headers: { authorization: `Bearer ${issued.contextKey}`, "content-type": "application/json" },
          body,
        }),
        gateway,
      );
      out.push({ read: cmd.fullName, body, status: response?.status ?? 0, answer: (await response?.text()) ?? "" });
    }
  }
  return out;
};

const readyBefore = isTagSchemaReady();
const before = tagState();
const unprepared = await reads();
const after = tagState();
ensureTagSchema();
const prepared = await reads();
revokeConsoleControl();
process.stdout.write(
  `RESULT ${JSON.stringify({ readyBefore, before, after, unprepared, prepared: prepared.map((r) => [r.read, r.body, r.status]) })}\n`,
);
process.exit(0);
