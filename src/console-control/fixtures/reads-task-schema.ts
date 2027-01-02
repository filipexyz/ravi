/**
 * Inert test executable for `effects.test.ts`: in a process of its own, on the fresh state directory it is given, it
 * turns control on and runs every read on the Console control list through the real gateway. It prints, after each
 * read, the tables of the task schema that exist. The task schema is prepared once per process and database; a read
 * that reached it would create those tables here.
 */
import "reflect-metadata";
import { AgentsCommands } from "../../cli/commands/agents.js";
import { ChatsCommands } from "../../cli/commands/chats.js";
import { DecisionsCommands } from "../../cli/commands/decisions.js";
import { RoutesCommands } from "../../cli/commands/instances.js";
import { SessionCommands } from "../../cli/commands/sessions.js";
import { buildRegistry } from "../../cli/registry-snapshot.js";
import { TaskCommands } from "../../cli/commands/tasks.js";
import { getDb } from "../../router/router-db.js";
import { createGatewayHandlerContext, handleGatewayRequest } from "../../sdk/gateway/server.js";
import { issueConsoleControl, loginBinding, revokeConsoleControl } from "../credential.js";
import { consoleControlRefusal } from "../eligibility.js";

const TASK_SCHEMA_TABLES = [
  "tasks",
  "task_assignments",
  "task_events",
  "task_comments",
  "task_dependencies",
  "task_launch_plans",
];
const taskTables = () =>
  getDb()
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((row) => row.name)
    .filter((name) => TASK_SCHEMA_TABLES.includes(name));

// The stores the daemon prepares at boot, before the gateway and the relay serve: task tables are not among them.
await (await import("../../db/runtime-state.js")).initializeRuntimeState();
// And the tag store, which the daemon prepares before the relay starts.
(await import("../../tags/tag-db.js")).ensureTagSchema();

const gateway = createGatewayHandlerContext({
  // Task and decision commands are registered too: if either came back on the list, it would run here and be caught.
  registry: buildRegistry([
    AgentsCommands,
    ChatsCommands,
    DecisionsCommands,
    RoutesCommands,
    SessionCommands,
    TaskCommands,
  ]),
});
const result: Array<{ read: string; status: number; taskTables: string[] }> = [
  { read: "(before)", status: 0, taskTables: taskTables() },
];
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
for (const [path, cmd] of gateway.table.byPath.entries()) {
  if (consoleControlRefusal(cmd) !== null) continue;
  const response = await handleGatewayRequest(
    new Request(`http://ravi.internal${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${issued.contextKey}`, "content-type": "application/json" },
      body: "{}",
    }),
    gateway,
  );
  result.push({ read: cmd.fullName, status: response?.status ?? 0, taskTables: taskTables() });
}
revokeConsoleControl();
process.stdout.write(`RESULT ${JSON.stringify(result)}\n`);
process.exit(0);
