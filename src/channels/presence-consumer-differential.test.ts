import { describe, expect, it } from "bun:test";
import { createWhatsAppPresenceDelivery } from "./whatsapp/driver.js";
import { type ChannelPresenceRequest, processChannelPresenceRequest } from "./presence-consumer.js";
import { SlackAssistantThreadPresence, SlackPresenceStack } from "./slack/socket-mode.js";
import type { NativePresenceDelivery } from "./native/types.js";
import type { MessageTarget } from "../runtime/message-types.js";

/**
 * Presence table for the channel presence consumer: each sequence of presence requests (as the gateway
 * publishes them) runs through the consumer step with the real Slack assistant-status adapters (two
 * installations, each scoped to its account) and the real WhatsApp presence adapter over an in-memory
 * transport. The test compares the exact calls each platform received, in order:
 * [installation, chat, anchor, "set" | "clear"]. The expected lists are the output of `dev` (69e74cbbf) for
 * the same sequence, except the lines marked `changed`, which are the ones PR #1387 changes on purpose.
 * Format mirrors src/gateway-presence-differential.test.ts (#1384): that table covers the gateway, this one
 * the consumer below it.
 */

type Call = [installation: string, chat: string, anchor: string, op: "set" | "clear"];

interface Scenario {
  name: string;
  requests: Array<Omit<ChannelPresenceRequest, "channelId" | "sessionName" | "timestamp">>;
  expected: Call[];
  changed?: string;
}

const SLACK_1 = { channel: "slack", accountId: "ravi-slack", instanceId: "ravi-slack" };
const SLACK_2 = { channel: "slack", accountId: "other-slack", instanceId: "other-slack" };
const L: MessageTarget = { ...SLACK_1, chatId: "C0CPBU86RAB", sourceMessageId: "1796474133.371679" };
const L_ANCHORLESS: MessageTarget = { ...SLACK_1, chatId: "C0CPBU86RAB" };
const C: MessageTarget = { ...SLACK_2, chatId: "DB", sourceMessageId: "100.002" };
const D3: MessageTarget = {
  channel: "slack",
  accountId: "third-slack",
  instanceId: "third-slack",
  chatId: "DC",
  sourceMessageId: "100.003",
};
const W: MessageTarget = { channel: "whatsapp", accountId: "hana", chatId: "15550000001@s.whatsapp.net" };

const on = (target: MessageTarget, reason: string) => ({ target, active: true, reason });
const off = (target: MessageTarget, reason: string) => ({ target, active: false, reason });

const SCENARIOS: Scenario[] = [
  {
    name: "clone: anchorless renew after the owner's message (05/12 12:35Z)",
    requests: [on(L, "runtime-prompt.received"), on(L_ANCHORLESS, "fallback-renew"), off(L, "terminal-stop")],
    expected: [
      ["ravi-slack", "C0CPBU86RAB", "1796474133.371679", "set"],
      ["ravi-slack", "C0CPBU86RAB", "1796474133.371679", "clear"],
    ],
    changed: "dev cleared L on the anchorless renew (set, clear, clear): no indicator while the clone worked",
  },
  {
    name: "slack → whatsapp: the next turn lights WhatsApp, the Slack indicator still goes off",
    requests: [on(L, "runtime-prompt.received"), on(W, "runtime-prompt.received"), off(W, "terminal-stop")],
    expected: [
      ["ravi-slack", "C0CPBU86RAB", "1796474133.371679", "set"],
      ["ravi-slack", "C0CPBU86RAB", "1796474133.371679", "clear"],
      ["whatsapp", "15550000001@s.whatsapp.net", "-", "set"],
      ["whatsapp", "15550000001@s.whatsapp.net", "-", "clear"],
    ],
    changed: "dev sent the Slack clear to the WhatsApp adapter (invalid_target): L stayed lit",
  },
  {
    name: "slack → whatsapp stop: anchorless renew, then the WhatsApp stop (same list; dev clears L at the renew, #1387 at the stop, on L's installation)",
    requests: [on(L, "runtime-prompt.received"), on(L_ANCHORLESS, "fallback-renew"), off(W, "terminal-stop")],
    expected: [
      ["ravi-slack", "C0CPBU86RAB", "1796474133.371679", "set"],
      ["ravi-slack", "C0CPBU86RAB", "1796474133.371679", "clear"],
      ["whatsapp", "15550000001@s.whatsapp.net", "-", "clear"],
    ],
  },
  {
    name: "two Slack installations: the second chat lights, the first goes off on its own installation",
    requests: [on(L, "runtime-prompt.received"), on(C, "runtime-prompt.received"), off(C, "terminal-stop")],
    expected: [
      ["ravi-slack", "C0CPBU86RAB", "1796474133.371679", "set"],
      ["ravi-slack", "C0CPBU86RAB", "1796474133.371679", "clear"],
      ["other-slack", "DB", "100.002", "set"],
      ["other-slack", "DB", "100.002", "clear"],
    ],
    changed: "dev asked the second installation to clear the first one's chat (channel_not_found): L stayed lit",
  },
  {
    name: "anchorless renew in another chat: the session moved, the shown indicator goes off",
    requests: [
      on(L, "runtime-prompt.received"),
      on({ ...SLACK_1, chatId: "COTHER" }, "fallback-renew"),
      off(L, "terminal-stop"),
    ],
    expected: [
      ["ravi-slack", "C0CPBU86RAB", "1796474133.371679", "set"],
      ["ravi-slack", "C0CPBU86RAB", "1796474133.371679", "clear"],
      ["ravi-slack", "C0CPBU86RAB", "1796474133.371679", "clear"],
    ],
  },
  {
    name: "missing adapter, stop: the next turn is on an installation with no presence adapter",
    requests: [on(L, "runtime-prompt.received"), on(L_ANCHORLESS, "fallback-renew"), off(D3, "terminal-stop")],
    expected: [
      ["ravi-slack", "C0CPBU86RAB", "1796474133.371679", "set"],
      ["ravi-slack", "C0CPBU86RAB", "1796474133.371679", "clear"],
    ],
  },
  {
    name: "missing adapter, active then stop on that installation",
    requests: [
      on(L, "runtime-prompt.received"),
      on(L_ANCHORLESS, "fallback-renew"),
      on(D3, "runtime-prompt.received"),
      off(D3, "terminal-stop"),
    ],
    expected: [
      ["ravi-slack", "C0CPBU86RAB", "1796474133.371679", "set"],
      ["ravi-slack", "C0CPBU86RAB", "1796474133.371679", "clear"],
    ],
  },
  {
    name: "quiet single-chat turn",
    requests: [on(L, "runtime-prompt.received"), on(L, "runtime-tool.started"), off(L, "terminal-stop")],
    expected: [
      ["ravi-slack", "C0CPBU86RAB", "1796474133.371679", "set"],
      ["ravi-slack", "C0CPBU86RAB", "1796474133.371679", "set"],
      ["ravi-slack", "C0CPBU86RAB", "1796474133.371679", "clear"],
    ],
  },
];

function harness() {
  const calls: Call[] = [];
  const slack = (installation: string) =>
    new SlackPresenceStack(
      new SlackAssistantThreadPresence(
        {
          setAssistantThreadStatus: async (input: { channelId: string; threadTs: string; status: string }) => {
            if (installation === "other-slack" && input.channelId !== "DB") {
              throw new Error("channel_not_found");
            }
            calls.push([installation, input.channelId, input.threadTs, input.status ? "set" : "clear"]);
            return { ok: true };
          },
        } as never,
        { statusText: "is working..." },
        { accountId: installation, instanceId: installation },
      ),
      null,
    );
  const whatsapp = createWhatsAppPresenceDelivery("hana", {
    snapshot: () => ({ connection: "connected" }),
    setTyping: async ({ chat, state }: { chat: string; state: string }) => {
      calls.push(["whatsapp", chat, "-", state === "composing" ? "set" : "clear"]);
    },
  } as never);
  const deliveries: NativePresenceDelivery[] = [slack("ravi-slack"), slack("other-slack"), whatsapp];
  return { calls, deliveries, presenceState: { activeTargetsBySession: new Map() } };
}

describe("channel presence consumer: presence table (dev vs #1387)", () => {
  for (const scenario of SCENARIOS) {
    it(scenario.changed ? `${scenario.name} [changed]` : scenario.name, async () => {
      const { calls, deliveries, presenceState } = harness();
      let timestamp = 1;
      for (const request of scenario.requests) {
        await processChannelPresenceRequest(
          { ...request, channelId: request.target.channel, sessionName: "nba-console", timestamp: timestamp++ },
          { deliveries, presenceState },
        );
      }
      expect(calls).toEqual(scenario.expected);
    });
  }
});
