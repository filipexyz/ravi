// The golden of the Console bridge's capability checks: "does the capability set the Console delegated allow this?".
// Three places ask it today over an EXPLICIT set (never the agent's snapshot and never the provider chain):
//   - `bridgeCapabilityAllowed` (the capabilities of the agent in the signed grant),
//   - `authorizeBridgeAction` (the ordinary capabilities, then the approval capabilities, then the recheck while an
//     approval is pending and once it is decided),
//   - the `decide` command of the bridge service (the Console's CURRENT grant must still cover what was asked).
// Taken from the code as it is (PR 1d-1 of the permission source) and kept byte for byte by the change that moves those
// checks behind the source. A byte of difference is a person who could and cannot, or the reverse: stop and read it,
// never edit the fixture to fit.
//
// Regenerate (only for an intended, reviewed change of the rule itself): UPDATE_GOLDEN=1 bun test <this file>.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SignJWT, importPKCS8 } from "jose";
import { getBridgeStore, type BridgeStore, type Enrollment } from "../../bridge/store.js";
import { BridgeService } from "../../bridge/service.js";
import { runtimeIdentity } from "../../bridge/auth.js";
import { type BridgeRequest, type BridgeResult } from "../../bridge/protocol.js";
import { bridgeCapabilityAllowed, resolveBridgeInvocation } from "../../bridge/authority.js";
import { authorizeBridgeAction } from "../../bridge/native.js";
import { CONSOLE_PROTOCOL } from "../../sdk/gateway/console-contract.js";
import { consoleRequestDigest } from "../../sdk/gateway/console-auth.js";
import { handleConsoleRequest } from "../../sdk/gateway/console-handler.js";
import { createGatewayHandlerContext } from "../../sdk/gateway/server.js";
import { buildRegistry } from "../../cli/registry-snapshot.js";
import { SessionConversationCommands } from "../../cli/commands/session-conversations.js";
import { dbDeleteSetting, dbSetSetting } from "../../router/router-db.js";
import { getSnapshotPermissionSource } from "./local-snapshot.js";
import { PERMISSION_PROVIDER_IDS_SETTING } from "../provider-registry.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";

const GOLDEN_PATH = join(import.meta.dir, "fixtures", "bridge-decisions.golden.json");
const gateway = createGatewayHandlerContext({ registry: buildRegistry([SessionConversationCommands]) });

type Cap = { permission: string; objectType: string; objectId: string };
const cap = (permission: string, objectType: string, objectId: string): Cap => ({ permission, objectType, objectId });
const SLEEP = cap("execute", "executable", "sleep");
const CONDITIONAL = cap("execute", "command", "printf bridge-test");
const OTHER = cap("read", "context", "whoami");

/** The capability sets the Console can delegate, from none to a wildcard and a deny that wins. */
const SETS: ReadonlyArray<{ name: string; capabilities: Cap[] }> = [
  { name: "none", capabilities: [] },
  { name: "sleep", capabilities: [SLEEP] },
  { name: "conditional", capabilities: [CONDITIONAL] },
  { name: "any-executable", capabilities: [cap("execute", "executable", "*")] },
  { name: "admin-system", capabilities: [cap("admin", "system", "*")] },
  { name: "sleep-but-denied", capabilities: [SLEEP, cap("deny_execute", "executable", "sleep")] },
  { name: "own-session", capabilities: [cap("access", "session", "SESSION_NAME")] },
];

const TRIPLES: ReadonlyArray<{ name: string; cap: Cap }> = [
  { name: "sleep", cap: SLEEP },
  { name: "conditional", cap: CONDITIONAL },
  { name: "other", cap: OTHER },
  { name: "own-session", cap: cap("access", "session", "SESSION_NAME") },
  { name: "other-session", cap: cap("access", "session", "someone-elses-session") },
];

/** Half-asked capabilities: an empty permission, object type or object id. */
const EDGE_ASKS: ReadonlyArray<readonly [string, string, string, string]> = [
  ["empty-object", "execute", "executable", ""],
  ["empty-type", "execute", "", "sleep"],
  ["empty-permission", "", "executable", "sleep"],
];

/** The provider chain is configurable; a check over an explicit set must not depend on it. */
const CHAINS: ReadonlyArray<{ name: string; value: string | null }> = [
  { name: "default", value: null },
  { name: "unknown-provider", value: "no-such-provider" },
  { name: "external-authority-only", value: "external-authority" },
];

let dir: string;
let stateDir: string | null = null;
let store: BridgeStore;
let service: BridgeService;
let enrollment: Enrollment;
let issuer: ReturnType<typeof runtimeIdentity>;
let project: string;
let owner: string;
let connection: string;
let revision = 1;

function wire(request: BridgeRequest) {
  const { command, ...body } = request;
  return { path: `/api/v1/sessions/conversations/${command}`, body: JSON.stringify(body), command };
}

async function gatewayHandle(request: BridgeRequest, token: string, nonce: string): Promise<BridgeResult> {
  const value = wire(request);
  const response = await handleConsoleRequest(
    new Request(`http://ravi.internal${value.path}`, {
      method: "POST",
      body: value.body,
      headers: { authorization: `Bearer ${token}` },
    }),
    nonce,
    service,
    gateway,
  );
  const data = (await response.json()) as { error?: { code: string }; effectState?: "none" | "unknown" };
  return response.ok
    ? { ok: true, requestId: request.requestId, data }
    : {
        ok: false,
        requestId: request.requestId,
        error: data.error?.code ?? "INVALID_REQUEST",
        effectState: data.effectState ?? "none",
      };
}

function req(command: string, fields: Record<string, unknown> = {}): BridgeRequest {
  return { command, requestId: randomUUID(), createdAt: Date.now(), projectId: project, ...fields } as BridgeRequest;
}

type Grants = { capabilities: Cap[]; approvalCapabilities: Cap[]; canApprove: boolean };

function grantFields(grants: Grants) {
  revision += 1;
  return {
    agents: [{ id: "main", capabilities: grants.capabilities, approvalCapabilities: grants.approvalCapabilities }],
    policyRevision: revision,
    policyDigest: String(revision).padStart(64, "0"),
    canApprove: grants.canApprove,
    canSend: true,
  };
}

async function sign(request: BridgeRequest, overrides: Record<string, unknown>) {
  const value = wire(request);
  const cmd = gateway.table.byPath.get(value.path)!;
  return new SignJWT({
    protocol: CONSOLE_PROTOCOL,
    origin: { kind: "browser", sessionId: "bridge-golden" },
    operationId: request.requestId,
    createdAt: request.createdAt,
    command: cmd.fullName,
    access: { kind: cmd.access!.kind, resource: cmd.access!.resource, action: cmd.access!.action },
    scope:
      "conversationId" in request ? { kind: "session", conversationId: request.conversationId } : { kind: "project" },
    orgId: enrollment.orgId,
    installationId: enrollment.installationId,
    enrollmentId: enrollment.id,
    epoch: enrollment.epoch,
    projectId: request.projectId,
    connectionId: connection,
    requestDigest: consoleRequestDigest("POST", value.path, value.body, request.requestId, request.createdAt),
    ...overrides,
  })
    .setProtectedHeader({ alg: "EdDSA", kid: enrollment.issuerKeyId })
    .setIssuer(enrollment.issuer)
    .setSubject(owner)
    .setAudience(`ravi:${enrollment.runtimeId}:gateway:v1`)
    .setIssuedAt()
    .setExpirationTime("30s")
    .setJti(randomUUID())
    .sign(await importPKCS8(issuer.privateKey, "EdDSA"));
}

async function call(request: BridgeRequest, grants: Grants) {
  return gatewayHandle(request, await sign(request, grantFields(grants)), connection);
}

function data(result: BridgeResult): any {
  if (!result.ok) throw new Error(`bridge call failed: ${result.error}`);
  return result.data;
}

/** The text of a result, with the volatile ids left out. */
function authorizeRow(result: { allowed: boolean; approved: boolean; inherited: boolean; reason?: string }) {
  return {
    allowed: result.allowed,
    approved: result.approved,
    inherited: result.inherited,
    reason: result.reason ?? null,
  };
}

function withSessionName(value: Cap, sessionName: string): Cap {
  return value.objectId === "SESSION_NAME" ? { ...value, objectId: sessionName } : value;
}

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-bridge-golden-");
  dir = mkdtempSync(join(tmpdir(), "bridge-golden-"));
  issuer = runtimeIdentity(dir);
  // The process-wide store: `bridgeCapabilityAllowed` reads the turn from it, not from a store handed in. A private
  // store made every row of that check "no" for the wrong reason (no turn was found), and nothing could tell.
  store = getBridgeStore();
  project = randomUUID();
  owner = randomUUID();
  connection = randomUUID();
  revision = 1;
  enrollment = {
    id: randomUUID(),
    orgId: randomUUID(),
    installationId: randomUUID(),
    runtimeId: randomUUID(),
    issuer: "https://fleet.test",
    issuerPublicKey: issuer.publicKey,
    issuerKeyId: "k1",
    epoch: 1,
    active: true,
  };
  store.putEnrollment(enrollment);
  service = new BridgeService(store, enrollment.runtimeId, "bridge-golden-cursor-secret", {
    agents: () => [{ id: "main", name: "main" }],
    start: async () => {},
    cancel: () => {},
  });
});

afterEach(async () => {
  service.stop();
  rmSync(dir, { recursive: true, force: true });
  dbDeleteSetting(PERMISSION_PROVIDER_IDS_SETTING);
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

const NONE: Grants = { capabilities: [], approvalCapabilities: [], canApprove: true };

/** A running bridge turn under a grant, the way the Console opens one. */
async function runningTurn(initial: Grants) {
  const created = data(await call(req("create", { agentId: "main" }), initial));
  const conversationId = created.conversationId as string;
  const receipt = data(await call(req("send", { conversationId, text: "hello", expectedVersion: 0 }), initial));
  await service.tick();
  const conversation = store.conversation(conversationId)!;
  return { conversationId, turnId: receipt.turnId as string, conversation };
}

/** A turn that is done: the service lets a subject hold three live turns, so each case ends its own. */
function endTurn(turnId: string) {
  store.setTurn(turnId, "cancelled");
}

function authorizeContext(turn: Awaited<ReturnType<typeof runningTurn>>) {
  return {
    kind: "turn-runtime",
    agentId: "main",
    sessionKey: turn.conversation.session_key,
    sessionName: turn.conversation.session_name,
    capabilities: [],
    metadata: { bridgeTurnId: turn.turnId },
  } as any;
}

describe("Console bridge capability checks (golden)", () => {
  it("matches the golden for bridgeCapabilityAllowed over every delegated set, capability asked and provider chain", async () => {
    const rows: Record<string, unknown> = {};
    for (const chain of CHAINS) {
      if (chain.value === null) dbDeleteSetting(PERMISSION_PROVIDER_IDS_SETTING);
      else dbSetSetting(PERMISSION_PROVIDER_IDS_SETTING, chain.value);
      const prefix = chain.name === "default" ? "" : `chain=${chain.name}|`;
      for (const set of SETS) {
        const probe = await runningTurn({ capabilities: [], approvalCapabilities: [], canApprove: true });
        const sessionName = probe.conversation.session_name;
        const delegated = set.capabilities.map((value) => withSessionName(value, sessionName));
        data(
          await call(req("renew", { conversationId: probe.conversationId }), {
            capabilities: delegated,
            approvalCapabilities: [],
            canApprove: true,
          }),
        );
        for (const triple of TRIPLES)
          rows[`${prefix}allowed|${set.name}|${triple.name}`] = bridgeCapabilityAllowed(
            { bridgeTurnId: probe.turnId },
            triple.cap.permission,
            triple.cap.objectType,
            withSessionName(triple.cap, sessionName).objectId,
          );
        // A tool call can arrive with an empty name or object: what the check answers for a half-asked capability.
        for (const [name, permission, objectType, objectId] of EDGE_ASKS)
          rows[`${prefix}allowed|${set.name}|edge:${name}`] = bridgeCapabilityAllowed(
            { bridgeTurnId: probe.turnId },
            permission,
            objectType,
            objectId,
          );
        endTurn(probe.turnId);
      }
    }
    dbDeleteSetting(PERMISSION_PROVIDER_IDS_SETTING);
    // Not a bridge turn at all, a malformed mark and a turn that is not known: the three answers around the check.
    rows["metadata|absent"] = bridgeCapabilityAllowed(undefined, "execute", "executable", "sleep");
    rows["metadata|no-bridge-turn"] = bridgeCapabilityAllowed({}, "execute", "executable", "sleep");
    rows["metadata|non-string-turn"] = bridgeCapabilityAllowed({ bridgeTurnId: 42 }, "execute", "executable", "sleep");
    rows["metadata|unknown-turn"] = bridgeCapabilityAllowed(
      { bridgeTurnId: randomUUID() },
      "execute",
      "executable",
      "sleep",
    );
    record("allowed", rows);
  });

  it("matches the golden for authorizeBridgeAction: ordinary, conditional, canApprove off and a request outside the turn", async () => {
    const rows: Record<string, unknown> = {};
    for (const set of SETS) {
      for (const approval of [
        { name: "none", capabilities: [] as Cap[] },
        { name: "conditional", capabilities: [CONDITIONAL] },
        { name: "sleep", capabilities: [SLEEP] },
      ])
        for (const canApprove of [true, false]) {
          const initial: Grants = { capabilities: [], approvalCapabilities: [], canApprove: true };
          const turn = await runningTurn(initial);
          const sessionName = turn.conversation.session_name;
          data(
            await call(req("renew", { conversationId: turn.conversationId }), {
              capabilities: set.capabilities.map((value) => withSessionName(value, sessionName)),
              approvalCapabilities: approval.capabilities,
              canApprove,
            }),
          );
          for (const triple of TRIPLES) {
            const asked = withSessionName(triple.cap, sessionName);
            // A short timeout: a request that opens an approval nobody decides ends as "Approval expired".
            const result = await authorizeBridgeAction(
              {
                context: authorizeContext(turn),
                permission: asked.permission,
                objectType: asked.objectType,
                objectId: asked.objectId,
                timeoutMs: 20,
                eventData: { command: "printf bridge-test", toolUseId: randomUUID() },
              } as any,
              store,
            );
            rows[`authorize|${set.name}|approval=${approval.name}|canApprove=${canApprove}|${triple.name}`] =
              authorizeRow(result);
          }
          endTurn(turn.turnId);
        }
    }
    // The context says one thing and the conversation another.
    const turn = await runningTurn(NONE);
    const wrongAgent = { ...authorizeContext(turn), agentId: "someone-else" };
    rows["authorize|wrong-agent"] = authorizeRow(
      await authorizeBridgeAction({ context: wrongAgent, ...SLEEP } as any, store),
    );
    rows["authorize|no-bridge-turn"] = authorizeRow(
      await authorizeBridgeAction({ context: { ...authorizeContext(turn), metadata: {} }, ...SLEEP } as any, store),
    );
    endTurn(turn.turnId);
    record("authorize", rows);
  }, 120_000);

  it("matches the golden for deciding an approval: the Console's current grant must still cover it", async () => {
    const rows: Record<string, unknown> = {};
    for (const opened of [[CONDITIONAL], [SLEEP]] as Cap[][])
      for (const decided of [[], [CONDITIONAL], [SLEEP], [CONDITIONAL, SLEEP]] as Cap[][])
        for (const canApproveAtDecision of [true, false]) {
          const label = `decide|opened=${opened.map((c) => c.objectId).join("+")}|decided=${
            decided.map((c) => c.objectId).join("+") || "none"
          }|canApprove=${canApproveAtDecision}`;
          const turn = await runningTurn({ capabilities: [], approvalCapabilities: opened, canApprove: true });
          const waiting = authorizeBridgeAction(
            {
              context: authorizeContext(turn),
              ...CONDITIONAL,
              timeoutMs: 4_000,
              eventData: { command: "printf bridge-test", toolUseId: randomUUID() },
            } as any,
            store,
          );
          await new Promise((resolve) => setTimeout(resolve, 40));
          const snapshot = data(
            await call(req("open", { conversationId: turn.conversationId }), {
              capabilities: [],
              approvalCapabilities: opened,
              canApprove: true,
            }),
          );
          const approval = snapshot.approvals[0];
          if (!approval) {
            rows[`${label}|approval`] = "none-opened";
            await waiting;
            endTurn(turn.turnId);
            continue;
          }
          const decision = await call(
            req("decide", {
              conversationId: turn.conversationId,
              approvalId: approval.id,
              decision: "approve",
              expectedVersion: approval.version,
              actionDigest: approval.actionDigest,
            }),
            { capabilities: [], approvalCapabilities: decided, canApprove: canApproveAtDecision },
          );
          rows[`${label}|decision`] = decision.ok ? "ok" : decision.error;
          if (!decision.ok)
            // End the wait: the Console revokes what it could not decide.
            data(
              await call(req("renew", { conversationId: turn.conversationId }), {
                capabilities: [],
                approvalCapabilities: [],
                canApprove: true,
              }),
            );
          rows[`${label}|waiting`] = authorizeRow(await waiting);
          endTurn(turn.turnId);
        }
    record("decide", rows);
  }, 120_000);
});

describe("Console bridge: an approval decided, then revoked before the waiting tool call wakes (golden)", () => {
  it("matches the golden for the check that runs once the approval is decided", async () => {
    const rows: Record<string, unknown> = {};
    for (const stillCovered of [true, false] as const) {
      // The waiting call looks again every 200 ms. The decision and the revocation must both land inside one such
      // sleep, or the case says nothing about the last check: such an attempt is dropped and made again.
      let result: unknown = null;
      for (let attempt = 0; attempt < 6 && result === null; attempt++) {
        const turn = await runningTurn({ capabilities: [], approvalCapabilities: [CONDITIONAL], canApprove: true });
        let settled = false;
        const waiting = authorizeBridgeAction(
          {
            context: authorizeContext(turn),
            ...CONDITIONAL,
            timeoutMs: 4_000,
            eventData: { command: "printf bridge-test", toolUseId: randomUUID() },
          } as any,
          store,
        ).then((value) => {
          settled = true;
          return value;
        });
        await new Promise((resolve) => setTimeout(resolve, 30));
        const snapshot = data(
          await call(req("open", { conversationId: turn.conversationId }), {
            capabilities: [],
            approvalCapabilities: [CONDITIONAL],
            canApprove: true,
          }),
        );
        const approval = snapshot.approvals[0];
        const decision = await call(
          req("decide", {
            conversationId: turn.conversationId,
            approvalId: approval.id,
            decision: "approve",
            expectedVersion: approval.version,
            actionDigest: approval.actionDigest,
          }),
          { capabilities: [], approvalCapabilities: [CONDITIONAL], canApprove: true },
        );
        // The Console takes the eligibility away right after it approved, before the call wakes.
        await call(req("renew", { conversationId: turn.conversationId }), {
          capabilities: [],
          approvalCapabilities: stillCovered ? [CONDITIONAL] : [],
          canApprove: true,
        });
        const landedInTime = !settled;
        const outcome = authorizeRow(await waiting);
        endTurn(turn.turnId);
        if (landedInTime) result = { decision: decision.ok ? "ok" : decision.error, waiting: outcome };
      }
      expect(result).not.toBeNull();
      rows[`decided-then-revoked|stillCovered=${stillCovered}`] = result;
    }
    record("decided-then-revoked", rows);
  }, 120_000);
});

describe("Console bridge: what a turn is issued (golden)", () => {
  it("matches the golden for the context a bridge turn is issued: its capabilities and the marks next to them", async () => {
    const rows: Record<string, unknown> = {};
    for (const set of SETS) {
      const turn = await runningTurn({ capabilities: [], approvalCapabilities: [], canApprove: true });
      const sessionName = turn.conversation.session_name;
      data(
        await call(req("renew", { conversationId: turn.conversationId }), {
          capabilities: set.capabilities.map((value) => withSessionName(value, sessionName)),
          approvalCapabilities: [],
          canApprove: true,
        }),
      );
      const issued = resolveBridgeInvocation(turn.turnId, turn.conversation.session_key, "main");
      rows[`issuer|${set.name}`] = canonicalIssuance(issued);
      endTurn(turn.turnId);
    }
    record("issuer", rows);
  }, 60_000);
});

describe("Console bridge: a half-asked capability (empty permission, object type or object id)", () => {
  const WILDCARD: Cap = cap("execute", "command", "*");

  it("is refused by authorizeBridgeAction with its own reason and is not counted as a failure of the source", async () => {
    const turn = await runningTurn({
      capabilities: [cap("admin", "system", "*")],
      approvalCapabilities: [WILDCARD],
      canApprove: true,
    });
    const failuresBefore = getSnapshotPermissionSource().status().failures;
    for (const asked of [
      { permission: "execute", objectType: "command", objectId: "" },
      { permission: "execute", objectType: "", objectId: "x" },
      { permission: "", objectType: "command", objectId: "x" },
    ]) {
      const result = await authorizeBridgeAction(
        { context: authorizeContext(turn), ...asked, timeoutMs: 20 } as any,
        store,
      );
      expect(authorizeRow(result)).toEqual({
        allowed: false,
        approved: false,
        inherited: false,
        reason: "The capability asked is incomplete",
      });
      expect(
        bridgeCapabilityAllowed({ bridgeTurnId: turn.turnId }, asked.permission, asked.objectType, asked.objectId),
      ).toBe(false);
    }
    // The ask of the caller was malformed; the source was never asked, so it did not fail.
    expect(getSnapshotPermissionSource().status().failures).toBe(failuresBefore);
    endTurn(turn.turnId);
  });

  it("makes an approval already stored with a half-asked capability undecidable, not decided under the wildcard", async () => {
    // Before this change a stored approval whose capability had an empty object id was covered by a wildcard grant.
    // Now the decision is refused (NOT_FOUND_OR_DENIED) and the waiting call is revoked: it fails closed. A whole
    // capability under the same grant is decided as always (the control).
    for (const stored of [
      { permission: "execute", objectType: "command", objectId: "" },
      { permission: "execute", objectType: "command", objectId: "printf bridge-test" },
    ]) {
      const turn = await runningTurn({ capabilities: [], approvalCapabilities: [WILDCARD], canApprove: true });
      const approvalId = randomUUID();
      const actionDigest = "d".repeat(64);
      store.db
        .query(
          "INSERT INTO approvals(id,conversation_id,turn_id,capability,description,action_digest,expires_at) VALUES (?,?,?,?,?,?,?)",
        )
        .run(
          approvalId,
          turn.conversationId,
          turn.turnId,
          JSON.stringify(stored),
          "stored before",
          actionDigest,
          Date.now() + 60_000,
        );
      store.setTurn(turn.turnId, "awaiting_approval");
      const decision = await call(
        req("decide", {
          conversationId: turn.conversationId,
          approvalId,
          decision: "approve",
          expectedVersion: 1,
          actionDigest,
        }),
        { capabilities: [], approvalCapabilities: [WILDCARD], canApprove: true },
      );
      if (stored.objectId === "") expect(decision).toMatchObject({ ok: false, error: "NOT_FOUND_OR_DENIED" });
      else expect(decision.ok).toBe(true);
      endTurn(turn.turnId);
    }
  });
});

/** The issued context with the ids of this run named by what they are, and the keys in order: the shape is the answer. */
function canonicalIssuance(value: unknown): unknown {
  const text = JSON.stringify(value).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>");
  const sort = (node: unknown): unknown =>
    Array.isArray(node)
      ? node.map(sort)
      : node && typeof node === "object"
        ? Object.fromEntries(
            Object.entries(node as Record<string, unknown>)
              .sort(([a], [b]) => (a < b ? -1 : 1))
              .map(([key, inner]) => [key, sort(inner)]),
          )
        : node;
  return sort(JSON.parse(text));
}

/** The three tests write one fixture between them: each owns the rows whose key starts with its own name. */
function record(
  owned: "allowed" | "authorize" | "decide" | "decided-then-revoked" | "issuer",
  rows: Record<string, unknown>,
) {
  const existing = existsSync(GOLDEN_PATH)
    ? (JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as Record<string, unknown>)
    : {};
  const mine = (key: string) =>
    key.startsWith(`${owned}|`) ||
    (key.startsWith(`chain=`) && owned === "allowed") ||
    (key.startsWith("metadata|") && owned === "allowed");
  if (process.env.UPDATE_GOLDEN === "1") {
    const next = Object.fromEntries(Object.entries(existing).filter(([key]) => !mine(key)));
    Object.assign(next, rows);
    writeFileSync(
      GOLDEN_PATH,
      `${JSON.stringify(Object.fromEntries(Object.entries(next).sort(([a], [b]) => (a < b ? -1 : 1))), null, 2)}\n`,
    );
    return;
  }
  expect(existsSync(GOLDEN_PATH)).toBe(true);
  const golden = Object.fromEntries(Object.entries(existing).filter(([key]) => mine(key)));
  expect(Object.fromEntries(Object.entries(rows).sort(([a], [b]) => (a < b ? -1 : 1)))).toEqual(golden);
}
