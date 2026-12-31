import "reflect-metadata";
import { beforeAll, afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { AgentsCommands } from "../cli/commands/agents.js";
import { BridgeCommands } from "../cli/commands/bridge.js";
import { ChatsCommands } from "../cli/commands/chats.js";
import { ContactsCommands } from "../cli/commands/contacts.js";
import { ContextCommands, ContextCredentialsCommands } from "../cli/commands/context.js";
import { DaemonCommands } from "../cli/commands/daemon.js";
import { JobsCommands } from "../cli/commands/jobs.js";
import { OwnerCommands } from "../cli/commands/owner.js";
import { PermissionsCommands } from "../cli/commands/permissions.js";
import { RuntimeCredentialsCommands } from "../cli/commands/runtime-credentials.js";
import { SessionCommands } from "../cli/commands/sessions.js";
import { TagCommands } from "../cli/commands/tags.js";
import { ToolsCommands } from "../cli/commands/tools.js";
import { buildRegistry } from "../cli/registry-snapshot.js";
import { createGatewayHandlerContext, handleGatewayRequest } from "../sdk/gateway/server.js";
import { ensureTagSchema } from "../tags/tag-db.js";
import { dbListContexts } from "../router/router-db.js";
import type { CloudCredentials } from "../cloud-auth/types.js";
import {
  CONSOLE_CONTROL_KIND,
  consoleControlPath,
  issueConsoleControl,
  liveConsoleControl,
  loginBinding,
  readConsoleControl,
  revokeConsoleControl,
  type ConsoleControlState,
} from "./credential.js";
import {
  ConsoleGatewayRelay,
  RELAY_CALL_MAX_AGE_MS,
  RELAY_MAX_ANSWER,
  RELAY_MAX_GATEWAY_ANSWER,
  refuseRelayCall,
  staleRelayCall,
  type ConsoleRelayLink,
  type RelayAnswer,
  type RelayCall,
} from "./relay.js";

const gateway = createGatewayHandlerContext({
  registry: buildRegistry([
    AgentsCommands,
    ChatsCommands,
    ContextCommands,
    ContextCredentialsCommands,
    SessionCommands,
    ToolsCommands,
    BridgeCommands,
    ContactsCommands,
    DaemonCommands,
    JobsCommands,
    OwnerCommands,
    PermissionsCommands,
    RuntimeCredentialsCommands,
    TagCommands,
  ]),
});
const lookup = (pathname: string) => gateway.table.byPath.get(pathname);
const dispatch = async (request: Request) =>
  (await handleGatewayRequest(request, gateway)) ?? new Response("{}", { status: 404 });

const login = (fields: Partial<CloudCredentials> = {}): CloudCredentials => ({
  version: 1,
  consoleUrl: "https://console.example.test",
  installationId: "inst-1",
  accessToken: "t",
  refreshToken: "r",
  accessTokenExpiresAt: null,
  scopes: [],
  organization: { id: "org-1" } as CloudCredentials["organization"],
  user: { id: "user-1" },
  loginId: "login-1",
  createdAt: "2026-12-30T00:00:00.000Z",
  updatedAt: "2026-12-30T00:00:00.000Z",
  ...fields,
});
let currentLogin: CloudCredentials | null = login();
const live = () => liveConsoleControl(() => currentLogin);
const issue = () => issueConsoleControl("terminal:test", loginBinding(login()));

class FakeLink implements ConsoleRelayLink {
  asked: string[] = [];
  answers: { id: string; answer: RelayAnswer }[] = [];
  constructor(
    private readonly queue: ((controlId: string, generation: number) => RelayCall)[],
    private readonly beforeReturn?: () => void,
  ) {}
  generations: number[] = [];
  async next(_signal: AbortSignal, controlId: string, generation: number): Promise<RelayCall | null> {
    this.asked.push(controlId);
    this.generations.push(generation);
    const make = this.queue.shift();
    if (!make) return null;
    const call = make(controlId, generation);
    this.beforeReturn?.();
    return call;
  }
  async answer(id: string, answer: RelayAnswer) {
    this.answers.push({ id, answer });
  }
}
const call =
  (path: string, fields: Partial<RelayCall> = {}) =>
  (controlId: string, generation = 1): RelayCall => ({
    id: "c1",
    controlId,
    generation,
    createdAt: Date.now(),
    method: "POST",
    path,
    body: "{}",
    member: "m1",
    ...fields,
  });
const whoami = call("/api/v1/sessions/list");
const step = (relay: ConsoleGatewayRelay) => relay.step(new AbortController().signal);

/** The agent row's `defaults` as a fresh connection reads it from the file: null when there is no row, "" when unset. */
function onDisk(id: string): string | null {
  const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
  const { getRaviDbPath } = require("../router/router-db.js") as typeof import("../router/router-db.js");
  const db = new Database(getRaviDbPath(), { readonly: true });
  try {
    const row = db.query<{ defaults: string | null }, [string]>("SELECT defaults FROM agents WHERE id = ?").get(id);
    return row ? (row.defaults ?? "") : null;
  } finally {
    db.close();
  }
}

// The daemon prepares the tag store at boot, before the relay or the gateway serve a control read.
beforeAll(() => {
  ensureTagSchema();
});

afterEach(() => {
  currentLogin = login();
  revokeConsoleControl();
});

test("without control on, the relay never asks the Console", async () => {
  const link = new FakeLink([whoami]);
  expect(await step(new ConsoleGatewayRelay(link, dispatch, lookup, live))).toBe("off");
  expect(link.asked).toEqual([]);
});

test("on: the credential is a 0600 local file and a Console call runs in the gateway with it", async () => {
  const issued = issue();
  expect(statSync(consoleControlPath()).mode & 0o777).toBe(0o600);
  const link = new FakeLink([whoami]);
  const seen: string[] = [];
  const recording = async (request: Request) => {
    seen.push(request.headers.get("authorization") ?? "");
    return dispatch(request);
  };
  expect(await step(new ConsoleGatewayRelay(link, recording, lookup, live))).toBe("answered");
  expect(link.asked).toEqual([issued.contextId]);
  const [{ id, answer }] = link.answers;
  expect(id).toBe("c1");
  // The gateway accepted the control credential (a revoked one gets 401, see below), and it was the only authority.
  expect(answer.status).toBe(200);
  expect(seen).toEqual([`Bearer ${issued.contextKey}`]);
  // The key itself never goes back to the Console.
  expect(answer.body).not.toContain(issued.contextKey);
  // A technical identity of its own, never the local operator nor `bootstrap` (whose relays count as the owner's).
  expect(dbListContexts({ kind: CONSOLE_CONTROL_KIND, includeInactive: false })[0]!.agentId).toBe("console-control");
});

test("off revokes the credential and its lineage, and the old key is refused by the gateway itself", async () => {
  const issued = issue();
  revokeConsoleControl();
  expect(readConsoleControl()).toBeNull();
  expect(existsSync(consoleControlPath())).toBe(false);
  expect(dbListContexts({ kind: CONSOLE_CONTROL_KIND, includeInactive: false })).toEqual([]);
  const link = new FakeLink([whoami]);
  await step(new ConsoleGatewayRelay(link, dispatch, lookup, (): ConsoleControlState => issued));
  expect(link.answers[0]!.answer.status).toBe(401);
});

test("off during the Console's long poll drops the call that arrives with it: nothing dispatched, nothing sent back", async () => {
  issue();
  let dispatched = 0;
  const link = new FakeLink([whoami], () => revokeConsoleControl());
  const relay = new ConsoleGatewayRelay(
    link,
    async (request) => {
      dispatched += 1;
      return dispatch(request);
    },
    lookup,
    live,
  );
  expect(await step(relay)).toBe("cut");
  expect(dispatched).toBe(0);
  expect(link.answers).toEqual([]);
});

test("off while the relay waits cuts the wait itself", async () => {
  issue();
  let aborted = false;
  const waiting: ConsoleRelayLink = {
    next: (signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
        setTimeout(() => revokeConsoleControl(), 50);
      }),
    answer: async () => {
      throw new Error("no answer may be sent");
    },
  };
  expect(await step(new ConsoleGatewayRelay(waiting, dispatch, lookup, live))).toBe("cut");
  expect(aborted).toBe(true);
});

test("a logout or a different Console login ends control; a renewal of the same login does not", () => {
  issue();
  currentLogin = login({ accessToken: "renewed", refreshToken: "renewed" });
  expect(live()).not.toBeNull();
  for (const other of [
    null,
    login({ loginId: "login-2" }),
    login({ user: { id: "user-2" } }),
    login({ installationId: "inst-2" }),
    login({ consoleUrl: "https://other.example.test" }),
  ]) {
    issue();
    currentLogin = other;
    expect(live()).toBeNull();
    expect(dbListContexts({ kind: CONSOLE_CONTROL_KIND, includeInactive: false })).toEqual([]);
  }
});

test("a call sent for an earlier control, or too old, never runs", async () => {
  issue();
  let dispatched = 0;
  const counting = async (request: Request) => {
    dispatched += 1;
    return dispatch(request);
  };
  const link = new FakeLink([
    () => whoami("ctx_earlier"),
    call("/api/v1/sessions/list", { createdAt: Date.now() - RELAY_CALL_MAX_AGE_MS - 1 }),
  ]);
  const relay = new ConsoleGatewayRelay(link, counting, lookup, live);
  await step(relay);
  await step(relay);
  expect(dispatched).toBe(0);
  expect(link.answers.map((a) => a.answer.status)).toEqual([409, 410]);
});

test("issuing again keeps one credential per installation", () => {
  const first = issue();
  const second = issue();
  expect(second.contextId).not.toBe(first.contextId);
  const ids = dbListContexts({ kind: CONSOLE_CONTROL_KIND, includeInactive: false }).map((c) => c.contextId);
  expect(ids).toEqual([second.contextId]);
});

test("what grants authority or runs arbitrary commands on the host is refused before dispatch; the rest passes", async () => {
  issue();
  const refused = [
    // B1: a command that runs another command by name
    call("/api/v1/tools/invoke", { body: JSON.stringify({ name: "jobs_run", args: "{}" }) }),
    // B2: reads that return keys
    call("/api/v1/context/credentials/list"),
    call("/api/v1/context/list"),
    call("/api/v1/context/whoami"),
    // B3 and the rest of authority that would outlive `off`
    call("/api/v1/agents/permissions"),
    call("/api/v1/agents/create"),
    call("/api/v1/permissions/allow"),
    call("/api/v1/permissions/list"),
    call("/api/v1/tags/set"),
    call("/api/v1/contacts/allow"),
    call("/api/v1/contacts/link"),
    call("/api/v1/contacts/merge"),
    call("/api/v1/owner/claim"),
    call("/api/v1/context/issue"),
    call("/api/v1/runtime/credentials/add"),
    // arbitrary execution on the host, and the daemon's lifecycle
    call("/api/v1/jobs/run"),
    call("/api/v1/jobs/list"),
    call("/api/v1/daemon/init-admin-key"),
    call("/api/v1/daemon/restart"),
    call("/api/v1/daemon/stop"),
  ];

  let dispatched = 0;
  const counting = async (request: Request) => {
    dispatched += 1;
    return dispatch(request);
  };
  const link = new FakeLink([...refused]);
  const relay = new ConsoleGatewayRelay(link, counting, lookup, live);
  for (const _ of refused) await step(relay);
  expect(dispatched).toBe(0);
  // Each refusal is the allowlist's, not a 404 or a malformed call.
  expect(
    link.answers.filter((a) => JSON.parse(a.answer.body).error?.code !== "CONSOLE_CONTROL_REFUSED").map((a) => a.id),
  ).toEqual([]);
  // Positive control: the same relay dispatches what the allowlist admits.
  for (const allowed of ["/api/v1/sessions/list", "/api/v1/agents/list"])
    expect([allowed, refuseRelayCall(call(allowed)("x"), lookup)]).toEqual([allowed, null]);
});

test("malformed calls never reach the gateway", async () => {
  issue();
  const malformed = [
    call("/api/v1/console/control"),
    call("/api/v1/../webhooks/x"),
    call("/other"),
    call("//api/v1/sessions/list"),
    call("/api/v1/sessions/list", { method: "GET" }),
    call("/api/v1/sessions/list", { body: "x".repeat(70_000) }),
    call("/api/v1/sessions/list", { method: "DELETE" as never }),
  ];
  let dispatched = 0;
  const link = new FakeLink([...malformed]);
  const relay = new ConsoleGatewayRelay(
    link,
    async (request) => {
      dispatched += 1;
      return dispatch(request);
    },
    lookup,
    live,
  );
  for (const _ of malformed) await step(relay);
  expect(dispatched).toBe(0);
  expect(link.answers.map((a) => a.answer.status)).toEqual([404, 400, 400, 400, 405, 413, 405]);
});

test("a gateway failure after dispatch is reported as possibly run, never retried", async () => {
  issue();
  let calls = 0;
  const link = new FakeLink([whoami]);
  const relay = new ConsoleGatewayRelay(
    link,
    async () => {
      calls += 1;
      throw new Error("boom");
    },
    lookup,
    live,
  );
  await step(relay);
  expect(calls).toBe(1);
  expect(link.answers[0]!.answer.status).toBe(503);
  expect(JSON.parse(link.answers[0]!.answer.body)).toMatchObject({ error: { code: "EXECUTION_UNKNOWN" } });
});

test("behind the allowlist, the control identity is still a remote caller: owner and operator-only guards refuse it", async () => {
  const { runWithContext } = await import("../cli/context.js");
  const { callerIsAgentOrRemote } = await import("../permissions/break-glass.js");
  const { resolveCronOwnerPrincipalForCurrentTurn } = await import("../link/connector-turn.js");
  const { dbGetContext } = await import("../router/router-db.js");
  const issued = issue();
  const record = dbGetContext(issued.contextId)!;
  const seen = runWithContext({ agentId: record.agentId, context: record, transport: "gateway" } as never, () => ({
    remote: callerIsAgentOrRemote(),
    cronOwner: resolveCronOwnerPrincipalForCurrentTurn(),
  }));
  expect(seen.remote).toBe(true);
  expect(seen.cronOwner).not.toBe("operator");
});

test("shell cron jobs and shell triggers never reach their handler with the control key", async () => {
  const { CronCommands } = await import("../cli/commands/cron.js");
  const { TriggersCommands } = await import("../cli/commands/triggers.js");
  const shellGateway = createGatewayHandlerContext({ registry: buildRegistry([CronCommands, TriggersCommands]) });
  const issued = issue();
  for (const [path, body, code] of [
    ["/api/v1/cron/add", { name: "x", every: "1h", shell: "true" }, "CONSOLE_CONTROL_REFUSED"],
    ["/api/v1/triggers/add", { name: "x", topic: "ravi.test", shell: "true" }, "CONSOLE_CONTROL_REFUSED"],
  ] as const) {
    const response = await handleGatewayRequest(
      new Request(`http://ravi.internal${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${issued.contextKey}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      shellGateway,
    );
    expect([path, response?.status === 200, (await response?.text()) ?? ""]).toEqual([
      path,
      false,
      expect.stringContaining(code),
    ]);
  }
});

test("the gateway itself holds the control key to the allowlist, without the relay", async () => {
  const issued = issue();
  const direct = async (path: string, body: unknown) =>
    handleGatewayRequest(
      new Request(`http://ravi.internal${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${issued.contextKey}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      gateway,
    );
  for (const [path, body] of [
    ["/api/v1/context/credentials/list", {}],
    ["/api/v1/tools/invoke", { name: "jobs_run", args: "{}" }],
    ["/api/v1/jobs/run", { command: ["true"] }],
    ["/api/v1/sessions/send", { nameOrKey: "main", prompt: "x" }],
    ["/api/v1/agents/permissions", { id: "main", profile: "explicit-only" }],
  ] as const) {
    const response = await direct(path, body);
    expect([path, response?.status]).toEqual([path, 403]);
    expect([path, (await response?.text()) ?? ""]).toEqual([path, expect.stringContaining("CONSOLE_CONTROL_REFUSED")]);
  }
  // The same key still runs what the allowlist admits.
  expect((await direct("/api/v1/sessions/list", {}))?.status).toBe(200);
});

test("off revokes every live control root and its children, without the file", async () => {
  const { issueRuntimeContext } = await import("../runtime/context-registry.js");
  const { dbGetContext } = await import("../router/router-db.js");
  const issued = issue();
  const child = issueRuntimeContext({
    parent: dbGetContext(issued.contextId)!,
    cliName: "child-of-control",
    capabilities: [],
  } as never);
  const { rmSync } = await import("node:fs");
  rmSync(consoleControlPath(), { force: true });
  expect(revokeConsoleControl()).toEqual([issued.contextId]);
  expect(dbListContexts({ kind: CONSOLE_CONTROL_KIND, includeInactive: false })).toEqual([]);
  expect(dbGetContext(child.contextId)?.revokedAt).toBeDefined();
});

test("a call carrying a working directory is refused by the gateway, and a binary answer is not relayed", async () => {
  issue();
  let calls = 0;
  const link = new FakeLink([call("/api/v1/sessions/list", { body: JSON.stringify({ cwd: "/etc" }) }), whoami]);
  const relay = new ConsoleGatewayRelay(
    link,
    async (request) => {
      calls += 1;
      // First call: the real gateway, which holds the read contract. Second: a gateway answering bytes.
      if (calls === 1) return dispatch(request);
      return new Response(new Uint8Array([0xff, 0xfe, 0x00]), {
        headers: { "content-type": "application/octet-stream" },
      });
    },
    lookup,
    live,
  );
  await step(relay);
  await step(relay);
  expect(link.answers.map((a) => a.answer.status)).toEqual([400, 502]);
  expect(link.answers[0]!.answer.body).toBe(JSON.stringify({ success: false, error: { code: "INVALID_REQUEST" } }));
});

test("the credential lives hours, is renewed while live, and lapses when not renewed", async () => {
  const { CONSOLE_CONTROL_TTL_MS, renewConsoleControl } = await import("./credential.js");
  const { dbGetContext } = await import("../router/router-db.js");
  const issued = issue();
  expect(issued.expiresAt - issued.issuedAt).toBe(CONSOLE_CONTROL_TTL_MS);
  expect(CONSOLE_CONTROL_TTL_MS).toBeLessThanOrEqual(12 * 60 * 60 * 1000);
  // More than half left: unchanged. Less than half: a full TTL from now.
  expect(renewConsoleControl(issued, issued.issuedAt + 1000)?.expiresAt).toBe(issued.expiresAt);
  const late = issued.expiresAt - 1000;
  const renewed = renewConsoleControl(issued, late)!;
  expect(renewed.expiresAt).toBe(late + CONSOLE_CONTROL_TTL_MS);
  expect(dbGetContext(issued.contextId)?.expiresAt).toBe(late + CONSOLE_CONTROL_TTL_MS);
  // A revoked control is never revived, and a renewal that loses to `off` reports it ended.
  revokeConsoleControl();
  expect(renewConsoleControl(renewed, renewed.expiresAt - 1000)).toBeNull();
  expect(dbGetContext(issued.contextId)?.revokedAt).toBeDefined();
});

test("the control key never reads or writes a host file, its own file included", async () => {
  const { runWithContext } = await import("../cli/context.js");
  const { resolveCallerPath } = await import("../cli/caller-cwd.js");
  const { dbGetContext } = await import("../router/router-db.js");
  const issued = issue();
  const record = dbGetContext(issued.contextId)!;
  for (const mode of ["read", "write"] as const) {
    const outcome = runWithContext({ agentId: record.agentId, context: record, transport: "gateway" } as never, () => {
      try {
        resolveCallerPath(consoleControlPath(), mode);
        return "allowed";
      } catch (error) {
        return (error as { code?: string }).code ?? "error";
      }
    });
    expect([mode, outcome]).toEqual([mode, "PERMISSION_DENIED"]);
  }
});

test("a nested access check under the control key is held to the list: --propagate cannot write agent defaults", async () => {
  const issued = issue();
  const direct = async (path: string, body: unknown) =>
    handleGatewayRequest(
      new Request(`http://ravi.internal${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${issued.contextKey}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      gateway,
    );
  const { getOrCreateSession } = await import("../router/sessions.js");
  getOrCreateSession("agent:main:console-control-probe", "main", "/tmp", { name: "console-control-probe" });
  const propagated = await direct("/api/v1/sessions/set-model", {
    nameOrKey: "console-control-probe",
    model: "gpt-6.3-astra",
    propagate: true,
  });
  expect(propagated?.status).not.toBe(200);
  // Read-only slice: the outer write is refused by the list first; the nested check is covered by mutant Mj.
  expect(await propagated?.text()).toContain("CONSOLE_CONTROL_REFUSED");
  const plain = await direct("/api/v1/sessions/set-effort", { nameOrKey: "console-control-probe", level: "low" });
  expect(plain?.status).toBe(403);
  // Positive control: a read still runs with the key.
  expect((await direct("/api/v1/sessions/list", {}))?.status).toBe(200);
});

test("on and off take one kernel lock per installation: a change in progress refuses another, a crashed run's file does not", async () => {
  const { writeFileSync } = await import("node:fs");
  const { acquireKernelLock } = await import("../cloud-auth/store-lock.js");
  issue();
  const lock = `${consoleControlPath()}.lock`;
  const held = acquireKernelLock(lock, 0)!;
  try {
    expect(() => revokeConsoleControl()).toThrow("Another Console control change is running");
    expect(dbListContexts({ kind: CONSOLE_CONTROL_KIND, includeInactive: false }).length).toBe(1);
  } finally {
    held.release();
  }
  // A crashed run leaves the file but no kernel lock: nothing to take over, the next change just runs.
  writeFileSync(lock, "");
  expect(revokeConsoleControl().length).toBe(1);
  expect(dbListContexts({ kind: CONSOLE_CONTROL_KIND, includeInactive: false })).toEqual([]);
}, 15_000);

test("an agent the owner made with the technical agent's id is neither taken over nor deleted", async () => {
  const { dbCreateAgent, dbDeleteAgent, dbGetAgent } = await import("../router/router-db.js");
  dbCreateAgent({ id: "console-control", cwd: "/tmp/owner-agent" });
  try {
    expect(() => issue()).toThrow("was not created by Console control");
    expect(dbListContexts({ kind: CONSOLE_CONTROL_KIND, includeInactive: false })).toEqual([]);
    revokeConsoleControl();
    expect(dbGetAgent("console-control")?.cwd).toBe("/tmp/owner-agent");
  } finally {
    dbDeleteAgent("console-control");
  }
});

test("the technical agent has no tools, lives in its own 0700 folder of the state, and is deleted on off", async () => {
  const { dbGetAgent } = await import("../router/router-db.js");
  const { getRaviStateDir } = await import("../utils/paths.js");
  const { statSync } = await import("node:fs");
  const { join } = await import("node:path");
  issue();
  const agent = dbGetAgent("console-control")!;
  expect(agent.defaults?.runtimePermissions).toEqual({ profile: "explicit-only" });
  expect(agent.cwd).toBe(join(getRaviStateDir(), "console-control-agent"));
  expect(statSync(agent.cwd).mode & 0o777).toBe(0o700);
  revokeConsoleControl();
  expect(dbGetAgent("console-control")).toBeNull();
});

test("a folder already sitting where the technical agent lives, as a link, is refused and nothing is issued", async () => {
  const { getRaviStateDir } = await import("../utils/paths.js");
  const { mkdtempSync, symlinkSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const elsewhere = mkdtempSync(join(tmpdir(), "planted-"));
  const dir = join(getRaviStateDir(), "console-control-agent");
  rmSync(dir, { recursive: true, force: true });
  symlinkSync(elsewhere, dir);
  try {
    expect(() => issue()).toThrow(/not a folder this Ravi owns/);
    expect(readConsoleControl()).toBeNull();
  } finally {
    rmSync(dir, { force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("the technical agent is created with its mark in one step: a failure leaves no unmarked agent behind", async () => {
  const routerDb = await import("../router/router-db.js");
  const spy = spyOn(routerDb, "dbUpdateAgent").mockImplementation(() => {
    throw new Error("crash between create and mark");
  });
  try {
    expect(() => issue()).toThrow(/crash between create and mark/);
  } finally {
    spy.mockRestore();
  }
  // What is on disk, not what this connection holds: a second connection opens the file and looks.
  expect(onDisk("console-control")).toBeNull();
  // The next `on` is not blocked by a leftover agent, and the row it leaves on disk carries the mark.
  issue();
  expect(onDisk("console-control")).toContain('"consoleControlTechnicalAgent":true');
});

test("off checks the mark and deletes in one write transaction: the normal agent commands cannot replace the row in between", async () => {
  const routerDb = await import("../router/router-db.js");
  const { Database } = await import("bun:sqlite");
  issue();
  // Another connection to the same file, like a second process running `ravi agents`, tries to write while `off` is
  // between its check of the mark and the delete. It must not get in.
  const other = new Database(routerDb.getRaviDbPath());
  other.exec("PRAGMA busy_timeout = 0");
  const original = routerDb.dbDeleteAgent;
  let outcome = "not attempted";
  const spy = spyOn(routerDb, "dbDeleteAgent").mockImplementation((id: string) => {
    try {
      other.query("UPDATE agents SET defaults = NULL WHERE id = ?").run(id);
      outcome = "wrote";
    } catch (error) {
      outcome = String((error as Error).message);
    }
    return original(id);
  });
  try {
    revokeConsoleControl();
  } finally {
    spy.mockRestore();
    other.close();
  }
  expect(outcome).toMatch(/locked|busy/i);
  expect(onDisk("console-control")).toBeNull();
});

test("an agent the normal commands left without the mark is never deleted by off, and still blocks on", async () => {
  const routerDb = await import("../router/router-db.js");
  issue();
  // The owner's command rewrote the defaults: the mark is gone, so the agent is not ours any more.
  routerDb.getDb().query("UPDATE agents SET defaults = NULL WHERE id = ?").run("console-control");
  try {
    revokeConsoleControl();
    expect(onDisk("console-control")).toBe("");
    expect(() => issue()).toThrow("was not created by Console control");
  } finally {
    routerDb.dbDeleteAgent("console-control");
  }
});

test("a login change takes the technical agent and the file; an expired key only stops serving, off cleans up", async () => {
  const { dbGetAgent, getDb } = await import("../router/router-db.js");
  issue();
  expect(liveConsoleControl(() => login({ consoleUrl: "https://other-console.example.test" }))).toBeNull();
  expect(dbGetAgent("console-control")).toBeNull();
  expect(existsSync(consoleControlPath())).toBe(false);
  const issued = issue();
  getDb()
    .query("UPDATE contexts SET expires_at = ? WHERE context_id = ?")
    .run(Date.now() - 1, issued.contextId);
  // Expired: nothing is served, and nothing is cleaned by the relay round.
  expect(live()).toBeNull();
  expect(dbGetAgent("console-control")).not.toBeNull();
  expect(existsSync(consoleControlPath())).toBe(true);
  revokeConsoleControl();
  expect(dbGetAgent("console-control")).toBeNull();
  expect(existsSync(consoleControlPath())).toBe(false);
});

test("an `on` that lands between the relay's observation and its cleanup is never ended by it", async () => {
  const { dbGetAgent } = await import("../router/router-db.js");
  const first = issue();
  let second: ConsoleControlState | undefined;
  // The relay observed the first control; while it reads the login, the owner turns control on again for a new login.
  const result = liveConsoleControl(() => {
    second = issueConsoleControl("terminal:test", loginBinding(login({ loginId: "login-2" })));
    return login({ loginId: "login-2" });
  });
  expect(result).toBeNull();
  expect(second).toBeDefined();
  // The cleanup was for the first generation; the second keeps its key, its file and its agent.
  const liveIds = dbListContexts({ kind: CONSOLE_CONTROL_KIND, includeInactive: false }).map((c) => c.contextId);
  expect(liveIds).toEqual([second!.contextId]);
  expect(liveIds).not.toContain(first.contextId);
  expect(readConsoleControl()?.contextId).toBe(second!.contextId);
  expect(dbGetAgent("console-control")).not.toBeNull();
});

test("a nested access check (group and command, no canonical name) under the control key is held to the list", async () => {
  const { runWithContext } = await import("../cli/context.js");
  const { enforceCliCommandAccess } = await import("../cli/command-access.js");
  const { dbGetContext } = await import("../router/router-db.js");
  const issued = issue();
  const record = dbGetContext(issued.contextId)!;
  const check = (group: string, command: string, kind: "read" | "mutate") =>
    runWithContext({ agentId: record.agentId, context: record, transport: "gateway" } as never, () => {
      try {
        const decision = enforceCliCommandAccess({
          group,
          command,
          access: { kind, resource: "test" } as never,
        } as never) as unknown as { allowed?: boolean } | undefined;
        return decision?.allowed === false ? "refused" : "allowed";
      } catch (error) {
        return (error as { code?: string }).code ?? "refused";
      }
    });
  // Real nested callers: `agents set` (from --propagate) and a group with an underscore.
  expect(check("agents", "set", "mutate")).not.toBe("allowed");
  expect(check("context_credentials", "list", "read")).not.toBe("allowed");
  // Positive control: an allowed read named the same way passes.
  expect(check("sessions", "list", "read")).toBe("allowed");
});

test("a call from the future, a non-finite time, or an answer too large is not relayed", async () => {
  issue();
  let dispatched = 0;
  // Past the gateway read ceiling; then under it, but over the shared ceiling once the kept field travels escaped.
  const answers = [
    "x".repeat(RELAY_MAX_GATEWAY_ANSWER + 1),
    JSON.stringify({ total: 1, items: [{ sessionKey: '"'.repeat(RELAY_MAX_ANSWER / 3) }] }),
  ];
  const link = new FakeLink([
    call("/api/v1/sessions/list", { createdAt: Date.now() + 60_000 }),
    call("/api/v1/sessions/list", { createdAt: Number.NaN }),
    whoami,
    call("/api/v1/sessions/list"),
  ]);
  const relay = new ConsoleGatewayRelay(
    link,
    async () => {
      dispatched += 1;
      return new Response(answers.shift(), { headers: { "content-type": "application/json" } });
    },
    lookup,
    live,
  );
  for (let i = 0; i < 4; i++) await step(relay);
  expect(dispatched).toBe(2);
  expect(link.answers.map((a) => [a.answer.status, JSON.parse(a.answer.body).error.code])).toEqual([
    [410, "CALL_EXPIRED"],
    [410, "CALL_EXPIRED"],
    [502, "ANSWER_TOO_LARGE"],
    [502, "ANSWER_TOO_LARGE"],
  ]);
});

test("a call up to 30 s ahead (clock skew) is admitted, one later is refused", () => {
  const control = issue();
  const now = 1_800_000_000_000;
  const at = (createdAt: number) =>
    staleRelayCall(call("/api/v1/sessions/list", { createdAt })(control.contextId), control, now);
  expect(at(now + 30_000)).toBeNull();
  expect(at(now + 30_001)?.status).toBe(410);
  expect(at(now - RELAY_CALL_MAX_AGE_MS)).toBeNull();
  expect(at(now - RELAY_CALL_MAX_AGE_MS - 1)?.status).toBe(410);
});

test("a failure reading the login or the state while waiting cuts the wait; nothing is dispatched", async () => {
  const issued = issue();
  let reads = 0;
  const control = () => {
    reads += 1;
    if (reads > 1) throw new Error("login unreadable");
    return issued;
  };
  let dispatched = 0;
  const link: ConsoleRelayLink = {
    next: (signal) =>
      new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))),
    answer: async () => {},
  };
  const relay = new ConsoleGatewayRelay(
    link,
    async (request) => {
      dispatched += 1;
      return dispatch(request);
    },
    lookup,
    control,
  );
  expect(await step(relay)).toBe("cut");
  expect(dispatched).toBe(0);
});

test("an empty round is never followed by another poll sooner than the idle floor", async () => {
  issue();
  const asked: number[] = [];
  const stop = new AbortController();
  const link: ConsoleRelayLink = {
    next: async () => {
      asked.push(Date.now());
      if (asked.length >= 3) stop.abort();
      return null;
    },
    answer: async () => {},
  };
  const relay = new ConsoleGatewayRelay(link, dispatch, lookup, live);
  await relay.runForever(stop.signal, { off: 10_000, error: 5_000, maxError: 120_000, idle: 200 });
  expect(asked.length).toBe(3);
  expect(asked[1]! - asked[0]!).toBeGreaterThanOrEqual(190);
  expect(asked[2]! - asked[1]!).toBeGreaterThanOrEqual(190);
});

test("a control file that cannot be written leaves no live root and no technical agent behind", async () => {
  const { mkdirSync, writeFileSync: writeFile, rmSync: remove } = await import("node:fs");
  const path = `${consoleControlPath()}.${process.pid}.tmp`;
  // A non-empty directory where the temporary file goes: the write fails after the root was created.
  mkdirSync(path, { recursive: true });
  writeFile(`${path}/blocker`, "x");
  try {
    expect(() => issue()).toThrow("control stays off");
    expect(dbListContexts({ kind: CONSOLE_CONTROL_KIND, includeInactive: false })).toHaveLength(0);
    expect(onDisk("console-control")).toBeNull();
  } finally {
    remove(path, { recursive: true, force: true });
  }
});

test("off tells the Console best effort: true when it heard, false without the network, never blocking the local switch", async () => {
  const { notifyConsoleControlOff } = await import("./console-link.js");
  const binding = loginBinding(login());
  const heard: string[] = [];
  expect(
    await notifyConsoleControlOff("ctx_1", 3, binding, {
      off: async (control, generation) => void heard.push(`${control}@${generation}`),
    }),
  ).toBe(true);
  expect(heard).toEqual(["ctx_1@3"]);
  expect(
    await notifyConsoleControlOff("ctx_1", 3, binding, {
      off: async () => {
        throw new Error("offline");
      },
    }),
  ).toBe(false);
});

test("a call that carries a text search, raw data or field selection is refused by the gateway; a query string by the relay", async () => {
  issue();
  // A query string never reaches the gateway.
  expect(refuseRelayCall(call("/api/v1/sessions/list?query=x")("x"), lookup)?.status).toBe(400);
  // The rest reaches it, and the read contract there refuses it before the command runs.
  const link = new FakeLink([
    call("/api/v1/sessions/list", { body: JSON.stringify({ query: "senha: 4%" }) }),
    call("/api/v1/sessions/list", { body: JSON.stringify({ live: true }) }),
    call("/api/v1/agents/list", { body: JSON.stringify({ fields: "cwd" }) }),
    call("/api/v1/chats/list", { body: JSON.stringify({ includeRaw: true }) }),
  ]);
  const relay = new ConsoleGatewayRelay(link, dispatch, lookup, live);
  for (let i = 0; i < 4; i += 1) await step(relay);
  expect(link.answers.map((a) => [a.answer.status, a.answer.body])).toEqual(
    Array.from({ length: 4 }, () => [400, JSON.stringify({ success: false, error: { code: "INVALID_REQUEST" } })]),
  );
});

test("a chat whose last message carries a group invite link: the link, the text, the title and the media never leave the host", async () => {
  const { dbUpsertChat, dbUpsertChatMessage } = await import("../router/router-db.js");
  // Synthetic: no real invite code, no real number.
  const invite = "https://chat.whatsapp.com/SentinelInvite41b9Code";
  const chat = dbUpsertChat({
    channel: "whatsapp",
    instanceId: "instance-invite",
    platformChatId: "invite-probe@g.us",
    chatType: "group",
    title: `group ${invite}`,
    rawProvenance: { provider: "omni", rawChatId: "invite-probe@g.us", note: invite },
  });
  dbUpsertChatMessage({
    chatId: chat.id,
    channel: "whatsapp",
    instanceId: "instance-invite",
    providerMessageId: "invite-probe-1",
    rawChatId: "invite-probe@g.us",
    actorType: "contact",
    contactId: "contact_invite_probe",
    content: { type: "text", text: `join us ${invite}` },
    rawProvenance: { rawPayload: { text: invite } },
    providerTimestamp: 1_700_000_000_000,
    ingestedAt: 1_700_000_000_100,
  });
  issue();
  for (const body of [
    "{}",
    JSON.stringify({ type: "group", channel: "whatsapp", instance: "instance-invite", limit: "5" }),
  ]) {
    const link = new FakeLink([call("/api/v1/chats/list", { body })]);
    expect(await step(new ConsoleGatewayRelay(link, dispatch, lookup, live))).toBe("answered");
    const [{ answer }] = link.answers;
    expect([body, answer.status]).toEqual([body, 200]);
    expect([body, answer.body.includes("SentinelInvite41b9Code")]).toEqual([body, false]);
    expect([body, answer.body.includes("join us")]).toEqual([body, false]);
    // The chat itself is there, by its metadata.
    expect([body, answer.body.includes(chat.id)]).toEqual([body, true]);
  }
});

test("a login that cannot be read now is uncertain: control stays as it was and comes back when the login reads again", () => {
  const issued = issue();
  const live = () => dbListContexts({ kind: CONSOLE_CONTROL_KIND, includeInactive: false }).map((c) => c.contextId);
  // A keychain locked after sleep: the reader throws. Nothing is revoked, the file and the technical agent stay.
  const locked = () => {
    throw new Error("The selected Console login cannot be read now");
  };
  expect(liveConsoleControl(locked)).toBeNull();
  expect(live()).toEqual([issued.contextId]);
  expect(existsSync(consoleControlPath())).toBe(true);
  expect(onDisk("console-control")).toContain('"consoleControlTechnicalAgent":true');
  // The same login reads again: the same control is live.
  expect(liveConsoleControl(() => login())?.contextId).toBe(issued.contextId);
  // A proven logout (no saved selection) ends it.
  expect(liveConsoleControl(() => null)).toBeNull();
  expect(live()).toEqual([]);
  expect(onDisk("console-control")).toBeNull();
});

test("the control's login reader: no selection is a logout, a selection whose login cannot be read throws", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { readControlLogin } = await import("./credential.js");
  const state = mkdtempSync(join(tmpdir(), "ravi-control-login-"));
  const env = { ...process.env, RAVI_STATE_DIR: state, RAVI_CLOUD_AUTH_BACKEND: "file" };
  try {
    // No selection at all: provably logged out.
    expect(readControlLogin(env)).toBeNull();
    // A selection naming a login the store does not give back: uncertain, never "logged out".
    mkdirSync(join(state, "cloud-auth"), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(state, "cloud-auth", "active.json"),
      JSON.stringify({ version: 1, activeUserId: "user-1", backend: "file" }),
      {
        mode: 0o600,
      },
    );
    expect(() => readControlLogin(env)).toThrow(/cannot be read now/);
    // A selection that is not readable: uncertain too.
    writeFileSync(join(state, "cloud-auth", "active.json"), "{not json", { mode: 0o600 });
    expect(() => readControlLogin(env)).toThrow();
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});

test("straight to the gateway, the control key gets the same read contract as through the relay", async () => {
  const { dbUpsertChat, dbUpsertChatMessage } = await import("../router/router-db.js");
  const invite = "https://chat.whatsapp.com/SentinelDirect5c3aCode";
  const chat = dbUpsertChat({
    channel: "whatsapp",
    instanceId: "instance-direct",
    platformChatId: "direct-probe@g.us",
    chatType: "group",
    title: `group ${invite}`,
    rawProvenance: { provider: "omni", rawChatId: "direct-probe@g.us", note: invite },
  });
  dbUpsertChatMessage({
    chatId: chat.id,
    channel: "whatsapp",
    instanceId: "instance-direct",
    providerMessageId: "direct-probe-1",
    rawChatId: "direct-probe@g.us",
    actorType: "contact",
    contactId: "contact_direct_probe",
    content: { type: "text", text: `join ${invite}` },
    rawProvenance: { rawPayload: { text: invite } },
    providerTimestamp: 1_700_000_000_000,
    ingestedAt: 1_700_000_000_100,
  });
  const issued = issue();
  const direct = async (body: unknown) => {
    const response = await handleGatewayRequest(
      new Request("http://ravi.internal/api/v1/chats/list", {
        method: "POST",
        headers: { authorization: `Bearer ${issued.contextKey}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      gateway,
    );
    return { status: response?.status ?? 0, body: (await response?.text()) ?? "" };
  };
  for (const body of [{}, { type: "group", channel: "whatsapp", instance: "instance-direct", limit: "5" }]) {
    const answer = await direct(body);
    const label = JSON.stringify(body);
    expect([label, answer.status]).toEqual([label, 200]);
    expect([label, answer.body.includes("SentinelDirect5c3aCode")]).toEqual([label, false]);
    expect([label, answer.body.includes("join ")]).toEqual([label, false]);
    expect([label, answer.body.includes(chat.id)]).toEqual([label, true]);
    expect([label, Object.keys(JSON.parse(answer.body)).sort()]).toEqual([label, ["items", "total"]]);
  }
  // A text search and raw provider data are refused before the command runs, with the code only.
  for (const body of [{ query: "join" }, { includeRaw: true }]) {
    const answer = await direct(body);
    expect([JSON.stringify(body), answer.status, answer.body]).toEqual([
      JSON.stringify(body),
      400,
      JSON.stringify({ success: false, error: { code: "INVALID_REQUEST" } }),
    ]);
  }
  // A command error keeps its code only, here too.
  // A number where the command takes a string: the dispatcher refuses it with a message, which stays home.
  const failed = await direct({ limit: 5 });
  expect(failed.status).not.toBe(200);
  expect(Object.keys(JSON.parse(failed.body)).sort()).toEqual(["error", "success"]);
  expect(Object.keys(JSON.parse(failed.body).error)).toEqual(["code"]);
});
