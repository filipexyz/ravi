import { describe, expect, it } from "bun:test";
import type { ChannelConfig } from "../router/router-db.js";
import type { InstanceConfig } from "../router/router-db.js";
import {
  channelOwnsMessageAt,
  findNativeChannelAccount,
  nativeAccountAliases,
  nativeChannelCredentialConfigured,
  nativeOwnsAccount,
  nativeShadowChannel,
  nativeOwnsMessage,
  resolveOutboundAccount,
  type OutboundAccountConfig,
} from "./account-resolution.js";

const OMNI_UUID = "11111111-1111-1111-1111-111111111111";

function slackChannel(overrides: Partial<ChannelConfig> = {}): ChannelConfig {
  return {
    name: "hana-slack",
    provider: "slack",
    enabled: true,
    credentialConnection: "hana-slack-secret",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function omniInstance(overrides: Partial<InstanceConfig> = {}): InstanceConfig {
  return {
    name: "main",
    instanceId: OMNI_UUID,
    channel: "whatsapp",
    dmPolicy: "open",
    groupPolicy: "open",
    contactIntakeMode: "off",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function config(overrides: Partial<OutboundAccountConfig> = {}): OutboundAccountConfig {
  return {
    channels: {},
    instances: {},
    instanceToAccount: {},
    ...overrides,
  };
}

describe("resolveOutboundAccount", () => {
  it("resolves a native Slack account without an Omni instance UUID", () => {
    const resolved = resolveOutboundAccount("hana-slack", {
      channel: "slack",
      config: config({ channels: { "hana-slack": slackChannel() } }),
    });

    expect(resolved).toMatchObject({
      kind: "native",
      accountId: "hana-slack",
      instanceId: "hana-slack",
      provider: "slack",
      credentialConfigured: true,
    });
  });

  it("matches native Slack accounts by credential connection id", () => {
    const resolved = resolveOutboundAccount("hana-slack-secret", {
      channel: "slack",
      config: config({ channels: { workspace: slackChannel() } }),
    });

    expect(resolved).toMatchObject({
      kind: "native",
      instanceId: "hana-slack",
      channelName: "hana-slack",
    });
  });

  it("keeps Omni name and UUID resolution for WhatsApp", () => {
    const cfg = config({
      instances: { main: omniInstance() },
      instanceToAccount: { [OMNI_UUID]: "main" },
    });

    expect(resolveOutboundAccount("main", { channel: "whatsapp", config: cfg })).toEqual({
      kind: "omni",
      accountId: "main",
      instanceId: OMNI_UUID,
    });
    expect(resolveOutboundAccount(OMNI_UUID, { channel: "whatsapp", config: cfg })).toEqual({
      kind: "omni",
      accountId: OMNI_UUID,
      instanceId: OMNI_UUID,
    });
  });

  it("does not let a same-named Slack channel steal a WhatsApp Omni account", () => {
    const resolved = resolveOutboundAccount("main", {
      channel: "whatsapp",
      config: config({
        channels: { main: slackChannel({ name: "main" }) },
        instances: { main: omniInstance() },
        instanceToAccount: { [OMNI_UUID]: "main" },
      }),
    });

    expect(resolved).toEqual({
      kind: "omni",
      accountId: "main",
      instanceId: OMNI_UUID,
    });
  });

  it("prefers native Slack over a leftover Omni mapping when the channel is Slack", () => {
    const resolved = resolveOutboundAccount("hana-slack", {
      channel: "slack",
      config: config({
        channels: { "hana-slack": slackChannel() },
        instances: { "hana-slack": omniInstance({ name: "hana-slack", channel: "slack" }) },
        instanceToAccount: { [OMNI_UUID]: "hana-slack" },
      }),
    });

    expect(resolved.kind).toBe("native");
  });

  it("preserves Omni when no channel hint is given and an Omni mapping exists", () => {
    const resolved = resolveOutboundAccount("main", {
      config: config({
        channels: { main: slackChannel({ name: "main" }) },
        instances: { main: omniInstance() },
        instanceToAccount: { [OMNI_UUID]: "main" },
      }),
    });

    expect(resolved).toEqual({
      kind: "omni",
      accountId: "main",
      instanceId: OMNI_UUID,
    });
  });

  it("falls back to native Slack when there is no Omni mapping and no channel hint", () => {
    const resolved = resolveOutboundAccount("hana-slack", {
      config: config({ channels: { "hana-slack": slackChannel() } }),
    });

    expect(resolved.kind).toBe("native");
  });

  it("rejects disabled Omni instances and disabled native channels", () => {
    expect(
      resolveOutboundAccount("main", {
        channel: "whatsapp",
        config: config({
          instances: { main: omniInstance({ enabled: false }) },
          instanceToAccount: { [OMNI_UUID]: "main" },
        }),
      }),
    ).toEqual({ kind: "unresolved", accountId: "main", reason: "disabled" });

    expect(
      resolveOutboundAccount("hana-slack", {
        channel: "slack",
        config: config({ channels: { "hana-slack": slackChannel({ enabled: false }) } }),
      }),
    ).toEqual({ kind: "unresolved", accountId: "hana-slack", reason: "not_found" });
  });

  it("returns not_found for an unknown account", () => {
    expect(resolveOutboundAccount("ghost", { channel: "slack", config: config() })).toEqual({
      kind: "unresolved",
      accountId: "ghost",
      reason: "not_found",
    });
    expect(resolveOutboundAccount("", { config: config() })).toEqual({
      kind: "unresolved",
      accountId: "",
      reason: "empty",
    });
  });

  it("reports missing native credentials without inventing an Omni instance", () => {
    const resolved = resolveOutboundAccount("hana-slack", {
      channel: "slack",
      config: config({ channels: { "hana-slack": slackChannel({ credentialConnection: undefined }) } }),
    });

    expect(resolved).toMatchObject({
      kind: "native",
      credentialConfigured: false,
    });
  });
});

describe("native channel helpers", () => {
  it("derives slug and UUID aliases from Omni instance maps", () => {
    expect(
      nativeAccountAliases(
        config({
          instances: { "hana-slack": omniInstance({ name: "hana-slack", instanceId: OMNI_UUID }) },
          instanceToAccount: { [OMNI_UUID]: "hana-slack" },
        }),
        OMNI_UUID,
      ),
    ).toEqual(expect.arrayContaining(["hana-slack", OMNI_UUID.toLowerCase()]));
  });

  it("does not treat an arbitrary string as a native account", () => {
    expect(findNativeChannelAccount({ "hana-slack": slackChannel() }, "C123")).toBeUndefined();
    expect(
      nativeChannelCredentialConfigured(config({ channels: { "hana-slack": slackChannel() } }), "missing", "slack"),
    ).toBe(false);
    expect(
      nativeChannelCredentialConfigured(config({ channels: { "hana-slack": slackChannel() } }), "hana-slack", "slack"),
    ).toBe(true);
  });
});

function whatsappChannel(overrides: Partial<ChannelConfig> = {}): ChannelConfig {
  return {
    name: "luis",
    provider: "whatsapp",
    enabled: true,
    mode: "active",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function whatsappOmniConfig(channel?: ChannelConfig): OutboundAccountConfig {
  return config({
    channels: channel ? { [channel.name]: channel } : {},
    instances: { luis: omniInstance({ name: "luis" }) },
    instanceToAccount: { [OMNI_UUID]: "luis" },
  });
}

describe("nativeOwnsAccount: the account's mode decides who delivers it", () => {
  it("is true only for an enabled row of the provider in active mode", () => {
    expect(nativeOwnsAccount(whatsappOmniConfig(whatsappChannel()), "whatsapp", "luis")).toBe(true);
    expect(nativeOwnsAccount(whatsappOmniConfig(whatsappChannel({ mode: "shadow" })), "whatsapp", "luis")).toBe(false);
    expect(nativeOwnsAccount(whatsappOmniConfig(whatsappChannel({ enabled: false })), "whatsapp", "luis")).toBe(false);
    expect(nativeOwnsAccount(whatsappOmniConfig(), "whatsapp", "luis")).toBe(false);
  });

  it("reads a row that predates the mode column as active", () => {
    const legacy = whatsappChannel();
    delete legacy.mode;
    expect(nativeOwnsAccount(whatsappOmniConfig(legacy), "whatsapp", "luis")).toBe(true);
  });

  it("does not let a row of another provider own the account", () => {
    expect(nativeOwnsAccount(whatsappOmniConfig(slackChannel({ name: "luis" })), "whatsapp", "luis")).toBe(false);
  });

  it("matches the channel alias and the Omni UUID of the account", () => {
    const cfg = whatsappOmniConfig(whatsappChannel());
    expect(nativeOwnsAccount(cfg, "whatsapp-baileys", "luis")).toBe(true);
    expect(nativeOwnsAccount(cfg, "whatsapp", OMNI_UUID)).toBe(true);
  });

  it("without an account id is true when any enabled active row of the provider exists", () => {
    expect(nativeOwnsAccount(config({ channels: { luis: whatsappChannel() } }), "whatsapp", undefined)).toBe(true);
    expect(
      nativeOwnsAccount(config({ channels: { luis: whatsappChannel({ mode: "shadow" }) } }), "whatsapp", undefined),
    ).toBe(false);
    expect(nativeOwnsAccount(config({ channels: { "hana-slack": slackChannel() } }), "slack", "")).toBe(true);
  });

  it("keeps Slack on its native path: a Slack row is active by default", () => {
    expect(nativeOwnsAccount(config({ channels: { "hana-slack": slackChannel() } }), "slack", "hana-slack")).toBe(true);
    expect(nativeOwnsAccount(config({ channels: {} }), "slack", "hana-slack")).toBe(false);
  });
});

describe("resolveOutboundAccount with a WhatsApp native row", () => {
  it("resolves to the native channel when the row is active, even with an Omni mapping, with or without a hint", () => {
    const cfg = whatsappOmniConfig(whatsappChannel());
    expect(resolveOutboundAccount("luis", { channel: "whatsapp", config: cfg })).toMatchObject({
      kind: "native",
      provider: "whatsapp",
      channelName: "luis",
    });
    expect(resolveOutboundAccount("luis", { config: cfg })).toMatchObject({ kind: "native", provider: "whatsapp" });
  });

  it("stays on Omni in shadow mode, when the row is disabled, or when there is no row", () => {
    for (const channel of [whatsappChannel({ mode: "shadow" }), whatsappChannel({ enabled: false }), undefined]) {
      const cfg = whatsappOmniConfig(channel);
      expect(resolveOutboundAccount("luis", { channel: "whatsapp", config: cfg })).toEqual({
        kind: "omni",
        accountId: "luis",
        instanceId: OMNI_UUID,
      });
      expect(resolveOutboundAccount("luis", { config: cfg })).toEqual({
        kind: "omni",
        accountId: "luis",
        instanceId: OMNI_UUID,
      });
    }
  });

  it("does not resolve a shadow row natively when Omni has no instance for the account", () => {
    const cfg = config({ channels: { luis: whatsappChannel({ mode: "shadow" }) } });
    expect(resolveOutboundAccount("luis", { config: cfg })).toEqual({
      kind: "unresolved",
      accountId: "luis",
      reason: "not_found",
    });
  });
});

describe("nativeShadowChannel: the row the reference path records for", () => {
  it("is the enabled row of the provider in shadow mode, found by name, alias or Omni UUID", () => {
    const cfg = whatsappOmniConfig(whatsappChannel({ mode: "shadow" }));
    expect(nativeShadowChannel(cfg, "whatsapp", "luis")?.name).toBe("luis");
    expect(nativeShadowChannel(cfg, "whatsapp-baileys", "luis")?.name).toBe("luis");
    expect(nativeShadowChannel(cfg, "whatsapp", OMNI_UUID)?.name).toBe("luis");
  });

  it("is undefined for an active row, a disabled row, a row of another provider, no row, and no account", () => {
    expect(nativeShadowChannel(whatsappOmniConfig(whatsappChannel()), "whatsapp", "luis")).toBeUndefined();
    expect(
      nativeShadowChannel(whatsappOmniConfig(whatsappChannel({ mode: "shadow", enabled: false })), "whatsapp", "luis"),
    ).toBeUndefined();
    expect(
      nativeShadowChannel(whatsappOmniConfig(slackChannel({ name: "luis", mode: "shadow" })), "whatsapp", "luis"),
    ).toBeUndefined();
    expect(nativeShadowChannel(whatsappOmniConfig(), "whatsapp", "luis")).toBeUndefined();
    expect(
      nativeShadowChannel(whatsappOmniConfig(whatsappChannel({ mode: "shadow" })), "whatsapp", undefined),
    ).toBeUndefined();
    expect(
      nativeShadowChannel(whatsappOmniConfig(whatsappChannel({ mode: "shadow" })), "whatsapp", "  "),
    ).toBeUndefined();
  });

  it("never reports a Slack row: a native-only provider has no shadow", () => {
    expect(
      nativeShadowChannel(
        config({ channels: { "hana-slack": slackChannel({ mode: "shadow" }) } }),
        "slack",
        "hana-slack",
      ),
    ).toBeUndefined();
  });

  it("reads a row that predates the mode column as active, so not shadow", () => {
    const legacy = whatsappChannel();
    delete legacy.mode;
    expect(nativeShadowChannel(whatsappOmniConfig(legacy), "whatsapp", "luis")).toBeUndefined();
  });
});

describe("channelOwnsMessageAt / nativeOwnsMessage: one owner per message across the switch to active", () => {
  const SINCE = 1_000_000;
  const NOW = 2_000_000;
  const owner = (channel: ChannelConfig, at: number | undefined) => channelOwnsMessageAt(channel, at, NOW);

  it("gives a message sent before the switch to the reference path and one sent at or after it to the native channel", () => {
    const active = whatsappChannel({ mode: "active", modeSince: SINCE });
    expect(owner(active, SINCE - 1)).toBe(false);
    expect(owner(active, SINCE)).toBe(true);
    expect(owner(active, SINCE + 1)).toBe(true);
  });

  it("never gives a shadow row any message", () => {
    const shadow = whatsappChannel({ mode: "shadow", modeSince: SINCE });
    expect(owner(shadow, SINCE - 1)).toBe(false);
    expect(owner(shadow, SINCE + 1)).toBe(false);
    expect(owner(shadow, undefined)).toBe(false);
  });

  it("treats an absent stamp as since always, and a message without a trustworthy instant as now", () => {
    const legacy = whatsappChannel({ mode: "active" });
    expect(owner(legacy, 1)).toBe(true);
    const active = whatsappChannel({ mode: "active", modeSince: SINCE });
    expect(owner(active, undefined)).toBe(true);
    expect(owner(active, 0)).toBe(true);
    expect(owner(active, Number.NaN)).toBe(true);
    // "now" before the switch (clock skew) is still the reference path's.
    expect(channelOwnsMessageAt(active, undefined, SINCE - 5)).toBe(false);
  });

  it("keeps a native-only provider native whatever the stamp", () => {
    expect(owner(slackChannel({ modeSince: SINCE }), SINCE - 1)).toBe(true);
  });

  it("is exclusive with the reference path: every instant has exactly one owner, whichever side asks", () => {
    const cfg = whatsappOmniConfig(whatsappChannel({ mode: "active", modeSince: SINCE }));
    for (const at of [SINCE - 60_000, SINCE - 1, SINCE, SINCE + 1, SINCE + 120_000]) {
      const nativeSide = nativeOwnsMessage(cfg, "whatsapp", "luis", at, NOW);
      // The Omni consumer discards exactly what the native driver takes: one rule, evaluated by both.
      const driverSide = channelOwnsMessageAt(cfg.channels!.luis!, at, NOW);
      expect(nativeSide).toBe(driverSide);
    }
  });

  it("resolves the account through its alias and Omni UUID, and falls back to the account rule without an account", () => {
    const cfg = whatsappOmniConfig(whatsappChannel({ mode: "active", modeSince: SINCE }));
    expect(nativeOwnsMessage(cfg, "whatsapp", OMNI_UUID, SINCE - 1, NOW)).toBe(false);
    expect(nativeOwnsMessage(cfg, "whatsapp", OMNI_UUID, SINCE + 1, NOW)).toBe(true);
    expect(nativeOwnsMessage(cfg, "whatsapp", undefined, SINCE - 1, NOW)).toBe(true);
    expect(nativeOwnsMessage(whatsappOmniConfig(), "whatsapp", "luis", SINCE + 1, NOW)).toBe(false);
  });
});
