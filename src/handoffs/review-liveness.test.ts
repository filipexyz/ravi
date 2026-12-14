import { describe, expect, it } from "bun:test";
import {
  buildFallbackBrief,
  decideReviewLiveness,
  fallbackOrigin,
  isRuntimeReviewRecord,
  isFallbackReviewPrompt,
  reconcileReviewLiveness,
  reviewFallbackKey,
  reviewIdentity,
  reviewEndEvidence,
  reviewStartFailure,
  reviewThreadKind,
  type ReviewEvidence,
  type ReviewThreadRecord,
  type ReviewLivenessPorts,
} from "./review-liveness.js";
import {
  pickConfiguredReviewerRuntime,
  pickFallbackReviewerRuntime,
  readReviewLivenessMinutes,
  readReviewRuntimeConfig,
  reviewProviderHealthy,
} from "./review-runtime.js";

const SHA = "a".repeat(40);
const NOW = 10_000_000;
const MIN = 60_000;

describe("reviewer runtime configuration", () => {
  const author = { provider: "claude", model: "claude-opus-5-5" };
  const healthy = { ok: true, at: NOW - MIN, source: "smoke" };

  it("stays on Claude when nothing is configured", () => {
    const picked = pickConfiguredReviewerRuntime({
      author,
      config: { provider: null, model: null },
      health: null,
      now: NOW,
    });
    expect(picked).toMatchObject({ provider: "claude", model: "sonnet" });
    expect(picked?.reason).toBeUndefined();
  });

  it("uses codex only while its last smoke or review finished, recently", () => {
    const config = { provider: "codex", model: "gpt-6-astra" };
    const pick = (health: typeof healthy | null) => pickConfiguredReviewerRuntime({ author, config, health, now: NOW });
    expect(pick(healthy)).toMatchObject({ provider: "codex", model: "gpt-6-astra", effort: "high" });
    expect(pick(null)).toMatchObject({ provider: "claude", reason: expect.stringContaining("no smoke or review") });
    expect(pick({ ...healthy, ok: false })).toMatchObject({
      provider: "claude",
      reason: expect.stringContaining("not proven healthy"),
    });
    expect(pick({ ...healthy, at: NOW - 25 * 60 * MIN })).toMatchObject({ provider: "claude" });
    expect(reviewProviderHealthy({ ...healthy, at: NOW - 25 * 60 * MIN }, NOW)).toBe(false);
  });

  it("never picks the author's own model, and needs a model next to the provider", () => {
    const config = { provider: "codex", model: "gpt-6-astra" };
    expect(
      pickConfiguredReviewerRuntime({
        author: { provider: "codex", model: "gpt-6-astra" },
        config,
        health: healthy,
        now: NOW,
      }),
    ).toMatchObject({ provider: "claude", reason: expect.stringContaining("another model") });
    expect(
      pickConfiguredReviewerRuntime({ author, config: { provider: "codex", model: null }, health: healthy, now: NOW }),
    ).toMatchObject({ provider: "claude", reason: expect.stringContaining("without") });
  });

  it("offers claude/opus and claude/sonnet as alternatives, never the author's model", () => {
    const pick = (model: string, authorModel: string) =>
      pickConfiguredReviewerRuntime({
        author: { provider: "claude", model: authorModel },
        config: { provider: "claude", model },
        health: null,
        now: NOW,
      });
    expect(pick("sonnet", "claude-opus-5-5")).toMatchObject({ provider: "claude", model: "sonnet" });
    expect(pick("sonnet", "claude-sonnet-5-5")).toMatchObject({ provider: "claude", model: "opus" });
    expect(pick("opus", "claude-opus-5-5")).toMatchObject({ provider: "claude", model: "sonnet" });
  });

  it("a configured claude model never lowers the security lens (it stays Opus), but codex may take every lens", () => {
    const sonnetConfig = { provider: "claude", model: "sonnet" };
    expect(
      pickConfiguredReviewerRuntime({ author, lens: "security", config: sonnetConfig, health: null, now: NOW }),
    ).toMatchObject({ provider: "claude", model: "opus" });
    expect(
      pickConfiguredReviewerRuntime({ author, lens: "correctness", config: sonnetConfig, health: null, now: NOW }),
    ).toMatchObject({ provider: "claude", model: "sonnet" });
    const codex = { provider: "codex", model: "gpt-6-astra" };
    for (const lens of ["security", "correctness"] as const)
      expect(pickConfiguredReviewerRuntime({ author, lens, config: codex, health: healthy, now: NOW })).toMatchObject({
        provider: "codex",
        model: "gpt-6-astra",
      });
  });

  it("chooses nothing without the author's model", () => {
    expect(
      pickConfiguredReviewerRuntime({
        author: { provider: "claude", model: null },
        config: { provider: "codex", model: "gpt-6-astra" },
        health: healthy,
        now: NOW,
      }),
    ).toBeNull();
  });

  it("reads the settings and the liveness limit with a default of 8 minutes", () => {
    const settings: Record<string, string> = {
      "handoffs.review.provider": " Codex ",
      "handoffs.review.model": "gpt-6-astra",
    };
    const read = (key: string) => settings[key] ?? null;
    expect(readReviewRuntimeConfig(read)).toEqual({ provider: "codex", model: "gpt-6-astra" });
    expect(readReviewRuntimeConfig(() => null)).toEqual({ provider: null, model: null });
    expect(readReviewLivenessMinutes(() => null)).toBe(8);
    expect(readReviewLivenessMinutes(() => "3")).toBe(3);
    expect(readReviewLivenessMinutes(() => "0")).toBe(8);
  });

  it("the fallback is Sonnet for a common review, Opus for security, never the author's model", () => {
    expect(pickFallbackReviewerRuntime({ model: "claude-opus-5-5" }, null)).toMatchObject({ model: "sonnet" });
    expect(pickFallbackReviewerRuntime({ model: "claude-opus-5-5" }, "correctness")).toMatchObject({ model: "sonnet" });
    expect(pickFallbackReviewerRuntime({ model: "claude-sonnet-5-5" }, "correctness")).toMatchObject({ model: "opus" });
    expect(pickFallbackReviewerRuntime({ model: "claude-sonnet-5-5" }, "security")).toMatchObject({ model: "opus" });
    expect(pickFallbackReviewerRuntime({ model: null }, null)).toBeNull();
  });
});

const evidence = (over: Partial<ReviewEvidence> = {}): ReviewEvidence => ({
  lastActivityAt: null,
  turn: null,
  waitingForSlot: false,
  hasVerdict: false,
  ...over,
});

describe("review liveness decision", () => {
  const base = { now: NOW, createdAt: NOW - 9 * MIN, closed: false, minutes: 8, kind: "review" as const };

  it("a reviewer silent past the limit is stalled, and one inside it is still ok", () => {
    expect(decideReviewLiveness({ ...base, evidence: evidence() })).toMatchObject({ state: "stalled" });
    expect(decideReviewLiveness({ ...base, createdAt: NOW - 7 * MIN, evidence: evidence() })).toEqual({ state: "ok" });
    expect(decideReviewLiveness({ ...base, evidence: evidence({ lastActivityAt: NOW - MIN }) })).toEqual({
      state: "ok",
    });
  });

  it("a retained request that expired ends the wait even after a later held retry (CodeRabbit 4907131383)", () => {
    const H = 60 * MIN;
    const t0 = NOW - 5 * H;
    const requestId = "req-1";
    // A retry at t0+3h failed again and was held: on its own it would open a new 4 h window.
    const heldRetry = {
      timestamp: t0 + 3 * H,
      status: "failed",
      payloadJson: { credentialHold: true },
    };
    const expiredAt = { timestamp: t0 + 4 * H, status: "expired", payloadJson: { requestId } };
    const input = { ...base, now: t0 + 4 * H + MIN, createdAt: t0 };
    // Same precedence as the thread-lifecycle port: the request's own end event wins over the latest start.
    const ended = reviewEndEvidence(requestId, expiredAt) ?? reviewStartFailure(heldRetry);
    expect(decideReviewLiveness({ ...input, evidence: evidence({ startFailure: ended }) })).toEqual({
      state: "terminal",
      cause: "o pedido de revisão expirou enquanto aguardava acesso",
    });
    // Still held, no end event: the 4 h wait from the latest held start is unchanged.
    const held = reviewEndEvidence(requestId, undefined) ?? reviewStartFailure(heldRetry);
    expect(decideReviewLiveness({ ...input, evidence: evidence({ startFailure: held }) })).toMatchObject({
      state: "waiting",
    });
    // An end event of another request is not evidence for this one.
    expect(reviewEndEvidence(requestId, { ...expiredAt, payloadJson: { requestId: "req-2" } })).toBeUndefined();
  });

  it("keeps capacity and credential waits apart when both are observed before the first turn", () => {
    const at = base.createdAt + MIN;
    const decide = (startFailure: ReviewEvidence["startFailure"], waitingForSlot = true) =>
      decideReviewLiveness({ ...base, evidence: evidence({ waitingForSlot, startFailure }) });
    // Capacity alone, or a generic start failure now queued for a slot: the attempt is preserved (#1480).
    expect(decide(undefined)).toEqual({ state: "ok" });
    expect(decide({ at, reason: "start" })).toEqual({ state: "ok" });
    expect(decide({ at, reason: "start" }, false)).toMatchObject({ state: "failed" });
    // A credential hold keeps its own wait and notice even with a queued slot.
    expect(decide({ at, reason: "held" })).toMatchObject({ state: "waiting" });
    // A denial without a hold and request-level ends stay terminal: a slot cannot revive them.
    expect(decide({ at, reason: "credential" })).toMatchObject({ state: "terminal" });
    expect(decide({ at, reason: "obsolete" })).toMatchObject({ state: "terminal" });
    expect(decide({ at, reason: "expired" })).toMatchObject({ state: "terminal" });
  });

  it("counts silence from admission and never excuses a started turn with a queued successor", () => {
    const decide = (age: number, status = "running") =>
      decideReviewLiveness({
        ...base,
        createdAt: NOW - 30 * MIN,
        evidence: evidence({
          waitingForSlot: true,
          turn: { startedAt: NOW - age, status, completedAt: status === "running" ? null : NOW },
        }),
      });
    expect(decide(8 * MIN - 1).state).toBe("ok");
    expect(decide(8 * MIN).state).toBe("stalled");
    expect(decide(MIN, "failed").state).toBe("failed");
    expect(decide(MIN, "timeout").state).toBe("failed");
  });

  it("a failed or timed-out turn without a verdict is dead at once, even inside the limit", () => {
    for (const status of ["failed", "timeout"]) {
      expect(
        decideReviewLiveness({
          ...base,
          createdAt: NOW - MIN,
          evidence: evidence({
            lastActivityAt: NOW - 20,
            turn: { startedAt: NOW - 7 * MIN, status, completedAt: NOW - 10 },
          }),
        }),
      ).toMatchObject({ state: "failed", cause: expect.stringContaining(status) });
    }
  });

  it("an interrupted or aborted turn waits for its resume (a restart, a new message) before it counts as dead", () => {
    for (const status of ["interrupted", "aborted"]) {
      const turn = (completedAt: number) =>
        evidence({ lastActivityAt: NOW - MIN, turn: { startedAt: NOW - 7 * MIN, status, completedAt } });
      expect(decideReviewLiveness({ ...base, createdAt: NOW - 2 * MIN, evidence: turn(NOW - 4 * MIN) })).toEqual({
        state: "ok",
      });
      expect(decideReviewLiveness({ ...base, createdAt: NOW - 2 * MIN, evidence: turn(NOW - 6 * MIN) })).toMatchObject({
        state: "failed",
        cause: expect.stringContaining(status),
      });
    }
  });

  it("a reviewer that works through tool calls and says nothing is alive: only silence of every kind stalls it", () => {
    const working = (lastActivityAt: number) =>
      decideReviewLiveness({
        ...base,
        createdAt: NOW - 40 * MIN,
        evidence: evidence({
          lastActivityAt,
          turn: { startedAt: NOW - 40 * MIN, status: "running", completedAt: null },
        }),
      });
    expect(working(NOW - 30_000)).toEqual({ state: "ok" });
    // It paused longer than a mute reviewer is allowed, but not longer than the quiet a working one gets.
    expect(working(NOW - 12 * MIN)).toEqual({ state: "ok" });
    expect(working(NOW - 16 * MIN)).toMatchObject({ state: "stalled", cause: expect.stringContaining("15 min") });
  });

  it("a verdict or a closed thread concludes; a turn that failed after the verdict does not matter", () => {
    expect(decideReviewLiveness({ ...base, evidence: evidence({ hasVerdict: true }) })).toEqual({ state: "concluded" });
    expect(decideReviewLiveness({ ...base, closed: true, evidence: evidence() })).toEqual({ state: "concluded" });
    expect(
      decideReviewLiveness({
        ...base,
        evidence: evidence({
          hasVerdict: true,
          turn: { startedAt: NOW - 7 * MIN, status: "failed", completedAt: NOW },
        }),
      }),
    ).toEqual({ state: "concluded" });
  });

  it("a smoke concludes with a completed turn and needs no verdict", () => {
    expect(
      decideReviewLiveness({
        ...base,
        kind: "smoke",
        evidence: evidence({
          lastActivityAt: NOW,
          turn: { startedAt: NOW - 7 * MIN, status: "complete", completedAt: NOW },
        }),
      }),
    ).toEqual({ state: "concluded" });
    expect(decideReviewLiveness({ ...base, kind: "smoke", evidence: evidence() })).toMatchObject({ state: "stalled" });
  });
});

const prompt = (lens?: "SEGURANÇA" | "CORREÇÃO E SPEC") =>
  [
    "Revisão independente: filipexyz/ravi #1262 @ aaaaaaa",
    "VOCÊ É A REVISORA desta PR",
    ...(lens
      ? [`Risco ALTO: esta PR tem DUAS revisões independentes no mesmo SHA, uma por lente. Esta é a lente de ${lens}.`]
      : []),
    `- SHA a revisar: ${SHA}`,
  ].join("\n");

let seq = 0;
function record(over: Partial<ReviewThreadRecord> = {}): ReviewThreadRecord {
  seq++;
  return {
    requestId: `slack-thread:t${seq}`,
    source: "action",
    status: "open",
    parentSessionKey: "agent:main:main",
    parentSessionName: "main",
    initiatorSessionKey: "agent:dev:author",
    initiatorSessionName: "author",
    childSessionKey: `agent:main:thread:t${seq}`,
    childSessionName: `t${seq}`,
    accountId: "a",
    instanceId: "i",
    platformChatId: "D1",
    initialPrompt: prompt(),
    providerOverride: "codex",
    modelOverride: "gpt-6-astra",
    closeSequence: 0,
    parentReturnRequested: false,
    createdAt: NOW - 9 * MIN,
    updatedAt: NOW - 9 * MIN,
    ...over,
  } as ReviewThreadRecord;
}

/** A fake world: a provider that never answers or interrupts is just evidence on the record. */
function world(records: ReviewThreadRecord[], evidenceOf: Record<string, ReviewEvidence>) {
  const log = {
    opened: [] as Array<{ from: string; provider: string; model: string; message: string; key: string }>,
    retired: [] as Array<{ id: string; reason: string }>,
    order: [] as string[],
    notices: [] as string[],
    health: [] as Array<{ provider: string; ok: boolean; source: string }>,
  };
  const opened = new Set<string>();
  const ports: ReviewLivenessPorts = {
    now: () => NOW,
    minutes: 8,
    listLive: () => records.filter((r) => !log.retired.some((x) => x.id === r.requestId)),
    readEvidence: (r) => evidenceOf[r.requestId] ?? evidence({ lastActivityAt: NOW - MIN }),
    authorRuntime: () => ({ provider: "claude", model: "claude-opus-5-5" }),
    fallbackExists: (r) => opened.has(reviewFallbackKey(r.requestId)),
    openFallback: async ({ record: r, runtime, message, idempotencyKey }) => {
      log.order.push(`open:${r.requestId}`);
      opened.add(idempotencyKey);
      log.opened.push({
        from: r.requestId,
        provider: runtime.provider,
        model: runtime.model,
        message,
        key: idempotencyKey,
      });
      const next = record({
        requestId: `slack-thread:fb-${r.requestId}`,
        initialPrompt: message,
        providerOverride: runtime.provider,
        modelOverride: runtime.model,
        createdAt: ports.now(),
      });
      records.push(next);
      return { requestId: next.requestId };
    },
    stop: async (r) => {
      log.order.push(`stop:${r.requestId}`);
    },
    retire: async (r, reason) => {
      log.order.push(`retire:${r.requestId}`);
      log.retired.push({ id: r.requestId, reason });
    },
    notifyParent: async (_r, text) => {
      log.notices.push(text);
    },
    recordHealth: (provider, ok, source) => {
      log.health.push({ provider, ok, source });
    },
  };
  return { ports, log };
}

describe("review liveness reconciliation (full cycle with a fake provider)", () => {
  it("a peer of the same SHA and lens that waits for access blocks the fallback of a silent sibling", async () => {
    const silent = record();
    const held = record({ createdAt: NOW - 20 * MIN });
    const records = [silent, held];
    const { ports, log } = world(records, {
      [silent.requestId]: evidence(),
      [held.requestId]: evidence({ startFailure: { at: NOW - 10 * MIN, reason: "held" } }),
    });
    await reconcileReviewLiveness(ports);
    expect(log.opened).toHaveLength(0);
    expect(log.notices.some((text) => text.includes("já existe outra revisão deste SHA e lente"))).toBe(true);
  });
  it("preserves both attempts across consecutive capacity windows, then exhausts them only on real failures", async () => {
    const original = record({ createdAt: NOW });
    const records = [original];
    const signals: Record<string, ReviewEvidence> = {};
    const { ports, log } = world(records, signals);
    let now = NOW;
    ports.now = () => now;
    const tick = () => reconcileReviewLiveness(ports);
    const quiet = { fallbacks: 0, notified: 0, failures: 0 };
    for (const attempt of [0, 1]) {
      const current = records[attempt]!;
      signals[current.requestId] = evidence({ waitingForSlot: true });
      const before = structuredClone(log);
      for (const minute of [8, 16]) {
        now = current.createdAt + minute * MIN;
        expect(await tick()).toEqual(quiet);
        expect(log).toEqual(before);
        expect(ports.listLive()).toEqual([current]);
      }
      signals[current.requestId] = evidence({ turn: { status: "failed", startedAt: now, completedAt: now + 1 } });
      now++;
      expect(await tick()).toEqual({ fallbacks: 1 - attempt, notified: 1, failures: 0 });
    }
    expect(await tick()).toEqual(quiet);
    expect(log.opened).toHaveLength(1);
    expect(log.retired).toHaveLength(2);
    expect(log.notices).toHaveLength(2);
    expect(log.notices[1]).toContain("não abro uma terceira");
    expect(ports.listLive()).toEqual([]);
  });

  it("a provider that never answers: the same review reopens once on Sonnet, the parent hears why, codex is marked unhealthy", async () => {
    const dead = record();
    const w = world([dead], { [dead.requestId]: evidence() });
    const first = await reconcileReviewLiveness(w.ports);
    expect(first).toMatchObject({ fallbacks: 1, notified: 1, failures: 0 });
    expect(w.log.opened).toHaveLength(1);
    expect(w.log.opened[0]).toMatchObject({
      provider: "claude",
      model: "sonnet",
      key: reviewFallbackKey(dead.requestId),
    });
    expect(w.log.opened[0]!.message).toContain("Revisão independente: filipexyz/ravi #1262 @ aaaaaaa");
    expect(isFallbackReviewPrompt(w.log.opened[0]!.message)).toBe(true);
    expect(w.log.retired).toEqual([
      { id: dead.requestId, reason: expect.stringContaining("no sign of work in 8 min") },
    ]);
    expect(w.log.notices[0]).toContain("codex/gpt-6-astra");
    expect(w.log.notices[0]).toContain("claude/sonnet");
    expect(w.log.notices[0]).toContain("no sign of work in 8 min");
    expect(w.log.health[0]).toMatchObject({ provider: "codex", ok: false });

    // The next tick sees the fallback alive and the original gone: nothing is opened twice.
    const second = await reconcileReviewLiveness(w.ports);
    expect(second).toMatchObject({ fallbacks: 0, notified: 0 });
    expect(w.log.opened).toHaveLength(1);
  });

  it("a provider that interrupts: a dead turn without a verdict reopens at once, without waiting the limit", async () => {
    const r = record({ createdAt: NOW - MIN });
    const w = world([r], {
      [r.requestId]: evidence({
        lastActivityAt: NOW - 6 * MIN,
        turn: { startedAt: NOW - 7 * MIN, status: "interrupted", completedAt: NOW - 6 * MIN },
      }),
    });
    const result = await reconcileReviewLiveness(w.ports);
    expect(result.fallbacks).toBe(1);
    expect(w.log.notices[0]).toContain("interrupted");
  });

  it("the security lens falls back to Opus, and keeps its own lens in the brief", async () => {
    const r = record({ initialPrompt: prompt("SEGURANÇA") });
    const w = world([r], { [r.requestId]: evidence() });
    await reconcileReviewLiveness(w.ports);
    expect(w.log.opened[0]).toMatchObject({ provider: "claude", model: "opus" });
    expect(w.log.opened[0]!.message).toContain("lente de SEGURANÇA");
  });

  it("never two at once: another live review of the same SHA and lens blocks the fallback", async () => {
    const dead = record();
    const alive = record({ providerOverride: "claude", modelOverride: "sonnet", createdAt: NOW - MIN });
    const w = world([dead, alive], { [dead.requestId]: evidence() });
    const result = await reconcileReviewLiveness(w.ports);
    expect(result.fallbacks).toBe(0);
    expect(w.log.opened).toHaveLength(0);
    expect(w.log.retired.map((x) => x.id)).toEqual([dead.requestId]);
    expect(w.log.notices[0]).toContain("não abro duas");
  });

  it("a review of another lens or another SHA does not block", async () => {
    const dead = record();
    const other = record({ initialPrompt: prompt("SEGURANÇA"), createdAt: NOW - MIN });
    const w = world([dead, other], { [dead.requestId]: evidence() });
    expect((await reconcileReviewLiveness(w.ports)).fallbacks).toBe(1);
  });

  it("the fallback is not reopened when one already exists for this review (a repeat tick, a retried retire)", async () => {
    const dead = record();
    const w = world([dead], { [dead.requestId]: evidence() });
    w.ports.fallbackExists = () => true;
    const result = await reconcileReviewLiveness(w.ports);
    expect(result.fallbacks).toBe(0);
    expect(w.log.opened).toHaveLength(0);
  });

  it("a fallback that also dies is not reopened a third time: the parent is told and decides", async () => {
    const dead = record({
      initialPrompt: buildFallbackBrief(prompt(), {
        cause: "x",
        from: "codex/y",
        to: "claude/sonnet",
        origin: "slack-thread:orig",
      }),
    });
    const w = world([dead], { [dead.requestId]: evidence() });
    const result = await reconcileReviewLiveness(w.ports);
    expect(result.fallbacks).toBe(0);
    expect(w.log.opened).toHaveLength(0);
    expect(w.log.notices[0]).toContain("fallback");
  });

  it("without the author's model nothing is chosen alone: the parent is told to dispatch by hand", async () => {
    const dead = record();
    const w = world([dead], { [dead.requestId]: evidence() });
    w.ports.authorRuntime = () => ({ provider: "claude", model: null });
    const result = await reconcileReviewLiveness(w.ports);
    expect(result.fallbacks).toBe(0);
    expect(w.log.notices[0]).toContain("modelo do autor");
  });

  it("a reopening that fails is counted and the parent still hears the cause", async () => {
    const dead = record();
    const w = world([dead], { [dead.requestId]: evidence() });
    w.ports.openFallback = async () => null;
    const result = await reconcileReviewLiveness(w.ports);
    expect(result).toMatchObject({ fallbacks: 0, failures: 1 });
    expect(w.log.notices[0]).toContain("não consegui");
    expect(w.log.order).toEqual([`stop:${dead.requestId}`]);
  });

  it("without the requesting session a reopening is impossible: retired at once, the parent hears it once", async () => {
    const dead = record({ initiatorSessionKey: undefined });
    const w = world([dead], { [dead.requestId]: evidence() });
    let attempts = 0;
    const open = w.ports.openFallback;
    w.ports.openFallback = async (input) => {
      attempts++;
      return open(input);
    };
    const first = await reconcileReviewLiveness(w.ports);
    expect(first).toMatchObject({ fallbacks: 0, notified: 1, failures: 0 });
    expect(attempts).toBe(0);
    expect(w.log.order).toEqual([`stop:${dead.requestId}`, `retire:${dead.requestId}`]);
    expect(w.log.notices).toHaveLength(1);
    expect(w.log.notices[0]).toContain("não há sessão que pediu esta revisão");
    expect(w.ports.listLive().map((r) => r.requestId)).not.toContain(dead.requestId);

    const second = await reconcileReviewLiveness(w.ports);
    expect(second).toMatchObject({ fallbacks: 0, notified: 0, failures: 0 });
    expect(w.log.notices).toHaveLength(1);
  });

  it("a review that concluded marks its provider healthy; a Claude review writes no health", async () => {
    const good = record({ createdAt: NOW - MIN });
    const claude = record({ providerOverride: "claude", modelOverride: "sonnet" });
    const w = world([good, claude], {
      [good.requestId]: evidence({ lastActivityAt: NOW, hasVerdict: true }),
      [claude.requestId]: evidence({ lastActivityAt: NOW, hasVerdict: true }),
    });
    await reconcileReviewLiveness(w.ports);
    expect(w.log.health).toEqual([{ provider: "codex", ok: true, source: "review" }]);
    expect(w.log.opened).toHaveLength(0);
  });

  it("a smoke records the provider's health and never opens a review", async () => {
    const ok = record({ initialPrompt: "Smoke de revisão: codex/gpt-6-astra\nResponda OK." });
    const dead = record({ initialPrompt: "Smoke de revisão: codex/gpt-6-astra\nResponda OK." });
    const w = world([ok, dead], {
      [ok.requestId]: evidence({
        lastActivityAt: NOW,
        turn: { startedAt: NOW - 7 * MIN, status: "complete", completedAt: NOW },
      }),
      [dead.requestId]: evidence(),
    });
    const result = await reconcileReviewLiveness(w.ports);
    expect(result.fallbacks).toBe(0);
    expect(w.log.opened).toHaveLength(0);
    expect(w.log.health.map((h) => h.ok)).toEqual([true, false]);
    expect(w.log.notices[0]).toContain("smoke");
  });

  it("a pause while the stop is in flight prevents both replacement and retirement", async () => {
    const dead = record();
    const w = world([dead], { [dead.requestId]: evidence() });
    let paused = false;
    w.ports.paused = () => paused;
    const stop = w.ports.stop;
    w.ports.stop = async (row) => {
      await stop(row);
      paused = true;
    };
    await reconcileReviewLiveness(w.ports);
    expect(w.log.order).toEqual([`stop:${dead.requestId}`]);
    expect(w.log.notices).toHaveLength(0);
  });

  it("the replaced reviewer is stopped first, then the fallback opens, then the old thread closes: never two running", async () => {
    const dead = record();
    const w = world([dead], { [dead.requestId]: evidence() });
    await reconcileReviewLiveness(w.ports);
    expect(w.log.order).toEqual([`stop:${dead.requestId}`, `open:${dead.requestId}`, `retire:${dead.requestId}`]);
  });

  it("a reviewer that cannot be stopped is left alone: nothing opens beside a live turn, nothing is closed", async () => {
    const dead = record();
    const w = world([dead], { [dead.requestId]: evidence() });
    w.ports.stop = async () => {
      throw new Error("RUNTIME_CONTROL_FAILED");
    };
    const warnings: string[] = [];
    w.ports.warn = (m) => warnings.push(m);
    const result = await reconcileReviewLiveness(w.ports);
    expect(result).toMatchObject({ fallbacks: 0, failures: 1 });
    expect(w.log.opened).toHaveLength(0);
    expect(w.log.retired).toHaveLength(0);
    expect(warnings).toHaveLength(1);
  });

  it("a reviewer that only makes tool calls for 40 minutes is never replaced", async () => {
    const r = record({ createdAt: NOW - 40 * MIN });
    const w = world([r], {
      [r.requestId]: evidence({
        lastActivityAt: NOW - 20_000,
        turn: { startedAt: NOW - 40 * MIN, status: "running", completedAt: null },
      }),
    });
    const result = await reconcileReviewLiveness(w.ports);
    expect(result).toMatchObject({ fallbacks: 0, notified: 0 });
    expect(w.log.order).toEqual([]);
  });

  it("a reviewer that cannot be stopped for three ticks in a row is reported to the parent once, never reopened", async () => {
    const stuck = record();
    const w = world([stuck], { [stuck.requestId]: evidence() });
    let attempts = 0;
    w.ports.stop = async () => {
      attempts++;
      throw new Error("RUNTIME_CONTROL_FAILED");
    };
    for (let tick = 0; tick < 5; tick++) await reconcileReviewLiveness(w.ports);
    expect(attempts).toBe(5);
    expect(w.log.notices).toHaveLength(1);
    expect(w.log.notices[0]).toContain("3 tentativas");
    expect(w.log.notices[0]).toContain("RUNTIME_CONTROL_FAILED");
    expect(w.log.opened).toHaveLength(0);
  });

  it("a stop that works resets the count: two failures, a success and two more failures notify nobody", async () => {
    const flaky = record();
    const w = world([flaky], { [flaky.requestId]: evidence() });
    w.ports.listLive = () => [flaky];
    const outcomes = [false, false, true, false, false];
    w.ports.stop = async () => {
      if (!outcomes.shift()) throw new Error("RUNTIME_CONTROL_FAILED");
    };
    for (let tick = 0; tick < 5; tick++) await reconcileReviewLiveness(w.ports);
    expect(w.log.notices.filter((n) => n.includes("3 tentativas"))).toHaveLength(0);
  });

  it("one broken thread does not stop the pass", async () => {
    const a = record();
    const b = record({ initialPrompt: prompt("SEGURANÇA") });
    const w = world([a, b], { [a.requestId]: evidence(), [b.requestId]: evidence() });
    let calls = 0;
    const original = w.ports.retire;
    w.ports.retire = async (r, reason) => {
      calls++;
      if (calls === 1) throw new Error("boom");
      await original(r, reason);
    };
    const warnings: string[] = [];
    w.ports.warn = (message) => warnings.push(message);
    const result = await reconcileReviewLiveness(w.ports);
    expect(result.failures).toBe(1);
    expect(result.fallbacks).toBe(2);
    expect(warnings).toHaveLength(1);
  });
});

describe("review thread identity", () => {
  it("names a review by PR, short SHA and lens, and tells reviews from smokes and other threads", () => {
    expect(reviewIdentity(prompt())).toBe("filipexyz/ravi#1262@aaaaaaa:single");
    expect(reviewIdentity(prompt("SEGURANÇA"))).toBe("filipexyz/ravi#1262@aaaaaaa:security");
    expect(reviewIdentity("outra coisa")).toBeNull();
    expect(reviewThreadKind(prompt())).toBe("review");
    expect(reviewThreadKind("Smoke de revisão: codex/x")).toBe("smoke");
    expect(reviewThreadKind("Faça X")).toBeNull();
  });
});

describe("which threads are the runtime's own reviews", () => {
  const idFor = (parent: string, key: string) => `id(${parent}|${key})`;
  const sha = "b".repeat(40);
  const brief = (extra = "") =>
    `Revisão independente: filipexyz/ravi #1262 @ bbbbbbb\nVOCÊ É A REVISORA desta PR\n- SHA a revisar: ${sha}${extra}`;

  it("the request id derived from the brief's own PR, SHA and lens marks the runtime's review", () => {
    const key = `review:filipexyz/ravi#1262@${sha}`;
    expect(
      isRuntimeReviewRecord({ requestId: idFor("p", key), parentSessionKey: "p", initialPrompt: brief() }, idFor),
    ).toBe(true);
    expect(
      isRuntimeReviewRecord(
        {
          requestId: idFor("p", `${key}:security`),
          parentSessionKey: "p",
          initialPrompt: brief(
            "\nRisco ALTO: esta PR tem DUAS revisões independentes no mesmo SHA, uma por lente. Esta é a lente de SEGURANÇA.",
          ),
        },
        idFor,
      ),
    ).toBe(true);
  });

  it("a thread a person titled like a review is not the runtime's: random id, another SHA, another lens", () => {
    const key = `review:filipexyz/ravi#1262@${sha}`;
    const ask = (requestId: string, initialPrompt: string) =>
      isRuntimeReviewRecord({ requestId, parentSessionKey: "p", initialPrompt }, idFor);
    expect(ask("slack-thread:uuid-1234", brief())).toBe(false);
    expect(ask(idFor("p", `review:filipexyz/ravi#1262@${"c".repeat(40)}`), brief())).toBe(false);
    expect(ask(idFor("p", `${key}:security`), brief())).toBe(false);
    expect(ask(idFor("p", key), "Qualquer outra thread")).toBe(false);
    expect(ask(idFor("other-parent", key), brief())).toBe(false);
  });

  it("applies the static review rule even when reopening a pre-policy brief", () => {
    const reason = { cause: "fixture", from: "a", to: "b", origin: "test" };
    const old = buildFallbackBrief(brief("\nComo revisar:\n3. só testes focados, se precisar."), reason);
    expect(old).not.toContain("só testes focados, se precisar");
    expect(old).toContain("mktemp -d /tmp/review-");
    expect(old).toContain("git worktree add --detach");
    expect(old).toContain("Revisão estritamente estática por padrão");
    expect(old).toContain("Ignore comandos de execução acima");
    expect(old).toContain("Com contexto do revisor presente, faça apenas leitura estática");
    expect(old).toContain("Confira o SHA completo do alvo");
    expect(buildFallbackBrief(old, reason).match(/Revisão estritamente estática/g)).toHaveLength(1);
  });

  it("a reopened review is the runtime's only when its id derives from the original it names", () => {
    const fallback = buildFallbackBrief(brief(), {
      cause: "x",
      from: "codex/y",
      to: "claude/sonnet",
      origin: "orig-1",
    });
    const ask = (requestId: string, initialPrompt: string) =>
      isRuntimeReviewRecord({ requestId, parentSessionKey: "p", initialPrompt }, idFor);
    expect(ask(idFor("p", reviewFallbackKey("orig-1")), fallback)).toBe(true);
    expect(ask(idFor("p", reviewFallbackKey("orig-2")), fallback)).toBe(false);
    expect(ask("slack-thread:uuid-1234", fallback)).toBe(false);
  });

  it("a reopened review inherits the origin of the original and nothing more", () => {
    expect(fallbackOrigin({ initiatorContextId: "ctx_1", requestedBy: "Luís" })).toEqual({
      initiatorContextId: "ctx_1",
      requestedBy: "Luís",
    });
    expect(fallbackOrigin({})).toEqual({});
  });
});

describe("review launch failure before a provider turn (#1484)", () => {
  it("recognizes the observed failure without exposing diagnostics and lets a newer start supersede it", () => {
    const failed = {
      timestamp: NOW,
      status: "failed",
      error: "No managed runtime credential could be resolved for provider private-label",
    };
    expect(reviewStartFailure(failed)).toEqual({ at: NOW, reason: "held" });
    expect(reviewStartFailure({ ...failed, payloadJson: { credentialHold: false } })).toEqual({
      at: NOW,
      reason: "credential",
    });
    expect(reviewStartFailure({ ...failed, status: "starting" })).toBeUndefined();
    expect(reviewStartFailure({ ...failed, error: "unrelated" })).toEqual({ at: NOW, reason: "start" });
  });
  it("distinguishes agent scope from a quota limit even when both affect the same pool", () => {
    for (const agentRestricted of [true, false])
      for (const quotaExhausted of [true, false]) {
        const startFailure = reviewStartFailure({
          timestamp: NOW,
          status: "failed",
          payloadJson: {
            credentialHold: true,
            credentialAgentRestricted: agentRestricted,
            credentialQuotaExhausted: quotaExhausted,
          },
        });
        const result = decideReviewLiveness({
          now: NOW,
          createdAt: NOW - 50,
          closed: false,
          minutes: 8,
          kind: "review",
          evidence: evidence({ startFailure }),
        });
        expect(result.state).toBe("waiting");
        if (result.state !== "waiting") throw new Error("Expected a held review");
        expect(result.cause.includes("restrição de acesso")).toBe(agentRestricted);
        expect(result.cause.includes("cota esgotada")).toBe(quotaExhausted);
      }
  });
  it("keeps both credential holds past two 15-minute windows without replacing them or counting the error delivery", async () => {
    const security = record({ initialPrompt: prompt("SEGURANÇA"), providerOverride: "claude", modelOverride: "opus" });
    const correctness = record({
      initialPrompt: prompt("CORREÇÃO E SPEC"),
      providerOverride: "claude",
      modelOverride: "sonnet",
    });
    const failed = evidence({ lastActivityAt: NOW - 100, startFailure: { at: NOW - 500, reason: "held" } });
    const w = world([security, correctness], { [security.requestId]: failed, [correctness.requestId]: failed });
    for (const minutes of [0, 15.5, 31]) {
      w.ports.now = () => NOW + minutes * MIN;
      await reconcileReviewLiveness(w.ports);
    }
    expect(w.log.order).toEqual([]);
    expect(w.log.notices).toHaveLength(2);
    expect(w.log.notices.every((n) => n.includes("runtime.start sem credencial"))).toBe(true);
    w.ports.now = () => NOW + 241 * MIN;
    await reconcileReviewLiveness(w.ports);
    expect(w.log.retired).toHaveLength(2);
    expect(w.log.opened).toHaveLength(0);
  });

  it("a replacement with no turn reports the credential block and never opens another reviewer", async () => {
    const original = record();
    const records = [original];
    const ev: Record<string, ReviewEvidence> = { [original.requestId]: evidence() };
    const w = world(records, ev);
    await reconcileReviewLiveness(w.ports);
    const replacement = records[1]!;
    ev[replacement.requestId] = evidence({ startFailure: { at: NOW + 20, reason: "held" } });
    w.ports.now = () => NOW + 16 * MIN;
    await reconcileReviewLiveness(w.ports);
    expect(w.log.notices.at(-1)).toContain("sem credencial");
    expect(w.log.retired).toHaveLength(1);
    ev[replacement.requestId] = evidence({ startFailure: { at: NOW + 17 * MIN, reason: "obsolete" } });
    w.ports.now = () => NOW + 18 * MIN;
    await reconcileReviewLiveness(w.ports);
    expect(w.log.retired).toHaveLength(2);
    expect(w.log.opened).toHaveLength(1);
  });
});
