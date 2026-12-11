import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { CredentialIntakeCommands, type CredentialIntakeCommandDeps } from "./credential-intake.js";
import { CredentialConnectionsCommands, CredentialBrokerCommands } from "./credentials.js";
import { buildRegistry } from "../registry-snapshot.js";
import { buildRouteTable } from "../../sdk/gateway/route-table.js";
import { enforceCliCommandAccess } from "../command-access.js";
import { runWithContext, type ToolContext } from "../context.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import type { ContextRecord, ChannelConfig } from "../../router/router-db.js";
import { IntakeError, type IntakeRequest } from "../../credentials/intake.js";
import type { ConnectorTurnResult } from "../../link/connector-turn.js";

const remoteSnapshot = {
  destinationVersion: "47ebf6bb-6865-4478-bbbf-905f34b394aa",
  bindingHash: "a".repeat(64),
  label: "Billing production",
  sshAlias: "billing",
  host: "192.0.2.1",
  port: 22,
  user: "writer",
  envPath: "/srv/billing/.env",
  remoteTarget: "billing",
  profile: "dotenv-single-line-v1" as const,
  expectedVersion: "b".repeat(64),
};

let stateDir: string;
beforeEach(async () => {
  stateDir = await createIsolatedRaviState("credential-intake-cli-");
});
afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
});

const target = "connection:slack:secondary";
const permission = { permission: "mutate", objectType: "credentials.requests", objectId: target };
function context(capabilities = [permission]): ToolContext {
  return {
    agentId: "intake-test",
    sessionKey: "intake-session",
    transport: "gateway",
    context: {
      contextId: "ctx_intake",
      contextKey: "rctx_fixture",
      kind: "turn-runtime",
      agentId: "intake-test",
      sessionKey: "intake-session",
      source: { channel: "slack", accountId: "slack-test", chatId: "C123ABC", threadId: "1234.000001" },
      capabilities,
      metadata: { authorityMode: "delegated" },
      createdAt: Date.now(),
    } as ContextRecord,
    source: { channel: "slack", accountId: "slack-test", chatId: "C123ABC", threadId: "1234.000001" },
  };
}

function fixture() {
  const calls: unknown[] = [];
  const ctx = context();
  const channels = {
    "slack-test": {
      name: "slack-test",
      provider: "slack",
      enabled: true,
      credentialConnection: "primary",
      defaults: {},
    } as ChannelConfig,
  };
  const deps: CredentialIntakeCommandDeps = {
    context: () => ctx,
    channels: () => channels,
    authorize: () => ({
      allowed: true,
      reason: "authorized_grantor",
      subjectType: "contact",
      subjectId: "contact-test",
    }),
    client: async () => {
      calls.push("client");
      return {
        authTest: async () => ({ ok: true, team_id: "T123ABC" }),
        postEphemeral: async (input) => {
          calls.push(input);
          return { channel: input.channel, ts: "1.2", messageId: "1.2", raw: { ok: true } };
        },
      };
    },
    create: (metadata) => {
      calls.push(metadata);
      return { ...metadata, id: "request-test", status: "open", createdAt: Date.now(), expiresAt: Date.now() + 600000 };
    },
    cancel: (() => {
      calls.push("cancel");
    }) as CredentialIntakeCommandDeps["cancel"],
  };
  return { deps, calls, ctx, channels, command: new CredentialIntakeCommands(deps) };
}

describe("credential request CLI", () => {
  it("preflights a registered remote destination only on execute and binds its snapshot", async () => {
    const f = fixture();
    let preflights = 0;
    f.deps.prepareRemote = async (destination, key) => {
      preflights++;
      expect([destination, key]).toEqual(["billing", "API_TOKEN"]);
      return remoteSnapshot;
    };
    await expect(
      f.command.request(
        "remote:billing:API_TOKEN",
        "U123ABC",
        "Connect billing",
        undefined,
        undefined,
        undefined,
        true,
      ),
    ).rejects.toMatchObject({ exitCode: 3 });
    expect(preflights).toBe(0);
    expect(f.calls).toEqual([]);
    await f.command.request(
      "remote:billing:API_TOKEN",
      "U123ABC",
      "Connect billing",
      undefined,
      undefined,
      undefined,
      true,
      true,
    );
    expect(preflights).toBe(1);
    expect(f.calls[1]).toMatchObject({ target: "remote:billing:API_TOKEN", remote: remoteSnapshot });
    const invitation = JSON.stringify(f.calls.at(-1));
    for (const field of [remoteSnapshot.envPath, remoteSnapshot.host, "API_TOKEN"]) expect(invitation).toContain(field);
  });

  it("does not issue an invitation when remote preflight fails", async () => {
    const f = fixture();
    f.deps.prepareRemote = async () => {
      throw new Error("PRIVATE_REMOTE_DIAGNOSTIC");
    };
    await expect(
      f.command.request(
        "remote:billing:API_TOKEN",
        "U123ABC",
        "Connect billing",
        undefined,
        undefined,
        undefined,
        true,
        true,
      ),
    ).rejects.toMatchObject({ code: "INTAKE_REQUEST_FAILED" });
    expect(f.calls).toEqual(["client"]);
  });

  it("binds status reconciliation to the issuing agent/session and exact Slack source", async () => {
    const f = fixture();
    const r: IntakeRequest = {
      id: "intake-request",
      target: "remote:billing:API_TOKEN",
      delivery: "slack",
      accountId: "slack-test",
      teamId: "T123ABC",
      userId: "U123ABC",
      channelId: "C123ABC",
      threadTs: "1234.000001",
      reason: "Connect billing",
      issuerAgentId: "intake-test",
      issuerSessionKey: "intake-session",
      actorContactId: "contact-test",
      status: "pending",
      remote: remoteSnapshot,
      createdAt: Date.now(),
      expiresAt: Date.now() + 600000,
    };
    f.deps.get = () => r;
    let calls = 0;
    f.deps.reconcile = async () => {
      calls++;
      return { ...r, status: "stored", fingerprint: "c".repeat(64) };
    };
    const result = await f.command.requestStatus(r.target, r.id, true);
    expect(result).toMatchObject({ status: "stored", receipt: "c".repeat(64), activation: "not_requested" });
    for (const patch of [
      { agentId: "other" },
      { sessionKey: "other" },
      { source: { ...f.ctx.context!.source!, threadId: "other" } },
    ]) {
      const original = f.ctx.context!;
      f.ctx.context = { ...original, ...patch };
      await expect(f.command.requestStatus(r.target, r.id, true)).rejects.toMatchObject({
        code: "INTAKE_NOT_AVAILABLE",
      });
      f.ctx.context = original;
    }
    expect(calls).toBe(1);
  });
  it("fails closed on a relayed turn whose Slack origin is approval-only", async () => {
    const f = fixture();
    // An older record that stored the caller's chat in `source` with the approval-only marker.
    f.ctx.context!.metadata = { ...f.ctx.context!.metadata, approvalSourceOnly: true };
    await expect(
      runWithContext(f.ctx, () =>
        f.command.request(target, "U123ABC", "Read workspace", undefined, undefined, undefined, true, true),
      ),
    ).rejects.toMatchObject({ code: "INTAKE_CONTEXT_REQUIRED" });
    // The current shape: the borrowed origin is metadata only.
    const g = fixture();
    const borrowed = g.ctx.context!.source;
    delete g.ctx.context!.source;
    g.ctx.context!.metadata = { ...g.ctx.context!.metadata, approvalSource: borrowed, approvalSourceOnly: true };
    await expect(
      runWithContext(g.ctx, () =>
        g.command.request(target, "U123ABC", "Read workspace", undefined, undefined, undefined, true, true),
      ),
    ).rejects.toMatchObject({ code: "INTAKE_CONTEXT_REQUIRED" });
    expect(f.calls).toEqual([]);
    expect(g.calls).toEqual([]);
  });
  it("rejects a projected Slack source without an authenticated Slack source", async () => {
    const f = fixture();
    delete f.ctx.context!.source;
    await expect(
      runWithContext(f.ctx, () =>
        f.command.request(target, "U123ABC", "Read workspace", undefined, undefined, undefined, true, true),
      ),
    ).rejects.toMatchObject({ code: "INTAKE_CONTEXT_REQUIRED" });
    expect(f.calls).toEqual([]);
  });

  it("dry-run validates without network or durable requests", async () => {
    const f = fixture();
    await expect(
      runWithContext(f.ctx, () =>
        f.command.request(target, "U123ABC", "Read the private workspace", undefined, undefined, undefined, true),
      ),
    ).rejects.toMatchObject({ exitCode: 3 });
    expect(f.calls).toEqual([]);
  });

  it("delivers only an ephemeral invitation in the invoking thread", async () => {
    const f = fixture();
    const result = await runWithContext(f.ctx, () =>
      f.command.request(
        target,
        "U123ABC",
        "Read the private workspace",
        "Workspace access",
        "keychain",
        "channels:read",
        true,
        true,
      ),
    );
    expect(result).toMatchObject({ target, delivery: "ephemeral" });
    expect(f.calls.at(-1)).toMatchObject({ channel: "C123ABC", user: "U123ABC", threadTs: "1234.000001" });
    expect(f.calls[1]).toMatchObject({
      teamId: "T123ABC",
      issuerAgentId: "intake-test",
      issuerContextId: "ctx_intake",
    });
    expect(JSON.stringify(result)).not.toContain("blocks");
  });

  it("refuses gateway transport before any Slack or storage call", async () => {
    const f = fixture();
    f.channels["slack-test"].defaults = { transport: "hub_gateway_v1" };
    await expect(
      runWithContext(f.ctx, () =>
        f.command.request(target, "U123ABC", "Read workspace", undefined, undefined, undefined, true, true),
      ),
    ).rejects.toMatchObject({ code: "INTAKE_TRANSPORT_UNSUPPORTED" });
    expect(f.calls).toEqual([]);
  });

  it("refuses an unauthorized human and an unknown env key", async () => {
    const f = fixture();
    f.deps.authorize = () => ({ allowed: false, reason: "unauthorized_grantor" });
    await expect(
      runWithContext(f.ctx, () =>
        f.command.request(target, "U123ABC", "Read workspace", undefined, undefined, undefined, true, true),
      ),
    ).rejects.toBeDefined();
    await expect(
      runWithContext(f.ctx, () =>
        f.command.request("env:PATH", "U123ABC", "Read workspace", undefined, undefined, undefined, true, true),
      ),
    ).rejects.toBeDefined();
    expect(f.calls).toEqual([]);
  });

  it("cancels an undelivered request and suppresses the raw Slack error", async () => {
    const f = fixture();
    f.deps.client = async () => ({
      authTest: async () => ({ ok: true, team_id: "T123ABC" }),
      postEphemeral: async () => {
        throw new Error("DO_NOT_ECHO_SLACK_BODY");
      },
    });
    let failure: unknown;
    try {
      await runWithContext(f.ctx, () =>
        f.command.request(target, "U123ABC", "Read workspace", undefined, undefined, undefined, true, true),
      );
    } catch (error) {
      failure = error;
    }
    expect(f.calls).toContain("cancel");
    expect(String(failure)).not.toContain("DO_NOT_ECHO_SLACK_BODY");
  });
});

describe("credential request gateway boundary", () => {
  const registry = buildRegistry([CredentialIntakeCommands, CredentialConnectionsCommands, CredentialBrokerCommands]);
  const request = registry.commands.find((command) => command.fullName === "credentials.request")!;

  it("remotes metadata requests and keeps all existing CLI-only credential commands excluded", () => {
    const routes = buildRouteTable(registry);
    expect(routes.byPath.has("/api/v1/credentials/request")).toBe(true);
    for (const path of ["connections/add", "connections/remove", "broker/exec"]) {
      expect(routes.byPath.has(`/api/v1/credentials/${path}`)).toBe(false);
    }
    const serialized = JSON.stringify(request.options);
    for (const flag of ["--value", "--secret", "--stdin", "--file"]) expect(serialized).not.toContain(flag);
  });

  it("exact request permission cannot set a secret, request another target or inherit group access", () => {
    const attempt = (ctx: ToolContext, requestedTarget: string, access = request.access) =>
      runWithContext(ctx, () =>
        enforceCliCommandAccess({
          group: "credentials",
          command: "request",
          access,
          input: { target: requestedTarget },
          source: "gateway",
        }),
      );
    expect(attempt(context(), target).allowed).toBe(true);
    expect(attempt(context(), "connection:slack:other").allowed).toBe(false);
    expect(
      attempt(context([{ permission: "execute", objectType: "group", objectId: "credentials" }]), target).allowed,
    ).toBe(false);
    expect(attempt(context(), target, { ...request.access!, resource: "credentials.secrets" }).allowed).toBe(false);
  });
});

describe("credential request CLI from a conversation without a Slack modal", () => {
  const omieTarget = "connection:omie:convit-pedidos";
  function whatsappFixture(
    input: {
      conversation?: "dm" | "group";
      speaker?: "owner" | "contact" | "relay";
      allowed?: boolean;
      recipientError?: string;
      openError?: string;
      /** The classifier admits the turn although the speaker is not the owner. */
      okTurn?: boolean;
    } = {},
  ) {
    const f = fixture();
    const source = { channel: "whatsapp", accountId: "hana", chatId: "5511999999999@s.whatsapp.net" };
    f.ctx.context!.source = source;
    f.ctx.source = source;
    f.ctx.context!.metadata = { authorityMode: "delegated", actorPrincipal: "contact:contact-luis" };
    const opened: string[] = [];
    const speaker = input.speaker ?? "owner";
    const conversation = input.conversation ?? "dm";
    const turn = {
      actorPrincipal: "contact:contact-luis",
      speaker: { kind: speaker === "relay" ? ("agent" as const) : speaker, contactId: "contact-luis" },
      conversation,
    };
    f.deps.classifyTurn = () =>
      speaker === "owner" || input.okTurn
        ? { ok: true, turn }
        : ({ ok: false, actorPrincipal: turn.actorPrincipal, candidate: turn } as unknown as ConnectorTurnResult);
    f.deps.linkRecipient = (contactId) => {
      opened.push(`recipient:${contactId}`);
      if (input.recipientError) throw new IntakeError(input.recipientError as never);
      return "user_console_luis";
    };
    f.deps.closeLink = (id, result) => {
      opened.push(`close:${id}:${result.status}`);
    };
    f.deps.authorizeContact = (contactId, target) => {
      opened.push(`authorize:${contactId}:${target}`);
      return input.allowed ?? true;
    };
    f.deps.openLink = async (request) => {
      opened.push(`link:${request.id}`);
      if (input.openError) throw new IntakeError(input.openError as never);
      return {
        url: "https://console.ravi.bot/credential/tok",
        expiresAt: new Date(request.expiresAt).toISOString(),
        keyFingerprint: "ab12 cd34 ef56 7890",
      };
    };
    return { ...f, opened };
  }
  const run = (f: ReturnType<typeof whatsappFixture>, target = omieTarget, execute = true) =>
    runWithContext(f.ctx, () =>
      f.command.request(target, undefined, "Ler pedidos do Omie", "Convit", "keychain", undefined, true, execute),
    );

  it("creates a link request for the verified person of a private conversation and returns only the link", async () => {
    const f = whatsappFixture();
    const result = await run(f);
    expect(result).toMatchObject({
      delivery: "link",
      url: "https://console.ravi.bot/credential/tok",
      keyFingerprint: "ab12 cd34 ef56 7890",
    });
    const created = f.calls.find((call) => typeof call === "object" && call && "delivery" in call) as Record<
      string,
      unknown
    >;
    expect(created).toMatchObject({ delivery: "link", recipientContactId: "contact-luis", backend: "keychain" });
    expect(created).not.toHaveProperty("accountId");
    expect(f.calls).not.toContain("client");
    expect(f.opened).toEqual([`authorize:contact-luis:${omieTarget}`, "recipient:contact-luis", "link:request-test"]);
  });

  it("never sends a link into a group, even the owner's", async () => {
    for (const speaker of ["owner", "contact"] as const) {
      const f = whatsappFixture({ conversation: "group", speaker });
      await expect(run(f)).rejects.toMatchObject({ code: "INTAKE_PRIVATE_CHAT_REQUIRED" });
      expect(f.calls).toEqual([]);
    }
  });

  it("opens a link only from the owner's own turn: another person, a relay or an unclassified turn is refused", async () => {
    for (const speaker of ["contact", "relay"] as const) {
      const f = whatsappFixture({ speaker });
      await expect(run(f)).rejects.toMatchObject({ code: "INTAKE_RECIPIENT_DENIED" });
      expect(f.calls).toEqual([]);
    }
    // Even a turn the classifier admits is refused unless its speaker is the owner.
    const admitted = whatsappFixture({ speaker: "contact", okTurn: true });
    await expect(run(admitted)).rejects.toMatchObject({ code: "INTAKE_RECIPIENT_DENIED" });
    expect(admitted.calls).toEqual([]);
    const unclassified = whatsappFixture();
    unclassified.deps.classifyTurn = () => {
      throw new Error("no context");
    };
    await expect(run(unclassified)).rejects.toMatchObject({ code: "INTAKE_RECIPIENT_DENIED" });
    const denied = whatsappFixture({ allowed: false });
    await expect(run(denied)).rejects.toMatchObject({ code: "INTAKE_RECIPIENT_DENIED" });
    expect(denied.calls).toEqual([]);
  });

  it("checks the Console link and the owner before any request row exists", async () => {
    for (const code of ["INTAKE_RECIPIENT_UNLINKED", "INTAKE_RECIPIENT_NOT_OWNER"]) {
      const f = whatsappFixture({ recipientError: code });
      await expect(run(f)).rejects.toMatchObject({ code });
      expect(f.calls).toEqual([]);
    }
  });

  it("closes the request when the Console refuses the link", async () => {
    const f = whatsappFixture({ openError: "INTAKE_LINK_UNAVAILABLE" });
    await expect(run(f)).rejects.toMatchObject({ code: "INTAKE_LINK_UNAVAILABLE" });
    expect(f.opened).toContain("close:request-test:cancelled");
  });

  it("asks for a reason on a link request", async () => {
    const f = whatsappFixture();
    await expect(
      runWithContext(f.ctx, () =>
        f.command.request(omieTarget, undefined, "  ", "Convit", "keychain", undefined, true, true),
      ),
    ).rejects.toMatchObject({ code: "INTAKE_METADATA_INVALID", message: expect.stringContaining("--reason") });
    expect(f.calls).toEqual([]);
  });

  it("dry-run validates without creating anything", async () => {
    const f = whatsappFixture();
    await expect(run(f, omieTarget, false)).rejects.toMatchObject({ exitCode: 3 });
    expect(f.calls).toEqual([]);
    expect(f.opened.filter((entry) => entry.startsWith("link:"))).toEqual([]);
  });

  it("keeps remote destinations on Slack", async () => {
    const f = whatsappFixture();
    await expect(run(f, "remote:billing:API_TOKEN")).rejects.toMatchObject({ code: "INTAKE_TRANSPORT_UNSUPPORTED" });
  });

  it("reads a link request's outcome only from the turn that issued it", async () => {
    const f = whatsappFixture();
    const request = {
      id: "link-request",
      target: omieTarget,
      delivery: "link",
      recipientContactId: "contact-luis",
      issuerAgentId: "intake-test",
      issuerSessionKey: "another-session",
      reason: "Ler pedidos do Omie",
      status: "open",
      createdAt: 1,
      expiresAt: 2,
    } as IntakeRequest;
    let reconciled = 0;
    f.deps.get = () => request;
    f.deps.reconcileLink = async () => {
      reconciled++;
      // Even if an adapter handed back something derived from the value, the agent never sees it.
      return { status: "stored", fingerprint: "d".repeat(64) } as never;
    };
    await expect(
      runWithContext(f.ctx, () => f.command.requestStatus(omieTarget, "link-request", true)),
    ).rejects.toMatchObject({ code: "INTAKE_NOT_AVAILABLE" });
    expect(reconciled).toBe(0);
    request.issuerSessionKey = "intake-session";
    // Same session, another agent: refused.
    request.issuerAgentId = "another-agent";
    await expect(
      runWithContext(f.ctx, () => f.command.requestStatus(omieTarget, "link-request", true)),
    ).rejects.toMatchObject({ code: "INTAKE_NOT_AVAILABLE" });
    request.issuerAgentId = "intake-test";
    // The right turn asking under another target: refused.
    await expect(
      runWithContext(f.ctx, () => f.command.requestStatus("connection:omie:other", "link-request", true)),
    ).rejects.toMatchObject({ code: "INTAKE_NOT_AVAILABLE" });
    expect(reconciled).toBe(0);
    await expect(
      runWithContext(f.ctx, () => f.command.requestStatus(omieTarget, "link-request", true)),
    ).resolves.toEqual({
      requestId: "link-request",
      target: omieTarget,
      status: "stored",
      activation: "not_requested",
    });
  });
});
