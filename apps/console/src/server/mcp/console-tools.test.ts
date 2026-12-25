import { createHash, createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";

import { ConsoleApiError } from "@/server/console/api-error";
import {
  listOperationsForActor,
  PAGES_SHIP_OPERATION_ID,
  runOperation,
  type OperationDefinition,
  type OperationDeps,
  type OperationRunResult,
} from "@/server/console/operations";

import {
  callConsoleMcpTool,
  canonicalInputHash,
  CONSOLE_MCP_CONFIRMATION_TTL_MS,
  CONSOLE_MCP_SCOPES,
  handleConsoleToolsCallRequest,
  handleConsoleToolsListRequest,
  listConsoleMcpTools,
  type ConsoleMcpCaller,
  type ConsoleMcpInputResponse,
  type ConsoleMcpProtocol,
  type ConsoleMcpToolsDeps,
} from "./console-tools";
import { CONFIRMATION_STAGE_TTL_MS, mintConfirmation, type ConsumeConfirmationInput } from "./confirmations";
import {
  BRIDGE,
  caller,
  CLIENT_OF_TOKEN,
  CLIENT_X,
  CLIENT_Y,
  definition,
  DESTRUCTIVE_OP,
  JTI,
  KEYS,
  makeDeps,
  NOW,
  ORG,
  PAGE_CHAT_ONLY,
  READ_OP,
  READ_WRITE,
  TOKEN_X1,
  TOKEN_X2,
  TOKEN_Y,
  USER,
  WRITE_OP,
} from "./console-tools.test-kit";
import type { AgentBridge } from "./agent-bridges";
import { INVALID_BRIDGE_METADATA } from "./bridge-kind";
import { mcpToolName } from "./tool-names";
import { preparePagesShipUpload, type PagesShipDeps } from "@/server/console/operations/pages-ship";

import { testRole } from "@/server/console/authorization/test-helpers";

describe("Console MCP tools/list", () => {
  test("lists MCP reads and writes with annotations, never destructive or page-chat-only operations", async () => {
    const { deps, memberLookups } = makeDeps();
    const { tools } = await listConsoleMcpTools(caller(), deps);

    expect(tools.map((tool) => tool.operationId)).toEqual([READ_OP.id, WRITE_OP.id]);
    expect(memberLookups).toEqual([{ organizationId: ORG, userId: USER, bridgeId: BRIDGE }]);

    const [read, write] = tools;
    expect(read!.annotations).toEqual({
      title: READ_OP.title,
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(read!.inputSchema.properties).not.toHaveProperty("confirmationToken");

    expect(write!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(write!.inputSchema.properties).toHaveProperty("confirmationToken");
    expect(write!.inputSchema.required).toEqual(["project", "viewId"]);
    expect(write!.description).toContain("show the preview to the person");
  });

  test("hides writes without the write scope and refuses without the read scope", async () => {
    const { deps } = makeDeps();
    const readOnly = await listConsoleMcpTools(caller([CONSOLE_MCP_SCOPES.read]), deps);
    expect(readOnly.tools.map((tool) => tool.operationId)).toEqual([READ_OP.id]);

    await expect(listConsoleMcpTools(caller(["mcp.bridge.tools.read"]), deps)).rejects.toMatchObject({
      status: 403,
      payload: { error: "scope_required", reason: CONSOLE_MCP_SCOPES.read },
    });
  });

  test("refuses when the membership or bridge is no longer active", async () => {
    const { deps } = makeDeps({ loadMember: async () => null });
    await expect(listConsoleMcpTools(caller(), deps)).rejects.toMatchObject({
      status: 403,
      payload: { error: "mcp_access_revoked" },
    });
  });

  test("sorts the tools by operation id with a fixed key order, whatever order the registry gives", async () => {
    const zeta = definition({ id: "ravi.zeta.read", class: "read" });
    const alpha = definition({ id: "ravi.alpha.read", class: "read" });
    const { deps } = makeDeps({ listOperations: () => [zeta, WRITE_OP, alpha, READ_OP] });
    const first = await listConsoleMcpTools(caller(), deps);
    expect(first.tools.map((tool) => tool.operationId)).toEqual([alpha.id, READ_OP.id, WRITE_OP.id, zeta.id]);
    for (const tool of first.tools) {
      expect(Object.keys(tool)).toEqual([
        "operationId",
        "title",
        "description",
        "class",
        "needsConfirmation",
        "inputSchema",
        "annotations",
      ]);
    }

    const reversed = makeDeps({ listOperations: () => [READ_OP, alpha, WRITE_OP, zeta] });
    const second = await listConsoleMcpTools(caller(), reversed.deps);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });
});

describe("Console MCP tools/call", () => {
  test("runs a read at once as the member, with the role read from the Console", async () => {
    const { deps, runs } = makeDeps();
    const result = await callConsoleMcpTool(
      caller([CONSOLE_MCP_SCOPES.read]),
      { operationId: READ_OP.id, arguments: { project: "demo", viewId: "v1" } },
      deps,
    );

    expect(result).toEqual({ status: "ok", operationId: READ_OP.id, class: "read", output: { ok: true, id: READ_OP.id } });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.confirmed).toBeUndefined();
    expect(runs[0]!.actor).toEqual({
      kind: "member",
      organizationId: ORG,
      userId: USER,
      email: "ana@example.com",
      orgRole: testRole("developer"),
      surface: "mcp",
      requestId: "req_1",
      site: null,
      pagesSessionId: null,
    });
  });

  test("a write without a token returns a preview and a token, and runs nothing", async () => {
    const { deps, runs } = makeDeps();
    const result = await callConsoleMcpTool(
      caller(),
      { operationId: WRITE_OP.id, arguments: { project: "demo", viewId: "v1", values: { name: "Ana" } } },
      deps,
    );

    expect(runs).toHaveLength(0);
    expect(result.status).toBe("confirmation_required");
    if (result.status !== "confirmation_required") throw new Error("expected a preview");
    expect(result.changes).toEqual([{ label: "viewId", value: "v1" }]);
    expect(result.expiresAt).toBe(new Date(NOW + CONSOLE_MCP_CONFIRMATION_TTL_MS).toISOString());
    expect(result.confirmationToken.startsWith("rmc2.")).toBe(true);
    expect(result.summary).toContain("Nothing has changed yet");
  });

  test("the same input (any key order) plus the token runs the write once confirmed, seeded by the token id", async () => {
    const { deps, runs } = makeDeps();
    const preview = await callConsoleMcpTool(
      caller(),
      { operationId: WRITE_OP.id, arguments: { project: "demo", viewId: "v1", values: { a: 1, b: 2 } } },
      deps,
    );
    if (preview.status !== "confirmation_required") throw new Error("expected a preview");

    const result = await callConsoleMcpTool(
      caller(),
      {
        operationId: WRITE_OP.id,
        arguments: { values: { b: 2, a: 1 }, viewId: "v1", project: "demo", confirmationToken: preview.confirmationToken },
      },
      deps,
    );

    expect(result.status).toBe("ok");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      id: WRITE_OP.id,
      confirmed: true,
      idempotencySeed: JTI,
      input: { values: { b: 2, a: 1 }, viewId: "v1", project: "demo" },
      confirmation: { via: "token", jti: JTI, oauthClientId: null },
    });
    expect(runs[0]!.input).not.toHaveProperty("confirmationToken");
  });

  test("a token for other input, another person, a forged signature or past its expiry never runs", async () => {
    const { deps, runs } = makeDeps();
    const args = { project: "demo", viewId: "v1", values: { name: "Ana" } };
    const preview = await callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: args }, deps);
    if (preview.status !== "confirmation_required") throw new Error("expected a preview");
    const token = preview.confirmationToken;

    await expect(
      callConsoleMcpTool(
        caller(),
        { operationId: WRITE_OP.id, arguments: { ...args, values: { name: "Bob" }, confirmationToken: token } },
        deps,
      ),
    ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_invalid" } });

    await expect(
      callConsoleMcpTool(
        { ...caller(), userId: "44444444-4444-4444-8444-444444444444" },
        { operationId: WRITE_OP.id, arguments: { ...args, confirmationToken: token } },
        deps,
      ),
    ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_invalid" } });

    const forged = `${token.slice(0, token.lastIndexOf("."))}.AAAA`;
    await expect(
      callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { ...args, confirmationToken: forged } }, deps),
    ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_invalid" } });

    const later = makeDeps({ now: () => NOW + CONSOLE_MCP_CONFIRMATION_TTL_MS + 1 });
    await expect(
      callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { ...args, confirmationToken: token } }, later.deps),
    ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_expired" } });

    expect(runs).toHaveLength(0);
    expect(later.runs).toHaveLength(0);
  });

  test("accepts a token signed with the previous key during a key rotation", async () => {
    const { deps, runs } = makeDeps();
    const args = { project: "demo", viewId: "v1" };
    const old = "88888888-8888-4888-8888-888888888888";
    const token = mintConfirmation(
      {
        userId: USER,
        organizationId: ORG,
        bridgeId: BRIDGE,
        oauthClientId: null,
        operationId: WRITE_OP.id,
        stage: "confirm",
        inputHash: canonicalInputHash(args),
        jti: old,
        expiresAtMs: NOW + 60_000,
      },
      { current: KEYS.previous },
    );
    const result = await callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { ...args, confirmationToken: token } }, deps);
    expect(result.status).toBe("ok");
    expect(runs[0]!.idempotencySeed).toBe(old);
  });

  test("a write needs the write scope even with a valid preview flow", async () => {
    const { deps, runs } = makeDeps();
    await expect(
      callConsoleMcpTool(caller([CONSOLE_MCP_SCOPES.read]), { operationId: WRITE_OP.id, arguments: { project: "demo" } }, deps),
    ).rejects.toMatchObject({ status: 403, payload: { error: "scope_required", reason: CONSOLE_MCP_SCOPES.write } });
    expect(runs).toHaveLength(0);
  });

  test("invalid write input is refused before a preview is issued", async () => {
    const { deps } = makeDeps({
      validateWriteInput: () => {
        throw new ConsoleApiError(400, { error: "payload_invalid", fieldErrors: { viewId: "Required" } });
      },
    });
    await expect(
      callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { project: "demo" } }, deps),
    ).rejects.toMatchObject({ status: 400, payload: { error: "payload_invalid", fieldErrors: { viewId: "Required" } } });
  });

  test("destructive, page-chat-only and unknown operations are not found", async () => {
    const { deps, runs } = makeDeps();
    for (const operationId of [DESTRUCTIVE_OP.id, PAGE_CHAT_ONLY.id, "ravi.pages.publish"]) {
      await expect(callConsoleMcpTool(caller(), { operationId, arguments: {} }, deps)).rejects.toMatchObject({
        status: 404,
        payload: { error: "operation_not_found" },
      });
    }
    expect(runs).toHaveLength(0);
  });

  test("a write without configured signing keys is unavailable, not run", async () => {
    const { deps, runs } = makeDeps({ confirmationKeys: () => null });
    await expect(
      callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { project: "demo" } }, deps),
    ).rejects.toMatchObject({ status: 503, payload: { error: "operation_unavailable" } });
    expect(runs).toHaveLength(0);
  });
});

describe("Console MCP confirmation with the token alone", () => {
  test("a token carries a small input, so the confirm call can send only the token", async () => {
    const { deps, runs } = makeDeps();
    const args = { project: "demo", viewId: "v1", values: { name: "Ana" } };
    const preview = await callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: args }, deps);
    if (preview.status !== "confirmation_required") throw new Error("expected a preview");
    expect(preview.summary).toContain('only "confirmationToken"');

    const result = await callConsoleMcpTool(
      caller(),
      { operationId: WRITE_OP.id, arguments: { confirmationToken: preview.confirmationToken } },
      deps,
    );
    expect(result.status).toBe("ok");
    expect(runs).toEqual([expect.objectContaining({ id: WRITE_OP.id, confirmed: true, idempotencySeed: JTI, input: args })]);
  });

  test("a large input stays out of the token: the token alone, or for another person, never runs", async () => {
    const { deps, runs } = makeDeps();
    const args = { project: "demo", viewId: "v1", values: { text: "x".repeat(4000) } };
    const preview = await callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: args }, deps);
    if (preview.status !== "confirmation_required") throw new Error("expected a preview");
    expect(preview.summary).toContain("same arguments");
    await expect(
      callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { confirmationToken: preview.confirmationToken } }, deps),
    ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_invalid" } });

    const small = await callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { project: "demo", viewId: "v1" } }, deps);
    if (small.status !== "confirmation_required") throw new Error("expected a preview");
    await expect(
      callConsoleMcpTool(
        { ...caller(), userId: "44444444-4444-4444-8444-444444444444" },
        { operationId: WRITE_OP.id, arguments: { confirmationToken: small.confirmationToken } },
        deps,
      ),
    ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_invalid" } });
    expect(runs).toHaveLength(0);
  });

  test("an operation's prepared input and card lines go in the token; the original arguments still confirm", async () => {
    const prepareCalls: unknown[] = [];
    const { deps, runs } = makeDeps({
      prepareConfirmation: async (_definition, call) => {
        prepareCalls.push(call);
        return { input: { project: "demo", staged: true }, changes: [{ label: "envio", value: "https://upload.test/x" }] };
      },
    });
    const args = { project: "demo", viewId: "v1", values: { text: "x".repeat(4000) } };
    const preview = await callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: args }, deps);
    if (preview.status !== "confirmation_required") throw new Error("expected a preview");
    expect(preview.changes).toEqual([{ label: "envio", value: "https://upload.test/x" }]);
    expect(prepareCalls[0]).toMatchObject({ input: args, tokenId: JTI, expiresAtMs: NOW + CONSOLE_MCP_CONFIRMATION_TTL_MS });
    expect(runs).toHaveLength(0);

    // Changed arguments never confirm, and do not spend the token.
    await expect(
      callConsoleMcpTool(
        caller(),
        { operationId: WRITE_OP.id, arguments: { project: "other", confirmationToken: preview.confirmationToken } },
        deps,
      ),
    ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_invalid" } });

    await callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { confirmationToken: preview.confirmationToken } }, deps);
    expect(runs.map((run) => run.input)).toEqual([{ project: "demo", staged: true }]);
    expect(runs[0]!.idempotencySeed).toBe(JTI);

    // The prepared run input confirms once: the original arguments plus the same token are a second use.
    await expect(
      callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { ...args, confirmationToken: preview.confirmationToken } }, deps),
    ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_used" } });
    expect(runs).toHaveLength(1);
  });

  test("the original arguments confirm a prepared input too", async () => {
    const { deps, runs } = makeDeps({
      prepareConfirmation: async () => ({ input: { project: "demo", staged: true }, changes: [] }),
    });
    const args = { project: "demo", viewId: "v1" };
    const preview = await callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: args }, deps);
    if (preview.status !== "confirmation_required") throw new Error("expected a preview");
    await callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { ...args, confirmationToken: preview.confirmationToken } }, deps);
    expect(runs.map((run) => run.input)).toEqual([{ project: "demo", staged: true }]);

    await expect(
      callConsoleMcpTool(
        caller(),
        { operationId: WRITE_OP.id, arguments: { project: "other", confirmationToken: preview.confirmationToken } },
        deps,
      ),
    ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_invalid" } });
  });
});

describe("Console MCP rmc2 confirmation: bound to bridge and OAuth client, single use", () => {
  // See `.ravi/specs/console/mcp-bridges/CHECKS.md` (Confirmations).
  const ARGS = { project: "demo", viewId: "v1", values: { name: "Ana" } };
  const OTHER_BRIDGE = "33333333-3333-4333-8333-444444444444";

  async function previewToken(deps: ConsoleMcpToolsDeps, who: ConsoleMcpCaller = caller(), args: Record<string, unknown> = ARGS) {
    const preview = await callConsoleMcpTool(who, { operationId: WRITE_OP.id, arguments: args }, deps);
    if (preview.status !== "confirmation_required") throw new Error("expected a preview");
    return preview.confirmationToken;
  }

  function payloadOf(token: string) {
    return JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
  }

  test("the token names the person, organization, bridge, OAuth client, operation, stage and input hash, and no secret", async () => {
    const { deps } = makeDeps();
    const token = await previewToken(deps, { ...caller(), tokenId: TOKEN_X1 });
    const payload = payloadOf(token);
    expect(payload).toEqual({
      v: 2,
      kid: KEYS.current.id,
      jti: JTI,
      uid: USER,
      org: ORG,
      bid: BRIDGE,
      cid: CLIENT_X,
      op: WRITE_OP.id,
      ih: canonicalInputHash(ARGS),
      st: "confirm",
      exp: Math.floor((NOW + CONSOLE_MCP_CONFIRMATION_TTL_MS) / 1000),
      in: ARGS,
    });
    expect(token).not.toContain(KEYS.current.key);
    expect(token.length).toBeLessThanOrEqual(4096);
  });

  test("a token minted on bridge A is refused on bridge B, and nothing runs", async () => {
    const { deps, runs, consumed } = makeDeps();
    const token = await previewToken(deps);
    for (const args of [{ ...ARGS, confirmationToken: token }, { confirmationToken: token }]) {
      await expect(
        callConsoleMcpTool({ ...caller(), bridgeId: OTHER_BRIDGE }, { operationId: WRITE_OP.id, arguments: args }, deps),
      ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_invalid" } });
    }
    expect(runs).toHaveLength(0);
    expect(consumed).toHaveLength(0);
  });

  test("a token minted by client X is refused for client Y; another token row of client X (a refresh) still confirms", async () => {
    const { deps, runs } = makeDeps();
    const token = await previewToken(deps, { ...caller(), tokenId: TOKEN_X1 });

    // Client Y, and a caller with no token id at all (cid null), are other clients.
    for (const who of [{ ...caller(), tokenId: TOKEN_Y }, caller()]) {
      await expect(
        callConsoleMcpTool(who, { operationId: WRITE_OP.id, arguments: { ...ARGS, confirmationToken: token } }, deps),
      ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_invalid" } });
    }
    expect(runs).toHaveLength(0);

    const result = await callConsoleMcpTool(
      { ...caller(), tokenId: TOKEN_X2 },
      { operationId: WRITE_OP.id, arguments: { ...ARGS, confirmationToken: token } },
      deps,
    );
    expect(result.status).toBe("ok");
    expect(runs).toHaveLength(1);
    expect(runs[0]!.confirmation).toEqual({ via: "token", jti: JTI, oauthClientId: CLIENT_X });
  });

  test("a token whose client lookup fails is refused as revoked access, before any preview or run", async () => {
    const { deps, runs, consumed } = makeDeps({
      oauthClientId: async () => {
        throw new ConsoleApiError(403, { error: "mcp_access_revoked" });
      },
    });
    await expect(
      callConsoleMcpTool({ ...caller(), tokenId: TOKEN_X1 }, { operationId: WRITE_OP.id, arguments: ARGS }, deps),
    ).rejects.toMatchObject({ status: 403, payload: { error: "mcp_access_revoked" } });
    expect(runs).toHaveLength(0);
    expect(consumed).toHaveLength(0);
  });

  test("changed arguments are refused and do not spend the token", async () => {
    const { deps, runs, consumed } = makeDeps();
    const token = await previewToken(deps);
    for (const args of [
      { ...ARGS, values: { name: "Bob" } },
      { ...ARGS, extra: true },
      { project: "demo", viewId: "v1" },
    ]) {
      await expect(
        callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { ...args, confirmationToken: token } }, deps),
      ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_invalid" } });
    }
    expect(runs).toHaveLength(0);
    expect(consumed).toHaveLength(0);
    expect((await callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { ...ARGS, confirmationToken: token } }, deps)).status).toBe("ok");
  });

  test("a token for another operation is refused", async () => {
    const OTHER_WRITE = definition({ id: "ravi.bases.views.rows.update", class: "write" });
    const { deps, runs } = makeDeps({ listOperations: () => [READ_OP, WRITE_OP, OTHER_WRITE] });
    const token = await previewToken(deps);
    await expect(
      callConsoleMcpTool(caller(), { operationId: OTHER_WRITE.id, arguments: { ...ARGS, confirmationToken: token } }, deps),
    ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_invalid" } });
    expect(runs).toHaveLength(0);
  });

  test("an expired token is refused and nothing is consumed", async () => {
    const { deps } = makeDeps();
    const token = await previewToken(deps);
    const later = makeDeps({ now: () => NOW + CONSOLE_MCP_CONFIRMATION_TTL_MS });
    await expect(
      callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { ...ARGS, confirmationToken: token } }, later.deps),
    ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_expired" } });
    expect(later.runs).toHaveLength(0);
    expect(later.consumed).toHaveLength(0);
  });

  test("a second use is confirmation_used and the operation ran once, with the arguments or the token alone", async () => {
    for (const second of [{ ...ARGS }, {}]) {
      const { deps, runs, consumed } = makeDeps();
      const token = await previewToken(deps);
      const first = await callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { ...ARGS, confirmationToken: token } }, deps);
      expect(first.status).toBe("ok");
      await expect(
        callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { ...second, confirmationToken: token } }, deps),
      ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_used" } });
      expect(runs).toHaveLength(1);
      expect(consumed).toEqual([
        {
          jti: JTI,
          organizationId: ORG,
          bridgeId: BRIDGE,
          userId: USER,
          oauthClientId: null,
          operationId: WRITE_OP.id,
          stage: "confirm",
          outcome: "used",
          expiresAtMs: Math.floor((NOW + CONSOLE_MCP_CONFIRMATION_TTL_MS) / 1000) * 1000,
        },
      ]);
    }
  });

  test("the token is spent before the run: a run that fails still needs a new preview", async () => {
    let calls = 0;
    const { deps, consumed } = makeDeps({
      runOperation: async (input) => {
        await input.beforeDispatch?.();
        calls += 1;
        throw new ConsoleApiError(503, { error: "operation_unavailable" });
      },
    });
    const token = await previewToken(deps);
    await expect(
      callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { ...ARGS, confirmationToken: token } }, deps),
    ).rejects.toMatchObject({ status: 503 });
    await expect(
      callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { ...ARGS, confirmationToken: token } }, deps),
    ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_used" } });
    expect(calls).toBe(1);
    expect(consumed).toHaveLength(1);
  });

  test("a confirm the registry refuses before running (rate limit) keeps its token; the same token confirms after the wait", async () => {
    let limited = true;
    const dispatched: unknown[] = [];
    const registryDeps: OperationDeps = {
      isRateLimited: () => limited,
      insertAudit: async () => {},
      handlers: [
        {
          definition: WRITE_OP,
          projectBound: false,
          run: async (call) => {
            dispatched.push(call.input);
            return { ok: true };
          },
        },
      ],
    };
    // The real registry, with the operation's handler and the limiter replaced.
    const { deps, consumed } = makeDeps({ runOperation: (input) => runOperation(input, registryDeps) });
    const token = await previewToken(deps);

    await expect(
      callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { ...ARGS, confirmationToken: token } }, deps),
    ).rejects.toMatchObject({ status: 429, payload: { error: "operation_rate_limited" } });
    expect(consumed).toHaveLength(0);
    expect(dispatched).toHaveLength(0);

    limited = false;
    const result = await callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { confirmationToken: token } }, deps);
    expect(result).toMatchObject({ status: "ok", output: { ok: true } });
    expect(consumed).toHaveLength(1);
    expect(dispatched).toEqual([ARGS]);
    await expect(
      callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { ...ARGS, confirmationToken: token } }, deps),
    ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_used" } });
    expect(dispatched).toHaveLength(1);
  });

  test("a small input of multi-byte text is previewed; when it does not fit the token, the confirm sends the arguments", async () => {
    const { deps, runs } = makeDeps();
    // Under the inline bound in characters, but several thousand bytes of UTF-8: the token cannot carry it.
    const args = { project: "demo", viewId: "v1", values: { text: "ção日本".repeat(330) } };
    expect(JSON.stringify(args).length).toBeLessThan(2048);
    const preview = await callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: args }, deps);
    if (preview.status !== "confirmation_required") throw new Error("expected a preview");
    expect(preview.confirmationToken.length).toBeLessThanOrEqual(4096);
    expect(payloadOf(preview.confirmationToken)).not.toHaveProperty("in");
    expect(preview.summary).toContain("same arguments");
    expect(preview.summary).not.toContain("only \"confirmationToken\"");

    await expect(
      callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { confirmationToken: preview.confirmationToken } }, deps),
    ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_invalid" } });
    const result = await callConsoleMcpTool(
      caller(),
      { operationId: WRITE_OP.id, arguments: { ...args, confirmationToken: preview.confirmationToken } },
      deps,
    );
    expect(result.status).toBe("ok");
    expect(runs.map((run) => run.input)).toEqual([args]);

    // A short accented input still rides in the token.
    const short = { project: "demo", viewId: "v1", values: { text: "ação" } };
    const carried = await callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: short }, deps);
    if (carried.status !== "confirmation_required") throw new Error("expected a preview");
    expect(payloadOf(carried.confirmationToken).in).toEqual(short);
  });

  test("a prepared input too large for the token is refused as invalid arguments, never as an unavailable Console", async () => {
    const { deps, runs } = makeDeps({
      prepareConfirmation: async () => ({ input: { project: "demo", title: "ção日本".repeat(400), staged: true }, changes: [] }),
    });
    await expect(callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: ARGS }, deps)).rejects.toMatchObject({
      status: 400,
      payload: { error: "payload_invalid", fieldErrors: { input: expect.any(String) } },
    });
    expect(runs).toHaveLength(0);
  });

  test("when the consume finds the token already used, nothing runs", async () => {
    const { deps, runs } = makeDeps({ consumeConfirmation: async () => false });
    const token = await previewToken(deps);
    await expect(
      callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { ...ARGS, confirmationToken: token } }, deps),
    ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_used" } });
    expect(runs).toHaveLength(0);
  });

  test("an rmc1 token, correctly signed under the retired scheme, is refused", async () => {
    const { deps, runs, consumed } = makeDeps();
    const payload = {
      v: 1,
      kid: KEYS.current.id,
      jti: JTI,
      uid: USER,
      org: ORG,
      op: WRITE_OP.id,
      ih: canonicalInputHash(ARGS),
      exp: Math.floor((NOW + 60_000) / 1000),
      in: ARGS,
    };
    const signingInput = `rmc1.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
    const derived = createHmac("sha256", KEYS.current.key).update("ravi.mcp.console.confirmation.v1").digest();
    const rmc1 = `${signingInput}.${createHmac("sha256", derived).update(signingInput).digest("base64url")}`;
    // The same payload under the rmc2 prefix, signed with the v1 key, is no better.
    const relabeled = `rmc2.${signingInput.slice(5)}.${createHmac("sha256", derived).update(`rmc2.${signingInput.slice(5)}`).digest("base64url")}`;
    for (const token of [rmc1, relabeled]) {
      for (const args of [{ ...ARGS, confirmationToken: token }, { confirmationToken: token }]) {
        await expect(callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: args }, deps)).rejects.toMatchObject({
          status: 409,
          payload: { error: "confirmation_invalid" },
        });
      }
    }
    expect(runs).toHaveLength(0);
    expect(consumed).toHaveLength(0);
  });

  test("a token of another stage, a token without a client field, or with a jti that is not a UUID is refused", async () => {
    const { deps, runs } = makeDeps();
    const base = {
      userId: USER,
      organizationId: ORG,
      bridgeId: BRIDGE,
      oauthClientId: null,
      operationId: WRITE_OP.id,
      inputHash: canonicalInputHash(ARGS),
      jti: JTI,
      expiresAtMs: NOW + 60_000,
    };
    for (const stage of ["secret", "upload"] as const) {
      const token = mintConfirmation({ ...base, stage }, KEYS);
      await expect(
        callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { ...ARGS, confirmationToken: token } }, deps),
      ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_invalid" } });
    }
    const resign = (payload: Record<string, unknown>) => {
      const signingInput = `rmc2.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
      const derived = createHmac("sha256", KEYS.current.key).update("ravi.mcp.console.confirmation.v2").digest();
      return `${signingInput}.${createHmac("sha256", derived).update(signingInput).digest("base64url")}`;
    };
    const good = payloadOf(mintConfirmation({ ...base, stage: "confirm" }, KEYS));
    // The re-signing helper is right: the untouched payload confirms.
    const { cid: _cid, ...withoutClient } = good;
    // `fo` is only `true` and opens a form, never route 1; `ot` names a token only on a stage `upload` state.
    const malformed = [{ ...good, fo: false }, { ...good, fo: "yes" }, { ...good, fo: true }, { ...good, ot: "a".repeat(43) }];
    for (const payload of [withoutClient, { ...good, jti: "tok_1" }, { ...good, cid: 7 }, { ...good, v: 1 }, ...malformed]) {
      await expect(
        callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { ...ARGS, confirmationToken: resign(payload) } }, deps),
      ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_invalid" } });
    }
    expect(runs).toHaveLength(0);
    expect((await callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { ...ARGS, confirmationToken: resign(good) } }, deps)).status).toBe("ok");
  });

  test("a token that is not a string, or too long, is refused", async () => {
    const { deps, runs } = makeDeps();
    await expect(
      callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { ...ARGS, confirmationToken: 42 } }, deps),
    ).rejects.toMatchObject({ status: 400, payload: { error: "confirmation_invalid" } });
    await expect(
      callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { ...ARGS, confirmationToken: `rmc2.${"a".repeat(5000)}.b` } }, deps),
    ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_invalid" } });
    expect(runs).toHaveLength(0);
  });

  test("token-alone confirm still works and records how it was confirmed", async () => {
    const { deps, runs } = makeDeps();
    const token = await previewToken(deps, { ...caller(), tokenId: TOKEN_X1 });
    const result = await callConsoleMcpTool(
      { ...caller(), tokenId: TOKEN_X1 },
      { operationId: WRITE_OP.id, arguments: { confirmationToken: token } },
      deps,
    );
    expect(result.status).toBe("ok");
    expect(runs).toEqual([
      {
        id: WRITE_OP.id,
        actor: expect.anything(),
        input: ARGS,
        confirmed: true,
        idempotencySeed: JTI,
        confirmation: { via: "token", jti: JTI, oauthClientId: CLIENT_X },
        beforeDispatch: expect.any(Function),
      },
    ]);
  });
});

describe("Console MCP ravi.pages.ship", () => {
  test("is listed with the write scope and previews a publish without running it", async () => {
    const { deps, runs } = makeDeps({ listOperations: listOperationsForActor, describeChange: undefined, validateWriteInput: undefined });
    const { tools } = await listConsoleMcpTools(caller(), deps);
    const ship = tools.find((tool) => tool.operationId === PAGES_SHIP_OPERATION_ID)!;
    expect(ship.needsConfirmation).toBe(true);
    expect(ship.inputSchema.properties).toHaveProperty("confirmationToken");
    expect(ship.description).toContain("show the preview to the person");
    const readOnly = await listConsoleMcpTools(caller([CONSOLE_MCP_SCOPES.read]), deps);
    expect(readOnly.tools.some((tool) => tool.operationId === PAGES_SHIP_OPERATION_ID)).toBe(false);

    const preview = await callConsoleMcpTool(
      caller(),
      { operationId: PAGES_SHIP_OPERATION_ID, arguments: { project: "prs", title: "Teste", body: "<h1>Oi</h1>", route: "/teste" } },
      deps,
    );
    expect(preview.status).toBe("confirmation_required");
    if (preview.status !== "confirmation_required") throw new Error("expected a preview");
    expect(preview.changes).toContainEqual({ label: "rota", value: "/teste (substitui o que essa rota mostra hoje)" });
    expect(preview.changes).toContainEqual({ label: "visibilidade", value: "privada (só membros com acesso)" });
    expect(runs).toEqual([]);
  });

  test("bad input is refused at the preview, before any token", async () => {
    const { deps, runs } = makeDeps({ listOperations: listOperationsForActor, describeChange: undefined, validateWriteInput: undefined });
    await expect(
      callConsoleMcpTool(
        caller(),
        { operationId: PAGES_SHIP_OPERATION_ID, arguments: { project: "prs", title: "T", body: "x", html: "<html></html>" } },
        deps,
      ),
    ).rejects.toMatchObject({ status: 400, payload: { error: "payload_invalid", fieldErrors: { body: expect.any(String) } } });
    await expect(
      callConsoleMcpTool(caller(), { operationId: PAGES_SHIP_OPERATION_ID, arguments: { project: "prs", title: "T", body: "x", visibility: "password" } }, deps),
    ).rejects.toMatchObject({ status: 400, payload: { error: "payload_invalid" } });
    expect(runs).toEqual([]);
  });
});

describe("Console MCP internal routes", () => {
  const hmacConfig = { currentId: "worker-k1", currentKey: "worker-hmac-secret" };

  function signedRequest(path: string, body: unknown, key = hmacConfig.currentKey) {
    const bodyText = JSON.stringify(body);
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signingString = [timestamp, "POST", path, createHash("sha256").update(bodyText).digest("hex")].join("\n");
    return new Request(`https://console.plataforma.example.test${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-request-id": "req_route",
        "x-ravi-hmac-timestamp": timestamp,
        "x-ravi-hmac-key-id": hmacConfig.currentId,
        "x-ravi-hmac-signature": createHmac("sha256", key).update(signingString).digest("base64"),
      },
      body: bodyText,
    });
  }

  const callerBody = { organizationId: ORG, userId: USER, bridgeId: BRIDGE, scopes: [CONSOLE_MCP_SCOPES.read] };

  test("tools/list answers a correctly signed Worker request", async () => {
    const { deps } = makeDeps();
    const response = await handleConsoleToolsListRequest(
      signedRequest("/api/internal/mcp/console/tools/list", callerBody),
      { ...deps, hmacConfig },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBe("req_route");
    const body = (await response.json()) as { tools: Array<{ operationId: string }> };
    expect(body.tools.map((tool) => tool.operationId)).toEqual([READ_OP.id]);
  });

  test("rejects a bad signature and a body signed for another path", async () => {
    const { deps, memberLookups } = makeDeps();
    const forged = await handleConsoleToolsListRequest(
      signedRequest("/api/internal/mcp/console/tools/list", callerBody, "wrong-key"),
      { ...deps, hmacConfig },
    );
    expect(forged.status).toBe(401);
    expect(await forged.json()).toEqual({ error: "mcp_unauthorized" });

    const request = signedRequest("/api/internal/mcp/console/tools/list", callerBody);
    const moved = new Request("https://console.plataforma.example.test/api/internal/mcp/console/tools/call", {
      method: "POST",
      headers: request.headers,
      body: JSON.stringify(callerBody),
    });
    expect((await handleConsoleToolsCallRequest(moved, { ...deps, hmacConfig })).status).toBe(401);
    expect(memberLookups).toHaveLength(0);
  });

  test("tools/call maps registry errors to their status and code", async () => {
    const { deps } = makeDeps({
      runOperation: async () => {
        throw new ConsoleApiError(403, { error: "operation_forbidden" });
      },
    });
    const response = await handleConsoleToolsCallRequest(
      signedRequest("/api/internal/mcp/console/tools/call", {
        ...callerBody,
        operationId: READ_OP.id,
        arguments: { project: "demo", viewId: "v1" },
      }),
      { ...deps, hmacConfig },
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "operation_forbidden" });
  });

  test("accepts the protocol block of a modern Worker and keeps working for a Worker that sends none", async () => {
    const protocol = {
      era: "modern",
      version: "2026-07-28",
      client: { elicitationForm: true, elicitationUrl: false, tasks: true, filesUpload: false },
    };
    const { deps, runs } = makeDeps();
    const list = await handleConsoleToolsListRequest(
      signedRequest("/api/internal/mcp/console/tools/list", { ...callerBody, protocol }),
      { ...deps, hmacConfig },
    );
    expect(list.status).toBe(200);
    const legacy = await handleConsoleToolsListRequest(signedRequest("/api/internal/mcp/console/tools/list", callerBody), {
      ...deps,
      hmacConfig,
    });
    expect(await legacy.json()).toEqual(await list.json());

    const read = await handleConsoleToolsCallRequest(
      signedRequest("/api/internal/mcp/console/tools/call", {
        ...callerBody,
        protocol,
        operationId: READ_OP.id,
        arguments: { project: "demo", viewId: "v1" },
      }),
      { ...deps, hmacConfig },
    );
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ status: "ok", operationId: READ_OP.id });
    expect(runs).toHaveLength(1);

    // requestState and inputResponses are accepted by the body schema, but a read never asked for input: refused, not run.
    const answered = await handleConsoleToolsCallRequest(
      signedRequest("/api/internal/mcp/console/tools/call", {
        ...callerBody,
        protocol,
        operationId: READ_OP.id,
        arguments: { project: "demo", viewId: "v1" },
        requestState: "opaque-state",
        inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
      }),
      { ...deps, hmacConfig },
    );
    expect(answered.status).toBe(400);
    expect(await answered.json()).toEqual({ error: "request_state_invalid" });
    expect(runs).toHaveLength(1);
  });

  test("refuses a malformed protocol block, requestState or inputResponses", async () => {
    const { deps, runs } = makeDeps();
    const call = (extra: Record<string, unknown>) =>
      handleConsoleToolsCallRequest(
        signedRequest("/api/internal/mcp/console/tools/call", {
          ...callerBody,
          operationId: READ_OP.id,
          arguments: { project: "demo", viewId: "v1" },
          ...extra,
        }),
        { ...deps, hmacConfig },
      );
    const client = { elicitationForm: false, elicitationUrl: false, tasks: false, filesUpload: false };
    for (const extra of [
      { protocol: { era: "legacy", version: "2026-07-28", client } },
      { protocol: { era: "modern", version: "2027-01-01", client } },
      { protocol: { era: "modern", version: "2026-07-28", client: { ...client, tasks: "yes" } } },
      { protocol: { era: "modern", version: "2026-07-28" } },
      { requestState: "" },
      { requestState: "x".repeat(4097) },
      { inputResponses: { confirm: { action: "maybe" } } },
      { inputResponses: { confirm: { action: "accept", content: "yes" } } },
      { inputResponses: Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`k${index}`, { action: "cancel" }])) },
    ]) {
      const response = await call(extra);
      expect({ extra, status: response.status }).toEqual({ extra, status: 400 });
      expect(await response.json()).toEqual({ error: "payload_invalid" });
    }
    expect(runs).toHaveLength(0);
  });

  test("rejects a body without the resolved identity", async () => {
    const { deps } = makeDeps();
    const response = await handleConsoleToolsCallRequest(
      signedRequest("/api/internal/mcp/console/tools/call", { operationId: READ_OP.id, scopes: [] }),
      { ...deps, hmacConfig },
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "payload_invalid" });
  });
});

describe("Console MCP capability classes of the bridge", () => {
  // A bridge whose `allowed_capability_classes_json` lacks `write` neither lists nor runs a write, whatever scopes the token
  // holds. See `.ravi/specs/console/mcp-bridges/CHECKS.md` (Capability classes & step-up).
  const readOnly = (classes: unknown = ["read"]) =>
    makeDeps({
      loadMember: async () => ({
        orgRole: testRole("developer"),
        email: "ana@example.com",
        capabilityClasses: classes as readonly string[],
      }),
    });

  test("a read-only bridge whose token holds the write scope lists no write, and still lists reads", async () => {
    const { deps } = readOnly();
    const { tools } = await listConsoleMcpTools(caller(), deps);
    expect(tools.map((tool) => tool.operationId)).toEqual([READ_OP.id]);
  });

  test("a write on a read-only bridge is refused before any preview and runs nothing", async () => {
    const { deps, runs } = readOnly();
    await expect(
      callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { project: "demo", viewId: "v1" } }, deps),
    ).rejects.toMatchObject({ status: 403, payload: { error: "capability_class_not_allowed" } });
    expect(runs).toHaveLength(0);
  });

  test("a confirmation token issued while the bridge allowed changes does not run once it is read-only", async () => {
    const writable = makeDeps();
    const preview = await callConsoleMcpTool(
      caller(),
      { operationId: WRITE_OP.id, arguments: { project: "demo", viewId: "v1" } },
      writable.deps,
    );
    if (preview.status !== "confirmation_required") throw new Error("expected a preview");

    const { deps, runs } = readOnly();
    for (const args of [
      { project: "demo", viewId: "v1", confirmationToken: preview.confirmationToken },
      { confirmationToken: preview.confirmationToken },
    ]) {
      await expect(callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: args }, deps)).rejects.toMatchObject({
        status: 403,
        payload: { error: "capability_class_not_allowed" },
      });
    }
    expect(runs).toHaveLength(0);
  });

  test("the class is checked before the write scope, so a client is not sent to ask for a scope the bridge would refuse", async () => {
    const { deps, runs } = readOnly();
    await expect(
      callConsoleMcpTool(
        caller([CONSOLE_MCP_SCOPES.read]),
        { operationId: WRITE_OP.id, arguments: { project: "demo", viewId: "v1" } },
        deps,
      ),
    ).rejects.toMatchObject({ status: 403, payload: { error: "capability_class_not_allowed" } });
    expect(runs).toHaveLength(0);
  });

  test("reads still run on a read-only bridge", async () => {
    const { deps, runs } = readOnly();
    const result = await callConsoleMcpTool(
      caller(),
      { operationId: READ_OP.id, arguments: { project: "demo", viewId: "v1" } },
      deps,
    );
    expect(result.status).toBe("ok");
    expect(runs.map((run) => run.id)).toEqual([READ_OP.id]);
  });

  test("missing, empty, malformed or unknown classes read as reads only", async () => {
    for (const classes of [undefined, null, [], "write", { write: true }, ["WRITE"], ["destructive"], [1, 2]]) {
      const { deps, runs } = readOnly(classes);
      const { tools } = await listConsoleMcpTools(caller(), deps);
      expect(tools.map((tool) => tool.operationId)).toEqual([READ_OP.id]);
      await expect(
        callConsoleMcpTool(caller(), { operationId: WRITE_OP.id, arguments: { project: "demo", viewId: "v1" } }, deps),
      ).rejects.toMatchObject({ status: 403, payload: { error: "capability_class_not_allowed" } });
      expect(runs).toHaveLength(0);
    }
  });

  test("a bridge with write, in any order and next to other classes, keeps today's write flow", async () => {
    for (const classes of [["read", "write"], ["write", "read"], ["read", "write", "destructive"], ["write", "write"]]) {
      const { deps } = readOnly(classes);
      const { tools } = await listConsoleMcpTools(caller(), deps);
      expect(tools.map((tool) => tool.operationId)).toEqual([READ_OP.id, WRITE_OP.id]);
      const preview = await callConsoleMcpTool(
        caller(),
        { operationId: WRITE_OP.id, arguments: { project: "demo", viewId: "v1" } },
        deps,
      );
      expect(preview.status).toBe("confirmation_required");
    }
  });

  test("the internal route answers 403 capability_class_not_allowed, with no reason for the Worker to repeat", async () => {
    const hmacConfig = { currentId: "worker-k1", currentKey: "worker-hmac-secret" };
    const body = JSON.stringify({
      organizationId: ORG,
      userId: USER,
      bridgeId: BRIDGE,
      scopes: [CONSOLE_MCP_SCOPES.read, CONSOLE_MCP_SCOPES.write],
      operationId: WRITE_OP.id,
      arguments: { project: "demo", viewId: "v1" },
    });
    const path = "/api/internal/mcp/console/tools/call";
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signingString = [timestamp, "POST", path, createHash("sha256").update(body).digest("hex")].join("\n");
    const request = new Request(`https://console.plataforma.example.test${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-ravi-hmac-timestamp": timestamp,
        "x-ravi-hmac-key-id": hmacConfig.currentId,
        "x-ravi-hmac-signature": createHmac("sha256", hmacConfig.currentKey).update(signingString).digest("base64"),
      },
      body,
    });
    const { deps, runs } = readOnly();
    const response = await handleConsoleToolsCallRequest(request, { ...deps, hmacConfig });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "capability_class_not_allowed" });
    expect(runs).toHaveLength(0);
  });
});

describe("Console MCP tools through an agent run token", () => {
  const RUN = "44444444-4444-4444-8444-444444444444";
  const TOKEN = "5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a";
  const START_OP = definition({ id: "ravi.cloud_agents.runs.start", class: "write" });
  const PROJECT = { id: "66666666-6666-4666-8666-666666666666", slug: "demo" };
  // A contribution that is not the cloud agents': the open flow works for any module that manages bridges for its runs.
  const KIND = "fake_agents";
  const ALWAYS_ASK = ["ravi_pages_ship"];

  function agentRunDeps(writes: "ask" | "auto", approvals: Array<{ id: string; toolName: string; inputHash: string }> = []) {
    const resolved: unknown[] = [];
    const consumed: unknown[] = [];
    const bridge: AgentBridge = {
      kind: KIND,
      deniedOperations: [START_OP.id],
      alwaysAsk: (operationId) => ALWAYS_ASK.includes(mcpToolName(operationId)),
      resolve: async (input) => {
        resolved.push(input);
        return { bridgeId: BRIDGE, project: PROJECT, runs: [{ id: RUN, writes }] };
      },
      consumeApproval: async (input) => {
        consumed.push(input);
        const index = approvals.findIndex((approval) => approval.toolName === mcpToolName(input.operationId) && approval.inputHash === input.inputHash);
        if (index < 0) return null;
        const [approval] = approvals.splice(index, 1);
        return { id: approval!.id };
      },
    };
    const base = makeDeps({
      loadMember: async () => ({ orgRole: testRole("developer"), email: "ana@example.com", capabilityClasses: READ_WRITE, bridgeKind: KIND }),
      listOperations: () => [READ_OP, WRITE_OP, START_OP],
      bridges: () => new Map([[KIND, bridge]]),
    });
    return { ...base, bridge, resolved, consumed };
  }

  const runCaller = (): ConsoleMcpCaller => ({ ...caller(), tokenId: TOKEN });

  test("lists writes without the confirmation step and never an operation the bridge denies", async () => {
    const { deps } = agentRunDeps("ask");
    const { tools } = await listConsoleMcpTools(runCaller(), deps);
    expect(tools.map((tool) => tool.operationId)).toEqual([READ_OP.id, WRITE_OP.id]);
    const write = tools[1]!;
    expect(Object.keys(write.inputSchema.properties as Record<string, unknown>)).not.toContain("confirmationToken");
    expect(write.description).toContain("approves this exact call in the Ravi Console");
  });

  test("a write runs once against the person's approval of the same tool and input", async () => {
    const args = { project: "demo", viewId: "v1", values: { title: "Hi" } };
    const { deps, runs, resolved, consumed } = agentRunDeps("ask", [
      { id: "appr_1", toolName: "ravi_bases_views_rows_create", inputHash: canonicalInputHash(args) },
    ]);
    const result = await callConsoleMcpTool(runCaller(), { operationId: WRITE_OP.id, arguments: { values: { title: "Hi" }, viewId: "v1", project: "demo" } }, deps);
    expect(result.status).toBe("ok");
    expect(resolved).toEqual([{ organizationId: ORG, userId: USER, bridgeId: BRIDGE, tokenId: TOKEN }]);
    expect(consumed).toEqual([{ runIds: [RUN], operationId: WRITE_OP.id, inputHash: canonicalInputHash(args), now: new Date(NOW) }]);
    expect(runs).toEqual([{ id: WRITE_OP.id, actor: expect.anything(), input: args, confirmed: true, idempotencySeed: "cloud:appr_1" }]);

    // Consumed once: the same call again is refused.
    const again = await callConsoleMcpTool(runCaller(), { operationId: WRITE_OP.id, arguments: args }, deps).catch((error: unknown) => error);
    expect(again).toBeInstanceOf(ConsoleApiError);
    expect((again as ConsoleApiError).status).toBe(403);
    expect((again as ConsoleApiError).payload.error).toBe("cloud_run_write_not_approved");
    expect(runs).toHaveLength(1);
  });

  test("a write with other input than the approved one, or a confirmation token, never runs", async () => {
    const approved = { project: "demo", viewId: "v1", values: { title: "Hi" } };
    const { deps, runs } = agentRunDeps("ask", [{ id: "appr_1", toolName: "ravi_bases_views_rows_create", inputHash: canonicalInputHash(approved) }]);
    const other = await callConsoleMcpTool(runCaller(), { operationId: WRITE_OP.id, arguments: { ...approved, values: { title: "Bye" } } }, deps).catch(
      (error: unknown) => error,
    );
    expect((other as ConsoleApiError).payload.error).toBe("cloud_run_write_not_approved");
    const forged = mintConfirmation(
      {
        userId: USER,
        organizationId: ORG,
        bridgeId: BRIDGE,
        oauthClientId: null,
        operationId: WRITE_OP.id,
        stage: "confirm",
        inputHash: canonicalInputHash({ ...approved, viewId: "v2" }),
        jti: JTI,
        expiresAtMs: NOW + 1000,
      },
      KEYS,
    );
    const withToken = await callConsoleMcpTool(
      runCaller(),
      { operationId: WRITE_OP.id, arguments: { ...approved, viewId: "v2", confirmationToken: forged } },
      deps,
    ).catch((error: unknown) => error);
    expect((withToken as ConsoleApiError).payload.error).toBe("cloud_run_write_not_approved");
    expect(runs).toHaveLength(0);
  });

  test("an agent with automatic writes runs a write without an approval row", async () => {
    const { deps, runs, consumed } = agentRunDeps("auto");
    const result = await callConsoleMcpTool(runCaller(), { operationId: WRITE_OP.id, arguments: { project: "demo", viewId: "v1" } }, deps);
    expect(result.status).toBe("ok");
    expect(consumed).toHaveLength(0);
    expect(runs[0]).toMatchObject({ confirmed: true, idempotencySeed: "cloud:req_1" });
  });

  test("automatic writes still ask for the tools the bridge says always ask", async () => {
    const ship = definition({ id: "ravi.pages.ship", class: "write" });
    const args = { project: "demo", viewId: "v1" };
    const { deps, runs, consumed } = agentRunDeps("auto", [{ id: "appr_ship", toolName: "ravi_pages_ship", inputHash: canonicalInputHash(args) }]);
    deps.listOperations = () => [READ_OP, WRITE_OP, START_OP, ship];
    const result = await callConsoleMcpTool(runCaller(), { operationId: ship.id, arguments: args }, deps);
    expect(result.status).toBe("ok");
    expect(consumed).toHaveLength(1);
    expect(runs[0]).toMatchObject({ id: ship.id, idempotencySeed: "cloud:appr_ship" });
    const again = await callConsoleMcpTool(runCaller(), { operationId: ship.id, arguments: args }, deps).catch((error: unknown) => error);
    expect((again as ConsoleApiError).payload.error).toBe("cloud_run_write_not_approved");
  });

  test("a run never calls what the bridge denies, and a token with no active run does nothing, reads included", async () => {
    const { deps, runs, bridge } = agentRunDeps("auto");
    const start = await callConsoleMcpTool(runCaller(), { operationId: START_OP.id, arguments: { project: "demo", viewId: "v1" } }, deps).catch(
      (error: unknown) => error,
    );
    expect((start as ConsoleApiError).status).toBe(403);
    expect((start as ConsoleApiError).payload.error).toBe("operation_forbidden");

    for (const resolve of [async () => ({ bridgeId: BRIDGE, project: PROJECT, runs: [] }), async () => null]) {
      const ended = { ...deps, bridges: () => new Map([[KIND, { ...bridge, resolve }]]) };
      for (const operationId of [WRITE_OP.id, READ_OP.id]) {
        const refused = await callConsoleMcpTool(runCaller(), { operationId, arguments: { project: "demo", viewId: "v1" } }, ended).catch(
          (error: unknown) => error,
        );
        expect((refused as ConsoleApiError).status).toBe(403);
        expect((refused as ConsoleApiError).payload.error).toBe("cloud_run_not_active");
        // The code is the contract; the text speaks of an agent run, since any module's runs reach this code (N2 of the #141 review).
        expect((refused as ConsoleApiError).payload.reason).toBe("This agent run has ended; its Ravi tools no longer work.");
      }
    }
    expect(runs).toHaveLength(0);
  });

  test("a run token works only in its run's project, by slug or id", async () => {
    const { deps, runs } = agentRunDeps("auto");
    for (const project of ["other-project", "77777777-7777-4777-8777-777777777777", 42]) {
      for (const operationId of [READ_OP.id, WRITE_OP.id]) {
        const refused = await callConsoleMcpTool(runCaller(), { operationId, arguments: { project, viewId: "v1" } }, deps).catch(
          (error: unknown) => error,
        );
        expect((refused as ConsoleApiError).payload).toMatchObject({ error: "operation_forbidden", reason: "An agent run works only in its own project (demo)." });
      }
    }
    const projectRef = await callConsoleMcpTool(runCaller(), { operationId: READ_OP.id, arguments: { projectRef: "elsewhere" } }, deps).catch(
      (error: unknown) => error,
    );
    expect((projectRef as ConsoleApiError).payload.error).toBe("operation_forbidden");
    expect(runs).toHaveLength(0);

    expect((await callConsoleMcpTool(runCaller(), { operationId: READ_OP.id, arguments: { project: "DEMO", viewId: "v1" } }, deps)).status).toBe("ok");
    expect((await callConsoleMcpTool(runCaller(), { operationId: READ_OP.id, arguments: { project: PROJECT.id, viewId: "v1" } }, deps)).status).toBe("ok");
    expect(runs).toHaveLength(2);
    // The registry gets the run's project and keeps every id or URL inside it.
    expect(runs.map((run) => (run as { actor: { boundProjectId?: string } }).actor.boundProjectId)).toEqual([PROJECT.id, PROJECT.id]);
  });

  test("the Worker's token id reaches the run lookup", async () => {
    const hmacConfig = { currentId: "worker-k1", currentKey: "worker-hmac-secret" };
    const body = {
      organizationId: ORG,
      userId: USER,
      bridgeId: BRIDGE,
      scopes: [CONSOLE_MCP_SCOPES.read, CONSOLE_MCP_SCOPES.write],
      tokenId: TOKEN,
      operationId: WRITE_OP.id,
      arguments: { project: "demo", viewId: "v1" },
    };
    const bodyText = JSON.stringify(body);
    const path = "/api/internal/mcp/console/tools/call";
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signingString = [timestamp, "POST", path, createHash("sha256").update(bodyText).digest("hex")].join("\n");
    const { deps, resolved } = agentRunDeps("ask");
    const response = await handleConsoleToolsCallRequest(
      new Request(`https://console.plataforma.example.test${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-ravi-hmac-timestamp": timestamp,
          "x-ravi-hmac-key-id": hmacConfig.currentId,
          "x-ravi-hmac-signature": createHmac("sha256", hmacConfig.currentKey).update(signingString).digest("base64"),
        },
        body: bodyText,
      }),
      { ...deps, hmacConfig },
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "cloud_run_write_not_approved", reason: expect.stringContaining("denied") });
    expect(resolved).toEqual([{ organizationId: ORG, userId: USER, bridgeId: BRIDGE, tokenId: TOKEN }]);
  });

  test("an agent bridge keeps its writes, and one stored without write is refused like a person's", async () => {
    const { deps, runs } = agentRunDeps("auto");
    const { tools } = await listConsoleMcpTools(runCaller(), deps);
    expect(tools.map((tool) => tool.operationId)).toEqual([READ_OP.id, WRITE_OP.id]);
    const written = await callConsoleMcpTool(
      runCaller(),
      { operationId: WRITE_OP.id, arguments: { project: "demo", viewId: "v1" } },
      deps,
    );
    expect(written.status).toBe("ok");
    expect(runs).toHaveLength(1);

    const readOnlyAgent = {
      ...deps,
      loadMember: async () => ({ orgRole: testRole("developer"), email: "ana@example.com", capabilityClasses: ["read"], bridgeKind: KIND }),
    };
    const listed = await listConsoleMcpTools(runCaller(), readOnlyAgent);
    expect(listed.tools.map((tool) => tool.operationId)).toEqual([READ_OP.id]);
    await expect(
      callConsoleMcpTool(runCaller(), { operationId: WRITE_OP.id, arguments: { project: "demo", viewId: "v1" } }, readOnlyAgent),
    ).rejects.toMatchObject({ status: 403, payload: { error: "capability_class_not_allowed" } });
    expect(runs).toHaveLength(1);
  });

  describe("the kind of the bridge decides who is calling, and fails closed (N3 of the A3b design)", () => {
    // `bridgeKind` is what `storedBridgeKind` reads from the bridge's metadata: the value as stored, or a symbol for no object.
    const refused = async (bridgeKind: unknown, bridges: ReadonlyMap<string, AgentBridge>) => {
      const { deps, runs } = agentRunDeps("auto");
      const withKind = { ...deps, loadMember: async () => ({ orgRole: testRole("developer"), email: "ana@example.com", capabilityClasses: READ_WRITE, bridgeKind }), bridges: () => bridges };
      const listed = await listConsoleMcpTools(runCaller(), withKind).catch((error: unknown) => error);
      const called = await callConsoleMcpTool(runCaller(), { operationId: READ_OP.id, arguments: { project: "demo", viewId: "v1" } }, withKind).catch((error: unknown) => error);
      expect(runs).toHaveLength(0);
      return [listed, called].map((error) => (error instanceof ConsoleApiError ? [error.status, error.payload.error] : error));
    };

    test("no kind, or a null one, is a person; a kind with its contribution installed is that module's agent run", async () => {
      const { deps, bridge } = agentRunDeps("auto");
      for (const bridgeKind of [undefined, null]) {
        const { tools } = await listConsoleMcpTools(runCaller(), { ...deps, loadMember: async () => ({ orgRole: testRole("developer"), email: "ana@example.com", capabilityClasses: READ_WRITE, bridgeKind }), bridges: () => new Map() });
        // A person's write has the confirmation step, an agent run's does not.
        expect(Object.keys(tools.find((tool) => tool.operationId === WRITE_OP.id)!.inputSchema.properties as Record<string, unknown>)).toContain("confirmationToken");
        expect(tools.map((tool) => tool.operationId)).toContain(START_OP.id);
      }
      const { tools } = await listConsoleMcpTools(runCaller(), deps);
      expect(Object.keys(tools.find((tool) => tool.operationId === WRITE_OP.id)!.inputSchema.properties as Record<string, unknown>)).not.toContain("confirmationToken");
      expect(bridge.kind).toBe(KIND);
    });

    test("a kind with no contribution installed, an empty or differently written one, or a value that is not a string is refused, not a person", async () => {
      const { bridge } = agentRunDeps("auto");
      const installed = new Map([[KIND, bridge]]);
      const refusal = [403, "mcp_access_revoked"];
      for (const bridgeKind of ["cloud_agents", "", " ", "Fake_Agents", " fake_agents", 1, true, {}, [], 0, INVALID_BRIDGE_METADATA]) {
        expect(await refused(bridgeKind, installed)).toEqual([refusal, refusal]);
      }
      // The kind of a module that is not installed here (the open distribution has no contributions at all).
      expect(await refused(KIND, new Map())).toEqual([refusal, refusal]);
    });

    test("a kind that names a property every object has is no contribution (a Map lookup, not an object one; N10 of the design review)", async () => {
      const { bridge } = agentRunDeps("auto");
      const refusal = [403, "mcp_access_revoked"];
      for (const bridgeKind of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf", "isPrototypeOf"]) {
        expect(await refused(bridgeKind, new Map([[KIND, bridge]]))).toEqual([refusal, refusal]);
      }
    });

    test("a person's token never reads the contributions, so a broken contribution root cannot take the people down with it", async () => {
      const { deps } = agentRunDeps("auto");
      const broken = (): ReadonlyMap<string, AgentBridge> => {
        throw new Error("the contributions were read");
      };
      for (const bridgeKind of [undefined, null]) {
        const { tools } = await listConsoleMcpTools(runCaller(), { ...deps, loadMember: async () => ({ orgRole: testRole("developer"), email: "ana@example.com", capabilityClasses: READ_WRITE, bridgeKind }), bridges: broken });
        expect(tools.length).toBeGreaterThan(0);
      }
      // ...while a call that names a kind needs them, and says so.
      const named = listConsoleMcpTools(runCaller(), { ...deps, loadMember: async () => ({ orgRole: testRole("developer"), email: "ana@example.com", capabilityClasses: READ_WRITE, bridgeKind: KIND }), bridges: broken });
      await expect(named).rejects.toThrow("the contributions were read");
    });
  });
});

describe("Console MCP elicitation (2026-07-28): a form confirms a write, a link fixes a missing secret", () => {
  // See `.ravi/specs/console/mcp-bridges/SPEC.md` (Writes: confirmation, routes 2 and the URL elicitation).
  const ARGS = { project: "demo", viewId: "v1", values: { name: "Ana" } };

  function protocol(client: Partial<ConsoleMcpProtocol["client"]> = {}): ConsoleMcpProtocol {
    return {
      era: "modern",
      version: "2026-07-28",
      client: { elicitationForm: false, elicitationUrl: false, tasks: false, filesUpload: false, ...client },
    };
  }

  const formCaller = (extra: Partial<ConsoleMcpCaller> = {}): ConsoleMcpCaller => ({
    ...caller(),
    tokenId: TOKEN_X1,
    protocol: protocol({ elicitationForm: true }),
    ...extra,
  });

  /** A new UUID per token, so a secret token and the confirm token after it are two rows. */
  function sequentialIds() {
    let next = 0;
    return () => `99999999-9999-4999-8999-${String((next += 1)).padStart(12, "0")}`;
  }

  async function formRequest(deps: ConsoleMcpToolsDeps, who: ConsoleMcpCaller = formCaller(), args: Record<string, unknown> = ARGS) {
    const answer = await callConsoleMcpTool(who, { operationId: WRITE_OP.id, arguments: args }, deps);
    if (answer.status !== "input_required") throw new Error(`expected input_required, got ${answer.status}`);
    return answer;
  }

  const accept = { confirm: { action: "accept" as const, content: { confirm: true } } };

  test("tools/list for a form client: writes have no confirmationToken property and no token guidance", async () => {
    const { deps } = makeDeps();
    const { tools } = await listConsoleMcpTools(formCaller(), deps);
    const write = tools.find((tool) => tool.operationId === WRITE_OP.id)!;
    expect(Object.keys(write.inputSchema.properties as Record<string, unknown>)).toEqual(["project", "viewId", "values"]);
    expect(write.description).not.toContain("confirmationToken");
    expect(write.description).toContain("your client asks the person to confirm this exact change");

    // A modern client without forms, and the legacy generation, keep the token property.
    for (const who of [{ ...caller(), protocol: protocol({ elicitationUrl: true }) }, caller()]) {
      const listed = await listConsoleMcpTools(who, deps);
      const tokenWrite = listed.tools.find((tool) => tool.operationId === WRITE_OP.id)!;
      expect(tokenWrite.inputSchema.properties).toHaveProperty("confirmationToken");
      expect(tokenWrite.description).toContain("show the preview to the person");
    }
  });

  test("a write returns input_required with a one-boolean form; no token in what the model reads, nothing ran", async () => {
    const { deps, runs, consumed } = makeDeps();
    const answer = await formRequest(deps);
    expect(answer).toEqual({
      status: "input_required",
      operationId: WRITE_OP.id,
      class: "write",
      inputRequests: {
        confirm: {
          method: "elicitation/create",
          params: {
            mode: "form",
            message: `${WRITE_OP.title}. Nothing changes until you confirm.\nviewId: v1`,
            requestedSchema: {
              type: "object",
              properties: { confirm: { type: "boolean", title: "Apply this change", default: false } },
              required: ["confirm"],
            },
          },
        },
      },
      requestState: expect.stringMatching(/^rmc2\./),
    });
    const { requestState, ...visible } = answer;
    expect(JSON.stringify(visible)).not.toContain("rmc2");
    expect(JSON.stringify(visible)).not.toContain("confirmationToken");
    // The state is a stage `confirm` token bound to this call, without the input (the retry resends the arguments).
    const payload = JSON.parse(Buffer.from(requestState.split(".")[1]!, "base64url").toString("utf8"));
    expect(payload).toMatchObject({ st: "confirm", cid: CLIENT_X, bid: BRIDGE, op: WRITE_OP.id, ih: canonicalInputHash(ARGS) });
    expect(payload).not.toHaveProperty("in");
    expect(runs).toHaveLength(0);
    expect(consumed).toHaveLength(0);
  });

  test("accept with confirm true runs exactly once, recorded as confirmed by elicitation; a second retry is confirmation_used", async () => {
    const { deps, runs, consumed } = makeDeps();
    const { requestState } = await formRequest(deps);
    const retry = () =>
      callConsoleMcpTool(formCaller({ tokenId: TOKEN_X2 }), { operationId: WRITE_OP.id, arguments: { ...ARGS }, requestState, inputResponses: accept }, deps);
    const result = await retry();
    expect(result).toEqual({ status: "ok", operationId: WRITE_OP.id, class: "write", output: { ok: true, id: WRITE_OP.id } });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ input: ARGS, confirmed: true, idempotencySeed: JTI, confirmation: { via: "elicitation", jti: JTI, oauthClientId: CLIENT_X } });
    expect(consumed).toEqual([
      expect.objectContaining({ jti: JTI, stage: "confirm", outcome: "used", oauthClientId: CLIENT_X }),
    ]);

    await expect(retry()).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_used" } });
    expect(runs).toHaveLength(1);
  });

  test("decline, cancel, confirm false or no answer runs nothing and answers declined; the state is then used up", async () => {
    const answers: Array<Record<string, ConsoleMcpInputResponse>> = [
      { confirm: { action: "decline" as const } },
      { confirm: { action: "cancel" as const } },
      { confirm: { action: "accept" as const, content: { confirm: false } } },
      { confirm: { action: "accept" as const } },
      { confirm: { action: "accept" as const, content: { confirm: "true" } } },
      { other: { action: "accept" as const, content: { confirm: true } } },
      {},
    ];
    for (const inputResponses of answers) {
      const { deps, runs, consumed } = makeDeps();
      const { requestState } = await formRequest(deps);
      const retry = () => callConsoleMcpTool(formCaller(), { operationId: WRITE_OP.id, arguments: ARGS, requestState, inputResponses }, deps);
      expect(await retry()).toEqual({ status: "declined", operationId: WRITE_OP.id, class: "write" });
      expect(runs).toHaveLength(0);
      expect(consumed).toEqual([expect.objectContaining({ jti: JTI, stage: "confirm", outcome: "declined" })]);

      // Neither the same answer nor a yes brings it back.
      await expect(retry()).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_used" } });
      await expect(
        callConsoleMcpTool(formCaller(), { operationId: WRITE_OP.id, arguments: ARGS, requestState, inputResponses: accept }, deps),
      ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_used" } });
      expect(runs).toHaveLength(0);
    }
  });

  test("changed arguments, a tampered or foreign state, another client or an expired one are refused and spend nothing", async () => {
    const { deps, runs, consumed } = makeDeps();
    const { requestState } = await formRequest(deps);
    const [prefix, payload, signature] = requestState.split(".");
    const forged = JSON.parse(Buffer.from(payload!, "base64url").toString("utf8"));
    forged.ih = canonicalInputHash({ ...ARGS, values: { name: "Bob" } });
    const tampered = `${prefix}.${Buffer.from(JSON.stringify(forged)).toString("base64url")}.${signature}`;

    const refusals: Array<[ConsoleMcpCaller, Record<string, unknown>, string]> = [
      [formCaller(), { ...ARGS, values: { name: "Bob" } }, requestState],
      [formCaller(), { project: "demo", viewId: "v1" }, requestState],
      [formCaller(), {}, requestState],
      [formCaller(), { ...ARGS, values: { name: "Bob" } }, tampered],
      [formCaller(), ARGS, `${requestState}x`],
      [formCaller(), ARGS, "opaque-state"],
      [formCaller({ tokenId: TOKEN_Y }), ARGS, requestState],
      [formCaller({ bridgeId: "33333333-3333-4333-8333-444444444444" }), ARGS, requestState],
      // A client that no longer declares forms cannot answer one.
      [{ ...formCaller(), protocol: protocol({ elicitationUrl: true }) }, ARGS, requestState],
    ];
    for (const [who, args, state] of refusals) {
      await expect(
        callConsoleMcpTool(who, { operationId: WRITE_OP.id, arguments: args, requestState: state, inputResponses: accept }, deps),
      ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_invalid" } });
    }
    const later = makeDeps({ now: () => NOW + CONSOLE_MCP_CONFIRMATION_TTL_MS });
    await expect(
      callConsoleMcpTool(formCaller(), { operationId: WRITE_OP.id, arguments: ARGS, requestState, inputResponses: accept }, later.deps),
    ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_expired" } });
    expect(runs).toHaveLength(0);
    expect(consumed).toHaveLength(0);
    expect(later.consumed).toHaveLength(0);

    // The untouched state still confirms.
    expect(
      (await callConsoleMcpTool(formCaller(), { operationId: WRITE_OP.id, arguments: ARGS, requestState, inputResponses: accept }, deps)).status,
    ).toBe("ok");
  });

  test("a form client that sends confirmationToken is refused, on the first call and on the retry", async () => {
    const { deps, runs } = makeDeps();
    // A token from a preview (route 1) does not let a form client skip the person.
    const preview = await callConsoleMcpTool({ ...caller(), tokenId: TOKEN_X1 }, { operationId: WRITE_OP.id, arguments: ARGS }, deps);
    if (preview.status !== "confirmation_required") throw new Error("expected a preview");
    for (const confirmationToken of [preview.confirmationToken, "", null]) {
      await expect(
        callConsoleMcpTool(formCaller(), { operationId: WRITE_OP.id, arguments: { ...ARGS, confirmationToken } }, deps),
      ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_invalid" } });
    }
    const { requestState } = await formRequest(makeDeps().deps);
    await expect(
      callConsoleMcpTool(
        formCaller(),
        { operationId: WRITE_OP.id, arguments: { ...ARGS, confirmationToken: preview.confirmationToken }, requestState, inputResponses: accept },
        deps,
      ),
    ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_invalid" } });
    // Answers without the state they answer are refused too.
    await expect(
      callConsoleMcpTool(formCaller(), { operationId: WRITE_OP.id, arguments: ARGS, inputResponses: accept }, deps),
    ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_invalid" } });
    expect(runs).toHaveLength(0);
  });

  test("a modern client without elicitation keeps the preview and its token", async () => {
    const { deps } = makeDeps();
    for (const client of [{}, { tasks: true, filesUpload: true }, { elicitationUrl: true }]) {
      const answer = await callConsoleMcpTool({ ...caller(), protocol: protocol(client) }, { operationId: WRITE_OP.id, arguments: ARGS }, deps);
      expect(answer.status).toBe("confirmation_required");
    }
  });

  test("a prepared input rides in the form's state and is what runs", async () => {
    const { deps, runs } = makeDeps({
      prepareConfirmation: async () => ({ input: { project: "demo", staged: true }, changes: [{ label: "route", value: "/" }] }),
    });
    const answer = await formRequest(deps);
    expect(answer.inputRequests.confirm!.params.message).toBe(`${WRITE_OP.title}. Nothing changes until you confirm.\nroute: /`);
    await callConsoleMcpTool(formCaller(), { operationId: WRITE_OP.id, arguments: ARGS, requestState: answer.requestState, inputResponses: accept }, deps);
    expect(runs[0]!.input).toEqual({ project: "demo", staged: true });
  });

  describe("a files-mode ravi_pages_ship: the model uploads before the person confirms in the form", () => {
    const PROJECT_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const LINK = "https://console.test/api/public/pages/mcp-uploads/rpu1.x.y";
    const SHIP_ARGS = {
      project: "prs",
      title: "App",
      route: "/app",
      files: [{ path: "index.html", sha256: "a".repeat(64), sizeBytes: 120, contentType: "text/html" }],
    };

    /** The registry with the real ship preparation, its storage and lookups faked. */
    function shipDeps() {
      const sessions: Array<{ idempotencyKey: string }> = [];
      const prepareIds: string[] = [];
      const pagesDeps: PagesShipDeps = {
        basesCaller: () => ({}) as never,
        findProject: (async () => ({ id: PROJECT_ID, slug: "prs", status: "active" })) as unknown as PagesShipDeps["findProject"],
        createUploadSession: (async (input: { input: { idempotencyKey: string } }) => {
          sessions.push({ idempotencyKey: input.input.idempotencyKey });
          return { uploadSession: { id: "upload-1" }, uploadPolicy: { files: [] } };
        }) as unknown as PagesShipDeps["createUploadSession"],
        uploadLink: () => LINK,
        storage: {} as PagesShipDeps["storage"],
      };
      const made = makeDeps({
        listOperations: listOperationsForActor,
        describeChange: undefined,
        validateWriteInput: undefined,
        prepareConfirmation: (_definition, call) => {
          prepareIds.push(call.tokenId);
          return preparePagesShipUpload(call, pagesDeps);
        },
        randomId: sequentialIds(),
      });
      return { ...made, sessions, prepareIds };
    }

    test("a form client gets the preview with the upload link; the token it sends back opens the form, which runs it once", async () => {
      const { deps, runs, consumed, sessions, prepareIds } = shipDeps();

      // tools/list: this write keeps a token property and says what it is for; other writes of a form client have none.
      const { tools } = await listConsoleMcpTools(formCaller(), deps);
      const ship = tools.find((tool) => tool.operationId === PAGES_SHIP_OPERATION_ID)!;
      expect(ship.inputSchema.properties).toHaveProperty("confirmationToken");
      expect(ship.description).toContain("when a preview lists steps for you first");

      // 1. The model gets the upload link, which it must use before anyone confirms; nothing ran or was spent.
      const preview = await callConsoleMcpTool(formCaller(), { operationId: PAGES_SHIP_OPERATION_ID, arguments: SHIP_ARGS }, deps);
      if (preview.status !== "confirmation_required") throw new Error(`expected a preview, got ${preview.status}`);
      expect(preview.changes.find((line) => line.label === "envio")?.value).toContain(`GET ${LINK}`);
      expect(preview.summary).toContain("your client then asks the person to confirm");
      expect(sessions).toEqual([{ idempotencyKey: expect.any(String) }]);
      expect(runs).toHaveLength(0);
      expect(consumed).toHaveLength(0);

      // 2. After the upload, the same arguments plus the token: the form, with the token as its state, unspent. The person
      // reads what changes, not the model's upload instructions.
      const form = await callConsoleMcpTool(
        formCaller(),
        { operationId: PAGES_SHIP_OPERATION_ID, arguments: { ...SHIP_ARGS, confirmationToken: preview.confirmationToken } },
        deps,
      );
      if (form.status !== "input_required") throw new Error(`expected input_required, got ${form.status}`);
      expect(form.requestState).toBe(preview.confirmationToken);
      const message = form.inputRequests.confirm!.params.message;
      expect(message).toContain("rota: /app");
      expect(message).not.toContain(LINK);
      expect(message).not.toContain("envio");
      expect(runs).toHaveLength(0);
      expect(consumed).toHaveLength(0);

      // 3. The person's yes runs the staged publish once, keyed by the upload session's own token id. The client repeats the
      // call that opened the form, as the input_required rule asks: the same arguments, token included, plus the answer.
      const retry = () =>
        callConsoleMcpTool(
          formCaller(),
          {
            operationId: PAGES_SHIP_OPERATION_ID,
            arguments: { ...SHIP_ARGS, confirmationToken: preview.confirmationToken },
            requestState: form.requestState,
            inputResponses: accept,
          },
          deps,
        );
      expect((await retry()).status).toBe("ok");
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        input: { project: PROJECT_ID, title: "App", route: "/app", visibility: "private", staged: true },
        confirmed: true,
        idempotencySeed: prepareIds[0],
        confirmation: { via: "elicitation", jti: prepareIds[0] },
      });
      await expect(retry()).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_used" } });
      // The token opens a form again, but the form can no longer run anything.
      await expect(
        callConsoleMcpTool(formCaller(), { operationId: PAGES_SHIP_OPERATION_ID, arguments: SHIP_ARGS, requestState: form.requestState, inputResponses: accept }, deps),
      ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_used" } });
      expect(runs).toHaveLength(1);
    });

    /** Steps 1 and 2 of the test above: the preview with its link, then the form its token opens. */
    async function shipForm(deps: ConsoleMcpToolsDeps) {
      const preview = await callConsoleMcpTool(formCaller(), { operationId: PAGES_SHIP_OPERATION_ID, arguments: SHIP_ARGS }, deps);
      if (preview.status !== "confirmation_required") throw new Error(`expected a preview, got ${preview.status}`);
      const opening = { ...SHIP_ARGS, confirmationToken: preview.confirmationToken };
      const form = await callConsoleMcpTool(formCaller(), { operationId: PAGES_SHIP_OPERATION_ID, arguments: opening }, deps);
      if (form.status !== "input_required") throw new Error(`expected input_required, got ${form.status}`);
      return { token: preview.confirmationToken, opening, form };
    }

    const answer = (
      deps: ConsoleMcpToolsDeps,
      args: Record<string, unknown>,
      requestState: string,
      inputResponses: Record<string, ConsoleMcpInputResponse>,
      who: ConsoleMcpCaller = formCaller(),
    ) => callConsoleMcpTool(who, { operationId: PAGES_SHIP_OPERATION_ID, arguments: args, requestState, inputResponses }, deps);

    test("the answer that repeats the opening call, token included: a decline or a cancel runs nothing, says so and is final", async () => {
      for (const response of [{ action: "decline" as const }, { action: "cancel" as const }, { action: "accept" as const, content: { confirm: false } }]) {
        const { deps, runs, consumed } = shipDeps();
        const { opening, form } = await shipForm(deps);
        const declined = await answer(deps, opening, form.requestState, { confirm: response });
        expect(declined.status).toBe("declined");
        expect(runs).toHaveLength(0);
        expect(consumed.map((row) => [row.stage, row.outcome])).toEqual([["confirm", "declined"]]);
        // The same answer again, or a yes after the no: nothing runs.
        for (const again of [{ confirm: response }, accept]) {
          await expect(answer(deps, opening, form.requestState, again)).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_used" } });
        }
        expect(runs).toHaveLength(0);
      }
    });

    test("a token next to the answer must be the very token that opened this form; anything else is confirmation_invalid and nothing runs", async () => {
      const { deps, runs, consumed } = shipDeps();
      const { token, opening, form } = await shipForm(deps);
      // A second preview of the same call: a valid token of this person and these arguments, but not the one that opened it.
      const other = await callConsoleMcpTool(formCaller(), { operationId: PAGES_SHIP_OPERATION_ID, arguments: SHIP_ARGS }, deps);
      if (other.status !== "confirmation_required") throw new Error("expected a preview");
      expect(other.confirmationToken).not.toBe(token);
      // The form of a ship without files, which opens at once and no token opened: its state copied into the arguments is
      // still refused.
      const inline = { project: "prs", title: "App", body: "<h1>Oi</h1>" };
      const direct = await callConsoleMcpTool(formCaller(), { operationId: PAGES_SHIP_OPERATION_ID, arguments: inline }, deps);
      if (direct.status !== "input_required") throw new Error(`expected input_required, got ${direct.status}`);
      const refusals: Array<[ConsoleMcpCaller, Record<string, unknown>, string]> = [
        [formCaller(), { ...SHIP_ARGS, confirmationToken: other.confirmationToken }, form.requestState],
        [formCaller(), { ...SHIP_ARGS, confirmationToken: "rmc2.x.y" }, form.requestState],
        [formCaller(), { ...SHIP_ARGS, confirmationToken: 7 }, form.requestState],
        [formCaller(), { ...SHIP_ARGS, confirmationToken: token }, other.confirmationToken],
        // The right token for other arguments, another OAuth client or another person.
        [formCaller(), { ...SHIP_ARGS, route: "/other", confirmationToken: token }, form.requestState],
        [formCaller({ tokenId: TOKEN_Y }), opening, form.requestState],
        [formCaller({ userId: "99999999-9999-4999-8999-999999999999" }), opening, form.requestState],
        [formCaller(), { ...inline, confirmationToken: direct.requestState }, direct.requestState],
      ];
      for (const [who, args, requestState] of refusals) {
        await expect(answer(deps, args, requestState, accept, who)).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_invalid" } });
      }
      expect(runs).toHaveLength(0);
      expect(consumed).toHaveLength(0);
      // The untouched answer still runs, once.
      expect((await answer(deps, opening, form.requestState, accept)).status).toBe("ok");
      expect(runs).toHaveLength(1);
    });

    test("a token that opens a form never runs on route 1, before or after the answer; a route 1 token never opens a form", async () => {
      const { deps, runs, consumed } = shipDeps();
      const { opening, form } = await shipForm(deps);
      // The same OAuth client, person and arguments, from a request without the form (2026-07-28 or the legacy generation).
      const tokenClients = [formCaller({ protocol: protocol({}) }), { ...caller(), tokenId: TOKEN_X1 }];
      for (const who of tokenClients) {
        await expect(callConsoleMcpTool(who, { operationId: PAGES_SHIP_OPERATION_ID, arguments: opening }, deps)).rejects.toMatchObject({
          status: 409,
          payload: { error: "confirmation_invalid" },
        });
      }
      expect(runs).toHaveLength(0);
      expect(consumed).toHaveLength(0);
      expect((await answer(deps, opening, form.requestState, accept)).status).toBe("ok");
      for (const who of tokenClients) {
        await expect(callConsoleMcpTool(who, { operationId: PAGES_SHIP_OPERATION_ID, arguments: opening }, deps)).rejects.toMatchObject({
          status: 409,
          payload: { error: "confirmation_invalid" },
        });
      }
      expect(runs).toHaveLength(1);

      // The other way round: a token client's preview token (it may confirm on route 1) does not open a form.
      const tokenPreview = await callConsoleMcpTool(tokenClients[1]!, { operationId: PAGES_SHIP_OPERATION_ID, arguments: SHIP_ARGS }, deps);
      if (tokenPreview.status !== "confirmation_required") throw new Error("expected a preview");
      const routeOne = { ...SHIP_ARGS, confirmationToken: tokenPreview.confirmationToken };
      await expect(callConsoleMcpTool(formCaller(), { operationId: PAGES_SHIP_OPERATION_ID, arguments: routeOne }, deps)).rejects.toMatchObject({
        status: 409,
        payload: { error: "confirmation_invalid" },
      });
      expect((await callConsoleMcpTool(tokenClients[1]!, { operationId: PAGES_SHIP_OPERATION_ID, arguments: routeOne }, deps)).status).toBe("ok");
      expect(runs).toHaveLength(2);
    });

    test("an answer that leaves the token out of the repeated arguments still runs once: the state alone binds the call", async () => {
      const { deps, runs } = shipDeps();
      const { opening, form } = await shipForm(deps);
      expect((await answer(deps, SHIP_ARGS, form.requestState, accept)).status).toBe("ok");
      // With or without the token, the confirmation is spent.
      for (const args of [SHIP_ARGS, opening]) {
        await expect(answer(deps, args, form.requestState, accept)).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_used" } });
      }
      expect(runs).toHaveLength(1);
    });

    test("the preview's token never runs on its own for a form client: alone, with other arguments, or from another client", async () => {
      const { deps, runs, consumed } = shipDeps();
      const preview = await callConsoleMcpTool(formCaller(), { operationId: PAGES_SHIP_OPERATION_ID, arguments: SHIP_ARGS }, deps);
      if (preview.status !== "confirmation_required") throw new Error("expected a preview");
      const refusals: Array<[ConsoleMcpCaller, Record<string, unknown>]> = [
        [formCaller(), { confirmationToken: preview.confirmationToken }],
        [formCaller(), { ...SHIP_ARGS, route: "/other", confirmationToken: preview.confirmationToken }],
        [formCaller({ tokenId: TOKEN_Y }), { ...SHIP_ARGS, confirmationToken: preview.confirmationToken }],
      ];
      for (const [who, args] of refusals) {
        await expect(callConsoleMcpTool(who, { operationId: PAGES_SHIP_OPERATION_ID, arguments: args }, deps)).rejects.toMatchObject({
          status: 409,
          payload: { error: "confirmation_invalid" },
        });
      }
      expect(runs).toHaveLength(0);
      expect(consumed).toHaveLength(0);
    });

    test("a ship without files has no steps for the model: the form at once, and a token client keeps today's preview", async () => {
      const { deps } = shipDeps();
      const inline = { project: "prs", title: "App", body: "<h1>Oi</h1>" };
      const answer = await callConsoleMcpTool(formCaller(), { operationId: PAGES_SHIP_OPERATION_ID, arguments: inline }, deps);
      expect(answer.status).toBe("input_required");

      const preview = await callConsoleMcpTool(
        { ...caller(), tokenId: TOKEN_X1 },
        { operationId: PAGES_SHIP_OPERATION_ID, arguments: SHIP_ARGS },
        deps,
      );
      if (preview.status !== "confirmation_required") throw new Error("expected a preview");
      expect(preview.summary).toContain("Show this preview to the person");
      expect(preview.changes.at(-1)?.label).toBe("envio");
    });
  });

  test("requestState where no input was asked is request_state_invalid: a read, the legacy generation, an agent run", async () => {
    const { deps, runs } = makeDeps();
    const { requestState } = await formRequest(deps);
    await expect(
      callConsoleMcpTool(formCaller(), { operationId: READ_OP.id, arguments: { project: "demo", viewId: "v1" }, requestState, inputResponses: accept }, deps),
    ).rejects.toMatchObject({ status: 400, payload: { error: "request_state_invalid" } });
    for (const who of [{ ...caller(), tokenId: TOKEN_X1 }, { ...caller(), tokenId: TOKEN_X1, protocol: protocol({ tasks: true }) }]) {
      await expect(
        callConsoleMcpTool(who, { operationId: WRITE_OP.id, arguments: ARGS, requestState, inputResponses: accept }, deps),
      ).rejects.toMatchObject({ status: 400, payload: { error: "request_state_invalid" } });
    }
    expect(runs).toHaveLength(0);
  });

  test("an agent run's bridge never gets input_required, whatever its client declares", async () => {
    const RUN = "44444444-4444-4444-8444-444444444444";
    const KIND = "fake_agents";
    const bridge: AgentBridge = {
      kind: KIND,
      deniedOperations: [],
      alwaysAsk: () => false,
      resolve: async () => ({ bridgeId: BRIDGE, project: { id: "66666666-6666-4666-8666-666666666666", slug: "demo" }, runs: [{ id: RUN, writes: "auto" }] }),
      consumeApproval: async () => null,
    };
    const preflights: unknown[] = [];
    const LAUNCH = {
      ...definition({ id: "ravi.actions.cursor.launch", class: "write" }),
      preflight: async () => {
        preflights.push(1);
        return { message: "m", path: "/p/x/cloud/secrets", refusal: { error: "cloud_secret_missing", reason: "r" } };
      },
    };
    const { deps, runs } = makeDeps({
      loadMember: async () => ({ orgRole: testRole("owner"), email: "ana@example.com", capabilityClasses: READ_WRITE, bridgeKind: KIND }),
      listOperations: () => [READ_OP, WRITE_OP, LAUNCH],
      bridges: () => new Map([[KIND, bridge]]),
    });
    const who = { ...caller(), tokenId: "5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a", protocol: protocol({ elicitationForm: true, elicitationUrl: true }) };
    const listed = await listConsoleMcpTools(who, deps);
    expect(listed.tools.find((tool) => tool.operationId === WRITE_OP.id)!.description).toContain("approves this exact call in the Ravi Console");
    for (const operationId of [WRITE_OP.id, LAUNCH.id]) {
      const result = await callConsoleMcpTool(who, { operationId, arguments: { project: "demo", viewId: "v1" } }, deps);
      expect(result.status).toBe("ok");
    }
    expect(preflights).toHaveLength(0);
    await expect(
      callConsoleMcpTool(who, { operationId: WRITE_OP.id, arguments: ARGS, requestState: "rmc2.a.b", inputResponses: accept }, deps),
    ).rejects.toMatchObject({ status: 400, payload: { error: "request_state_invalid" } });
    expect(runs).toHaveLength(2);
  });

});
