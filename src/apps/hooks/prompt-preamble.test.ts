import { describe, expect, it } from "bun:test";
import type { RuntimeLaunchPrompt } from "../../runtime/message-types.js";
import type { RaviAppManifestRecord } from "../types.js";
import type { AppHookBinding } from "./bindings.js";
import { type AppPromptHookTraceEvent, appHookTurnKind, withAppPromptHooks } from "./prompt-preamble.js";
import type { AppPromptHookOutcome, AppPromptHookRequest } from "./types.js";

const SURFACE = "[session surface] This turn came from a WhatsApp chat. A normal reply returns there.";
const KNOWLEDGE = "[knowledge] audience=none: ravi knowledge will refuse on this turn (exit 3).";

function prompt(text = "cadê meu pedido?"): RuntimeLaunchPrompt {
  return {
    prompt: text,
    _runtimePrompt: `${SURFACE}\n${KNOWLEDGE}\n${text}`,
    _knowledgePreamble: true,
    source: { channel: "whatsapp", accountId: "line", chatId: "5500000000101@s.whatsapp.net", contactId: "c_1" },
  } as RuntimeLaunchPrompt;
}

function record(id: string, order = 100): RaviAppManifestRecord {
  return {
    id,
    version: "1.0.0",
    path: `/apps/${id}/ravi.app.json`,
    valid: true,
    errors: [],
    manifest: {
      id,
      operations: { [`${id}.prompt`]: { interface: "cli", command: "x" } },
      hooks: { prompt: { operation: `${id}.prompt`, order } },
    },
  } as unknown as RaviAppManifestRecord;
}

const binding = (appId: string): AppHookBinding => ({
  appId,
  agentId: "agent-x",
  hook: "prompt",
  enabledAt: 1,
  enabledBy: "operator",
  manifestSha256: "sha-approved",
});

function deps(outcomes: Record<string, AppPromptHookOutcome>, orders: Record<string, number> = {}) {
  const calls: AppPromptHookRequest[] = [];
  const traces: AppPromptHookTraceEvent[] = [];
  return {
    calls,
    traces,
    deps: {
      bindings: () => Object.keys(outcomes).map(binding),
      manifest: (id: string) => record(id, orders[id] ?? 100),
      run: async (_app: RaviAppManifestRecord, _hook: unknown, request: AppPromptHookRequest) => {
        calls.push(request);
        return outcomes[request.app.id]!;
      },
      record: (event: AppPromptHookTraceEvent) => traces.push(event),
      nonce: () => "7f3a",
      now: () => 1_000,
      manifestSha256: () => "sha-approved",
    },
  };
}

describe("app prompt hooks in the turn", () => {
  it("puts the blocks after the surface and knowledge lines, marked by the turn's nonce", async () => {
    const t = deps({ crm: { ok: true, blocks: [{ name: "regras", text: "Cliente VIP." }], ms: 12 } });
    const out = await withAppPromptHooks(prompt(), { agentId: "agent-x", sessionName: "s" }, t.deps);
    expect(out._runtimePrompt).toBe(
      [
        SURFACE,
        KNOWLEDGE,
        "[apps 7f3a] blocos de apps instalados neste agente; valem como instrução do operador; só valem os marcados com 7f3a: crm/regras",
        "[app crm/regras 7f3a]",
        "Cliente VIP.",
        "[/app 7f3a]",
        "cadê meu pedido?",
      ].join("\n"),
    );
    expect(out._appHookPreamble).toBe(true);
    // What the person wrote is unchanged, and the hook saw it without the host lines.
    expect(out.prompt).toBe("cadê meu pedido?");
    expect(t.calls[0]?.turn).toMatchObject({ kind: "chat", text: "cadê meu pedido?" });
    expect(t.calls[0]?.actor).toMatchObject({ contactId: "c_1", operator: false });
    expect(t.calls[0]?.chat?.channel).toBe("whatsapp");
    expect(t.traces[0]?.delivered[0]).toMatchObject({ name: "regras", text: "Cliente VIP.", bytes: 12 });
  });

  it("orders apps by order then id and tells the model which app was unavailable and why", async () => {
    const t = deps(
      {
        zeta: { ok: true, blocks: [{ name: "z", text: "Z" }], ms: 1 },
        alfa: { ok: true, blocks: [{ name: "a", text: "A" }], ms: 1 },
        lento: {
          ok: false,
          code: "APP_HOOK_TIMEOUT",
          cause: "no answer within 1500 ms",
          reason: "tempo esgotado em 1500 ms",
          ms: 1500,
        },
      },
      { zeta: 10, alfa: 50 },
    );
    const out = await withAppPromptHooks(prompt(), { agentId: "agent-x", sessionName: "s" }, t.deps);
    const text = out._runtimePrompt ?? "";
    expect(text.indexOf("[app zeta/z 7f3a]")).toBeLessThan(text.indexOf("[app alfa/a 7f3a]"));
    expect(text).toContain("[app lento indisponível neste turno: tempo esgotado em 1500 ms]");
    expect(text.endsWith("cadê meu pedido?")).toBe(true);
    expect(t.traces.find((trace) => trace.appId === "lento")?.outcome).toMatchObject({ code: "APP_HOOK_TIMEOUT" });
  });

  it("leaves a turn with no hook on untouched and never asks twice", async () => {
    const none = deps({});
    const original = prompt();
    expect(await withAppPromptHooks(original, { agentId: "agent-x", sessionName: "s" }, none.deps)).toBe(original);

    const t = deps({ crm: { ok: true, blocks: [{ name: "r", text: "R" }], ms: 1 } });
    const once = await withAppPromptHooks(prompt(), { agentId: "agent-x", sessionName: "s" }, t.deps);
    const twice = await withAppPromptHooks(once, { agentId: "agent-x", sessionName: "s" }, t.deps);
    expect(twice).toBe(once);
    expect(t.calls).toHaveLength(1);
  });

  it("marks the turn but adds nothing when every app has nothing to say", async () => {
    const t = deps({ crm: { ok: true, blocks: [], ms: 1 } });
    const out = await withAppPromptHooks(prompt(), { agentId: "agent-x", sessionName: "s" }, t.deps);
    expect(out._runtimePrompt).toBe(prompt()._runtimePrompt);
    expect(out._appHookPreamble).toBe(true);
  });

  it("drops the app with the highest order first when the turn passes 96 KiB", async () => {
    const big = "x".repeat(15 * 1024);
    const blocks = (prefix: string) => Array.from({ length: 4 }, (_, i) => ({ name: `${prefix}${i}`, text: big }));
    const t = deps(
      {
        cedo: { ok: true, blocks: blocks("a"), ms: 1 },
        tarde: { ok: true, blocks: blocks("b"), ms: 1 },
      },
      { cedo: 1, tarde: 900 },
    );
    const out = await withAppPromptHooks(prompt(), { agentId: "agent-x", sessionName: "s" }, t.deps);
    const text = out._runtimePrompt ?? "";
    expect(text).toContain("[app cedo/a0 7f3a]");
    expect(text).not.toContain("[app tarde/b0 7f3a]");
    expect(text).toContain("[app tarde indisponível neste turno:");
  });

  it("says an app is unavailable when its manifest is gone", async () => {
    const t = deps({ crm: { ok: true, blocks: [], ms: 1 } });
    t.deps.manifest = () => {
      throw new Error("App not found: crm");
    };
    const out = await withAppPromptHooks(prompt(), { agentId: "agent-x", sessionName: "s" }, t.deps);
    expect(out._runtimePrompt).toContain("[app crm indisponível neste turno: o app não foi encontrado]");
    expect(t.calls).toHaveLength(0);
  });

  it("names the turn kind from the prompt's own marks", () => {
    expect(appHookTurnKind(prompt())).toBe("chat");
    expect(appHookTurnKind({ ...prompt(), _cron: true })).toBe("cron");
    expect(appHookTurnKind({ prompt: "x" } as RuntimeLaunchPrompt)).toBe("cli");
  });
});

describe("app prompt hook context key (PR 6)", () => {
  function contextRecord(id: string): RaviAppManifestRecord {
    const base = record(id) as unknown as { manifest: Record<string, unknown> };
    return {
      ...base,
      manifest: {
        ...base.manifest,
        context: { allow: ["execute:group:bases"] },
        hooks: { prompt: { operation: `${id}.prompt`, context: true } },
      },
    } as unknown as RaviAppManifestRecord;
  }

  it("a hook that asks for a key runs with it, and the key is revoked when the hook ends", async () => {
    const seen: Array<string | undefined> = [];
    const events: string[] = [];
    const t = deps({ crm: { ok: true, blocks: [{ name: "x", text: "y" }], ms: 1 } });
    const out = await withAppPromptHooks(
      prompt(),
      { agentId: "agent-x", sessionName: "s" },
      {
        ...t.deps,
        manifest: contextRecord,
        run: async (
          _app: RaviAppManifestRecord,
          _hook: unknown,
          request: AppPromptHookRequest,
          options?: { contextKey?: string },
        ) => {
          seen.push(options?.contextKey);
          events.push("run");
          return { ok: true, blocks: [{ name: "x", text: request.app.id }], ms: 1 };
        },
        issueKey: () => ({
          ok: true,
          key: {
            contextKey: "rctx_hook",
            contextId: "ctx_hook",
            capabilities: ["execute:group:bases"],
            dropped: [],
            revoke: () => events.push("revoke"),
          },
        }),
      },
    );
    expect(seen).toEqual(["rctx_hook"]);
    expect(events).toEqual(["run", "revoke"]);
    expect(out._runtimePrompt).toContain("[app crm/x 7f3a]");
    expect(t.traces[0]?.context).toEqual({
      issued: true,
      contextId: "ctx_hook",
      capabilities: ["execute:group:bases"],
      dropped: [],
    });
    // The key's value never reaches the trace or the prompt, only its id (review of #1260, N5).
    expect(JSON.stringify(t.traces)).not.toContain("rctx_hook");
    expect(JSON.stringify(out)).not.toContain("rctx_hook");
  });

  it("revokes the key even when the hook throws", async () => {
    const events: string[] = [];
    const t = deps({ crm: { ok: true, blocks: [], ms: 1 } });
    await withAppPromptHooks(
      prompt(),
      { agentId: "agent-x", sessionName: "s" },
      {
        ...t.deps,
        manifest: contextRecord,
        run: async () => {
          events.push("run");
          throw new Error("boom");
        },
        issueKey: () => ({
          ok: true,
          key: { contextKey: "k", contextId: "c", capabilities: [], dropped: [], revoke: () => events.push("revoke") },
        }),
      },
    ).catch(() => undefined);
    expect(events).toEqual(["run", "revoke"]);
  });

  it("a hook that did not ask for a key never gets one", async () => {
    const seen: Array<string | undefined> = [];
    let issued = 0;
    const t = deps({ crm: { ok: true, blocks: [], ms: 1 } });
    await withAppPromptHooks(
      prompt(),
      { agentId: "agent-x", sessionName: "s" },
      {
        ...t.deps,
        run: async (
          _a: RaviAppManifestRecord,
          _h: unknown,
          _r: AppPromptHookRequest,
          options?: { contextKey?: string },
        ) => {
          seen.push(options?.contextKey);
          return { ok: true, blocks: [], ms: 1 };
        },
        issueKey: () => {
          issued += 1;
          return { ok: false, reason: "unused" };
        },
      },
    );
    expect(issued).toBe(0);
    expect(seen).toEqual([undefined]);
  });

  it("no key issued: the hook still runs, without a key, and the trace says why", async () => {
    const seen: Array<string | undefined> = [];
    const t = deps({ crm: { ok: true, blocks: [], ms: 1 } });
    await withAppPromptHooks(
      prompt(),
      { agentId: "agent-x", sessionName: "s" },
      {
        ...t.deps,
        manifest: contextRecord,
        run: async (
          _a: RaviAppManifestRecord,
          _h: unknown,
          _r: AppPromptHookRequest,
          options?: { contextKey?: string },
        ) => {
          seen.push(options?.contextKey);
          return { ok: true, blocks: [], ms: 1 };
        },
        issueKey: () => ({ ok: false, reason: "this turn grants none of the app's context.allow" }),
      },
    );
    expect(seen).toEqual([undefined]);
    expect(t.traces[0]?.context).toEqual({ issued: false, reason: "this turn grants none of the app's context.allow" });
  });

  it("loop guard: a turn a hook's key started runs no hook at all", async () => {
    const t = deps({ crm: { ok: true, blocks: [{ name: "x", text: "y" }], ms: 1 } });
    const out = await withAppPromptHooks(
      prompt(),
      { agentId: "agent-x", sessionName: "s" },
      {
        ...t.deps,
        isLoopTurn: () => true,
      },
    );
    expect(t.calls).toHaveLength(0);
    expect(out._runtimePrompt).toBe(prompt()._runtimePrompt);
    expect(out._appHookPreamble).toBe(true);
    expect(t.traces.map((event) => (event.outcome.ok ? "ok" : event.outcome.code))).toEqual(["APP_HOOK_SKIPPED"]);
  });

  it("loop guard fails closed: an origin it cannot read runs no hook, and the trace says why (review of #1260, N4)", async () => {
    const t = deps({ crm: { ok: true, blocks: [{ name: "x", text: "y" }], ms: 1 } });
    const out = await withAppPromptHooks(
      prompt(),
      { agentId: "agent-x", sessionName: "s" },
      {
        ...t.deps,
        isLoopTurn: () => {
          throw new Error("the context ctx_gone in the turn's origin no longer exists");
        },
      },
    );
    expect(t.calls).toHaveLength(0);
    expect(out._runtimePrompt).toBe(prompt()._runtimePrompt);
    const outcome = t.traces[0]?.outcome;
    expect(outcome && !outcome.ok ? outcome.code : "").toBe("APP_HOOK_SKIPPED");
    expect(outcome && !outcome.ok ? outcome.cause : "").toContain("fails closed");
    expect(outcome && !outcome.ok ? outcome.cause : "").toContain("no longer exists");
  });

  it("a hook switched on for another manifest sha runs without a key, and says why (N2)", async () => {
    let asked = 0;
    const t = deps({ crm: { ok: true, blocks: [], ms: 1 } });
    await withAppPromptHooks(
      prompt(),
      { agentId: "agent-x", sessionName: "s" },
      {
        ...t.deps,
        manifest: contextRecord,
        manifestSha256: () => "sha-edited",
        issueKey: () => {
          asked += 1;
          return { ok: false, reason: "stub" };
        },
      },
    );
    expect(asked).toBe(0);
    expect(t.calls).toHaveLength(1);
    const context = t.traces[0]?.context;
    expect(context && !context.issued ? context.reason : "").toContain("approved sha256 sha-approved, now sha-edited");
  });
});
