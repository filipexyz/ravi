import { describe, expect, test } from "bun:test";

import { CONFIRMATION_STAGE_TTL_MS } from "@/server/mcp/confirmations";
import { testRole } from "@/server/console/authorization/test-helpers";
import { callConsoleMcpTool, canonicalInputHash, type ConsoleMcpCaller, type ConsoleMcpProtocol, type ConsoleMcpToolsDeps } from "@/server/mcp/console-tools";
import { caller, CLIENT_X, makeDeps, NOW, READ_WRITE, TOKEN_X1 } from "@/server/mcp/console-tools.test-kit";

import { actionsOperations, CURSOR_LAUNCH_OPERATION_ID, DEVIN_START_OPERATION_ID, type ActionsOperationDeps } from "./cloud-actions";

// The Console MCP's URL elicitation with the real Cursor and Devin definitions (`preflight`): a missing organization key sends
// an owner or admin to the project's secrets page, other roles get `cloud_secret_missing`, and the call goes on to the
// confirmation once the key is set. These tests live with the cloud-agents module, which contributes the two operations, so the
// open `mcp` module's own tests import no cloud code (`modules:check`). See `.ravi/specs/console/mcp-bridges/SPEC.md` (Writes:
// confirmation, "A missing organization secret").

function protocol(client: Partial<ConsoleMcpProtocol["client"]> = {}): ConsoleMcpProtocol {
  return {
    era: "modern",
    version: "2026-07-28",
    client: { elicitationForm: false, elicitationUrl: false, tasks: false, filesUpload: false, ...client },
  };
}

/** A new UUID per token, so a secret token and the confirm token after it are two rows. */
function sequentialIds() {
  let next = 0;
  return () => `99999999-9999-4999-8999-${String((next += 1)).padStart(12, "0")}`;
}

const accept = { confirm: { action: "accept" as const, content: { confirm: true } } };

describe("URL elicitation for a missing organization secret (Cursor and Devin)", () => {
  const PROJECT_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const LINK_BASE = "https://console.example.test";
  const CURSOR_ARGS = { project: "prs", repository: "acme/app", prompt: "Fix the flaky test" };
  const DEVIN_ARGS = { project: "prs", prompt: "Fix the flaky test" };

  /** The real Cursor and Devin definitions, with the key set or not; nothing reaches either service. */
  function actionsSetup(input: { role?: string; secretSet?: () => boolean } = {}) {
    const presenceChecks: string[] = [];
    const handlers = actionsOperations({
      findProject: (async (_workspace: unknown, ref: string) =>
        ref === "prs" ? { id: PROJECT_ID, slug: "prs" } : null) as unknown as ActionsOperationDeps["findProject"],
      featureEnabled: async () => true,
      secretExists: async (_organizationId, _projectId, name) => {
        presenceChecks.push(name);
        return input.secretSet?.() ?? false;
      },
      readSecret: async () => {
        throw new Error("the preflight never reads a secret's value");
      },
    });
    const base = makeDeps({
      loadMember: async () => ({
        orgRole: testRole(input.role ?? "owner"),
        organizationSlug: "acme",
        email: "ana@example.com",
        capabilityClasses: READ_WRITE,
      }),
      listOperations: () => handlers.map((handler) => handler.definition),
      linkBase: () => LINK_BASE,
      randomId: sequentialIds(),
    });
    return { ...base, presenceChecks };
  }

  const urlCaller = (client: Partial<ConsoleMcpProtocol["client"]> = {}): ConsoleMcpCaller => ({
    ...caller(),
    tokenId: TOKEN_X1,
    protocol: protocol({ elicitationUrl: true, ...client }),
  });

  async function secretRequest(deps: ConsoleMcpToolsDeps, who: ConsoleMcpCaller, operationId = CURSOR_LAUNCH_OPERATION_ID, args: Record<string, unknown> = CURSOR_ARGS) {
    const answer = await callConsoleMcpTool(who, { operationId, arguments: args }, deps);
    if (answer.status !== "input_required") throw new Error(`expected input_required, got ${answer.status}`);
    return answer;
  }

  test("an owner or admin gets a link to the project's secrets page on the Console origin; it carries no secret", async () => {
    for (const role of ["owner", "admin"]) {
      for (const [operationId, args, name] of [
        [CURSOR_LAUNCH_OPERATION_ID, CURSOR_ARGS, "CURSOR_API_KEY"],
        [DEVIN_START_OPERATION_ID, DEVIN_ARGS, "DEVIN_API_KEY"],
      ] as const) {
        const { deps, runs, consumed } = actionsSetup({ role });
        const answer = await secretRequest(deps, urlCaller(), operationId, args);
        expect(Object.keys(answer.inputRequests)).toEqual(["secret"]);
        const params = answer.inputRequests.secret!.params;
        expect(params).toEqual({ mode: "url", message: expect.stringContaining(name), url: `${LINK_BASE}/acme/p/${PROJECT_ID}/cloud/secrets` });
        expect(new URL((params as { url: string }).url).search).toBe("");
        const payload = JSON.parse(Buffer.from(answer.requestState.split(".")[1]!, "base64url").toString("utf8"));
        expect(payload).toMatchObject({ st: "secret", op: operationId, ih: canonicalInputHash(args), cid: CLIENT_X });
        expect(payload.exp).toBe(Math.floor((NOW + CONFIRMATION_STAGE_TTL_MS.secret) / 1000));
        expect(payload).not.toHaveProperty("in");
        expect(runs).toHaveLength(0);
        expect(consumed).toHaveLength(0);
      }
    }
  });

  test("other roles get cloud_secret_missing at once, never a link", async () => {
    const { deps, runs } = actionsSetup({ role: "developer" });
    await expect(callConsoleMcpTool(urlCaller(), { operationId: CURSOR_LAUNCH_OPERATION_ID, arguments: CURSOR_ARGS }, deps)).rejects.toMatchObject({
      status: 409,
      payload: { error: "cloud_secret_missing" },
    });
    expect(runs).toHaveLength(0);
  });

  test("only a modern request that declared elicitation.url consults the preflight", async () => {
    for (const who of [
      { ...caller(), tokenId: TOKEN_X1 },
      { ...caller(), tokenId: TOKEN_X1, protocol: protocol({}) },
      { ...caller(), tokenId: TOKEN_X1, protocol: protocol({ elicitationForm: true }) },
    ]) {
      const { deps, presenceChecks } = actionsSetup();
      const answer = await callConsoleMcpTool(who, { operationId: CURSOR_LAUNCH_OPERATION_ID, arguments: CURSOR_ARGS }, deps);
      expect(answer.status).toBe(who.protocol?.client.elicitationForm ? "input_required" : "confirmation_required");
      if (answer.status === "input_required") expect(Object.keys(answer.inputRequests)).toEqual(["confirm"]);
      expect(presenceChecks).toHaveLength(0);
    }
    // With the key set, a URL client goes straight to the confirmation.
    const set = actionsSetup({ secretSet: () => true });
    expect((await callConsoleMcpTool(urlCaller(), { operationId: CURSOR_LAUNCH_OPERATION_ID, arguments: CURSOR_ARGS }, set.deps)).status).toBe(
      "confirmation_required",
    );
    expect(set.presenceChecks).toEqual(["CURSOR_API_KEY"]);
  });

  test("accept with the key now set moves on to the form (or the preview), then runs once", async () => {
    let secretSet = false;
    const { deps, runs, consumed } = actionsSetup({ secretSet: () => secretSet });
    const who = urlCaller({ elicitationForm: true });
    const link = await secretRequest(deps, who);
    secretSet = true;
    const form = await callConsoleMcpTool(
      who,
      { operationId: CURSOR_LAUNCH_OPERATION_ID, arguments: CURSOR_ARGS, requestState: link.requestState, inputResponses: { secret: { action: "accept" } } },
      deps,
    );
    if (form.status !== "input_required") throw new Error("expected the confirmation form");
    expect(Object.keys(form.inputRequests)).toEqual(["confirm"]);
    expect(form.requestState).not.toBe(link.requestState);
    expect(consumed).toEqual([expect.objectContaining({ stage: "secret", outcome: "used" })]);

    // The secret state is used up; the confirm state runs the launch once.
    await expect(
      callConsoleMcpTool(
        who,
        { operationId: CURSOR_LAUNCH_OPERATION_ID, arguments: CURSOR_ARGS, requestState: link.requestState, inputResponses: { secret: { action: "accept" } } },
        deps,
      ),
    ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_used" } });
    const done = await callConsoleMcpTool(
      who,
      { operationId: CURSOR_LAUNCH_OPERATION_ID, arguments: CURSOR_ARGS, requestState: form.requestState, inputResponses: accept },
      deps,
    );
    expect(done.status).toBe("ok");
    expect(runs).toHaveLength(1);
    expect(runs[0]!.confirmation).toMatchObject({ via: "elicitation" });

    // A client without forms gets the preview after the link.
    const plain = actionsSetup({ secretSet: () => secretSet });
    secretSet = false;
    const plainLink = await secretRequest(plain.deps, urlCaller());
    secretSet = true;
    const preview = await callConsoleMcpTool(
      urlCaller(),
      { operationId: CURSOR_LAUNCH_OPERATION_ID, arguments: CURSOR_ARGS, requestState: plainLink.requestState, inputResponses: { secret: { action: "accept" } } },
      plain.deps,
    );
    expect(preview.status).toBe("confirmation_required");
  });

  test("a key still missing after accept is the tool error, never a second link; decline is declined", async () => {
    const { deps, runs, consumed } = actionsSetup();
    const link = await secretRequest(deps, urlCaller());
    await expect(
      callConsoleMcpTool(
        urlCaller(),
        { operationId: CURSOR_LAUNCH_OPERATION_ID, arguments: CURSOR_ARGS, requestState: link.requestState, inputResponses: { secret: { action: "accept" } } },
        deps,
      ),
    ).rejects.toMatchObject({ status: 409, payload: { error: "cloud_secret_missing", reason: expect.stringContaining("CURSOR_API_KEY") } });
    expect(consumed).toEqual([expect.objectContaining({ stage: "secret", outcome: "used" })]);

    for (const action of ["decline", "cancel"] as const) {
      const fresh = actionsSetup();
      const again = await secretRequest(fresh.deps, urlCaller());
      expect(
        await callConsoleMcpTool(
          urlCaller(),
          { operationId: CURSOR_LAUNCH_OPERATION_ID, arguments: CURSOR_ARGS, requestState: again.requestState, inputResponses: { secret: { action } } },
          fresh.deps,
        ),
      ).toEqual({ status: "declined", operationId: CURSOR_LAUNCH_OPERATION_ID, class: "write" });
      expect(fresh.consumed).toEqual([expect.objectContaining({ stage: "secret", outcome: "declined" })]);
    }
    expect(runs).toHaveLength(0);
  });

  test("a secret state does not confirm the write itself, nor answer for another operation or other arguments", async () => {
    const { deps, runs } = actionsSetup({ secretSet: () => false });
    const link = await secretRequest(deps, urlCaller({ elicitationForm: true }));
    for (const [operationId, args, inputResponses] of [
      [CURSOR_LAUNCH_OPERATION_ID, CURSOR_ARGS, accept],
      [DEVIN_START_OPERATION_ID, DEVIN_ARGS, { secret: { action: "accept" as const } }],
      [CURSOR_LAUNCH_OPERATION_ID, { ...CURSOR_ARGS, prompt: "Something else" }, { secret: { action: "accept" as const } }],
    ] as const) {
      const outcome = callConsoleMcpTool(urlCaller({ elicitationForm: true }), { operationId, arguments: args, requestState: link.requestState, inputResponses }, deps);
      if (inputResponses === accept) {
        // The answer names the form, but the state is the link's: it is answered as not accepted.
        expect(await outcome).toMatchObject({ status: "declined" });
      } else {
        await expect(outcome).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_invalid" } });
      }
    }
    expect(runs).toHaveLength(0);
    // A stage confirm state is not accepted on a definition without that stage's client capability: the URL client without
    // forms cannot answer a form.
    const form = await callConsoleMcpTool(
      { ...caller(), tokenId: TOKEN_X1, protocol: protocol({ elicitationForm: true }) },
      { operationId: CURSOR_LAUNCH_OPERATION_ID, arguments: CURSOR_ARGS },
      actionsSetup().deps,
    );
    if (form.status !== "input_required") throw new Error("expected the form");
    await expect(
      callConsoleMcpTool(urlCaller(), { operationId: CURSOR_LAUNCH_OPERATION_ID, arguments: CURSOR_ARGS, requestState: form.requestState, inputResponses: accept }, deps),
    ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_invalid" } });
  });
});
