import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test";
import { writeFileSync } from "node:fs";
import { type ChannelPresenceRequest, processChannelPresenceRequest } from "./channels/presence-consumer.js";
import { SlackWebApiClient } from "./channels/slack/client.js";
import { SlackAssistantThreadPresence } from "./channels/slack/socket-mode.js";
import { Gateway, SILENT_TOKEN } from "./gateway.js";
import type { MessageTarget } from "./runtime/message-types.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "./test/ravi-state.js";

/**
 * Presence table: each sequence of runtime, delivery and response events runs through the real gateway, the
 * channel presence consumer step, the Slack assistant-status adapter and the Slack Web API client, and the
 * test compares the exact `assistant.threads.setStatus` requests (event being handled, channel, thread_ts,
 * set or clear). The expected lists are the output of `dev` (69e74cbbf) for the same sequence, except the
 * lines marked `changed`, which are the ones this rule changes on purpose, and the rows marked `#1387`: the
 * channel presence consumer's stop now clears the session's earlier anchors once more (recent-anchor sweep,
 * PR #1387, merged after this table was recorded), so a stop that follows a moved indicator sends one extra
 * clear of the anchor already turned off. Redundant for the person (the anchor is off), never a new set.
 *
 * `PRESENCE_DIFF_OUT=<file>` writes the observed lists instead of asserting, so the same file can be run
 * against another tree to compare (the differential used for PR #1384).
 */

type Call = [event: string, channel: string, threadTs: string, op: "set" | "clear"];
type Step =
  | { kind: "runtime"; label: string; type: string; source: Record<string, unknown>; status?: string }
  | { kind: "delivery"; label: string; chatId: string; messageId: string }
  | { kind: "response"; label: string; source: Record<string, unknown>; text: string }
  | { kind: "wait"; label: string; ms: number };

interface Scenario {
  name: string;
  steps: Step[];
  silenceMs?: number;
  queueGraceMs?: number;
  settleMs?: number;
  failFirstSet?: boolean;
  expected: Call[];
  changed?: string;
}

const base = { channel: "slack", accountId: "ravi-slack", instanceId: "ravi-slack" };
const A = { ...base, chatId: "DA", sourceMessageId: "100.001" };
const B_SAME_DM = { ...base, chatId: "DA", sourceMessageId: "100.002" };
const B_OTHER_CHAT = { ...base, chatId: "DB", sourceMessageId: "100.002" };
const C_SAME_DM = { ...base, chatId: "DA", sourceMessageId: "100.003" };
const A_THREAD = { ...base, chatId: "DA", threadId: "100.001" };
const NOTICE = { ...base, chatId: "DA", suppressPresence: true };
const NOTICE_WITH_ID = { ...NOTICE, sourceMessageId: "100.900" };

const rt = (label: string, type: string, source: Record<string, unknown>, status?: string): Step => ({
  kind: "runtime",
  label,
  type,
  source,
  status,
});

function twoMessages(b: typeof A, withNotice: boolean, previousTool: "none" | "before-receipt" | "after-receipt") {
  const tag = b.chatId === "DA" ? "B" : "B@DB";
  const steps: Step[] = [rt("received A", "prompt.received", A)];
  if (withNotice) steps.push(rt("received notice", "prompt.received", NOTICE));
  steps.push(rt(`published ${tag}`, "prompt.published", b));
  if (previousTool === "before-receipt") steps.push(rt("tool A", "tool.started", A));
  steps.push(rt(`received ${tag}`, "prompt.received", b));
  if (previousTool === "after-receipt") steps.push(rt("tool A", "tool.started", A));
  steps.push(rt("complete A", "turn.complete", A));
  if (previousTool === "none") steps.push(rt(`tool ${tag}`, "tool.started", b));
  steps.push(rt(`complete ${tag}`, "turn.complete", b));
  return steps;
}

const SCENARIOS: Scenario[] = [
  {
    name: "quiet person turn",
    steps: [
      rt("received A", "prompt.received", A),
      rt("tool A", "tool.started", A),
      rt("complete A", "turn.complete", A),
    ],
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["complete A", "DA", "100.001", "clear"],
    ],
  },
  {
    name: "two top-level messages in the same DM",
    steps: twoMessages(B_SAME_DM, false, "none"),
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["complete B", "DA", "100.001", "clear"],
      ["complete B", "DA", "100.002", "clear"],
    ],
  },
  {
    name: "two top-level messages in the same DM, notice between (review B3)",
    steps: twoMessages(B_SAME_DM, true, "none"),
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["published B", "DA", "100.001", "clear"],
      ["published B", "DA", "100.002", "set"],
      ["complete B", "DA", "100.001", "clear"], // #1387: the stop clears the earlier anchor once more (recent-anchor sweep)
      ["complete B", "DA", "100.002", "clear"],
    ],
  },
  {
    name: "two chats in one session",
    steps: twoMessages(B_OTHER_CHAT, false, "none"),
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["complete B@DB", "DA", "100.001", "clear"],
      ["complete B@DB", "DB", "100.002", "clear"],
    ],
  },
  {
    name: "two chats in one session, notice between (review B1)",
    steps: twoMessages(B_OTHER_CHAT, true, "none"),
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["published B@DB", "DA", "100.001", "clear"],
      ["published B@DB", "DB", "100.002", "set"],
      ["complete B@DB", "DA", "100.001", "clear"], // #1387: the stop clears the earlier anchor once more (recent-anchor sweep)
      ["complete B@DB", "DB", "100.002", "clear"],
    ],
  },
  {
    name: "two chats, the earlier turn's tool after B's receipt (review B4)",
    steps: twoMessages(B_OTHER_CHAT, true, "after-receipt"),
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["published B@DB", "DA", "100.001", "clear"],
      ["published B@DB", "DB", "100.002", "set"],
      ["complete B@DB", "DA", "100.001", "clear"], // #1387: the stop clears the earlier anchor once more (recent-anchor sweep)
      ["complete B@DB", "DB", "100.002", "clear"],
    ],
  },
  {
    name: "two chats, the earlier turn's tool before B's receipt (review B4)",
    steps: twoMessages(B_OTHER_CHAT, true, "before-receipt"),
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["published B@DB", "DA", "100.001", "clear"],
      ["published B@DB", "DB", "100.002", "set"],
      ["complete B@DB", "DA", "100.001", "clear"], // #1387: the stop clears the earlier anchor once more (recent-anchor sweep)
      ["complete B@DB", "DB", "100.002", "clear"],
    ],
  },
  {
    name: "notice entirely before the person's turn",
    steps: [
      rt("received notice", "prompt.received", NOTICE),
      rt("complete notice", "turn.complete", NOTICE),
      rt("received A", "prompt.received", A),
      rt("complete A", "turn.complete", A),
    ],
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["complete A", "DA", "100.001", "clear"],
    ],
  },
  {
    name: "notice entirely after the person's turn",
    steps: [
      rt("received A", "prompt.received", A),
      rt("complete A", "turn.complete", A),
      rt("received notice", "prompt.received", NOTICE),
      rt("complete notice", "turn.complete", NOTICE),
    ],
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["complete A", "DA", "100.001", "clear"],
    ],
  },
  {
    name: "2026-12-05 11:30Z: notice without id interrupted to take the person's message",
    steps: [
      rt("received notice", "prompt.received", NOTICE),
      rt("published A", "prompt.published", A),
      rt("received A", "prompt.received", A),
      rt("interrupted notice", "turn.interrupted", NOTICE),
      rt("thinking A", "status", A, "thinking"),
      rt("complete notice (rerun)", "turn.complete", NOTICE),
      rt("complete A", "turn.complete", A),
    ],
    changed: "dev clears at the notice's interruption; the indicator now stays until the person's end",
    expected: [
      ["published A", "DA", "100.001", "set"],
      ["complete A", "DA", "100.001", "clear"],
    ],
  },
  {
    name: "notice with id interrupted to take the person's message",
    steps: [
      rt("received notice", "prompt.received", NOTICE_WITH_ID),
      rt("received A", "prompt.received", A),
      rt("interrupted notice", "turn.interrupted", NOTICE_WITH_ID),
      rt("complete A", "turn.complete", A),
    ],
    changed: "dev clears at the notice's interruption; the indicator now stays until the person's end",
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["complete A", "DA", "100.001", "clear"],
    ],
  },
  {
    name: "notice without id taken in before the person completes during the person's turn",
    steps: [
      rt("received notice", "prompt.received", NOTICE),
      rt("received A", "prompt.received", A),
      rt("complete notice", "turn.complete", NOTICE),
      rt("tool A", "tool.started", A),
      rt("complete A", "turn.complete", A),
    ],
    changed: "dev clears at the notice's end; the indicator now stays until the person's end",
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["complete A", "DA", "100.001", "clear"],
    ],
  },
  {
    name: "batch [person, notice without id] ending with the notice's source",
    steps: [
      rt("received A", "prompt.received", A),
      rt("received notice", "prompt.received", NOTICE),
      rt("complete batch", "turn.complete", NOTICE),
    ],
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["complete batch", "DA", "100.001", "clear"],
    ],
  },
  {
    name: "batch [person, notice with id] (pre-existing: cleared by the silence deadline)",
    silenceMs: 300,
    steps: [
      rt("received A", "prompt.received", A),
      rt("received notice", "prompt.received", NOTICE_WITH_ID),
      rt("complete batch", "turn.complete", NOTICE_WITH_ID),
      { kind: "wait", label: "after deadline", ms: 900 },
    ],
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["after deadline", "DA", "100.001", "clear"],
    ],
  },
  {
    name: "notices taken in after the person keep ending (orphan person turn)",
    silenceMs: 200,
    steps: [
      rt("received A", "prompt.received", A),
      rt("received notice 1", "prompt.received", NOTICE),
      rt("complete notice 1", "turn.complete", NOTICE),
      rt("received notice 2", "prompt.received", NOTICE),
      rt("complete notice 2", "turn.complete", NOTICE),
    ],
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["complete notice 1", "DA", "100.001", "clear"],
    ],
  },
  {
    name: "notice taken in before the person keeps ending (orphan person turn)",
    silenceMs: 400,
    steps: [
      rt("received notice", "prompt.received", NOTICE),
      rt("received A", "prompt.received", A),
      rt("complete notice 1", "turn.complete", NOTICE),
      { kind: "wait", label: "between ends", ms: 20 },
      rt("complete notice 2", "turn.complete", NOTICE),
      { kind: "wait", label: "between ends", ms: 20 },
      rt("complete notice 3", "turn.complete", NOTICE),
      { kind: "wait", label: "after deadline", ms: 1_000 },
    ],
    changed: "dev clears at the first notice end; the indicator now stays until the silence deadline, armed once",
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["after deadline", "DA", "100.001", "clear"],
    ],
  },
  {
    // Known limit (same as dev): a notice's end names no turn, so once a notice waits behind the person the end of
    // the earlier notice is treated as the person's.
    name: "a second notice taken in behind the person before the first notice ends (documented limit)",
    steps: [
      rt("received notice 1", "prompt.received", NOTICE),
      rt("received A", "prompt.received", A),
      rt("received notice 2", "prompt.received", NOTICE),
      rt("interrupted notice 1", "turn.interrupted", NOTICE),
      rt("complete A", "turn.complete", A),
    ],
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["interrupted notice 1", "DA", "100.001", "clear"],
    ],
  },
  {
    name: "a notice behind one person's message, then the person's next message, then that notice ends",
    changed:
      "dev clears at that notice's end; the notice is ahead of the newer message, so it stays until that message's end",
    steps: [
      rt("received A", "prompt.received", A),
      rt("received notice", "prompt.received", NOTICE),
      rt("received B", "prompt.received", B_SAME_DM),
      rt("complete notice", "turn.complete", NOTICE),
      rt("complete B", "turn.complete", B_SAME_DM),
    ],
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["received B", "DA", "100.001", "clear"],
      ["received B", "DA", "100.002", "set"],
      ["complete B", "DA", "100.001", "clear"], // #1387: the stop clears the earlier anchor once more (recent-anchor sweep)
      ["complete B", "DA", "100.002", "clear"],
    ],
  },
  {
    name: "the person's own silent answer",
    steps: [
      rt("received A", "prompt.received", A),
      { kind: "response", label: "silent answer A", source: A, text: SILENT_TOKEN },
    ],
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["silent answer A", "DA", "100.001", "clear"],
    ],
  },
  {
    name: "a queued person kept after a notice's interruption, then the queue deadline",
    queueGraceMs: 250,
    steps: [
      rt("received notice", "prompt.received", NOTICE),
      rt("published A", "prompt.published", A),
      rt("interrupted notice", "turn.interrupted", NOTICE),
      { kind: "wait", label: "after queue deadline", ms: 900 },
    ],
    changed: "dev clears at the notice's interruption; the queued message keeps the indicator until the queue deadline",
    expected: [
      ["published A", "DA", "100.001", "set"],
      ["after queue deadline", "DA", "100.001", "clear"],
    ],
  },
  {
    name: "kept deadline of A does not stop B after A ends (review B5, other chat)",
    silenceMs: 300,
    steps: [
      rt("received notice", "prompt.received", NOTICE),
      rt("received A", "prompt.received", A),
      // Past the renewal window, as in the review's replay: B's publish lights B.
      { kind: "wait", label: "past the renewal window", ms: 4_100 },
      rt("complete notice", "turn.complete", NOTICE),
      rt("published B@DB", "prompt.published", B_OTHER_CHAT),
      rt("complete A", "turn.complete", A),
      rt("received B@DB", "prompt.received", B_OTHER_CHAT),
      { kind: "wait", label: "B quiet past the deadline", ms: 700 },
      rt("tool B@DB", "tool.started", B_OTHER_CHAT),
      rt("complete B@DB", "turn.complete", B_OTHER_CHAT),
    ],
    changed:
      "dev clears A at the notice's end; now A stays until B's publish, and B is cleared only at its own end, not while quiet past A's deadline",
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["published B@DB", "DA", "100.001", "clear"],
      ["published B@DB", "DB", "100.002", "set"],
      ["complete B@DB", "DA", "100.001", "clear"], // #1387: the stop clears the earlier anchor once more (recent-anchor sweep)
      ["complete B@DB", "DB", "100.002", "clear"],
    ],
  },
  {
    name: "kept deadline of A does not stop B after A ends (review B5, same DM)",
    silenceMs: 300,
    steps: [
      rt("received notice", "prompt.received", NOTICE),
      rt("received A", "prompt.received", A),
      rt("complete notice", "turn.complete", NOTICE),
      rt("published B", "prompt.published", B_SAME_DM),
      rt("complete A", "turn.complete", A),
      rt("received B", "prompt.received", B_SAME_DM),
      { kind: "wait", label: "B quiet past the deadline", ms: 700 },
      rt("tool B", "tool.started", B_SAME_DM),
      rt("complete B", "turn.complete", B_SAME_DM),
    ],
    changed:
      "dev clears A at the notice's end and lights B at its publish; now A's indicator stays and the sequence matches the same row without a notice, with no clear while B is quiet past A's deadline",
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["complete B", "DA", "100.001", "clear"],
      ["complete B", "DA", "100.002", "clear"],
    ],
  },
  {
    name: "kept deadline of A with B pushed before A ends, B ends first (review B5, opposite order)",
    silenceMs: 300,
    steps: [
      rt("received notice", "prompt.received", NOTICE),
      rt("received A", "prompt.received", A),
      rt("complete notice", "turn.complete", NOTICE),
      rt("received B@DB", "prompt.received", B_OTHER_CHAT),
      rt("complete B@DB", "turn.complete", B_OTHER_CHAT),
      rt("complete A", "turn.complete", A),
    ],
    changed:
      "dev clears A at the notice's end and lights B at its receipt; now the sequence matches the row without a notice, with A's deadline dropped at B's receipt",
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["complete B@DB", "DA", "100.001", "clear"],
      ["complete B@DB", "DB", "100.002", "clear"],
    ],
  },
  {
    name: "a notice with a colliding id closes a batch with two people queued (review B6)",
    queueGraceMs: 2_000,
    steps: [
      rt("received A (thread)", "prompt.received", A_THREAD),
      rt("published B", "prompt.published", B_SAME_DM),
      rt("published C", "prompt.published", C_SAME_DM),
      rt("received notice", "prompt.received", { ...NOTICE, sourceMessageId: "100.002" }),
      rt("complete batch", "turn.complete", { ...NOTICE, sourceMessageId: "100.002" }),
      rt("received B", "prompt.received", B_SAME_DM),
      rt("complete B", "turn.complete", B_SAME_DM),
      rt("received C", "prompt.received", C_SAME_DM),
      rt("complete C", "turn.complete", C_SAME_DM),
    ],
    expected: [
      ["received A (thread)", "DA", "100.001", "set"],
      ["received B", "DA", "100.001", "clear"],
      ["received B", "DA", "100.002", "set"],
      ["complete C", "DA", "100.002", "clear"],
      ["complete C", "DA", "100.001", "clear"], // #1387: the stop clears the earlier anchor once more (recent-anchor sweep)
      ["complete C", "DA", "100.003", "clear"],
    ],
  },
  {
    name: "a notice with a colliding id closes a batch with one person queued (review B6)",
    queueGraceMs: 2_000,
    steps: [
      rt("received A (thread)", "prompt.received", A_THREAD),
      rt("published B", "prompt.published", B_SAME_DM),
      rt("received notice", "prompt.received", { ...NOTICE, sourceMessageId: "100.002" }),
      rt("complete batch", "turn.complete", { ...NOTICE, sourceMessageId: "100.002" }),
      rt("received B", "prompt.received", B_SAME_DM),
      rt("complete B", "turn.complete", B_SAME_DM),
    ],
    expected: [
      ["received A (thread)", "DA", "100.001", "set"],
      ["received B", "DA", "100.001", "clear"],
      ["received B", "DA", "100.002", "set"],
      ["complete B", "DA", "100.001", "clear"], // #1387: the stop clears the earlier anchor once more (recent-anchor sweep)
      ["complete B", "DA", "100.002", "clear"],
    ],
  },
  {
    name: "person's own interruption and pickup",
    steps: [
      rt("received A", "prompt.received", A),
      rt("interrupted A", "turn.interrupted", A),
      rt("received A again", "prompt.received", A),
      rt("complete A", "turn.complete", A),
    ],
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["interrupted A", "DA", "100.001", "set"],
      ["complete A", "DA", "100.001", "clear"],
    ],
  },
  {
    name: "a reply posted during the person's turn",
    steps: [
      rt("received A", "prompt.received", A),
      { kind: "delivery", label: "post", chatId: "DA", messageId: "100.050" },
      { kind: "wait", label: "after renewals", ms: 1_200 },
      rt("complete A", "turn.complete", A),
    ],
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["after renewals", "DA", "100.001", "clear"],
      ["after renewals", "DA", "100.050", "set"],
      ["after renewals", "DA", "100.001", "clear"],
      ["after renewals", "DA", "100.050", "set"],
      ["complete A", "DA", "100.001", "clear"], // #1387: the stop clears the earlier anchor once more (recent-anchor sweep)
      ["complete A", "DA", "100.050", "clear"],
    ],
  },
  {
    name: "the platform refuses the first setStatus",
    failFirstSet: true,
    steps: [
      rt("received A", "prompt.received", A),
      rt("tool A", "tool.started", A),
      rt("complete A", "turn.complete", A),
    ],
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["complete A", "DA", "100.001", "clear"],
    ],
  },
  {
    name: "a notice's silent answer during the person's turn",
    steps: [
      rt("received notice", "prompt.received", NOTICE),
      rt("received A", "prompt.received", A),
      { kind: "response", label: "silent notice answer", source: NOTICE, text: SILENT_TOKEN },
      rt("complete A", "turn.complete", A),
    ],
    changed: "dev clears at the notice's silent answer; the indicator now stays until the person's end",
    expected: [
      ["received A", "DA", "100.001", "set"],
      ["complete A", "DA", "100.001", "clear"],
    ],
  },
  {
    name: "a notice ending under the id of a queued person's message",
    steps: [
      rt("published A", "prompt.published", A),
      rt("complete notice", "turn.complete", { ...NOTICE, sourceMessageId: "100.001" }),
      rt("received A", "prompt.received", A),
      rt("complete A", "turn.complete", A),
    ],
    changed: "dev drops the queued message and clears (then sets again at pickup); the indicator now stays on",
    expected: [
      ["published A", "DA", "100.001", "set"],
      ["complete A", "DA", "100.001", "clear"],
    ],
  },
];

const out = process.env.PRESENCE_DIFF_OUT;
const observed: Record<string, Call[]> = {};
let stateDir: string | null = null;

beforeAll(async () => {
  stateDir = await createIsolatedRaviState("ravi-presence-differential-");
});
afterAll(async () => {
  if (out) writeFileSync(out, `${JSON.stringify(observed, null, 1)}\n`);
  await cleanupIsolatedRaviState(stateDir);
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function run(scenario: Scenario): Promise<Call[]> {
  const calls: Call[] = [];
  let phase = "start";
  let refused = false;
  const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
    const raw = String(init?.body ?? "");
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      body = Object.fromEntries(new URLSearchParams(raw).entries());
    }
    const op = body.status ? "set" : "clear";
    calls.push([phase, String(body.channel_id ?? ""), String(body.thread_ts ?? ""), op]);
    const fail = scenario.failFirstSet === true && op === "set" && !refused;
    if (fail) refused = true;
    const payload = fail ? { ok: false, error: "internal_error" } : { ok: true };
    return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const web = new SlackWebApiClient({ appToken: "xa" + "pp-test", botToken: "xo" + "xb-test", fetchImpl });
  const deliveries = [new SlackAssistantThreadPresence(web, { statusText: "is working..." })];
  const presenceState = { activeTargetsBySession: new Map<string, MessageTarget>() };
  let tail: Promise<void> = Promise.resolve();
  const gateway = new Gateway({
    omniSender: { send: mock(async () => ({})), sendTyping: mock(async () => {}) } as never,
    omniConsumer: {
      getActiveTarget: () => undefined,
      clearActiveTarget: () => {},
      renewActiveTarget: async () => false,
    } as never,
    // The channel presence consumer step, in order per session as the consumer runs it.
    emitEvent: async (topic: string, payload: Record<string, unknown>) => {
      if (!topic.startsWith("ravi.channel.presence.")) return;
      tail = tail.then(() =>
        processChannelPresenceRequest(payload as unknown as ChannelPresenceRequest, { deliveries, presenceState }),
      );
      await tail;
    },
  });
  const internals = gateway as unknown as {
    running: boolean;
    runningTurnSilenceMs: number;
    queuedPromptGraceMs: number;
  };
  internals.running = true;
  if (scenario.silenceMs) internals.runningTurnSilenceMs = scenario.silenceMs;
  if (scenario.queueGraceMs) internals.queuedPromptGraceMs = scenario.queueGraceMs;
  const g = gateway as unknown as {
    handleRuntimePresenceEvent(sessionName: string, data: unknown): Promise<void>;
    handleDeliveryObservationEvent(sessionName: string, data: unknown): Promise<void>;
    handleResponseEvent(sessionName: string, data: unknown): Promise<void>;
  };
  const session = "presence-diff";
  for (const step of scenario.steps) {
    phase = step.label;
    if (step.kind === "runtime") {
      await g.handleRuntimePresenceEvent(session, { type: step.type, status: step.status, _source: step.source });
    } else if (step.kind === "delivery") {
      await g.handleDeliveryObservationEvent(session, {
        status: "delivered",
        messageId: step.messageId,
        platformMessageId: step.messageId,
        target: { ...base, chatId: step.chatId },
      });
    } else if (step.kind === "response") {
      await g.handleResponseEvent(session, { response: step.text, target: step.source, _emitId: `emit-${step.label}` });
    } else {
      await wait(step.ms);
    }
    await tail;
  }
  phase = "settle";
  await wait(scenario.settleMs ?? 1_100);
  await tail;
  (gateway as unknown as { clearPostDeliveryRenewals(): void }).clearPostDeliveryRenewals();
  for (const map of ["runningTurnSilenceStops", "queuedPromptStops", "interruptedPresenceStops"]) {
    const timers = (gateway as unknown as Record<string, Map<string, ReturnType<typeof setTimeout>> | undefined>)[map];
    for (const timer of timers?.values() ?? []) clearTimeout(timer);
  }
  return calls;
}

/**
 * Generated matrix (opt-in: `PRESENCE_MATRIX_OUT=<file>` records every case; run it in two trees and compare).
 * Dimensions: persons (one; two in the same DM; two chats; three), the first person's anchor (message id or
 * thread only), the notice (none, no id, new id, an id colliding with a person's), where the notice is taken
 * in (ahead of the first person, behind it, after the turns), how it ends (complete, interrupted, silent
 * answer) and the order of the persons' ends (in sequence, pushed into the live session, reversed, the first
 * end never arriving), with and without a quiet stretch longer than the silence deadline.
 */
type Person = Record<string, unknown> & { chatId: string };
function matrixCases(): Scenario[] {
  const thread = (chatId: string, ts: string): Person => ({ ...base, chatId, threadId: ts });
  const msg = (chatId: string, ts: string): Person => ({ ...base, chatId, sourceMessageId: ts });
  const layouts: Array<[string, Person[]]> = [
    ["1", [msg("DA", "100.001")]],
    ["2-same-dm", [msg("DA", "100.001"), msg("DA", "100.002")]],
    ["2-chats", [msg("DA", "100.001"), msg("DB", "100.002")]],
    ["3", [msg("DA", "100.001"), msg("DB", "100.002"), msg("DA", "100.003")]],
  ];
  const notices = ["none", "no-id", "new-id", "collided"] as const;
  const places = ["ahead", "behind", "after"] as const;
  const ends = ["complete", "interrupted", "silent"] as const;
  const cases: Scenario[] = [];
  for (const [layout, basePersons] of layouts) {
    const orders =
      basePersons.length === 1
        ? ["seq", "long", "orphan"]
        : ["seq", "long", "pushed", "pushed-long", "reverse", "orphan"];
    for (const anchor of ["id", "thread"] as const) {
      const persons = anchor === "id" ? basePersons : [thread("DA", "100.001"), ...basePersons.slice(1)];
      for (const notice of notices) {
        if (anchor === "thread" && notice !== "collided") continue;
        const noticeSource: Record<string, unknown> = { ...base, chatId: "DA", suppressPresence: true };
        if (notice === "new-id") noticeSource.sourceMessageId = "100.900";
        if (notice === "collided") noticeSource.sourceMessageId = persons.length > 1 ? "100.002" : "100.001";
        for (const place of notice === "none" ? (["after"] as const) : places) {
          for (const end of notice === "none" || place === "after" ? (["complete"] as const) : ends) {
            for (const order of orders) {
              const steps: Step[] = [];
              const label = (n: number) => `P${n + 1}`;
              const noticeIn = () => steps.push(rt("received notice", "prompt.received", noticeSource));
              const noticeEnd = () => {
                if (end === "silent") {
                  steps.push({ kind: "response", label: "silent notice", source: noticeSource, text: SILENT_TOKEN });
                } else {
                  steps.push(
                    rt(`${end} notice`, end === "complete" ? "turn.complete" : "turn.interrupted", noticeSource),
                  );
                }
              };
              if (notice !== "none" && place === "ahead") noticeIn();
              steps.push(rt("received P1", "prompt.received", persons[0]));
              if (notice !== "none" && place === "behind") noticeIn();
              for (let i = 1; i < persons.length; i += 1)
                steps.push(rt(`published ${label(i)}`, "prompt.published", persons[i]));
              if (notice !== "none" && place !== "after") noticeEnd();
              const others = persons.slice(1).map((p, i) => [p, i + 1] as const);
              const quiet = () => steps.push({ kind: "wait", label: "quiet", ms: 450 });
              if (order === "seq" || order === "long") {
                if (persons.length === 1 && order === "long") quiet();
                steps.push(rt("tool P1", "tool.started", persons[0]), rt("complete P1", "turn.complete", persons[0]));
                for (const [p, n] of others) {
                  steps.push(rt(`received ${label(n)}`, "prompt.received", p));
                  if (order === "long") quiet();
                  steps.push(rt(`tool ${label(n)}`, "tool.started", p), rt(`complete ${label(n)}`, "turn.complete", p));
                }
              } else if (order === "pushed" || order === "pushed-long") {
                for (const [p, n] of others) steps.push(rt(`received ${label(n)}`, "prompt.received", p));
                steps.push(rt("tool P1", "tool.started", persons[0]), rt("complete P1", "turn.complete", persons[0]));
                if (order === "pushed-long") quiet();
                for (const [p, n] of others) {
                  steps.push(rt(`tool ${label(n)}`, "tool.started", p), rt(`complete ${label(n)}`, "turn.complete", p));
                }
              } else if (order === "reverse") {
                for (const [p, n] of others) steps.push(rt(`received ${label(n)}`, "prompt.received", p));
                for (const [p, n] of [...others].reverse()) steps.push(rt(`complete ${label(n)}`, "turn.complete", p));
                steps.push(rt("complete P1", "turn.complete", persons[0]));
              } else {
                quiet();
                for (const [p, n] of others) {
                  steps.push(rt(`received ${label(n)}`, "prompt.received", p));
                  steps.push(rt(`tool ${label(n)}`, "tool.started", p), rt(`complete ${label(n)}`, "turn.complete", p));
                }
              }
              if (notice !== "none" && place === "after") {
                noticeIn();
                noticeEnd();
              }
              cases.push({
                name: [layout, anchor, notice, place, end, order].join(" | "),
                steps,
                silenceMs: 300,
                queueGraceMs: 250,
                settleMs: 400,
                expected: [],
              });
            }
          }
        }
      }
    }
  }
  return cases;
}

const matrixOut = process.env.PRESENCE_MATRIX_OUT;
if (matrixOut) {
  const recorded: Record<string, { calls: Call[]; steps: string[] }> = {};
  describe("presence matrix (recording)", () => {
    afterAll(() => writeFileSync(matrixOut, `${JSON.stringify(recorded)}\n`));
    for (const scenario of matrixCases()) {
      it(scenario.name, async () => {
        recorded[scenario.name] = { calls: await run(scenario), steps: scenario.steps.map((step) => step.label) };
      });
    }
  });
}

describe("presence table: setStatus requests per event sequence", () => {
  for (const scenario of SCENARIOS) {
    it(scenario.changed ? `${scenario.name} (changed: ${scenario.changed})` : scenario.name, async () => {
      const calls = await run(scenario);
      observed[scenario.name] = calls;
      if (!out) expect(calls).toEqual(scenario.expected);
      // One row waits past the 4 s renewal window; bun's default 5 s limit would cut it and leave its timers running.
    }, 15_000);
  }
});
