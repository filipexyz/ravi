import "reflect-metadata";
import { afterEach, expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { BridgeCommands } from "../cli/commands/bridge.js";
import { ContactsCommands } from "../cli/commands/contacts.js";
import { ContextCommands, ContextCredentialsCommands } from "../cli/commands/context.js";
import { DaemonCommands } from "../cli/commands/daemon.js";
import { JobsCommands } from "../cli/commands/jobs.js";
import { OwnerCommands } from "../cli/commands/owner.js";
import { PermissionsCommands } from "../cli/commands/permissions.js";
import { RuntimeCredentialsCommands } from "../cli/commands/runtime-credentials.js";
import { TagCommands } from "../cli/commands/tags.js";
import { buildRegistry } from "../cli/registry-snapshot.js";
import { createGatewayHandlerContext, handleGatewayRequest } from "../sdk/gateway/server.js";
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
  refuseRelayCall,
  type ConsoleRelayLink,
  type RelayAnswer,
  type RelayCall,
} from "./relay.js";

const gateway = createGatewayHandlerContext({
  registry: buildRegistry([
    ContextCommands,
    ContextCredentialsCommands,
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
    private readonly queue: ((controlId: string) => RelayCall)[],
    private readonly beforeReturn?: () => void,
  ) {}
  async next(_signal: AbortSignal, controlId: string): Promise<RelayCall | null> {
    this.asked.push(controlId);
    const make = this.queue.shift();
    if (!make) return null;
    const call = make(controlId);
    this.beforeReturn?.();
    return call;
  }
  async answer(id: string, answer: RelayAnswer) {
    this.answers.push({ id, answer });
  }
}
const call =
  (path: string, fields: Partial<RelayCall> = {}) =>
  (controlId: string): RelayCall => ({
    id: "c1",
    controlId,
    createdAt: Date.now(),
    method: "POST",
    path,
    body: "{}",
    member: "m1",
    ...fields,
  });
const whoami = call("/api/v1/context/whoami");
const step = (relay: ConsoleGatewayRelay) => relay.step(new AbortController().signal);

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
  expect(await step(new ConsoleGatewayRelay(link, dispatch, lookup, live))).toBe("answered");
  expect(link.asked).toEqual([issued.contextId]);
  const [{ id, answer }] = link.answers;
  expect(id).toBe("c1");
  expect(answer.status).toBe(200);
  expect(answer.body).toContain(issued.contextId);
  expect(answer.body).toContain(CONSOLE_CONTROL_KIND);
  // The key itself never goes back to the Console.
  expect(answer.body).not.toContain(issued.contextKey);
  // A technical identity, never the local operator: break-glass and owner checks see an agent.
  expect(dbListContexts({ kind: CONSOLE_CONTROL_KIND, includeInactive: false })[0]!.agentId).toBe("bootstrap");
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

test("off during the Console's long poll cuts the call that arrives with it", async () => {
  issue();
  const link = new FakeLink([whoami], () => revokeConsoleControl());
  expect(await step(new ConsoleGatewayRelay(link, dispatch, lookup, live))).toBe("answered");
  expect(link.answers[0]!.answer.status).toBe(401);
  expect(JSON.parse(link.answers[0]!.answer.body)).toMatchObject({ error: { code: "CONSOLE_CONTROL_OFF" } });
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
    call("/api/v1/context/whoami", { createdAt: Date.now() - RELAY_CALL_MAX_AGE_MS - 1 }),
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
    // granting authority that would outlive `off`
    call("/api/v1/permissions/allow"),
    call("/api/v1/tags/set"),
    call("/api/v1/contacts/allow"),
    call("/api/v1/contacts/link"),
    call("/api/v1/owner/claim"),
    call("/api/v1/context/issue"),
    call("/api/v1/context/revoke"),
    call("/api/v1/context/credentials/add"),
    call("/api/v1/runtime/credentials/add"),
    call("/api/v1/bridge/enroll"),
    // arbitrary execution on the host, and the daemon's lifecycle
    call("/api/v1/jobs/run"),
    call("/api/v1/daemon/init-admin-key"),
    call("/api/v1/daemon/restart"),
    call("/api/v1/daemon/stop"),
    // not a gateway command, or not a well-formed call
    call("/api/v1/console/control"),
    call("/api/v1/../webhooks/x"),
    call("/other"),
    call("//api/v1/context/whoami"),
    call("/api/v1/context/whoami", { method: "GET" }),
    call("/api/v1/context/whoami", { body: "x".repeat(70_000) }),
    call("/api/v1/context/whoami", { method: "DELETE" as never }),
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
  expect(link.answers.every((a) => a.answer.status >= 400)).toBe(true);
  for (const allowed of [
    "/api/v1/context/whoami",
    "/api/v1/context/list",
    "/api/v1/daemon/status",
    "/api/v1/permissions/list",
    "/api/v1/contacts/note",
    "/api/v1/jobs/list",
  ])
    expect([allowed, refuseRelayCall(call(allowed)("x"), lookup)]).toEqual([allowed, null]);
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

test("behind the relay, the gateway itself treats the control credential as remote: owner codes refuse it", async () => {
  const issued = issue();
  const request = new Request("http://ravi.internal/api/v1/owner/claim", {
    method: "POST",
    headers: { authorization: `Bearer ${issued.contextKey}`, "content-type": "application/json" },
    body: JSON.stringify({ execute: true }),
  });
  const response = await dispatch(request);
  expect(response.status).not.toBe(200);
  expect(await response.text()).toContain("OWNER_CLAIM_NEEDS_PERSON");
});
