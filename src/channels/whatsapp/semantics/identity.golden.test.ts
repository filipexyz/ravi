import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { formatGroupMember, resolveGroupMembers, resolveGroupName, resolveMentionDisplayName } from "./group-labels.js";
import {
  explicitResolvedWhatsAppPhone,
  isWhatsAppLidSender,
  resolveRoutePeer,
  resolveSenderPhone,
  resolveSenderPlatformIdentity,
  stripJid,
  type PlatformIdentityLookups,
} from "./identity.js";

/**
 * The expectations in `identity.golden.json` were captured by running the
 * original helpers of `src/omni/consumer.ts` @ e2577fdc2 over masked fixtures
 * (synthetic ids, no message content). The same fixtures now pass through the
 * neutral layer and must give the same output, including the order of every
 * identity and name lookup.
 */

type Call = Record<string, unknown>;
type Raw = Record<string, unknown>;

interface Golden {
  names: Record<string, string>;
  stripJid: Array<{ input: string; expected: string }>;
  isLid: Array<{ input: string; expected: boolean }>;
  explicitPhone: Array<{ input: string | null; expected: string | null }>;
  senderPhone: Array<{ rawPayload?: Raw; fallback: string; expected: string }>;
  routePeer: Array<{
    input: {
      isGroup: boolean;
      inboundChannel: string;
      from: string;
      chatJid: string;
      senderPhone: string;
      resolvedSenderPhone: string;
      rawPayload: Raw;
    };
    expected: { routePhone: string; routePhoneAliases: string[] | null };
  }>;
  platformIdentity: Array<{
    name: string;
    input: {
      channel: string;
      instanceId: string;
      normalizedSenderId: string;
      rawSenderId: string;
      rawProviderSenderId: string;
    };
    instanceTable: Raw;
    agentTable: Raw;
    expected: { result: unknown; calls: Call[] };
  }>;
  groupName: Array<{ rawPayload?: Raw; chatJid: string; expected: { result: string | null; calls: Call[] } }>;
  groupMembers: Array<{ rawPayload?: Raw; expected: { result: string[] | null; calls: Call[] } }>;
  mentionName: Array<{ id: string; expected: { result: string | null; calls: Call[] } }>;
}

const golden = JSON.parse(readFileSync(new URL("./identity.golden.json", import.meta.url), "utf8")) as Golden;

function recordingNames(table: Record<string, string>, calls: Call[]) {
  return {
    getContactName: (id: string) => {
      calls.push({ kind: "name", id });
      return table[id] ?? null;
    },
  };
}

describe("whatsapp semantics golden (captured from the Omni consumer)", () => {
  it("stripJid", () => {
    for (const c of golden.stripJid) expect(stripJid(c.input), JSON.stringify(c.input)).toBe(c.expected);
  });

  it("isWhatsAppLidSender", () => {
    for (const c of golden.isLid) expect(isWhatsAppLidSender(c.input), JSON.stringify(c.input)).toBe(c.expected);
  });

  it("explicitResolvedWhatsAppPhone", () => {
    for (const c of golden.explicitPhone) {
      expect(explicitResolvedWhatsAppPhone(c.input ?? undefined), JSON.stringify(c.input)).toBe(c.expected);
    }
  });

  it("resolveSenderPhone", () => {
    for (const c of golden.senderPhone) {
      expect(resolveSenderPhone(c.rawPayload as Record<string, unknown> | undefined, c.fallback)).toBe(c.expected);
    }
  });

  it("resolveRoutePeer", () => {
    for (const c of golden.routePeer) {
      const peer = resolveRoutePeer({
        isGroup: c.input.isGroup,
        channel: c.input.inboundChannel,
        from: c.input.from,
        chatJid: c.input.chatJid,
        rawPayload: c.input.rawPayload as Record<string, unknown>,
        senderPhone: c.input.senderPhone,
        resolvedSenderPhone: c.input.resolvedSenderPhone,
      });
      expect(
        { routePhone: peer.routePhone, routePhoneAliases: peer.routePhoneAliases ?? null },
        JSON.stringify(c.input),
      ).toEqual(c.expected);
    }
  });

  it("resolveSenderPlatformIdentity keeps the lookup order and the result", () => {
    for (const s of golden.platformIdentity) {
      const calls: Call[] = [];
      const instanceTable = s.instanceTable as Record<string, unknown>;
      const agentTable = s.agentTable as Record<string, unknown>;
      const lookups = {
        resolvePlatformIdentity: (i: { channel: string; instanceId: string; platformUserId: string }) => {
          calls.push({
            kind: "instance",
            channel: i.channel,
            instanceId: i.instanceId,
            platformUserId: i.platformUserId,
          });
          return instanceTable[`${i.channel}|${i.instanceId}|${i.platformUserId}`] ?? null;
        },
        resolveAgentPlatformIdentity: (i: { channel: string; platformUserId: string }) => {
          calls.push({ kind: "agent", channel: i.channel, platformUserId: i.platformUserId });
          return agentTable[`${i.channel}|${i.platformUserId}`] ?? null;
        },
      } as unknown as PlatformIdentityLookups;
      const result = resolveSenderPlatformIdentity(s.input, lookups);
      expect({ result, calls }, s.name).toEqual(s.expected as never);
    }
  });

  it("resolveGroupName", () => {
    for (const c of golden.groupName) {
      const calls: Call[] = [];
      const result = resolveGroupName(
        c.rawPayload as Record<string, unknown> | undefined,
        c.chatJid,
        recordingNames(golden.names, calls),
      );
      expect({ result: result ?? null, calls }).toEqual(c.expected as never);
    }
  });

  it("resolveGroupMembers", () => {
    for (const c of golden.groupMembers) {
      const calls: Call[] = [];
      const result = resolveGroupMembers(
        c.rawPayload as Record<string, unknown> | undefined,
        recordingNames(golden.names, calls),
      );
      expect({ result: result ?? null, calls }).toEqual(c.expected as never);
    }
  });

  it("resolveMentionDisplayName", () => {
    for (const c of golden.mentionName) {
      const calls: Call[] = [];
      const result = resolveMentionDisplayName(c.id, recordingNames(golden.names, calls));
      expect({ result: result ?? null, calls }).toEqual(c.expected as never);
    }
  });

  it("formatGroupMember ignores values that are not a member", () => {
    expect(formatGroupMember(null)).toBeUndefined();
    expect(formatGroupMember(7)).toBeUndefined();
    expect(formatGroupMember(["x"])).toBeUndefined();
  });
});
