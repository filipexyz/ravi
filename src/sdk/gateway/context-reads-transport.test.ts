// The transport contract of the two context reads an integration asks before it acts: "who am I" (`context whoami`)
// and "may I do X" (`context check`). The same question has three ways in: the handler in this process (what the CLI
// runs when it has the state on this machine), `POST /api/v1/context/{whoami,check}` with the context key as bearer,
// and the CLI process of a runtime, which forwards to that route. This file holds them to one answer, with the REAL
// `ContextCommands` on the gateway handler and a real context registry, and pins what a caller who skips the CLI gets
// when the answer is NO: a capability not held, an expired or revoked key, a child revoked with its parent, a provider
// chain that cannot answer. It also pins the one YES a caller would not expect: an ORDINARY child (no actor
// projection, no bridge key) whose parent was revoked without cascade still answers. A difference between the ways in
// is a caller that may on one and may not on the other.
import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve, spawn } from "bun";
import { ContextCommands } from "../../cli/commands/context.js";
import { buildRegistry } from "../../cli/registry-snapshot.js";
import { PERMISSION_PROVIDER_IDS_SETTING } from "../../permissions/provider-registry.js";
import {
  dbCreateAgent,
  dbDeleteSetting,
  dbSetSetting,
  type ContextCapability,
  type ContextRecord,
} from "../../router/router-db.js";
import {
  createRuntimeContext,
  issueRuntimeContext,
  RAVI_CONTEXT_KEY_ENV,
  revokeRuntimeContext,
} from "../../runtime/context-registry.js";
import {
  cleanupIsolatedRaviState,
  clearInheritedRuntimeContextEnv,
  createIsolatedRaviState,
} from "../../test/ravi-state.js";
import { dispatch, type AuditEvent } from "./dispatcher.js";
import { resolveAuth } from "./auth.js";
import { createGatewayHandlerContext, handleGatewayRequest } from "./server.js";

// The first case pays for loading the command module and creating the state: on a busy machine that is seconds.
setDefaultTimeout(30_000);

const registry = buildRegistry([ContextCommands]);
const gateway = createGatewayHandlerContext({ registry });

const HELD = ["use", "tool", "transport-contract-held"] as const;
const NOT_HELD = ["use", "tool", "transport-contract-other"] as const;
type Triple = readonly [string, string, string];
// The reads by name are what the keys that get an answer here hold. The group is held only by keys that are refused
// at authentication and by the parent that cannot issue a read by name: no case reads a route with a live group key.
const READS_BY_NAME = [
  ["read", "context", "whoami"],
  ["read", "context", "check"],
] as const;
const READS_BY_GROUP = ["execute", "group", "context"] as const;

function cap([permission, objectType, objectId]: Triple): ContextCapability {
  return { permission, objectType, objectId };
}

function checkBody([permission, objectType, objectId]: Triple) {
  return { permission, objectType, objectId };
}

function gatewayRequest(command: "whoami" | "check", authorization: string | null, body: unknown = {}): Request {
  return new Request(`http://fixture/api/v1/context/${command}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(authorization === null ? {} : { authorization }),
    },
    body: JSON.stringify(body),
  });
}

interface Answer {
  status: number;
  body: Record<string, unknown> & { error?: { code?: string }; allowed?: boolean };
  text: string;
}

async function overGateway(command: "whoami" | "check", authorization: string | null, body?: unknown): Promise<Answer> {
  const response = await handleGatewayRequest(gatewayRequest(command, authorization, body), gateway);
  if (!response) throw new Error(`The gateway has no route for context ${command}`);
  const text = await response.text();
  return { status: response.status, body: JSON.parse(text), text };
}

const bearer = (context: ContextRecord) => `Bearer ${context.contextKey}`;

/** The handler as the CLI runs it with the state on this machine: the key comes from the environment. */
function inProcess<T>(context: ContextRecord, run: (commands: ContextCommands) => T): T {
  const originalLog = console.log;
  console.log = () => {};
  process.env[RAVI_CONTEXT_KEY_ENV] = context.contextKey;
  try {
    return run(new ContextCommands());
  } finally {
    delete process.env[RAVI_CONTEXT_KEY_ENV];
    console.log = originalLog;
  }
}

/** `lastUsedAt` moves on every resolution of the key, so it is the one field two reads of one context may differ in. */
function stable<T>(payload: T): T {
  const copy = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
  delete copy.lastUsedAt;
  return copy as T;
}

describe("context whoami and context check answer the same over every way in", () => {
  let stateDir: string | null = null;
  let restoreEnv: (() => void) | null = null;

  beforeEach(async () => {
    restoreEnv = clearInheritedRuntimeContextEnv();
    stateDir = await createIsolatedRaviState("ravi-context-reads-transport-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
    restoreEnv?.();
    restoreEnv = null;
  });

  function parentAndChild() {
    dbCreateAgent({ id: "transport-contract-agent", cwd: "/tmp/transport-contract-agent" });
    const parent = createRuntimeContext({
      kind: "test-runtime",
      agentId: "transport-contract-agent",
      capabilities: [...READS_BY_NAME.map(cap), cap(HELD), cap(NOT_HELD)],
      metadata: { purpose: "transport-contract" },
    });
    // The child holds less than its parent: what the parent may is not what the child may.
    const child = issueRuntimeContext({
      parent,
      cliName: "transport-contract-child",
      capabilities: [...READS_BY_NAME.map(cap), cap(HELD)],
      inheritCapabilities: false,
    });
    return { parent, child };
  }

  /** A context that holds the group `execute:group:context` and `HELD`. No case reads a route with it while it is live. */
  function asking(options: { expiresAt?: number } = {}) {
    return createRuntimeContext({ capabilities: [cap(READS_BY_GROUP), cap(HELD)], ...options });
  }

  it("gives the gateway caller the identity the handler gives, for a context and for its child", async () => {
    const { parent, child } = parentAndChild();
    for (const context of [parent, child]) {
      const local = inProcess(context, (commands) => commands.whoami(true));
      const remote = await overGateway("whoami", bearer(context));
      expect(remote.status).toBe(200);
      expect(stable(remote.body)).toEqual(stable(local) as never);
      expect(remote.body.contextId).toBe(context.contextId);
      expect(remote.text).not.toContain(context.contextKey);
    }
    const childIdentity = await overGateway("whoami", bearer(child));
    expect((childIdentity.body.lineage as { parentContextId?: string }).parentContextId).toBe(parent.contextId);
    expect(childIdentity.body.capabilities).toEqual([...READS_BY_NAME.map(cap), cap(HELD)]);
  });

  it("gives the gateway caller the decision the handler gives, allowed or not", async () => {
    const { parent, child } = parentAndChild();
    const expected = [
      { context: parent, triple: HELD, allowed: true },
      { context: parent, triple: NOT_HELD, allowed: true },
      { context: child, triple: HELD, allowed: true },
      // A capability the parent holds and the child was not issued: the child's own key answers NO.
      { context: child, triple: NOT_HELD, allowed: false },
      { context: parent, triple: ["admin", "system", "*"] as const, allowed: false },
    ];
    for (const { context, triple, allowed } of expected) {
      const local = inProcess(context, (commands) => commands.check(triple[0], triple[1], triple[2], true));
      const remote = await overGateway("check", bearer(context), checkBody(triple));
      // A capability not held is an answer, not a failure: 200 with `allowed: false`, never an error to retry around.
      expect(remote.status).toBe(200);
      expect(remote.body).toEqual(local as never);
      expect(remote.body.allowed).toBe(allowed);
      expect(remote.body.contextId).toBe(context.contextId);
      expect(remote.text).not.toContain(context.contextKey);
    }
  });

  it("never answers allowed when the configured provider chain cannot answer", async () => {
    const { parent } = parentAndChild();
    for (const chain of ["no-such-provider", "external-authority"]) {
      dbSetSetting(PERMISSION_PROVIDER_IDS_SETTING, chain);
      try {
        // The handler answers NO for a capability the context holds: nobody in the chain can say yes.
        const local = inProcess(parent, (commands) => commands.check(HELD[0], HELD[1], HELD[2], true));
        expect((local as { allowed: boolean }).allowed).toBe(false);
        // The gateway cannot even establish that the caller may ask, so it refuses the question. Either way the
        // caller never reads `allowed: true`, and a refused question is not mistaken for an answer.
        for (const command of ["whoami", "check"] as const) {
          const remote = await overGateway(command, bearer(parent), command === "check" ? checkBody(HELD) : {});
          expect({ chain, command, status: remote.status, code: remote.body.error?.code }).toEqual({
            chain,
            command,
            status: 403,
            code: "PERMISSION_DENIED",
          });
          expect("allowed" in remote.body).toBe(false);
          expect(remote.text).not.toContain(parent.contextKey);
        }
      } finally {
        dbDeleteSetting(PERMISSION_PROVIDER_IDS_SETTING);
      }
    }
    // The chain is read per question: with the default back, the same key is allowed again.
    expect((await overGateway("check", bearer(parent), checkBody(HELD))).body.allowed).toBe(true);
  });

  it("refuses a missing, malformed, unknown, expired or revoked key before any answer", async () => {
    const { parent } = parentAndChild();
    const expired = asking({ expiresAt: Date.now() - 1 });
    const revoked = asking();
    revokeRuntimeContext(revoked.contextId);
    const unknownKey = ["rctx", "transport", "contract", "unknown"].join("_");
    const cases: Array<{ name: string; authorization: string | null; status: number; code: string; key?: string }> = [
      // No key at all is a caller nobody vouched for: refused as a permission, not asked to refresh a credential.
      { name: "missing", authorization: null, status: 403, code: "PERMISSION_DENIED" },
      { name: "not a bearer", authorization: `Basic ${parent.contextKey}`, status: 401, code: "AUTH_REQUIRED" },
      { name: "not a context key", authorization: "Bearer not-a-context-key", status: 401, code: "AUTH_REQUIRED" },
      { name: "unknown", authorization: `Bearer ${unknownKey}`, status: 401, code: "AUTH_REQUIRED", key: unknownKey },
      {
        name: "expired",
        authorization: bearer(expired),
        status: 401,
        code: "CONTEXT_EXPIRED",
        key: expired.contextKey,
      },
      { name: "revoked", authorization: bearer(revoked), status: 401, code: "AUTH_REQUIRED", key: revoked.contextKey },
    ];
    for (const { name, authorization, status, code, key } of cases) {
      for (const command of ["whoami", "check"] as const) {
        const answer = await overGateway(command, authorization, command === "check" ? checkBody(HELD) : {});
        expect({ name, command, status: answer.status, code: answer.body.error?.code }).toEqual({
          name,
          command,
          status,
          code,
        });
        expect("allowed" in answer.body).toBe(false);
        expect("contextId" in answer.body).toBe(false);
        if (key) expect(answer.text).not.toContain(key);
      }
    }
  });

  it("refuses a live key that was not granted the read, apart from the answer NO", async () => {
    // Holds the capability it asks about, and neither read: the gateway refuses the question itself.
    const withoutReads = createRuntimeContext({ capabilities: [cap(HELD)] });
    for (const command of ["whoami", "check"] as const) {
      const answer = await overGateway(command, bearer(withoutReads), command === "check" ? checkBody(HELD) : {});
      expect(answer.status).toBe(403);
      expect(answer.body.error).toMatchObject({
        code: "PERMISSION_DENIED",
        capability: `read:context:${command}`,
        stage: "command_access",
      });
      // Not `allowed: false`: a caller that reads a refused question as a NO would hide a missing grant.
      expect("allowed" in answer.body).toBe(false);
      expect(answer.text).not.toContain(withoutReads.contextKey);
    }
    // A key with `whoami` by name and one unrelated capability, without `check`: 200 from `whoami`, 403 from `check`.
    // Only this direction is tried.
    const whoamiOnly = createRuntimeContext({ capabilities: [cap(READS_BY_NAME[0]), cap(HELD)] });
    expect((await overGateway("whoami", bearer(whoamiOnly))).status).toBe(200);
    expect((await overGateway("check", bearer(whoamiOnly), checkBody(HELD))).status).toBe(403);
    // A child asked with `check` by name and without inheritance, under a parent whose grants are
    // `execute:group:context` and one unrelated capability, is not issued. Only this parent is tried.
    expect(() =>
      issueRuntimeContext({
        parent: asking(),
        cliName: "transport-contract-child",
        capabilities: [cap(READS_BY_NAME[1])],
        inheritCapabilities: false,
      }),
    ).toThrow(/not granted by parent/i);
  });

  it("opens both reads to a wildcard grant on the context resource and to the system admin grant", async () => {
    for (const grant of [
      ["read", "context", "*"],
      ["admin", "system", "*"],
    ] as const) {
      const context = createRuntimeContext({ capabilities: [cap(grant)] });
      expect((await overGateway("whoami", bearer(context))).status).toBe(200);
      expect((await overGateway("check", bearer(context), checkBody(NOT_HELD))).status).toBe(200);
    }
  });

  it("keeps answering an ordinary child whose parent was revoked without cascade, until the child itself is revoked", async () => {
    const { parent, child } = parentAndChild();
    expect((await overGateway("check", bearer(child), checkBody(HELD))).body.allowed).toBe(true);

    // A revoke with the cascade off, which is what `context revoke --no-cascade` asks the registry for. This child is
    // an ordinary one (no actor projection, no bridge turn), so that revoke alone does not end it. Projections and
    // bridge keys are another matter, and this case runs no turn: see the spec for what is and is not stated.
    const revoked = revokeRuntimeContext(parent.contextId, { cascade: false, reason: "turn_context_rotated" });
    expect(revoked.cascaded).toHaveLength(0);

    for (const command of ["whoami", "check"] as const) {
      const refused = await overGateway(command, bearer(parent), command === "check" ? checkBody(HELD) : {});
      expect(refused.status).toBe(401);
      expect(refused.body.error?.code).toBe("AUTH_REQUIRED");
    }
    // The child outlives its parent: the same answers as before, on the route and on the handler, with the revoked
    // parent still named in its lineage. A caller that takes the parent's revocation for the child's is wrong.
    const identity = await overGateway("whoami", bearer(child));
    expect(identity.status).toBe(200);
    expect(identity.body).toMatchObject({ contextId: child.contextId, lineage: { parentContextId: parent.contextId } });
    expect(stable(identity.body)).toEqual(stable(inProcess(child, (commands) => commands.whoami(true))) as never);
    for (const [triple, allowed] of [
      [HELD, true],
      [NOT_HELD, false],
    ] as const) {
      const decision = await overGateway("check", bearer(child), checkBody(triple));
      expect(decision.status).toBe(200);
      expect(decision.body.allowed).toBe(allowed);
    }

    // Ending the child takes a revoke of the child, which is what this fixture does (a cascading revoke above it is
    // the next case).
    revokeRuntimeContext(child.contextId);
    const after = await overGateway("check", bearer(child), checkBody(HELD));
    expect(after.status).toBe(401);
    expect(after.body.error?.code).toBe("AUTH_REQUIRED");
    expect("allowed" in after.body).toBe(false);
  });

  it("stops answering a key the moment it is revoked, and its children with a cascading revoke", async () => {
    const { parent, child } = parentAndChild();
    // Both keys answer first: nothing below may be served from this answer.
    expect((await overGateway("check", bearer(parent), checkBody(HELD))).body.allowed).toBe(true);
    expect((await overGateway("check", bearer(child), checkBody(HELD))).body.allowed).toBe(true);

    // The default of `revokeRuntimeContext` and of `ravi context revoke`: the descendants are revoked too.
    const revoked = revokeRuntimeContext(parent.contextId);
    expect(revoked.cascaded.map((context) => context.contextId)).toEqual([child.contextId]);

    for (const context of [parent, child]) {
      expect(resolveAuth(gatewayRequest("check", bearer(context))).reason).toBe("revoked");
      for (const command of ["whoami", "check"] as const) {
        const answer = await overGateway(command, bearer(context), command === "check" ? checkBody(HELD) : {});
        expect(answer.status).toBe(401);
        expect(answer.body.error?.code).toBe("AUTH_REQUIRED");
        expect("allowed" in answer.body).toBe(false);
        expect(answer.text).not.toContain(context.contextKey);
      }
    }
  });

  it("records each gateway read under the context that asked and its parent, without the key", async () => {
    const { parent, child } = parentAndChild();
    const check = registry.commands.find((command) => command.fullName === "context.check");
    if (!check) throw new Error("context.check is not in the registry");
    for (const { context, triple, allowed, parentContextId } of [
      { context: parent, triple: HELD, allowed: true, parentContextId: null },
      { context: child, triple: NOT_HELD, allowed: false, parentContextId: parent.contextId },
    ]) {
      const auth = resolveAuth(gatewayRequest("check", bearer(context)));
      expect(auth.authenticated).toBe(true);
      const events: AuditEvent[] = [];
      const result = await dispatch(check, checkBody(triple), auth.context, {
        contextRecord: auth.contextRecord,
        emitAudit: (event) => {
          events.push(event);
        },
      });
      expect(((await result.response.json()) as { allowed: boolean }).allowed).toBe(allowed);
      expect(events).toHaveLength(1);
      // A NO is a read that worked: the audit says who asked, the answer says what they may.
      expect(events[0]).toMatchObject({
        group: "context",
        name: "check",
        outcome: "succeeded",
        isError: false,
        contextId: context.contextId,
        parentContextId,
        agentId: "transport-contract-agent",
      });
      expect(JSON.stringify(events[0])).not.toContain(context.contextKey);
    }
  });

  it("prints from the CLI process what the gateway answers, and fails with the gateway's code", async () => {
    const { child } = parentAndChild();
    const expired = asking({ expiresAt: Date.now() - 1 });
    const revoked = asking();
    revokeRuntimeContext(revoked.contextId);
    const withoutReads = createRuntimeContext({ capabilities: [cap(HELD)] });

    // The CLI process gets a home and a state directory of its own, with no database: whatever it prints came from
    // the gateway, which is the only side that knows these keys.
    const home = mkdtempSync(join(tmpdir(), "ravi-context-reads-cli-"));
    const cliStateDir = join(home, "state");
    const server = serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        return (await handleGatewayRequest(request, gateway)) ?? new Response("not found", { status: 404 });
      },
    });
    const cli = async (context: ContextRecord, args: string[]) => {
      const proc = spawn(["bun", "--no-env-file", "--config=/dev/null", "src/cli/index.ts", ...args, "--json"], {
        env: {
          PATH: process.env.PATH,
          HOME: home,
          RAVI_STATE_DIR: cliStateDir,
          RAVI_CONTEXT_KEY: context.contextKey,
          RAVI_GATEWAY_URL: server.url.origin,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      expect(`${stdout}${stderr}`).not.toContain(context.contextKey);
      return { exitCode, json: JSON.parse(stdout) as Answer["body"] };
    };
    try {
      const identity = await cli(child, ["context", "whoami"]);
      expect(identity.exitCode).toBe(0);
      expect(stable(identity.json)).toEqual(stable((await overGateway("whoami", bearer(child))).body));

      for (const triple of [HELD, NOT_HELD]) {
        const decision = await cli(child, ["context", "check", ...triple]);
        // `allowed: false` is exit 0 with the answer in the payload: a caller reads the field, not the exit code.
        expect(decision.exitCode).toBe(0);
        expect(decision.json).toEqual((await overGateway("check", bearer(child), checkBody(triple))).body);
      }
      expect((await cli(child, ["context", "check", ...NOT_HELD])).json.allowed).toBe(false);

      for (const { context, code } of [
        { context: expired, code: "CONTEXT_EXPIRED" },
        { context: revoked, code: "AUTH_REQUIRED" },
        { context: withoutReads, code: "PERMISSION_DENIED" },
      ]) {
        const refused = await cli(context, ["context", "check", ...HELD]);
        const direct = await overGateway("check", bearer(context), checkBody(HELD));
        expect(direct.body.error?.code).toBe(code);
        expect(refused.exitCode).not.toBe(0);
        expect(refused.json.error?.code).toBe(code);
        expect("allowed" in refused.json).toBe(false);
      }
      expect(existsSync(join(cliStateDir, "ravi.db"))).toBe(false);
    } finally {
      server.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  }, 180_000);
});
