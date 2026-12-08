import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import type { MessageTarget } from "../runtime/message-types.js";
import type { NativePresenceDelivery } from "./native/types.js";
import { type ChannelPresenceRequest, processChannelPresenceRequest } from "./presence-consumer.js";
import { SlackAssistantThreadPresence, SlackPresenceStack, SlackReactionPresence } from "./slack/socket-mode.js";
import { createWhatsAppPresenceDelivery } from "./whatsapp/driver.js";

/**
 * Combinatorial presence table for the channel presence consumer (PR #1387). Every combination of
 * sessions (1–2), where the next turn goes (same chat, another chat, a second Slack installation with and
 * without a presence adapter, WhatsApp), the clone's anchorless renew (with/without), the outcome of the
 * clears of the first message L (accepted, refused once, refused always, chat removed), the Slack presence
 * mode (status, status + reaction, with partial failures) and, with two sessions, when the second session
 * lights L (before or after the first one switches) runs through the consumer with the real Slack and
 * WhatsApp presence adapters on fake transports. Each run records the platform calls (installation, kind,
 * chat, ts, set/clear, accepted) and the indicators still lit at the end.
 *
 * The test asserts invariants on this tree. `PRESENCE_COMBO_OUT=<file>` writes every run's calls and final
 * state instead, so the same file can be run against `dev`'s consumer and the two outputs compared
 * (the PR body records the comparison).
 */

type Outcome = "accepted" | "refused-once" | "refused-always" | "chat-removed";
type Mode = "status" | "status+reaction" | "status+reaction:status-fails" | "status+reaction:reaction-fails";
type Next = "same-chat" | "other-chat" | "inst2-served" | "inst2-unserved" | "whatsapp";
type SecondSession = "none" | "before-switch" | "after-switch" | "after-switch-reply";

interface Combo {
  next: Next;
  renew: boolean;
  outcome: Outcome;
  mode: Mode;
  second: SecondSession;
}

const SLACK_1 = { channel: "slack", accountId: "ravi-slack", instanceId: "ravi-slack" };
const SLACK_2 = { channel: "slack", accountId: "other-slack", instanceId: "other-slack" };
const L: MessageTarget = { ...SLACK_1, chatId: "CL", sourceMessageId: "1.100" };
const L_ANCHORLESS: MessageTarget = { ...SLACK_1, chatId: "CL" };
/** The second session answers in L's Slack thread with another message: the same thread status, another reaction. */
const L_REPLY: MessageTarget = { ...SLACK_1, chatId: "CL", threadId: "1.100", sourceMessageId: "1.150" };
const NEXT: Record<Next, MessageTarget> = {
  "same-chat": { ...SLACK_1, chatId: "CL", sourceMessageId: "1.200" },
  "other-chat": { ...SLACK_1, chatId: "CO", sourceMessageId: "2.100" },
  "inst2-served": { ...SLACK_2, chatId: "C2", sourceMessageId: "3.100" },
  "inst2-unserved": { ...SLACK_2, chatId: "C2", sourceMessageId: "3.100" },
  whatsapp: { channel: "whatsapp", accountId: "hana", chatId: "15550000001@s.whatsapp.net" },
};

type Call = string;

function harness(combo: Combo): { calls: Call[]; deliveries: NativePresenceDelivery[]; litSet: Set<string> } {
  const calls: Call[] = [];
  const lit = new Set<string>();
  const failures = { L: 0 };
  const failsNow = (kind: "status" | "reaction", ts: string | undefined, op: "set" | "clear"): string | null => {
    if (op !== "clear" || ts !== L.sourceMessageId) return null;
    if (combo.mode === "status+reaction:status-fails" && kind !== "status") return null;
    if (combo.mode === "status+reaction:reaction-fails" && kind !== "reaction") return null;
    if (combo.outcome === "accepted") return null;
    if (combo.outcome === "chat-removed") return "channel_not_found";
    if (combo.outcome === "refused-always") return "internal_error";
    failures.L += 1;
    return failures.L === 1 ? "internal_error" : null;
  };
  const record = (inst: string, kind: string, chat: string, ts: string, op: "set" | "clear", error: string | null) => {
    calls.push(`${inst} ${kind} ${chat}/${ts} ${op}${error ? `!${error}` : ""}`);
    if (error) return;
    const key = `${inst} ${kind} ${chat}/${ts}`;
    if (op === "set") lit.add(key);
    else lit.delete(key);
  };
  const slackClient = (inst: string) =>
    ({
      setAssistantThreadStatus: async (input: { channelId: string; threadTs: string; status: string }) => {
        const op = input.status ? "set" : "clear";
        const error = failsNow("status", input.threadTs, op);
        record(inst, "status", input.channelId, input.threadTs, op, error);
        if (error) throw new Error(error);
        return { ok: true };
      },
      addReaction: async (input: { channel: string; timestamp: string }) => {
        record(inst, "reaction", input.channel, input.timestamp, "set", null);
        return { ok: true };
      },
      removeReaction: async (input: { channel: string; timestamp: string }) => {
        const error = failsNow("reaction", input.timestamp, "clear");
        record(inst, "reaction", input.channel, input.timestamp, "clear", error);
        if (error) throw new Error(error);
        return { ok: true };
      },
    }) as never;
  const slack = (inst: string) => {
    const scope = { accountId: inst, instanceId: inst };
    const withReaction = combo.mode !== "status";
    return new SlackPresenceStack(
      new SlackAssistantThreadPresence(slackClient(inst), { statusText: "is working..." }, scope),
      withReaction ? new SlackReactionPresence(slackClient(inst), {}, scope) : null,
      { reactionMode: withReaction ? "always" : "off" },
    );
  };
  const whatsapp = createWhatsAppPresenceDelivery("hana", {
    snapshot: () => ({ connection: "connected" }),
    setTyping: async ({ chat, state }: { chat: string; state: string }) => {
      record("hana", "typing", chat, "-", state === "composing" ? "set" : "clear", null);
    },
  } as never);
  const deliveries: NativePresenceDelivery[] = [slack("ravi-slack"), whatsapp];
  if (combo.next !== "inst2-unserved") deliveries.push(slack("other-slack"));
  return { calls, deliveries, litSet: lit };
}

const COMBOS: Combo[] = [];
for (const second of ["none", "before-switch", "after-switch", "after-switch-reply"] as const)
  for (const next of ["same-chat", "other-chat", "inst2-served", "inst2-unserved", "whatsapp"] as const)
    for (const renew of [false, true])
      for (const outcome of ["accepted", "refused-once", "refused-always", "chat-removed"] as const)
        for (const mode of [
          "status",
          "status+reaction",
          "status+reaction:status-fails",
          "status+reaction:reaction-fails",
        ] as const) {
          if (mode.includes("fails") && outcome === "accepted") continue;
          COMBOS.push({ second, next, renew, outcome, mode });
        }

const comboName = (c: Combo) =>
  `${c.second === "none" ? "1 session" : `2 sessions (S2 lights L ${c.second})`} → ${c.next}, ${c.renew ? "renew" : "no renew"}, L clears ${c.outcome}, ${c.mode}`;

async function execute(combo: Combo) {
  const h = harness(combo);
  const presenceState = { activeTargetsBySession: new Map() };
  let timestamp = 1;
  const send = async (sessionName: string, target: MessageTarget, active: boolean, reason: string) => {
    const request: ChannelPresenceRequest = {
      channelId: target.channel,
      sessionName,
      target,
      active,
      reason,
      timestamp: timestamp++,
    };
    await processChannelPresenceRequest(request, { deliveries: h.deliveries, presenceState });
  };
  const next = NEXT[combo.next];
  await send("s1", L, true, "runtime-prompt.received");
  if (combo.renew) await send("s1", L_ANCHORLESS, true, "fallback-renew");
  if (combo.second === "before-switch") await send("s2", L, true, "runtime-prompt.received");
  await send("s1", next, true, "runtime-prompt.received");
  const secondTarget = combo.second === "after-switch-reply" ? L_REPLY : L;
  if (combo.second.startsWith("after-switch")) await send("s2", secondTarget, true, "runtime-prompt.received");
  await send("s1", next, false, "terminal-stop");
  const litAfterFirstTerminal = Array.from(h.litSet).sort();
  if (combo.second !== "none") await send("s2", secondTarget, false, "terminal-stop");
  return { calls: h.calls, lit: Array.from(h.litSet).sort(), litAfterFirstTerminal };
}

const OUT = process.env.PRESENCE_COMBO_OUT;

describe("channel presence consumer: combinatorial presence table", () => {
  if (OUT) {
    it("writes every run for the dev vs PR comparison", async () => {
      const results: Record<string, unknown> = {};
      for (const combo of COMBOS) results[comboName(combo)] = await execute(combo);
      writeFileSync(OUT, `${JSON.stringify(results, null, 2)}\n`);
    });
    return;
  }

  it(`covers ${COMBOS.length} combinations`, () => {
    expect(COMBOS.length).toBe(560);
  });

  for (const combo of COMBOS) {
    it(comboName(combo), async () => {
      const result = await execute(combo);
      const lOn = (keys: string[]) => keys.filter((key) => key.endsWith(`CL/${L.sourceMessageId}`));
      // 1. With every clear accepted, nothing stays lit once every session ended.
      if (combo.outcome === "accepted") expect(result.lit).toEqual([]);
      // 2. A clear the platform refused can leave only L lit, never another indicator.
      expect(result.lit.filter((key) => !key.endsWith(`CL/${L.sourceMessageId}`))).toEqual([]);
      // 3. The first session's stop never turns off the indicator the second session lit on L's message or
      //    thread after the switch, whatever happened to the first session's own clears.
      if (combo.second === "after-switch") expect(lOn(result.litAfterFirstTerminal).length).toBeGreaterThan(0);
      if (combo.second === "after-switch-reply") {
        expect(result.litAfterFirstTerminal.filter((key) => key.includes("/1.1")).length).toBeGreaterThan(0);
      }
      // 5. One refused clear is not the last word: the stop clears it, so nothing stays lit. Except when another
      //    session is answering in L's own Slack thread: the stop leaves that chat alone (invariant 3) and a
      //    refused reaction on L waits for the first session's next turn, as in `dev` (PR body).
      if (combo.outcome === "refused-once") {
        const sharedThread = combo.second === "after-switch-reply" && combo.mode === "status+reaction:reaction-fails";
        expect(result.lit).toEqual(sharedThread ? ["ravi-slack reaction CL/1.100"] : []);
      }
      // 4. Clears are bounded: at most one clear per request per indicator kind.
      const clears = result.calls.filter((call) => call.includes(" clear"));
      expect(clears.length).toBeLessThanOrEqual(12);
    });
  }
});
