import { afterAll, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";

const actualRouterIndexModule = await import("../router/index.js");
const actualContactsModule = { ...(await import("../contacts.js")) };
const actualSessionStreamModule = await import("./session-stream.js");
// Cópia: o namespace é mutado in-place por mock.module.
const actualNatsModule = { ...(await import("../nats.js")) };
const { logger } = await import("../utils/logger.js");

const publishCalls: Array<[string, Record<string, unknown>]> = [];
const warnCalls: Array<[string, Record<string, unknown> | undefined]> = [];
const infoCalls: Array<[string, Record<string, unknown> | undefined]> = [];
const debugCalls: Array<[string, Record<string, unknown> | undefined]> = [];
const errorCalls: Array<[string, Record<string, unknown> | undefined]> = [];

let configValue = {
  instanceToAccount: {} as Record<string, string>,
  instances: {} as Record<string, Record<string, unknown>>,
  agents: {},
  routes: [],
  defaultAgent: "main",
  defaultDmScope: "per-peer",
  accountAgents: {},
  ignoredOmniInstanceIds: [] as string[],
};

const publishMock = mock(async (topic: string, payload: Record<string, unknown>) => {
  publishCalls.push([topic, payload]);
});

mock.module("../nats.js", () => ({
  getNats: () => {
    throw new Error("not used in this test");
  },
  isExplicitConnect: () => false,
  publish: publishMock,
  nats: {
    emit: mock(async () => {}),
    subscribe: async function* () {},
    close: mock(async () => {}),
  },
}));

mock.module("./session-stream.js", () => ({
  ...actualSessionStreamModule,
  publishSessionPrompt: mock(async () => {}),
}));

mock.module("../slash/index.js", () => ({
  handleSlashCommand: mock(async () => false),
}));

mock.module("../router/index.js", () => ({
  ...actualRouterIndexModule,
  expandHome: (cwd: string) => cwd,
  resolveRoute: () => null,
}));

mock.module("../config-store.js", () => ({
  configStore: {
    getConfig: () => configValue,
  },
}));

mock.module("../contacts.js", () => ({
  ...actualContactsModule,
  isContactAllowedForAgent: () => true,
  saveAccountPending: () => false,
  getContactName: () => undefined,
  getContact: () => null,
}));

const capturedLogger = {
  info: (message: string, meta?: Record<string, unknown>) => {
    infoCalls.push([message, meta]);
  },
  error: (message: string, meta?: Record<string, unknown>) => {
    errorCalls.push([message, meta]);
  },
  warn: (message: string, meta?: Record<string, unknown>) => {
    warnCalls.push([message, meta]);
  },
  debug: (message: string, meta?: Record<string, unknown>) => {
    debugCalls.push([message, meta]);
  },
};

const loggerChildSpy = spyOn(logger, "child").mockImplementation(() => capturedLogger as never);

// Spread the real module: a partial mock leaks to later files in the same process and breaks any import
// of an export it left out (MAX_MEDIA_BYTES broke the CLI registry in src/permissions tests).
const actualMediaModule = { ...(await import("../utils/media.js")) };
mock.module("../utils/media.js", () => ({
  ...actualMediaModule,
  fetchCachedOmniMedia: mock(async () => null),
  fetchOmniMedia: mock(async () => null),
  saveToAgentAttachments: mock(async () => null),
  MAX_AUDIO_BYTES: 16 * 1024 * 1024,
}));

mock.module("../transcribe/openai.js", () => ({
  transcribeAudio: mock(async () => ""),
}));

const { OmniConsumer } = await import("./consumer.js");

afterAll(() => {
  loggerChildSpy.mockRestore();
  mock.restore();
  // mock.restore() não desfaz mock.module: sem isso o `nats` fake vaza para
  // outros arquivos, e um spyOn(nats, "emit") + mockRestore() posterior zera o
  // mock() de emit (passa a retornar undefined e quebra `nats.emit(...).catch`).
  mock.module("../nats.js", () => actualNatsModule);
  // Same for contacts: a later file reading getContact() would get null.
  mock.module("../contacts.js", () => actualContactsModule);
});

function makeEvent(instanceId: string) {
  return {
    id: `evt-${instanceId}`,
    type: "message.received",
    payload: {
      externalId: "msg-1",
      chatId: "5511999999999@s.whatsapp.net",
      from: "5511999999999@s.whatsapp.net",
      content: {
        type: "text",
        text: "oi",
      },
    },
    metadata: {
      instanceId,
      channelType: "whatsapp-baileys",
    },
    timestamp: Date.now(),
  };
}

describe("OmniConsumer instance gating", () => {
  beforeEach(() => {
    configValue = {
      instanceToAccount: {},
      instances: {},
      agents: {},
      routes: [],
      defaultAgent: "main",
      defaultDmScope: "per-peer",
      accountAgents: {},
      ignoredOmniInstanceIds: [],
    };
    publishCalls.length = 0;
    warnCalls.length = 0;
    infoCalls.length = 0;
    debugCalls.length = 0;
    errorCalls.length = 0;
    publishMock.mockClear();
  });

  it("silences registered instances that are disabled in ravi", async () => {
    configValue = {
      ...configValue,
      instanceToAccount: { "disabled-instance": "ops" },
      instances: {
        ops: {
          name: "ops",
          channel: "whatsapp",
          dmPolicy: "open",
          groupPolicy: "open",
          enabled: false,
        },
      },
      ignoredOmniInstanceIds: [],
    };

    const consumer = new OmniConsumer({} as never, "http://omni.local", "test-key");

    await consumer["handleMessageEvent"](
      "message.received.whatsapp-baileys.disabled-instance",
      makeEvent("disabled-instance"),
    );

    expect(publishCalls).toHaveLength(0);
  });

  describe("accounts owned by a native channel", () => {
    // The gate runs before the instance's `enabled` flag is read, so a read of it proves the event got past the gate.
    // (The debug log is not a safe witness: the consumer binds its logger when the module is first imported.)
    let enabledReads = 0;

    function registeredWhatsAppAccount(channels: Record<string, Record<string, unknown>>) {
      enabledReads = 0;
      const instance = new Proxy(
        { name: "luis", channel: "whatsapp", dmPolicy: "open", groupPolicy: "open", enabled: true } as Record<
          string,
          unknown
        >,
        {
          get(target, key) {
            if (key === "enabled") enabledReads += 1;
            return target[key as string];
          },
        },
      );
      configValue = {
        ...configValue,
        instanceToAccount: { "luis-instance": "luis" },
        instances: { luis: instance },
        channels,
      } as typeof configValue;
    }

    async function receive(metadata: Record<string, unknown> = {}, messageAtMs?: number) {
      const consumer = new OmniConsumer({} as never, "http://omni.local", "test-key");
      const event = makeEvent("luis-instance");
      // The message's own instant (the provider timestamp) is what the handover decides on.
      if (messageAtMs !== undefined) {
        (event.payload as Record<string, unknown>).platformTimestamp = messageAtMs;
      }
      // Past the gate the consumer needs the whole pipeline, which this harness does not mock: only the gate matters.
      await consumer["handleMessageEvent"]("message.received.whatsapp-baileys.luis-instance", {
        ...event,
        metadata: { ...event.metadata, ...metadata },
      }).catch(() => {});
    }

    it("discards the event of a registered account whose native channel row is active", async () => {
      registeredWhatsAppAccount({ luis: { name: "luis", provider: "whatsapp", enabled: true, mode: "active" } });

      await receive();

      expect(enabledReads).toBe(0);
      expect(publishCalls).toHaveLength(0);
    });

    it("hands the account over by the message's own instant: before the switch it is still delivered here, from it on it is discarded", async () => {
      const SINCE = Date.now() - 60_000;
      registeredWhatsAppAccount({
        luis: { name: "luis", provider: "whatsapp", enabled: true, mode: "active", modeSince: SINCE },
      });

      // Sent before `mode` became `active`: the reference path still owns it (the native driver only records it).
      await receive({}, SINCE - 1);
      expect(enabledReads).toBeGreaterThan(0);

      // Sent at the switch and after it: the native channel owns it, this path discards it.
      enabledReads = 0;
      await receive({}, SINCE);
      await receive({}, SINCE + 30_000);
      expect(enabledReads).toBe(0);
      expect(publishCalls).toHaveLength(0);
    });

    it("lets the native driver's legacy bridge event through for an active account, and only that event", async () => {
      registeredWhatsAppAccount({ luis: { name: "luis", provider: "whatsapp", enabled: true, mode: "active" } });

      await receive({ nativeBridge: true });
      expect(enabledReads).toBeGreaterThan(0);

      // Anything else of the same account stays discarded: a plain event, a flag that is not the literal true.
      for (const metadata of [{}, { nativeBridge: false }, { nativeBridge: "true" }, { nativeBridge: 1 }]) {
        registeredWhatsAppAccount({ luis: { name: "luis", provider: "whatsapp", enabled: true, mode: "active" } });
        await receive(metadata);
        expect(enabledReads).toBe(0);
      }
    });

    it("keeps delivering a shadow account, a disabled row, a row of another provider and an account without a row", async () => {
      const scenarios: Array<Record<string, Record<string, unknown>>> = [
        { luis: { name: "luis", provider: "whatsapp", enabled: true, mode: "shadow" } },
        { luis: { name: "luis", provider: "whatsapp", enabled: false, mode: "active" } },
        { luis: { name: "luis", provider: "slack", enabled: true, mode: "active" } },
        {},
      ];
      for (const channels of scenarios) {
        registeredWhatsAppAccount(channels);

        await receive();

        expect(enabledReads).toBeGreaterThan(0);
      }
    });
  });

  it("still warns and emits for unknown unregistered instances", async () => {
    const consumer = new OmniConsumer({} as never, "http://omni.local", "test-key");

    await consumer["handleMessageEvent"](
      "message.received.whatsapp-baileys.unregistered-instance",
      makeEvent("unregistered-instance"),
    );

    expect(publishCalls).toHaveLength(1);
    expect(publishCalls[0]).toEqual([
      "ravi.instances.unregistered",
      expect.objectContaining({
        instanceId: "unregistered-instance",
        channelType: "whatsapp-baileys",
        subject: "message.received.whatsapp-baileys.unregistered-instance",
      }),
    ]);
  });

  it("silences unknown unregistered instances explicitly ignored in ravi", async () => {
    configValue = {
      ...configValue,
      ignoredOmniInstanceIds: ["ignored-instance"],
    };
    const consumer = new OmniConsumer({} as never, "http://omni.local", "test-key");

    await consumer["handleMessageEvent"](
      "message.received.whatsapp-baileys.ignored-instance",
      makeEvent("ignored-instance"),
    );

    expect(publishCalls).toHaveLength(0);
  });

  it("times out cleanly without touching consumer APIs when the stream is still missing", async () => {
    const consumer = new OmniConsumer({} as never, "http://omni.local", "test-key");
    consumer["running"] = true;
    consumer["delay"] = async () => {};

    const originalNow = Date.now;
    let now = 1_000;
    Date.now = () => {
      const value = now;
      now += 1_000;
      return value;
    };

    const consumersInfo = mock(async () => ({}));
    const consumersAdd = mock(async () => ({}));
    const jsm = {
      streams: {
        info: mock(async () => {
          throw new Error("stream not found");
        }),
      },
      consumers: {
        info: consumersInfo,
        add: consumersAdd,
      },
    } as never;

    try {
      const ready = await consumer["ensureConsumer"](jsm, "MESSAGE", "ravi-messages", "message.received.>", 1_500);
      expect(ready).toBe(false);
    } finally {
      Date.now = originalNow;
    }

    expect(consumersInfo).not.toHaveBeenCalled();
    expect(consumersAdd).not.toHaveBeenCalled();
  });

  it("does not call consumers.get when ensureConsumer says the stream is not ready", async () => {
    const consumer = new OmniConsumer({} as never, "http://omni.local", "test-key");
    consumer["running"] = true;
    consumer["jsm"] = {} as never;
    consumer["ensureConsumer"] = mock(async () => {
      consumer["running"] = false;
      return false;
    });
    consumer["delay"] = async () => {};

    const getConsumer = mock(async () => ({
      consume: async function* () {},
    }));
    const js = {
      consumers: {
        get: getConsumer,
      },
    } as never;

    await consumer["consumeLoop"](js, "MESSAGE", "ravi-messages", "message.received.>", async () => {});

    expect(getConsumer).not.toHaveBeenCalled();
  });
});
