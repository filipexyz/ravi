import { describe, expect, it } from "bun:test";
import type { OutboundAccountConfig } from "../channels/account-resolution.js";
import type { ShadowObservationInput } from "../channels/shadow.js";
import { type OmniReferenceInput, observeShadowReference } from "./shadow-reference.js";

function config(channels: OutboundAccountConfig["channels"]): OutboundAccountConfig {
  return { instanceToAccount: { "inst-uuid": "luis" }, instances: {}, channels } as OutboundAccountConfig;
}

const shadowRow = {
  name: "luis",
  provider: "whatsapp",
  enabled: true,
  mode: "shadow",
  createdAt: 1,
  updatedAt: 1,
} as const;

function input(overrides: Partial<OmniReferenceInput> = {}): OmniReferenceInput {
  return {
    config: config({ luis: shadowRow }),
    channelType: "whatsapp-baileys",
    accountId: "luis",
    externalId: "3EB0A1B2C3D4",
    routePhone: "5511900000002",
    senderId: "5511900000002",
    from: "5511900000002@s.whatsapp.net",
    isGroup: false,
    contentType: "text",
    text: "segredo da conversa",
    replyToId: undefined,
    fromMe: false,
    history: false,
    isEdit: false,
    now: 1234,
    ...overrides,
  };
}

function recorder() {
  const recorded: ShadowObservationInput[] = [];
  return {
    recorded,
    deps: {
      record: (observation: ShadowObservationInput) => {
        recorded.push(observation);
        return true;
      },
      hashText: (text: string) => `h(${text.length})`,
    },
  };
}

describe("omni consumer as the shadow reference observer", () => {
  it("records a reference observation, keyed by the native row's name and without the instance", () => {
    const r = recorder();
    expect(observeShadowReference(input(), r.deps)).toBe(true);
    expect(r.recorded).toEqual([
      {
        account: "luis",
        source: "reference",
        messageKey: "luis:5511900000002:3EB0A1B2C3D4",
        observedAt: 1234,
        fingerprint: {
          chat: "5511900000002",
          sender: "5511900000002",
          isGroup: false,
          senderLid: false,
          kind: "text",
          textHash: "h(19)",
          fromMe: false,
          history: false,
        },
      },
    ]);
    expect(JSON.stringify(r.recorded)).not.toContain("segredo");
  });

  it("finds the row through the instance mapping and stores the row's name as the account", () => {
    const r = recorder();
    observeShadowReference(
      input({
        accountId: "inst-uuid",
        config: config({ "whatsapp-luis": { ...shadowRow, name: "whatsapp-luis", credentialConnection: "luis" } }),
      }),
      r.deps,
    );
    expect(r.recorded[0]?.account).toBe("whatsapp-luis");
  });

  it("records nothing without a native row, for an active row, for a disabled row, or for another provider", () => {
    for (const channels of [
      undefined,
      {},
      { luis: { ...shadowRow, mode: "active" as const } },
      { luis: { ...shadowRow, enabled: false } },
      { luis: { ...shadowRow, provider: "telegram" } },
    ]) {
      const r = recorder();
      expect(
        observeShadowReference(input({ config: config(channels as OutboundAccountConfig["channels"]) }), r.deps),
      ).toBe(false);
      expect(r.recorded).toEqual([]);
    }
  });

  it("does not observe an edit: the native side does not either", () => {
    const r = recorder();
    expect(observeShadowReference(input({ isEdit: true }), r.deps)).toBe(false);
    expect(r.recorded).toEqual([]);
  });

  it("describes media by kind (a voice note is audio), a LID sender, a quote, an echo and history", () => {
    const r = recorder();
    observeShadowReference(
      input({
        contentType: "audio",
        text: undefined,
        from: "100000000000002@lid",
        isGroup: true,
        routePhone: "120363000000000001@g.us",
        replyToId: "q9",
        fromMe: true,
        history: true,
      }),
      r.deps,
    );
    observeShadowReference(input({ externalId: "V2", contentType: "voice", text: "  " }), r.deps);
    observeShadowReference(input({ externalId: "L3", contentType: "location", text: undefined }), r.deps);
    expect(r.recorded[0]?.fingerprint).toEqual({
      chat: "120363000000000001@g.us",
      sender: "5511900000002",
      isGroup: true,
      senderLid: true,
      kind: "media",
      mediaKind: "audio",
      quotedId: "q9",
      fromMe: true,
      history: true,
    });
    expect(r.recorded[1]?.fingerprint).toMatchObject({ kind: "media", mediaKind: "audio" });
    expect(r.recorded[1]?.fingerprint.textHash).toBeUndefined();
    expect(r.recorded[2]?.fingerprint).toMatchObject({ kind: "other" });
    expect(r.recorded[2]?.fingerprint.mediaKind).toBeUndefined();
  });

  it("never throws: a store that is down is a false, and the consumer carries on", () => {
    const failing = {
      record: () => {
        throw new Error("store down");
      },
      hashText: () => "h",
    };
    expect(observeShadowReference(input(), failing)).toBe(false);
  });
});
