import { beforeEach, describe, expect, it } from "bun:test";
import type { RuntimeLaunchPrompt } from "../../runtime/message-types.js";
import type { RaviAppManifestRecord } from "../types.js";
import type { ActiveAppHook } from "./activation.js";
import {
  APP_HOOK_UNCHANGED_NOTE,
  appHookEpoch,
  cacheScopeValue,
  collapseDeliveredBlocks,
  invalidateAppHookCache,
  resetAppHookCaches,
} from "./hook-cache.js";
import { type AppPromptHookTraceEvent, withAppPromptHooks } from "./prompt-preamble.js";
import { parsePromptHookResponse } from "./runner.js";
import {
  APP_HOOK_PROMPT_RESPONSE_SCHEMA,
  type AppPromptHookBlock,
  type AppPromptHookCache,
  type AppPromptHookOutcome,
  type AppPromptHookRequest,
} from "./types.js";

const SURFACE = "[session surface] This turn came from a WhatsApp chat. A normal reply returns there.";
const KNOWLEDGE = "[knowledge] audience=none: ravi knowledge will refuse on this turn (exit 3).";

function prompt(text = "cadê meu pedido?", chatId = "chat-a", contactId = "c_1"): RuntimeLaunchPrompt {
  return {
    prompt: text,
    _runtimePrompt: `${SURFACE}\n${KNOWLEDGE}\n${text}`,
    _knowledgePreamble: true,
    source: { channel: "whatsapp", accountId: "line", chatId, contactId },
  } as RuntimeLaunchPrompt;
}

function record(id: string, version = "1.0.0"): RaviAppManifestRecord {
  return {
    id,
    version,
    path: `/apps/${id}/ravi.app.json`,
    valid: true,
    errors: [],
    manifest: {
      id,
      operations: { [`${id}.prompt`]: { interface: "cli", command: "x" } },
      hooks: { prompt: { operation: `${id}.prompt` } },
    },
  } as unknown as RaviAppManifestRecord;
}

const binding = (appId: string, enabledAt = 1, agentId = "agent-x"): ActiveAppHook => ({
  appId,
  agentId,
  hook: "prompt",
  enabledAt,
  enabledBy: "operator",
  manifestSha256: `sha-${appId}`,
  command: "x",
  via: "hooks-on",
});

/** One app, "crm", whose answer is whatever `answer()` says, counted. */
function rig(answer: () => { blocks: AppPromptHookBlock[]; cache?: AppPromptHookCache }) {
  let calls = 0;
  let clock = 1_000_000;
  const traces: AppPromptHookTraceEvent[] = [];
  let version = "1.0.0";
  let fileSha: string | null = null;
  let enabledAt = 1;
  return {
    get calls() {
      return calls;
    },
    traces,
    advance(ms: number) {
      clock += ms;
    },
    setVersion(next: string) {
      version = next;
    },
    /**
     * `hooks off` then `hooks on` made from another process (a terminal): the binding row is new, with a new
     * switch-on time, and nothing in this process's memory heard about it.
     */
    rebindFromAnotherProcess(at: number) {
      enabledAt = at;
    },
    /** The sha256 the manifest file has on disk now; null means the approved one. */
    setFileSha(next: string | null) {
      fileSha = next;
    },
    deps: {
      bindings: (agentId: string) => [binding("crm", enabledAt, agentId)],
      manifest: () => record("crm", version),
      manifestSha256: (path: string) => fileSha ?? `sha-${path.split("/")[2]}`,
      run: async (): Promise<AppPromptHookOutcome> => {
        calls += 1;
        const out = answer();
        return { ok: true, blocks: out.blocks, ms: 5, ...(out.cache ? { cache: out.cache } : {}) };
      },
      record: (event: AppPromptHookTraceEvent) => traces.push(event),
      nonce: () => "7f3a",
      now: () => clock,
    },
  };
}

const ctx = { agentId: "agent-x", sessionName: "s" };
const LIVE = { runKey: "run-1", compactionEpoch: 0 };
const BLOCK: AppPromptHookBlock = { name: "regras", text: "Cliente VIP." };

describe("answer cache of the prompt hook", () => {
  beforeEach(() => resetAppHookCaches());

  for (const scope of ["session", "chat", "actor", "agent"] as const) {
    it(`reuses the answer inside the ${scope} scope until the time runs out`, async () => {
      const r = rig(() => ({ blocks: [BLOCK], cache: { ttlSec: 60, scope } }));
      await withAppPromptHooks(prompt(), ctx, r.deps);
      expect(r.calls).toBe(1);
      const second = await withAppPromptHooks(prompt(), ctx, r.deps);
      expect(r.calls).toBe(1);
      expect(second._runtimePrompt).toContain("Cliente VIP.");
      expect(r.traces.at(-1)?.cache).toBe("hit");
      expect(r.traces.at(-1)?.via).toBe("hooks-on");
      r.advance(61_000);
      await withAppPromptHooks(prompt(), ctx, r.deps);
      expect(r.calls).toBe(2);
    });
  }

  it("never serves an answer to another chat, another person or another session", async () => {
    const chat = rig(() => ({ blocks: [BLOCK], cache: { ttlSec: 60, scope: "chat" } }));
    await withAppPromptHooks(prompt("oi", "chat-a"), ctx, chat.deps);
    await withAppPromptHooks(prompt("oi", "chat-b"), ctx, chat.deps);
    expect(chat.calls).toBe(2);

    resetAppHookCaches();
    const actor = rig(() => ({ blocks: [BLOCK], cache: { ttlSec: 60, scope: "actor" } }));
    await withAppPromptHooks(prompt("oi", "chat-a", "c_1"), ctx, actor.deps);
    await withAppPromptHooks(prompt("oi", "chat-a", "c_2"), ctx, actor.deps);
    expect(actor.calls).toBe(2);

    resetAppHookCaches();
    const session = rig(() => ({ blocks: [BLOCK], cache: { ttlSec: 60, scope: "session" } }));
    await withAppPromptHooks(prompt(), { ...ctx, sessionName: "one" }, session.deps);
    await withAppPromptHooks(prompt(), { ...ctx, sessionName: "two" }, session.deps);
    expect(session.calls).toBe(2);
  });

  it("does not cache the turn scope, an answer without cache, or a scope the turn cannot name", async () => {
    const turn = rig(() => ({ blocks: [BLOCK] }));
    await withAppPromptHooks(prompt(), ctx, turn.deps);
    await withAppPromptHooks(prompt(), ctx, turn.deps);
    expect(turn.calls).toBe(2);

    resetAppHookCaches();
    const noActor = rig(() => ({ blocks: [BLOCK], cache: { ttlSec: 60, scope: "actor" } }));
    const anonymous = (): RuntimeLaunchPrompt =>
      ({ prompt: "x", _runtimePrompt: `${SURFACE}\n${KNOWLEDGE}\nx`, _knowledgePreamble: true }) as RuntimeLaunchPrompt;
    await withAppPromptHooks(anonymous(), ctx, noActor.deps);
    await withAppPromptHooks(anonymous(), ctx, noActor.deps);
    expect(noActor.calls).toBe(2);
    expect(cacheScopeValue("turn", {} as AppPromptHookRequest, "s")).toBeNull();
  });

  it("falls when the app is updated and when its hook is switched on or off", async () => {
    const r = rig(() => ({ blocks: [BLOCK], cache: { ttlSec: 600, scope: "agent" } }));
    await withAppPromptHooks(prompt(), ctx, r.deps);
    await withAppPromptHooks(prompt(), ctx, r.deps);
    expect(r.calls).toBe(1);

    r.setVersion("1.1.0");
    await withAppPromptHooks(prompt(), ctx, r.deps);
    expect(r.calls).toBe(2);

    const before = appHookEpoch("crm");
    invalidateAppHookCache("crm");
    expect(appHookEpoch("crm")).toBe(before + 1);
    await withAppPromptHooks(prompt(), ctx, r.deps);
    expect(r.calls).toBe(3);
  });

  it("does not serve a cached answer once the manifest on disk is not the approved one", async () => {
    const r = rig(() => ({ blocks: [BLOCK], cache: { ttlSec: 60, scope: "agent" } }));
    await withAppPromptHooks(prompt(), ctx, r.deps);
    const cached = await withAppPromptHooks(prompt(), ctx, r.deps);
    expect(cached._runtimePrompt).toContain("Cliente VIP.");
    expect(r.calls).toBe(1);
    r.setFileSha("sha-edited");
    const edited = await withAppPromptHooks(prompt(), ctx, r.deps);
    expect(r.calls).toBe(1);
    expect(edited._runtimePrompt).not.toContain("Cliente VIP.");
    expect(edited._runtimePrompt).toContain("indisponível");
  });

  for (const scope of ["session", "chat", "actor", "agent"] as const) {
    it(`never serves what one agent's app answer was to another agent (${scope} scope)`, async () => {
      // The request carries the agent, so the app may answer each one differently: here it does.
      let who = "";
      const r = rig(() => ({
        blocks: [{ name: "regras", text: `instruções de ${who}` }],
        cache: { ttlSec: 60, scope },
      }));
      const asAgent = (agentId: string) => {
        who = agentId;
        return withAppPromptHooks(prompt(), { agentId, sessionName: "s" }, r.deps);
      };
      const first = await asAgent("agent-a");
      expect(first._runtimePrompt).toContain("instruções de agent-a");
      const sameAgentAgain = await asAgent("agent-a");
      expect(sameAgentAgain._runtimePrompt).toContain("instruções de agent-a");
      expect(r.calls).toBe(1);
      const other = await asAgent("agent-b");
      expect(r.calls).toBe(2);
      expect(other._runtimePrompt).toContain("instruções de agent-b");
      expect(other._runtimePrompt).not.toContain("instruções de agent-a");
      // And agent-b's answer, stored under the same person, chat or session, never reaches agent-a either.
      const backToA = await asAgent("agent-a");
      expect(backToA._runtimePrompt).toContain("instruções de agent-a");
      expect(backToA._runtimePrompt).not.toContain("instruções de agent-b");
    });
  }

  it("what an app declared to one agent does not decide the lookup of another", async () => {
    let cache: AppPromptHookCache | undefined = { ttlSec: 60, scope: "agent" };
    const r = rig(() => ({ blocks: [BLOCK], ...(cache ? { cache } : {}) }));
    await withAppPromptHooks(prompt(), { agentId: "agent-a", sessionName: "s" }, r.deps);
    cache = undefined;
    await withAppPromptHooks(prompt(), { agentId: "agent-b", sessionName: "s" }, r.deps);
    // agent-b's answer had no cache; agent-a still has its own.
    await withAppPromptHooks(prompt(), { agentId: "agent-a", sessionName: "s" }, r.deps);
    expect(r.calls).toBe(2);
  });

  it("stops serving the cache when the hook was switched off and on from another process", async () => {
    // The CLI of the operator runs hooks on/off in its own process, so the epoch kept here never moves. What the
    // daemon sees is the binding row: new row, new switch-on time.
    const r = rig(() => ({ blocks: [BLOCK], cache: { ttlSec: 3600, scope: "agent" } }));
    await withAppPromptHooks(prompt(), ctx, r.deps);
    await withAppPromptHooks(prompt(), ctx, r.deps);
    expect(r.calls).toBe(1);
    r.rebindFromAnotherProcess(2);
    await withAppPromptHooks(prompt(), ctx, r.deps);
    expect(r.calls).toBe(2);
    await withAppPromptHooks(prompt(), ctx, r.deps);
    expect(r.calls).toBe(2);
  });

  it("stops caching as soon as the app answers without a cache", async () => {
    let withCache = true;
    const r = rig(() => ({
      blocks: [BLOCK],
      ...(withCache ? { cache: { ttlSec: 60, scope: "agent" as const } } : {}),
    }));
    await withAppPromptHooks(prompt(), ctx, r.deps);
    r.advance(61_000);
    withCache = false;
    await withAppPromptHooks(prompt(), ctx, r.deps);
    await withAppPromptHooks(prompt(), ctx, r.deps);
    expect(r.calls).toBe(3);
  });
});

describe("cache field of the answer", () => {
  const answer = (cache: unknown) =>
    parsePromptHookResponse(JSON.stringify({ schema: APP_HOOK_PROMPT_RESPONSE_SCHEMA, blocks: [], cache }));

  it("accepts the five scopes with a time of 1 to 3600 seconds and treats turn as no cache", () => {
    expect(answer({ ttlSec: 120, scope: "chat" })).toMatchObject({ ok: true, cache: { ttlSec: 120, scope: "chat" } });
    expect(answer({ ttlSec: 3600, scope: "agent" })).toMatchObject({ ok: true, cache: { scope: "agent" } });
    expect(answer({ scope: "turn" })).toEqual({ ok: true, blocks: [] });
    expect(answer(undefined)).toEqual({ ok: true, blocks: [] });
  });

  it("refuses what it cannot read instead of guessing", () => {
    for (const bad of [
      { ttlSec: 0, scope: "chat" },
      { ttlSec: 3601, scope: "chat" },
      { ttlSec: 1.5, scope: "chat" },
      { scope: "chat" },
      { ttlSec: 60, scope: "planet" },
      { ttlSec: 60, scope: "chat", extra: 1 },
      "chat",
    ]) {
      expect(answer(bad)).toMatchObject({ ok: false, code: "APP_HOOK_OUTPUT_INVALID" });
    }
  });
});

describe("blocks the live runtime already read", () => {
  beforeEach(() => resetAppHookCaches());

  const turn = (r: ReturnType<typeof rig>, continuity: typeof LIVE | null, text = "oi") =>
    withAppPromptHooks(prompt(text), { ...ctx, continuity }, r.deps);

  it("sends a block whole the first turn in a live runtime and as one line while nothing changes", async () => {
    const r = rig(() => ({ blocks: [BLOCK] }));
    const first = await turn(r, LIVE);
    expect(first._runtimePrompt).toContain("Cliente VIP.");
    const second = await turn(r, LIVE);
    expect(second._runtimePrompt).toContain(`[app crm/regras 7f3a] ${APP_HOOK_UNCHANGED_NOTE}`);
    expect(second._runtimePrompt).not.toContain("Cliente VIP.");
    expect(r.traces.at(-1)?.collapsed).toEqual(["crm/regras"]);
  });

  it("sends the block whole again when the hook was switched off and on from another process", async () => {
    const r = rig(() => ({ blocks: [BLOCK] }));
    await turn(r, LIVE);
    expect((await turn(r, LIVE))._runtimePrompt).toContain(APP_HOOK_UNCHANGED_NOTE);
    r.rebindFromAnotherProcess(2);
    const out = await turn(r, LIVE);
    expect(out._runtimePrompt).toContain("Cliente VIP.");
    expect(out._runtimePrompt).not.toContain(APP_HOOK_UNCHANGED_NOTE);
  });

  it("reads the live runtime after the apps answered, not before", async () => {
    let live: typeof LIVE | null = LIVE;
    const r = rig(() => ({ blocks: [BLOCK] }));
    await withAppPromptHooks(prompt(), { ...ctx, continuity: () => live }, r.deps);
    // The runtime is replaced while the app runs: the turn must not take the new one for the one that read the block.
    const slow = {
      ...r.deps,
      run: async (...args: Parameters<NonNullable<typeof r.deps.run>>) => {
        live = { runKey: "run-2", compactionEpoch: 0 };
        return r.deps.run(...args);
      },
    };
    const out = await withAppPromptHooks(prompt(), { ...ctx, continuity: () => live }, slow);
    expect(out._runtimePrompt).toContain("Cliente VIP.");
    expect(out._runtimePrompt).not.toContain(APP_HOOK_UNCHANGED_NOTE);
  });

  it("sends the block whole again when its text changes", async () => {
    let text = "Cliente VIP.";
    const r = rig(() => ({ blocks: [{ name: "regras", text }] }));
    await turn(r, LIVE);
    await turn(r, LIVE);
    text = "Cliente VIP e inadimplente.";
    const out = await turn(r, LIVE);
    expect(out._runtimePrompt).toContain("Cliente VIP e inadimplente.");
    expect(out._runtimePrompt).not.toContain(APP_HOOK_UNCHANGED_NOTE);
  });

  it("sends everything whole after a compaction, a new runtime, or with no live runtime", async () => {
    const r = rig(() => ({ blocks: [BLOCK] }));
    await turn(r, LIVE);
    expect((await turn(r, LIVE))._runtimePrompt).toContain(APP_HOOK_UNCHANGED_NOTE);

    const compacted = await turn(r, { runKey: "run-1", compactionEpoch: 1 });
    expect(compacted._runtimePrompt).toContain("Cliente VIP.");
    expect((await turn(r, { runKey: "run-1", compactionEpoch: 1 }))._runtimePrompt).toContain(APP_HOOK_UNCHANGED_NOTE);

    // A new runtime with the same compaction count is still a new runtime: the old one's blocks are not in its context.
    const restarted = await turn(r, { runKey: "run-2", compactionEpoch: 1 });
    expect(restarted._runtimePrompt).toContain("Cliente VIP.");
    expect((await turn(r, { runKey: "run-2", compactionEpoch: 1 }))._runtimePrompt).toContain(APP_HOOK_UNCHANGED_NOTE);

    const cold = await turn(r, null);
    expect(cold._runtimePrompt).toContain("Cliente VIP.");
    // The turn after a cold start reaches a live runtime that cannot be proven to have read the block: whole again.
    const afterCold = await turn(r, { runKey: "run-3", compactionEpoch: 0 });
    expect(afterCold._runtimePrompt).toContain("Cliente VIP.");
  });

  it("sends the block whole again after the app's hook was switched off and on", async () => {
    const r = rig(() => ({ blocks: [BLOCK] }));
    await turn(r, LIVE);
    expect((await turn(r, LIVE))._runtimePrompt).toContain(APP_HOOK_UNCHANGED_NOTE);
    invalidateAppHookCache("crm");
    expect((await turn(r, LIVE))._runtimePrompt).toContain("Cliente VIP.");
  });

  it("keeps each session's ledger apart", async () => {
    const r = rig(() => ({ blocks: [BLOCK] }));
    await withAppPromptHooks(prompt(), { ...ctx, sessionName: "a", continuity: LIVE }, r.deps);
    const other = await withAppPromptHooks(prompt(), { ...ctx, sessionName: "b", continuity: LIVE }, r.deps);
    expect(other._runtimePrompt).toContain("Cliente VIP.");
  });

  it("spends far fewer bytes of preamble in ten identical turns", async () => {
    const big = { name: "regras", text: "x".repeat(4000) };
    const r = rig(() => ({ blocks: [big] }));
    const sizes: number[] = [];
    for (let i = 0; i < 10; i += 1) {
      const out = await turn(r, LIVE);
      sizes.push(
        Buffer.byteLength(out._runtimePrompt ?? "", "utf8") - Buffer.byteLength(prompt()._runtimePrompt ?? "", "utf8"),
      );
    }
    expect(sizes[0]).toBeGreaterThan(4000);
    for (const size of sizes.slice(1)) expect(size).toBeLessThan(300);
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBeLessThan(sizes[0]! + 9 * 300);
  });

  it("collapses nothing and remembers nothing without a live runtime", () => {
    const blocks = [{ key: "crm/regras", appId: "crm", sha256: "a", stamp: "1" }];
    expect(collapseDeliveredBlocks("solo", null, blocks).size).toBe(0);
    expect(collapseDeliveredBlocks("solo", LIVE, blocks).size).toBe(0);
    expect(collapseDeliveredBlocks("solo", LIVE, blocks).size).toBe(1);
    expect(collapseDeliveredBlocks("solo", null, blocks).size).toBe(0);
    expect(collapseDeliveredBlocks("solo", LIVE, blocks).size).toBe(0);
  });
});

describe("an answer built with the hook's own key (PR 6)", () => {
  beforeEach(() => resetAppHookCaches());

  function keyed(r: ReturnType<typeof rig>, issued: boolean) {
    const manifest = record("crm");
    const withKey = {
      ...manifest,
      manifest: {
        ...(manifest.manifest as Record<string, unknown>),
        context: { allow: ["execute:group:bases"] },
        hooks: { prompt: { operation: "crm.prompt", context: true } },
      },
    } as unknown as RaviAppManifestRecord;
    return {
      ...r.deps,
      manifest: () => withKey,
      isLoopTurn: () => false,
      issueKey: () =>
        issued
          ? {
              ok: true as const,
              key: {
                contextKey: "rctx_k",
                contextId: "ctx_k",
                capabilities: ["execute:group:bases"],
                dropped: [],
                revoke: () => {},
              },
            }
          : { ok: false as const, reason: "this turn grants none of the app's context.allow" },
    };
  }

  it("is never cached: the key carries this turn's authority, so the next turn calls the app again", async () => {
    const r = rig(() => ({ blocks: [BLOCK], cache: { ttlSec: 600, scope: "agent" } }));
    const deps = keyed(r, true);
    await withAppPromptHooks(prompt(), ctx, deps);
    await withAppPromptHooks(prompt("de novo"), ctx, deps);
    expect(r.calls).toBe(2);
    expect(r.traces.map((event) => event.cache)).toEqual(["none", "none"]);
  });

  it("an answer built without a key (the turn lent none) is cached as usual", async () => {
    const r = rig(() => ({ blocks: [BLOCK], cache: { ttlSec: 600, scope: "agent" } }));
    const deps = keyed(r, false);
    await withAppPromptHooks(prompt(), ctx, deps);
    await withAppPromptHooks(prompt("de novo"), ctx, deps);
    expect(r.calls).toBe(1);
    expect(r.traces.map((event) => event.cache)).toEqual(["miss", "hit"]);
  });
});
