import { describe, expect, it, mock } from "bun:test";
import { readFile } from "node:fs/promises";
import { WhatsAppTransportError } from "../whatsapp/transport/port.js";
import { CredentialBrokerError } from "../../credentials/errors.js";
import type { ChannelConfig } from "../../router/router-db.js";
import {
  CHANNEL_BACKEND_PROTOCOL,
  CHANNEL_BACKEND_SCHEMA_VERSION,
  ChannelOutputEnvelopeSchema,
  channelOutputSinks,
  type ChannelIngressRequest,
  type ChannelIngressResult,
} from "../backend.js";
import {
  NATIVE_CHANNEL_DRIVER_MODULES_ENV,
  NATIVE_CHANNEL_DRIVER_PROTOCOL,
  NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
  NativeChannelDriverContractError,
  NativeChannelDriverDescriptorSchema,
  NativeChannelDriverManager,
  NativeChannelDriverModuleConfigSchema,
  NativeChannelDriverRegistry,
  NativeChannelRuntimeDescriptorSchema,
  loadNativeChannelDriverModules,
  parseNativeChannelDriverModuleConfigs,
  type NativeChannelDriver,
  type NativeChannelDriverCapability,
  type NativeChannelDriverDescriptor,
  type NativeChannelDriverHost,
  type NativeChannelDriverModuleConfig,
  type NativeChannelDriverRuntime,
  type NativeInboundChannelActionRequest,
  type NativeChannelRuntimeDescriptor,
} from "./driver.js";
import { createNativeChannelDriverHostLease, type NativeChannelDriverHostLease } from "./host.js";

const generatedFixtureDirectory = new URL(
  "../../../packages/ravi-os-sdk/src/__tests__/fixtures/native-channel-driver/",
  import.meta.url,
);

async function generatedFixture<T>(name: string): Promise<T> {
  return JSON.parse(await readFile(new URL(name, generatedFixtureDirectory), "utf8")) as T;
}

function channel(name = "example-channel-a", provider = "example"): ChannelConfig {
  return {
    name,
    provider,
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  };
}

function ingressRequest(): ChannelIngressRequest {
  return {
    protocol: CHANNEL_BACKEND_PROTOCOL,
    schemaVersion: CHANNEL_BACKEND_SCHEMA_VERSION,
    requestId: "request-1",
    idempotencyKey: "idempotency-1",
    localActorId: "actor-1",
    channelInstanceId: "example-channel-a",
    agentId: "agent-1",
    external: {
      channelKind: "example",
      connectionId: "connection-1",
      conversationId: "conversation-1",
      senderId: "sender-1",
      messageId: "external-message-1",
    },
    content: [{ type: "text", text: "hello" }],
    receivedAt: "2026-07-24T18:00:00.000Z",
  };
}

function ingressResult(request = ingressRequest()): ChannelIngressResult {
  return {
    protocol: CHANNEL_BACKEND_PROTOCOL,
    schemaVersion: CHANNEL_BACKEND_SCHEMA_VERSION,
    requestId: request.requestId,
    disposition: "accepted",
    binding: {
      channelInstanceId: request.channelInstanceId,
      agentId: request.agentId,
      chatId: "chat-1",
      messageId: "message-1",
      sessionId: "session-1",
      turnId: "turn-1",
    },
    acceptedAt: "2026-07-24T18:00:00.000Z",
  };
}

function hostLease(overrides: Partial<NativeChannelDriverHost> = {}): NativeChannelDriverHostLease {
  const host: NativeChannelDriverHost = {
    ingress: mock(async (request) => ingressResult(request)),
    interrupt: mock(async (request) => ({
      protocol: "ravi.channel.runtime-events" as const,
      schemaVersion: 1 as const,
      requestId: request.requestId,
      disposition: "requested" as const,
      acceptedAt: request.requestedAt,
    })),
    readback: mock(async (request) => ({
      protocol: "ravi.channel.runtime-events" as const,
      schemaVersion: 1 as const,
      requestId: request.requestId,
      binding: request.binding,
      state: "running" as const,
      lastSequence: 1,
      observedAt: "2026-07-24T18:00:00.000Z",
    })),
    registerOutputSink: mock(() => () => {}),
    registerRuntimeEventSink: mock(() => () => {}),
    ...overrides,
  };
  return { host, dispose: mock(() => {}) };
}

function fullDriver(
  options: {
    health?: () => unknown;
    runtimeProvider?: string;
    runtimeCapabilities?: NativeChannelDriverCapability[];
  } = {},
): NativeChannelDriver {
  const delivery = {
    channelId: "example",
    supports: mock(() => true),
    deliverText: mock(async () => ({ provider: "example", platformMessageId: "outbound-1" })),
  };
  const actions = {
    channelId: "example",
    supports: mock(() => true),
    executeChatAction: mock(async () => ({ provider: "example", platformMessageId: "outbound-1" })),
  };
  const presence = {
    channelId: "example",
    supports: mock(() => true),
    sendPresence: mock(async () => ({ provider: "example", status: "active" as const })),
  };
  return {
    descriptor: {
      protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
      schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
      driverId: "example.native",
      provider: "example",
      capabilities: ["inbound", "text_delivery", "chat_actions", "presence"],
    },
    createRuntime(context) {
      return {
        descriptor: {
          protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
          schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
          driverId: "example.native",
          provider: options.runtimeProvider ?? "example",
          runtimeId: "example-runtime-a",
          channelInstanceId: context.channel.name,
          capabilities: options.runtimeCapabilities ?? ["inbound", "text_delivery", "chat_actions", "presence"],
        },
        delivery,
        actions,
        presence,
        async start() {
          await context.host.ingress(ingressRequest());
        },
        stop: mock(async () => {}),
        health: (options.health ?? (() => ({ status: "connected", connectedAt: 1 }))) as () => never,
      };
    },
  };
}

function mediaDriver(options: { declare?: boolean; surface?: boolean } = {}): NativeChannelDriver {
  const base = fullDriver();
  const declare = options.declare ?? true;
  const withMedia = (capabilities: readonly NativeChannelDriverCapability[]) =>
    declare ? [...capabilities, "media_delivery" as const] : [...capabilities];
  return {
    descriptor: { ...base.descriptor, capabilities: withMedia(base.descriptor.capabilities) },
    async createRuntime(context) {
      const runtime = await base.createRuntime(context);
      return {
        ...runtime,
        descriptor: { ...runtime.descriptor, capabilities: withMedia(runtime.descriptor.capabilities) },
        ...(options.surface === false
          ? {}
          : {
              media: {
                channelId: "example",
                supports: mock(() => true),
                deliverMedia: mock(async () => ({ provider: "example" })),
              },
            }),
      };
    },
  };
}

function inboundActionDriver(
  options: { includeHandler?: boolean; supports?: boolean; driverActions?: string[]; runtimeActions?: string[] } = {},
): NativeChannelDriver {
  const base = fullDriver();
  const driverActions = options.driverActions ?? ["account.connect"];
  const runtimeActions = options.runtimeActions ?? driverActions;
  return {
    descriptor: {
      ...base.descriptor,
      capabilities: [...base.descriptor.capabilities, "inbound_actions"],
      inboundActions: driverActions,
    },
    async createRuntime(context) {
      const runtime = await base.createRuntime(context);
      return {
        ...runtime,
        descriptor: {
          ...runtime.descriptor,
          capabilities: [...runtime.descriptor.capabilities, "inbound_actions"],
          inboundActions: runtimeActions,
        },
        ...(options.includeHandler === false
          ? {}
          : {
              inboundActions: {
                supports: mock(() => options.supports ?? true),
                handle: mock(async (request: NativeInboundChannelActionRequest) => ({
                  protocol: request.protocol,
                  schemaVersion: request.schemaVersion,
                  requestId: request.requestId,
                  disposition: "handled" as const,
                  text: "Action completed.",
                  completedAt: "2026-07-24T18:00:02.000Z",
                })),
              },
            }),
      };
    },
  };
}

function controlDriver(controls: unknown): NativeChannelDriver {
  const base = fullDriver();
  return {
    descriptor: base.descriptor,
    async createRuntime(context) {
      const runtime = await base.createRuntime(context);
      return { ...runtime, ...(controls === undefined ? {} : { controls }) } as NativeChannelDriverRuntime;
    },
  };
}

describe("native channel driver contract", () => {
  it("parses the generated module, driver, and runtime descriptors", async () => {
    const moduleConfig = await generatedFixture<NativeChannelDriverModuleConfig>("module-config.json");
    const driverDescriptor = await generatedFixture<NativeChannelDriverDescriptor>("driver-descriptor.json");
    const runtimeDescriptor = await generatedFixture<NativeChannelRuntimeDescriptor>("runtime-descriptor.json");

    expect(NativeChannelDriverModuleConfigSchema.parse(moduleConfig)).toEqual(moduleConfig);
    expect(NativeChannelDriverDescriptorSchema.parse(driverDescriptor)).toEqual(driverDescriptor);
    expect(NativeChannelRuntimeDescriptorSchema.parse(runtimeDescriptor)).toEqual(runtimeDescriptor);
  });

  it("loads only an explicitly declared local module with the named export", async () => {
    const moduleSpecifier = new URL("./__fixtures__/example-driver.ts", import.meta.url).href;
    const configs = parseNativeChannelDriverModuleConfigs(
      JSON.stringify([
        {
          protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
          schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
          provider: "example",
          moduleSpecifier,
        },
      ]),
    );
    const registry = new NativeChannelDriverRegistry();

    const loaded = await loadNativeChannelDriverModules(configs, registry);

    expect(loaded).toEqual({ loadedProviders: ["example"], failures: [] });
    expect(registry.get("example")?.descriptor.driverId).toBe("example.native");
    expect(NATIVE_CHANNEL_DRIVER_MODULES_ENV).toBe("RAVI_NATIVE_CHANNEL_DRIVERS");
  });

  it("requires module, driver, and runtime action declarations to agree", async () => {
    const driver = inboundActionDriver();
    const matchingRegistry = new NativeChannelDriverRegistry();
    const matching = await loadNativeChannelDriverModules(
      [
        {
          protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
          schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
          provider: "example",
          moduleSpecifier: "@example/driver",
          inboundActions: ["account.connect"],
        },
      ],
      matchingRegistry,
      async () => ({ nativeChannelDriver: driver }),
    );
    expect(matching).toEqual({ loadedProviders: ["example"], failures: [] });

    const mismatchedRegistry = new NativeChannelDriverRegistry();
    const mismatched = await loadNativeChannelDriverModules(
      [
        {
          protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
          schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
          provider: "example",
          moduleSpecifier: "@example/driver",
        },
      ],
      mismatchedRegistry,
      async () => ({ nativeChannelDriver: driver }),
    );
    expect(mismatched).toEqual({
      loadedProviders: [],
      failures: [{ provider: "example", reason: "invalid_module_export" }],
    });
  });

  it("rejects remote, inferred, duplicate, and incompatible module declarations", async () => {
    expect(() =>
      parseNativeChannelDriverModuleConfigs(
        JSON.stringify([
          {
            protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
            schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
            provider: "example",
            moduleSpecifier: "https://example.test/driver.js",
          },
        ]),
      ),
    ).toThrow("invalid_driver_configuration");
    expect(() =>
      parseNativeChannelDriverModuleConfigs(
        JSON.stringify([
          {
            protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
            schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
            provider: "example",
            moduleSpecifier: "@example/driver",
          },
          {
            protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
            schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
            provider: "example",
            moduleSpecifier: "@example/other-driver",
          },
        ]),
      ),
    ).toThrow("duplicate_provider");

    const importer = mock(async () => ({
      nativeChannelDriver: {
        descriptor: {
          protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
          schemaVersion: 2,
          driverId: "example.native",
          provider: "example",
          capabilities: ["inbound"],
        },
        createRuntime() {},
      },
    }));
    const registry = new NativeChannelDriverRegistry();
    const result = await loadNativeChannelDriverModules(
      [
        {
          protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
          schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
          provider: "example",
          moduleSpecifier: "@example/driver",
        },
      ],
      registry,
      importer,
    );
    expect(result.failures).toEqual([{ provider: "example", reason: "incompatible_abi" }]);
    expect(registry.get("example")).toBeUndefined();
  });

  it("hands the channel row's mode to the runtime, and nothing when the row has none", async () => {
    const contexts: Array<{ name: string; mode?: string }> = [];
    const registry = new NativeChannelDriverRegistry();
    const base = fullDriver();
    registry.register({
      ...base,
      async createRuntime(context) {
        contexts.push(context.channel as { name: string; mode?: string });
        return base.createRuntime(context);
      },
    });
    const manager = new NativeChannelDriverManager({
      channels: {
        "example-shadow": { ...channel(), name: "example-shadow", mode: "shadow" } as ChannelConfig,
        "example-plain": { ...channel(), name: "example-plain" },
      },
      registry,
      createHostLease: () => hostLease(),
    });

    await manager.start();

    expect(Object.fromEntries(contexts.map((context) => [context.name, context.mode]))).toEqual({
      "example-shadow": "shadow",
      "example-plain": undefined,
    });
    await manager.stop();
  });

  it("does not derive or import a module for an unregistered provider", async () => {
    const registry = new NativeChannelDriverRegistry();
    const lease = hostLease();
    const manager = new NativeChannelDriverManager({
      channels: { "example-channel-a": channel() },
      registry,
      createHostLease: () => lease,
    });

    await manager.start();

    expect(manager.health()).toEqual([
      {
        id: "example:example-channel-a",
        channelId: "example",
        status: "failed",
        reason: "driver_not_registered",
      },
    ]);
    expect(lease.dispose).not.toHaveBeenCalled();
  });

  it("runs ingress, delivery, lifecycle, and content-free health through one provider-neutral manager", async () => {
    const registry = new NativeChannelDriverRegistry();
    const driver = fullDriver();
    registry.register(driver);
    const lease = hostLease();
    const manager = new NativeChannelDriverManager({
      channels: { "example-channel-a": channel() },
      registry,
      createHostLease: () => lease,
    });

    await manager.start();

    expect(lease.host.ingress).toHaveBeenCalledWith(ingressRequest());
    expect(manager.deliveries()).toHaveLength(1);
    await expect(
      manager.deliveries()[0]!.deliverText({
        sessionName: "agent:example:main",
        idempotencyKey: "outbound-key-1",
        target: {
          channel: "example",
          accountId: "example-channel-a",
          chatId: "conversation-1",
        },
        text: "world",
      }),
    ).resolves.toMatchObject({ provider: "example", platformMessageId: "outbound-1" });
    expect(manager.actionDeliveries()).toHaveLength(1);
    expect(manager.presenceDeliveries()).toHaveLength(1);
    expect(manager.health()).toEqual([
      {
        id: "example:example-channel-a:example-runtime-a",
        channelId: "example",
        status: "connected",
        connectedAt: 1,
      },
    ]);

    await manager.stop();
    expect(lease.dispose).toHaveBeenCalledTimes(1);
    expect(manager.health()).toEqual([
      {
        id: "example:example-channel-a:example-runtime-a",
        channelId: "example",
        status: "disconnected",
      },
    ]);
  });

  it("strict drain propagates adapter failure and retains its lease", async () => {
    const registry = new NativeChannelDriverRegistry();
    const driver = fullDriver();
    const create = driver.createRuntime.bind(driver);
    driver.createRuntime = async (context) => ({
      ...(await create(context)),
      stop: async () => {
        throw new Error("pending receipt");
      },
    });
    registry.register(driver);
    const lease = hostLease();
    const manager = new NativeChannelDriverManager({
      channels: { "example-channel-a": channel() },
      registry,
      createHostLease: () => lease,
    });
    await manager.start();
    await expect(manager.stop({ requireDrain: true })).rejects.toThrow("NATIVE_CHANNEL_DRAIN_UNPROVEN");
    expect(lease.dispose).not.toHaveBeenCalled();
    expect(manager.health()[0]).toMatchObject({ status: "failed", reason: "stop_failed" });
  });

  it.each(["create", "start"] as const)(
    "drain waits for suspended runtime %s and cleanup without starting another channel",
    async (stage) => {
      let entered!: () => void;
      const pending = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let resume!: () => void;
      const release = new Promise<void>((resolve) => {
        resume = resolve;
      });
      let cleanupEntered!: () => void;
      const cleaning = new Promise<void>((resolve) => {
        cleanupEntered = resolve;
      });
      let finishCleanup!: () => void;
      const cleanup = new Promise<void>((resolve) => {
        finishCleanup = resolve;
      });
      const registry = new NativeChannelDriverRegistry();
      const driver = fullDriver();
      const create = driver.createRuntime.bind(driver);
      const start = mock(async () => {
        if (stage === "start") {
          entered();
          await release;
        }
      });
      const stop = mock(async () => {
        cleanupEntered();
        await cleanup;
      });
      const createRuntime = mock<typeof driver.createRuntime>(async (context) => {
        if (stage === "create") {
          entered();
          await release;
        }
        return { ...(await create(context)), start, stop };
      });
      driver.createRuntime = createRuntime;
      registry.register(driver);
      const lease = hostLease();
      const manager = new NativeChannelDriverManager({
        channels: { a: channel("a"), b: channel("b") },
        registry,
        createHostLease: () => lease,
      });
      const starting = manager.start();
      await pending;
      let stopped = false;
      const stopping = manager.stop({ requireDrain: true }).then(() => {
        stopped = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(stopped).toBe(false);
      resume();
      await starting;
      await cleaning;
      expect(stopped).toBe(false);
      expect(start).toHaveBeenCalledTimes(stage === "create" ? 0 : 1);
      expect(createRuntime).toHaveBeenCalledTimes(1);
      expect(lease.dispose).not.toHaveBeenCalled();
      finishCleanup();
      await stopping;
      expect(stop).toHaveBeenCalledTimes(1);
      expect(lease.dispose).toHaveBeenCalledTimes(1);
      expect(manager.deliveries()).toEqual([]);
      await expect(manager.start()).rejects.toThrow("WORK_DRAIN_ADMISSION_CLOSED");
    },
  );

  it("strict partial drain removes stopped runtimes and retries only the retained failure", async () => {
    const registry = new NativeChannelDriverRegistry();
    const driver = fullDriver();
    const create = driver.createRuntime.bind(driver);
    const stopA = mock(async () => {});
    const stopB = mock<() => Promise<void>>(async () => {
      throw new Error("unpersisted receipt B");
    });
    let deliveryB: Awaited<ReturnType<typeof create>>["delivery"];
    driver.createRuntime = async (context) => {
      const runtime = await create(context);
      const delivery = { ...runtime.delivery!, deliverText: mock(async () => ({ provider: "example" })) };
      if (context.channel.name === "b") deliveryB = delivery;
      return { ...runtime, delivery, stop: context.channel.name === "a" ? stopA : stopB };
    };
    registry.register(driver);
    const leaseA = hostLease();
    const leaseB = hostLease();
    const manager = new NativeChannelDriverManager({
      channels: { a: channel("a"), b: channel("b") },
      registry,
      createHostLease: (configured) => (configured.name === "a" ? leaseA : leaseB),
    });
    await manager.start();
    await expect(manager.stop({ requireDrain: true })).rejects.toThrow("NATIVE_CHANNEL_DRAIN_UNPROVEN");
    expect(leaseA.dispose).toHaveBeenCalledTimes(1);
    expect(leaseB.dispose).not.toHaveBeenCalled();
    expect(manager.deliveries()).toEqual([deliveryB!]);
    expect(manager.health()).toEqual([
      { id: "example:a:example-runtime-a", channelId: "example", status: "disconnected" },
      { id: "example:b:example-runtime-a", channelId: "example", status: "failed", reason: "stop_failed" },
    ]);
    stopB.mockImplementation(async () => {});
    await manager.stop({ requireDrain: true });
    expect(stopA).toHaveBeenCalledTimes(1);
    expect(stopB).toHaveBeenCalledTimes(2);
    expect(leaseA.dispose).toHaveBeenCalledTimes(1);
    expect(leaseB.dispose).toHaveBeenCalledTimes(1);
    expect(manager.deliveries()).toEqual([]);
  });

  it("a failed startup rollback cannot certify strict drain or dispose the uncertain lease", async () => {
    const registry = new NativeChannelDriverRegistry();
    const driver = fullDriver();
    const create = driver.createRuntime.bind(driver);
    driver.createRuntime = async (context) => ({
      ...(await create(context)),
      start: async () => {
        throw new Error("startup failed");
      },
      stop: async () => {
        throw new Error("startup rollback failed");
      },
    });
    registry.register(driver);
    const lease = hostLease();
    const manager = new NativeChannelDriverManager({
      channels: { a: channel("a") },
      registry,
      createHostLease: () => lease,
    });
    await manager.start();
    await expect(manager.stop({ requireDrain: true })).rejects.toThrow("NATIVE_CHANNEL_DRAIN_UNPROVEN");
    expect(lease.dispose).not.toHaveBeenCalled();
  });

  it("exposes only validated native inbound action handlers", async () => {
    const registry = new NativeChannelDriverRegistry();
    registry.register(inboundActionDriver());
    const manager = new NativeChannelDriverManager({
      channels: { "example-channel-a": channel() },
      registry,
      createHostLease: () => hostLease(),
    });

    await manager.start();

    expect(manager.inboundActionHandlers()).toHaveLength(1);
    expect(manager.health()[0]).toMatchObject({ status: "connected" });
    await manager.stop();
  });

  it("fails closed on missing, unsupported, and mismatched inbound action surfaces", async () => {
    const cases: Array<{ driver: NativeChannelDriver; reason: string }> = [
      {
        driver: inboundActionDriver({ includeHandler: false }),
        reason: "runtime_surface_mismatch",
      },
      {
        driver: inboundActionDriver({ supports: false }),
        reason: "runtime_surface_mismatch",
      },
      {
        driver: inboundActionDriver({ runtimeActions: ["workspace.open"] }),
        reason: "runtime_capability_mismatch",
      },
    ];

    for (const testCase of cases) {
      const registry = new NativeChannelDriverRegistry();
      registry.register(testCase.driver);
      const manager = new NativeChannelDriverManager({
        channels: { "example-channel-a": channel() },
        registry,
        createHostLease: () => hostLease(),
      });

      await manager.start();

      expect(manager.inboundActionHandlers()).toEqual([]);
      expect(manager.health()[0]).toMatchObject({
        status: "failed",
        reason: testCase.reason,
      });
    }
  });

  it("exposes control routes keyed by channel instance only for runtimes that declare controls", async () => {
    const withControls = new NativeChannelDriverRegistry();
    withControls.register(controlDriver({ supports: () => true, handle: async () => ({}) }));
    const managerWith = new NativeChannelDriverManager({
      channels: { "example-channel-a": channel() },
      registry: withControls,
      createHostLease: () => hostLease(),
    });
    await managerWith.start();
    expect(managerWith.controlRoutes().map((route) => route.channel)).toEqual(["example-channel-a"]);
    expect(managerWith.health()[0]).toMatchObject({ status: "connected" });
    await managerWith.stop();

    const without = new NativeChannelDriverRegistry();
    without.register(controlDriver(undefined));
    const managerWithout = new NativeChannelDriverManager({
      channels: { "example-channel-a": channel() },
      registry: without,
      createHostLease: () => hostLease(),
    });
    await managerWithout.start();
    expect(managerWithout.controlRoutes()).toEqual([]);
    expect(managerWithout.health()[0]).toMatchObject({ status: "connected" });
    await managerWithout.stop();
  });

  it("fails closed on a malformed controls surface", async () => {
    for (const controls of [
      null,
      "nope",
      { supports: () => true },
      { handle: async () => ({}) },
      { supports: 1, handle: 2 },
    ]) {
      const registry = new NativeChannelDriverRegistry();
      registry.register(controlDriver(controls));
      const manager = new NativeChannelDriverManager({
        channels: { "example-channel-a": channel() },
        registry,
        createHostLease: () => hostLease(),
      });
      await manager.start();
      expect(manager.controlRoutes()).toEqual([]);
      expect(manager.health()[0]).toMatchObject({ status: "failed", reason: "runtime_surface_mismatch" });
    }
  });

  it("exposes a media delivery surface only when the driver declares media_delivery", async () => {
    const registry = new NativeChannelDriverRegistry();
    registry.register(mediaDriver());
    const manager = new NativeChannelDriverManager({
      channels: { "example-channel-a": channel() },
      registry,
      createHostLease: () => hostLease(),
    });

    await manager.start();

    expect(manager.mediaDeliveries()).toHaveLength(1);
    expect(manager.health()[0]).toMatchObject({ status: "connected" });
    await manager.stop();
  });

  it("fails closed when media_delivery is declared without its surface, or the surface without the declaration", async () => {
    const cases: Array<NativeChannelDriver> = [mediaDriver({ surface: false }), mediaDriver({ declare: false })];

    for (const driver of cases) {
      const registry = new NativeChannelDriverRegistry();
      registry.register(driver);
      const manager = new NativeChannelDriverManager({
        channels: { "example-channel-a": channel() },
        registry,
        createHostLease: () => hostLease(),
      });

      await manager.start();

      expect(manager.mediaDeliveries()).toEqual([]);
      expect(manager.health()[0]).toMatchObject({ status: "failed", reason: "runtime_surface_mismatch" });
    }
  });

  it("fails closed on provider, capability, surface, and health mismatches", async () => {
    const cases: Array<{ driver: NativeChannelDriver; reason: string }> = [
      { driver: fullDriver({ runtimeProvider: "other" }), reason: "runtime_descriptor_invalid" },
      {
        driver: fullDriver({ runtimeCapabilities: ["inbound", "text_delivery"] }),
        reason: "runtime_surface_mismatch",
      },
    ];
    for (const testCase of cases) {
      const registry = new NativeChannelDriverRegistry();
      registry.register(testCase.driver);
      const manager = new NativeChannelDriverManager({
        channels: { "example-channel-a": channel() },
        registry,
        createHostLease: () => hostLease(),
      });
      await manager.start();
      expect(manager.health()[0]).toMatchObject({ status: "failed", reason: testCase.reason });
    }

    const registry = new NativeChannelDriverRegistry();
    registry.register(
      fullDriver({
        health: () => ({
          status: "failed",
          reason: "sensitive runtime detail",
          payload: "sensitive-runtime-detail",
        }),
      }),
    );
    const manager = new NativeChannelDriverManager({
      channels: { "example-channel-a": channel() },
      registry,
      createHostLease: () => hostLease(),
    });
    await manager.start();
    expect(manager.health()[0]).toMatchObject({ status: "failed", reason: "health_invalid" });
    expect(JSON.stringify(manager.health())).not.toContain("sensitive-runtime-detail");
  });

  it("keeps module loader failures stable and free of thrown details", async () => {
    const registry = new NativeChannelDriverRegistry();
    const result = await loadNativeChannelDriverModules(
      [
        {
          protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
          schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
          provider: "example",
          moduleSpecifier: "@example/driver",
        },
      ],
      registry,
      async () => {
        throw new Error("sensitive-module-detail");
      },
    );

    expect(result).toEqual({
      loadedProviders: [],
      failures: [{ provider: "example", reason: "module_load_failed" }],
    });
    expect(JSON.stringify(result)).not.toContain("sensitive-module-detail");
  });

  it("stops runtimes in reverse order and cleans up a partially started runtime", async () => {
    const lifecycle: string[] = [];
    const registry = new NativeChannelDriverRegistry();
    registry.register({
      descriptor: {
        protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
        schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
        driverId: "example.native",
        provider: "example",
        capabilities: ["inbound"],
      },
      createRuntime(context) {
        return {
          descriptor: {
            protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
            schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
            driverId: "example.native",
            provider: "example",
            runtimeId: context.channel.name,
            channelInstanceId: context.channel.name,
            capabilities: ["inbound"],
          },
          start() {
            lifecycle.push(`start:${context.channel.name}`);
            if (context.channel.name === "example-c") {
              throw new Error("sensitive-startup-detail");
            }
          },
          stop() {
            lifecycle.push(`stop:${context.channel.name}`);
          },
          health: () => ({ status: "connected" }),
        };
      },
    });
    const failedLease = hostLease();
    const manager = new NativeChannelDriverManager({
      channels: {
        "example-a": channel("example-a"),
        "example-b": channel("example-b"),
        "example-c": channel("example-c"),
      },
      registry,
      createHostLease: (configured) => (configured.name === "example-c" ? failedLease : hostLease()),
    });

    await manager.start();
    expect(manager.health()).toContainEqual({
      id: "example:example-c",
      channelId: "example",
      status: "failed",
      reason: "startup_failed",
    });
    expect(JSON.stringify(manager.health())).not.toContain("sensitive-startup-detail");
    expect(lifecycle).toEqual(["start:example-a", "start:example-b", "start:example-c", "stop:example-c"]);
    expect(failedLease.dispose).toHaveBeenCalledTimes(1);

    await manager.stop();
    expect(lifecycle).toEqual([
      "start:example-a",
      "start:example-b",
      "start:example-c",
      "stop:example-c",
      "stop:example-b",
      "stop:example-a",
    ]);
  });

  it.each([
    [
      "an error that offers a stable startup code",
      Object.assign(new Error("sensitive-path /tmp/x"), { startupDetail: "sidecar_not_found" }),
      "sidecar_not_found",
    ],
    [
      "an error whose code is not snake_case",
      Object.assign(new Error("boom"), { startupDetail: "Contains a Message: /tmp/secret" }),
      undefined,
    ],
    ["a plain error", new Error("sensitive-startup-detail"), undefined],
  ])("shows %s as the startup failure detail", async (_label, thrown, expected) => {
    const registry = new NativeChannelDriverRegistry();
    registry.register({
      descriptor: {
        protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
        schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
        driverId: "example.native",
        provider: "example",
        capabilities: ["inbound"],
      },
      createRuntime(context) {
        return {
          descriptor: {
            protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
            schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
            driverId: "example.native",
            provider: "example",
            runtimeId: context.channel.name,
            channelInstanceId: context.channel.name,
            capabilities: ["inbound"],
          },
          start() {
            throw thrown;
          },
          stop() {},
          health: () => ({ status: "connected" }),
        };
      },
    });
    const manager = new NativeChannelDriverManager({
      channels: { "example-a": channel("example-a") },
      registry,
      createHostLease: () => hostLease(),
    });
    await manager.start();
    const health = manager.health();
    expect(health).toContainEqual({
      id: "example:example-a",
      channelId: "example",
      status: "failed",
      reason: "startup_failed",
      ...(expected ? { detail: expected } : {}),
    });
    expect(JSON.stringify(health)).not.toContain("/tmp/");
    expect(JSON.stringify(health)).not.toContain("sensitive-startup-detail");
  });

  it("shows the code of a real WhatsAppTransportError (a getter on the prototype) in the host health", async () => {
    const registry = new NativeChannelDriverRegistry();
    registry.register({
      descriptor: {
        protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
        schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
        driverId: "example.native",
        provider: "example",
        capabilities: ["inbound"],
      },
      createRuntime(context) {
        return {
          descriptor: {
            protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
            schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
            driverId: "example.native",
            provider: "example",
            runtimeId: context.channel.name,
            channelInstanceId: context.channel.name,
            capabilities: ["inbound"],
          },
          start() {
            throw new WhatsAppTransportError("sidecar_binary_not_found", "sensitive /secret/path", false);
          },
          stop() {},
          health: () => ({ status: "connected" }),
        };
      },
    });
    const manager = new NativeChannelDriverManager({
      channels: { "example-a": channel("example-a") },
      registry,
      createHostLease: () => hostLease(),
    });
    await manager.start();
    expect(manager.health()).toContainEqual({
      id: "example:example-a",
      channelId: "example",
      status: "failed",
      reason: "startup_failed",
      detail: "sidecar_binary_not_found",
    });
    expect(JSON.stringify(manager.health())).not.toContain("/secret/path");
  });

  it("reports a missing connection as missing_credentials and a backend failure as startup_failed, codes only", async () => {
    const registry = new NativeChannelDriverRegistry();
    registry.register({
      descriptor: {
        protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
        schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
        driverId: "example.native",
        provider: "example",
        capabilities: ["inbound"],
      },
      createRuntime(context) {
        if (context.channel.name === "example-missing") {
          throw new CredentialBrokerError("connection_not_found", "Connection not found: example:sensitive-name");
        }
        if (context.channel.name === "example-backend") {
          throw new CredentialBrokerError("backend_unavailable", "VAULT_ADDR and VAULT_TOKEN are required");
        }
        throw new Error("sensitive-startup-detail");
      },
    });
    const manager = new NativeChannelDriverManager({
      channels: {
        "example-backend": channel("example-backend"),
        "example-missing": channel("example-missing"),
        "example-other": channel("example-other"),
      },
      registry,
      createHostLease: () => hostLease(),
    });

    await manager.start();
    expect(manager.health()).toContainEqual({
      id: "example:example-missing",
      channelId: "example",
      status: "failed",
      reason: "missing_credentials",
      detail: "connection_not_found",
    });
    expect(manager.health()).toContainEqual({
      id: "example:example-backend",
      channelId: "example",
      status: "failed",
      reason: "startup_failed",
      detail: "backend_unavailable",
    });
    expect(manager.health()).toContainEqual({
      id: "example:example-other",
      channelId: "example",
      status: "failed",
      reason: "startup_failed",
    });
    const health = JSON.stringify(manager.health());
    expect(health).not.toContain("sensitive-name");
    expect(health).not.toContain("sensitive-startup-detail");
  });

  it("scopes registered sinks to the provider and disposes them with the runtime lease", async () => {
    const lease = createNativeChannelDriverHostLease({
      channel: channel(),
      provider: "example",
    });
    const emit = mock(async () => {});
    lease.host.registerOutputSink({ channelKind: "example", connectionId: "connection-1" }, { emit });
    const envelope = ChannelOutputEnvelopeSchema.parse({
      protocol: CHANNEL_BACKEND_PROTOCOL,
      schemaVersion: CHANNEL_BACKEND_SCHEMA_VERSION,
      outputId: "output-1",
      correlationId: "correlation-1",
      binding: ingressResult().binding,
      target: {
        channelKind: "example",
        connectionId: "connection-1",
        conversationId: "conversation-1",
      },
      kind: "assistant_message",
      content: [{ type: "text", text: "hello" }],
      emittedAt: "2026-07-24T18:00:01.000Z",
    });

    await channelOutputSinks.emit(envelope);
    expect(emit).toHaveBeenCalledWith(envelope);
    expect(() =>
      lease.host.registerOutputSink({ channelKind: "other", connectionId: "connection-2" }, { emit }),
    ).toThrow("scope_mismatch");

    lease.dispose();
    await expect(channelOutputSinks.emit(envelope)).rejects.toMatchObject({
      evidence: {
        disposition: "not_started",
        code: "SINK_UNAVAILABLE",
        operationFinished: true,
      },
    });
  });

  it("rejects duplicate driver ownership without replacing the registered driver", () => {
    const registry = new NativeChannelDriverRegistry();
    const first = fullDriver();
    registry.register(first);

    expect(() => registry.register(fullDriver())).toThrow(NativeChannelDriverContractError);
    expect(registry.get("example")).toBe(first);
  });
});
