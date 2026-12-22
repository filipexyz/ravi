import { z } from "zod";
import { isCredentialBrokerError } from "../../credentials/errors.js";
import type { ChannelConfig } from "../../router/router-db.js";
import { logger } from "../../utils/logger.js";
import {
  ChannelBackendOpaqueIdSchema,
  ChannelSafeErrorSchema,
  ChannelBackendWireKindSchema,
  type ChannelIngressRequest,
  type ChannelIngressResult,
  type ChannelOutputSink,
  type ExternalChannelIdentity,
} from "../backend.js";
import type { ChannelAdapterHealth } from "../health.js";
import type {
  ChannelInterruptRequest,
  ChannelInterruptResult,
  ChannelRuntimeEventSink,
  ChannelRuntimeReadbackRequest,
  ChannelRuntimeReadbackResult,
} from "../runtime-events.js";
import type {
  NativeChatActionDelivery,
  NativeMediaDelivery,
  NativePresenceDelivery,
  NativeTextDelivery,
} from "./types.js";
import { createNativeChannelDriverHostLease, type NativeChannelDriverHostLease } from "./host.js";

const log = logger.child("channels:native-driver");

export const NATIVE_CHANNEL_DRIVER_PROTOCOL = "ravi.channel.native-driver" as const;
export const NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION = 1 as const;
export const NATIVE_CHANNEL_DRIVER_MODULES_ENV = "RAVI_NATIVE_CHANNEL_DRIVERS" as const;
export const MAX_NATIVE_INBOUND_ACTION_IDENTITY_BYTES = 512;
export const MAX_NATIVE_INBOUND_ACTION_RESPONSE_BYTES = 4_096;
export const MAX_NATIVE_CONTROL_ARGS_BYTES = 8_192;
export const MAX_NATIVE_CONTROL_RESULT_BYTES = 16_384;

const nativeChannelTextEncoder = new TextEncoder();

function boundedNativeChannelString(maxBytes: number, label: string) {
  return z
    .string()
    .refine((value) => nativeChannelTextEncoder.encode(value).byteLength >= 1, `${label} must not be empty`)
    .refine(
      (value) => nativeChannelTextEncoder.encode(value).byteLength <= maxBytes,
      `${label} exceeds ${maxBytes} UTF-8 bytes`,
    );
}

export const NativeChannelDriverCapabilitySchema = z.enum([
  "inbound",
  "inbound_actions",
  "text_delivery",
  "chat_actions",
  "media_delivery",
  "presence",
]);

export const NativeChannelDriverCapabilitiesSchema = z
  .array(NativeChannelDriverCapabilitySchema)
  .min(1)
  .max(NativeChannelDriverCapabilitySchema.options.length)
  .refine((capabilities) => new Set(capabilities).size === capabilities.length);

export const NativeInboundChannelActionNamesSchema = z
  .array(ChannelBackendWireKindSchema)
  .max(32)
  .refine((actions) => new Set(actions).size === actions.length);

export const NativeChannelDriverModuleSpecifierSchema = z
  .string()
  .regex(/^(?:@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*|file:\/\/\/[^\u0000-\u001f\u007f]+)$/);

export const NativeChannelDriverModuleConfigSchema = z
  .object({
    protocol: z.literal(NATIVE_CHANNEL_DRIVER_PROTOCOL),
    schemaVersion: z.literal(NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION),
    provider: ChannelBackendWireKindSchema,
    moduleSpecifier: NativeChannelDriverModuleSpecifierSchema,
    inboundActions: NativeInboundChannelActionNamesSchema.optional(),
  })
  .strict();

export const NativeChannelDriverDescriptorSchema = z
  .object({
    protocol: z.literal(NATIVE_CHANNEL_DRIVER_PROTOCOL),
    schemaVersion: z.literal(NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION),
    driverId: ChannelBackendWireKindSchema,
    provider: ChannelBackendWireKindSchema,
    capabilities: NativeChannelDriverCapabilitiesSchema,
    inboundActions: NativeInboundChannelActionNamesSchema.optional(),
  })
  .superRefine(validateInboundActionDeclaration);

export const NativeChannelRuntimeDescriptorSchema = z
  .object({
    protocol: z.literal(NATIVE_CHANNEL_DRIVER_PROTOCOL),
    schemaVersion: z.literal(NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION),
    driverId: ChannelBackendWireKindSchema,
    provider: ChannelBackendWireKindSchema,
    runtimeId: ChannelBackendOpaqueIdSchema,
    channelInstanceId: ChannelBackendOpaqueIdSchema,
    capabilities: NativeChannelDriverCapabilitiesSchema,
    inboundActions: NativeInboundChannelActionNamesSchema.optional(),
  })
  .superRefine(validateInboundActionDeclaration);

function validateInboundActionDeclaration(
  value: {
    capabilities: readonly string[];
    inboundActions?: readonly string[];
  },
  context: z.RefinementCtx,
): void {
  const declared = value.capabilities.includes("inbound_actions");
  if (declared !== (value.inboundActions !== undefined && value.inboundActions.length > 0)) {
    context.addIssue({
      code: "custom",
      path: ["inboundActions"],
      message: "inbound_actions capability requires a non-empty action declaration",
    });
  }
}

export const NativeInboundChannelIdentitySchema = z
  .object({
    channelKind: ChannelBackendWireKindSchema,
    accountId: boundedNativeChannelString(
      MAX_NATIVE_INBOUND_ACTION_IDENTITY_BYTES,
      "native inbound action account identity",
    ),
    conversationId: boundedNativeChannelString(
      MAX_NATIVE_INBOUND_ACTION_IDENTITY_BYTES,
      "native inbound action conversation identity",
    ),
    senderId: boundedNativeChannelString(
      MAX_NATIVE_INBOUND_ACTION_IDENTITY_BYTES,
      "native inbound action sender identity",
    ),
    messageId: boundedNativeChannelString(
      MAX_NATIVE_INBOUND_ACTION_IDENTITY_BYTES,
      "native inbound action message identity",
    ),
  })
  .strict();

export const NativeInboundChannelActionRequestSchema = z
  .object({
    protocol: z.literal(NATIVE_CHANNEL_DRIVER_PROTOCOL),
    schemaVersion: z.literal(NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION),
    requestId: ChannelBackendOpaqueIdSchema,
    action: ChannelBackendWireKindSchema,
    hasArguments: z.boolean(),
    identity: NativeInboundChannelIdentitySchema,
    requestedAt: z.iso.datetime({ offset: true }),
  })
  .strict();

export const NativeInboundChannelActionResultSchema = z
  .object({
    protocol: z.literal(NATIVE_CHANNEL_DRIVER_PROTOCOL),
    schemaVersion: z.literal(NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION),
    requestId: ChannelBackendOpaqueIdSchema,
    disposition: z.enum(["handled", "pass"]),
    text: boundedNativeChannelString(
      MAX_NATIVE_INBOUND_ACTION_RESPONSE_BYTES,
      "native inbound action response",
    ).optional(),
    error: ChannelSafeErrorSchema.optional(),
    completedAt: z.iso.datetime({ offset: true }),
  })
  .strict()
  .superRefine((value, context) => {
    const responseFields = Number(value.text !== undefined) + Number(value.error !== undefined);
    if (
      (value.disposition === "handled" && responseFields !== 1) ||
      (value.disposition === "pass" && responseFields !== 0)
    ) {
      context.addIssue({
        code: "custom",
        path: ["disposition"],
        message: "handled actions require exactly one response; pass actions carry none",
      });
    }
  });

function boundedNativeJsonRecord(maxBytes: number, label: string) {
  return z.record(z.string(), z.unknown()).refine((value) => {
    try {
      return nativeChannelTextEncoder.encode(JSON.stringify(value)).byteLength <= maxBytes;
    } catch {
      // no-cause: a value JSON cannot serialize (cycle, BigInt) is simply not a valid payload; the schema answers false.
      return false;
    }
  }, `${label} must be plain JSON of at most ${maxBytes} bytes`);
}

/** Who asked the runner to act on a channel. Only the local operator terminal can; the runner never invents one. */
export const NativeChannelControlActorSchema = z
  .object({ kind: z.literal("operator"), source: z.literal("local-cli") })
  .strict();

export const NativeChannelControlRequestSchema = z
  .object({
    protocol: z.literal(NATIVE_CHANNEL_DRIVER_PROTOCOL),
    schemaVersion: z.literal(NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION),
    requestId: ChannelBackendOpaqueIdSchema,
    channel: ChannelBackendOpaqueIdSchema,
    action: ChannelBackendWireKindSchema,
    args: boundedNativeJsonRecord(MAX_NATIVE_CONTROL_ARGS_BYTES, "native channel control arguments"),
    actor: NativeChannelControlActorSchema,
    requestedAt: z.iso.datetime({ offset: true }),
  })
  .strict();

export const NativeChannelControlErrorSchema = z
  .object({
    code: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/, "control error codes are upper snake case"),
    retryable: z.boolean(),
    message: boundedNativeChannelString(512, "native channel control error message").optional(),
  })
  .strict();

export const NativeChannelControlResultSchema = z
  .object({
    protocol: z.literal(NATIVE_CHANNEL_DRIVER_PROTOCOL),
    schemaVersion: z.literal(NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION),
    requestId: ChannelBackendOpaqueIdSchema,
    ok: z.boolean(),
    result: boundedNativeJsonRecord(MAX_NATIVE_CONTROL_RESULT_BYTES, "native channel control result").optional(),
    error: NativeChannelControlErrorSchema.optional(),
    completedAt: z.iso.datetime({ offset: true }),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.ok && value.error !== undefined) {
      context.addIssue({ code: "custom", path: ["error"], message: "a successful control result carries no error" });
    }
    if (!value.ok && (value.error === undefined || value.result !== undefined)) {
      context.addIssue({
        code: "custom",
        path: ["ok"],
        message: "a failed control result carries exactly an error and no result",
      });
    }
  });

export const NativeChannelRuntimeHealthSchema = z.object({
  status: z.enum(["disabled", "starting", "connected", "degraded", "reconnecting", "disconnected", "failed"]),
  reason: ChannelBackendWireKindSchema.optional(),
  connectedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  lastPongAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  reconnectCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  /** Messages the line holds (answered the provider `retry`, not accepted since): count, ages and stable reasons. */
  held: z
    .object({
      count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      oldestHeldAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
      lastHeldAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
      reasons: z
        .array(
          z.object({
            reason: ChannelBackendWireKindSchema,
            count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
          }),
        )
        .max(16),
    })
    .optional(),
});

export type NativeChannelDriverCapability = z.infer<typeof NativeChannelDriverCapabilitySchema>;
export type NativeChannelDriverModuleConfig = z.infer<typeof NativeChannelDriverModuleConfigSchema>;
export type NativeChannelDriverDescriptor = z.infer<typeof NativeChannelDriverDescriptorSchema>;
export type NativeChannelRuntimeDescriptor = z.infer<typeof NativeChannelRuntimeDescriptorSchema>;
export type NativeChannelRuntimeHealth = z.infer<typeof NativeChannelRuntimeHealthSchema>;
export type NativeInboundChannelActionNames = z.infer<typeof NativeInboundChannelActionNamesSchema>;
export type NativeInboundChannelIdentity = z.infer<typeof NativeInboundChannelIdentitySchema>;
export type NativeInboundChannelActionRequest = z.infer<typeof NativeInboundChannelActionRequestSchema>;
export type NativeInboundChannelActionResult = z.infer<typeof NativeInboundChannelActionResultSchema>;
export type NativeChannelControlRequest = z.infer<typeof NativeChannelControlRequestSchema>;
export type NativeChannelControlResult = z.infer<typeof NativeChannelControlResultSchema>;

export type NativeChannelDriverFailureReason =
  | "invalid_driver_configuration"
  | "module_load_failed"
  | "invalid_module_export"
  | "incompatible_abi"
  | "provider_mismatch"
  | "duplicate_provider"
  | "duplicate_driver"
  | "driver_not_registered"
  | "invalid_channel_configuration"
  | "runtime_descriptor_invalid"
  | "runtime_capability_mismatch"
  | "runtime_surface_mismatch"
  | "missing_credentials"
  | "startup_failed"
  | "health_invalid"
  | "stop_failed";

export interface NativeChannelDriverChannelConfig {
  readonly name: string;
  readonly provider: string;
  readonly credentialConnection?: string;
  readonly defaults?: Readonly<Record<string, unknown>>;
  /**
   * The channel row's `mode` (`active` or `shadow`) as it was when the runtime started. A driver reads it once per start:
   * a change of mode applies when the channel runtime restarts. Absent reads as `active`.
   */
  readonly mode?: string;
}

export interface NativeChannelDriverHost {
  ingress(request: ChannelIngressRequest): Promise<ChannelIngressResult>;
  interrupt(request: ChannelInterruptRequest): Promise<ChannelInterruptResult>;
  readback(request: ChannelRuntimeReadbackRequest): Promise<ChannelRuntimeReadbackResult>;
  registerOutputSink(
    target: Pick<ExternalChannelIdentity, "channelKind" | "connectionId">,
    sink: ChannelOutputSink,
  ): () => void;
  registerRuntimeEventSink(
    target: Pick<ExternalChannelIdentity, "channelKind" | "connectionId">,
    sink: ChannelRuntimeEventSink,
  ): () => void;
}

export interface NativeChannelDriverContext {
  readonly channel: NativeChannelDriverChannelConfig;
  readonly host: NativeChannelDriverHost;
}

export interface NativeChannelDriverRuntime {
  readonly descriptor: NativeChannelRuntimeDescriptor;
  readonly inboundActions?: NativeInboundChannelActionHandler;
  /**
   * Operator control requests for this one channel instance (pair, status detail, group admin...). Optional and
   * action-named by the driver; the runner routes `_RAVI.channels.control` requests to the runtime whose channel name
   * matches. A driver that declares none (Slack) is untouched.
   */
  readonly controls?: NativeChannelControlHandler;
  readonly delivery?: NativeTextDelivery;
  readonly actions?: NativeChatActionDelivery;
  readonly media?: NativeMediaDelivery;
  readonly presence?: NativePresenceDelivery;
  start(): void | Promise<void>;
  stop(): void | Promise<void>;
  health(): NativeChannelRuntimeHealth;
}

export interface NativeInboundChannelActionHandler {
  supports(action: string): boolean;
  handle(
    request: NativeInboundChannelActionRequest,
  ): NativeInboundChannelActionResult | Promise<NativeInboundChannelActionResult>;
}

export interface NativeChannelControlHandler {
  supports(action: string): boolean;
  handle(request: NativeChannelControlRequest): NativeChannelControlResult | Promise<NativeChannelControlResult>;
}

/** One runtime's control handler, keyed by the channel instance name it serves. */
export interface NativeChannelControlRoute {
  readonly channel: string;
  readonly handler: NativeChannelControlHandler;
}

export interface NativeChannelDriver {
  readonly descriptor: NativeChannelDriverDescriptor;
  createRuntime(context: NativeChannelDriverContext): NativeChannelDriverRuntime | Promise<NativeChannelDriverRuntime>;
}

export interface NativeChannelDriverModule {
  readonly nativeChannelDriver: NativeChannelDriver;
}

export class NativeChannelDriverContractError extends Error {
  constructor(readonly reason: NativeChannelDriverFailureReason) {
    super(reason);
    this.name = "NativeChannelDriverContractError";
  }
}

export class NativeChannelDriverRegistry {
  private readonly driversByProvider = new Map<string, NativeChannelDriver>();
  private readonly providersByDriverId = new Map<string, string>();
  private readonly failuresByProvider = new Map<string, NativeChannelDriverFailureReason>();

  register(input: NativeChannelDriver): void {
    const descriptor = parseDriverDescriptor(input?.descriptor);
    if (typeof input.createRuntime !== "function") {
      throw new NativeChannelDriverContractError("invalid_module_export");
    }
    if (this.driversByProvider.has(descriptor.provider)) {
      throw new NativeChannelDriverContractError("duplicate_provider");
    }
    if (this.providersByDriverId.has(descriptor.driverId)) {
      throw new NativeChannelDriverContractError("duplicate_driver");
    }
    this.driversByProvider.set(descriptor.provider, input);
    this.providersByDriverId.set(descriptor.driverId, descriptor.provider);
    this.failuresByProvider.delete(descriptor.provider);
  }

  get(provider: string): NativeChannelDriver | undefined {
    return this.driversByProvider.get(provider);
  }

  recordFailure(provider: string, reason: NativeChannelDriverFailureReason): void {
    if (!this.driversByProvider.has(provider)) this.failuresByProvider.set(provider, reason);
  }

  failure(provider: string): NativeChannelDriverFailureReason | undefined {
    return this.failuresByProvider.get(provider);
  }
}

export type NativeChannelDriverImporter = (moduleSpecifier: string) => Promise<unknown>;

export interface NativeChannelDriverLoadFailure {
  readonly provider: string;
  readonly reason: NativeChannelDriverFailureReason;
}

export interface NativeChannelDriverLoadResult {
  readonly loadedProviders: readonly string[];
  readonly failures: readonly NativeChannelDriverLoadFailure[];
}

export function parseNativeChannelDriverModuleConfigs(value: string | undefined): NativeChannelDriverModuleConfig[] {
  if (!value?.trim()) return [];
  let decoded: unknown;
  try {
    decoded = JSON.parse(value);
  } catch {
    throw new NativeChannelDriverContractError("invalid_driver_configuration");
  }
  const parsed = z.array(NativeChannelDriverModuleConfigSchema).safeParse(decoded);
  if (!parsed.success) {
    throw new NativeChannelDriverContractError("invalid_driver_configuration");
  }
  const providers = new Set<string>();
  for (const config of parsed.data) {
    if (providers.has(config.provider)) {
      throw new NativeChannelDriverContractError("duplicate_provider");
    }
    providers.add(config.provider);
  }
  return parsed.data;
}

export async function loadNativeChannelDriverModules(
  configs: readonly NativeChannelDriverModuleConfig[],
  registry: NativeChannelDriverRegistry,
  importer: NativeChannelDriverImporter = (moduleSpecifier) => import(moduleSpecifier),
): Promise<NativeChannelDriverLoadResult> {
  const loadedProviders: string[] = [];
  const failures: NativeChannelDriverLoadFailure[] = [];
  for (const input of configs) {
    const config = NativeChannelDriverModuleConfigSchema.parse(input);
    let moduleValue: unknown;
    try {
      moduleValue = await importer(config.moduleSpecifier);
    } catch {
      const reason = "module_load_failed";
      registry.recordFailure(config.provider, reason);
      failures.push({ provider: config.provider, reason });
      continue;
    }

    let driver: NativeChannelDriver;
    try {
      driver = extractDriver(moduleValue);
      const descriptor = parseDriverDescriptor(driver.descriptor);
      if (descriptor.provider !== config.provider) {
        throw new NativeChannelDriverContractError("provider_mismatch");
      }
      if (!sameStrings(descriptor.inboundActions ?? [], config.inboundActions ?? [])) {
        throw new NativeChannelDriverContractError("invalid_module_export");
      }
      registry.register(driver);
      loadedProviders.push(config.provider);
    } catch (error) {
      const reason = driverFailureReason(error, "invalid_module_export");
      registry.recordFailure(config.provider, reason);
      failures.push({ provider: config.provider, reason });
    }
  }
  return { loadedProviders, failures };
}

interface ActiveNativeChannelRuntime {
  readonly runtime: NativeChannelDriverRuntime;
  readonly descriptor: NativeChannelRuntimeDescriptor;
  readonly healthId: string;
  readonly lease: NativeChannelDriverHostLease;
}

export interface NativeChannelDriverManagerOptions {
  readonly channels: Readonly<Record<string, ChannelConfig>>;
  readonly registry: NativeChannelDriverRegistry;
  readonly createHostLease?: (channel: ChannelConfig, provider: string) => NativeChannelDriverHostLease;
}

export class NativeChannelDriverManager {
  private readonly statuses = new Map<string, ChannelAdapterHealth>();
  private readonly active: ActiveNativeChannelRuntime[] = [];
  private started = false;
  private stopping = false;
  private startupTask: Promise<void> | null = null;
  private stopTask: Promise<void> | null = null;
  private requireDrain = false;
  private readonly startupCleanupFailures: unknown[] = [];

  constructor(private readonly options: NativeChannelDriverManagerOptions) {}

  async start(): Promise<void> {
    if (this.stopping) throw new Error("WORK_DRAIN_ADMISSION_CLOSED: native-channel-startup");
    if (this.started) return this.startupTask ?? undefined;
    this.started = true;
    this.startupTask = this.startChannels();
    return this.startupTask;
  }

  private async startChannels(): Promise<void> {
    this.statuses.clear();
    const channels = Object.values(this.options.channels)
      .filter((channel) => channel.enabled !== false)
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const [index, channel] of channels.entries()) {
      if (this.stopping) break;
      await this.startChannel(channel, index);
    }
  }

  async stop(options: { requireDrain?: boolean } = {}): Promise<void> {
    this.stopping = true;
    this.requireDrain ||= options.requireDrain === true;
    if (this.stopTask) return this.stopTask;
    this.stopTask = this.stopChannels();
    try {
      await this.stopTask;
    } finally {
      this.stopTask = null;
    }
  }

  private async stopChannels(): Promise<void> {
    const failures: unknown[] = [];
    const attempted = new Set<ActiveNativeChannelRuntime>();
    // Fence every adapter before awaiting any one adapter's accepted work.
    const stopActive = () =>
      Promise.all(
        [...this.active].reverse().map(async (active) => {
          if (attempted.has(active)) return;
          attempted.add(active);
          let reason: NativeChannelDriverFailureReason | undefined;
          try {
            await active.runtime.stop();
          } catch (error) {
            reason = "stop_failed";
            failures.push(error);
          }
          if (!reason || !this.requireDrain) {
            try {
              active.lease.dispose();
              this.active.splice(this.active.indexOf(active), 1);
            } catch (error) {
              reason = "stop_failed";
              failures.push(error);
            }
          }
          this.statuses.set(active.healthId, {
            id: active.healthId,
            channelId: active.descriptor.provider,
            status: reason ? "failed" : "disconnected",
            ...(reason ? { reason } : {}),
          });
        }),
      );
    const settled = await Promise.allSettled([stopActive(), this.startupTask]);
    for (const result of settled) {
      if (result.status === "rejected") failures.push(result.reason);
    }
    // A runtime created before stop may finish startup afterward. It must be
    // retired too; failed earlier stops are retained without retrying them here.
    await stopActive();
    failures.push(...this.startupCleanupFailures);
    if (this.requireDrain && failures.length) {
      throw new AggregateError(failures, "NATIVE_CHANNEL_DRAIN_UNPROVEN", { cause: failures[0] });
    }
    this.started = false;
  }

  deliveries(): NativeTextDelivery[] {
    return this.active.flatMap(({ runtime }) => (runtime.delivery ? [runtime.delivery] : []));
  }

  actionDeliveries(): NativeChatActionDelivery[] {
    return this.active.flatMap(({ runtime }) => (runtime.actions ? [runtime.actions] : []));
  }

  mediaDeliveries(): NativeMediaDelivery[] {
    return this.active.flatMap(({ runtime }) => (runtime.media ? [runtime.media] : []));
  }

  inboundActionHandlers(): NativeInboundChannelActionHandler[] {
    return this.active.flatMap(({ runtime }) => (runtime.inboundActions ? [runtime.inboundActions] : []));
  }

  /** Control handlers of the running runtimes, each keyed by its channel instance name (validated at start). */
  controlRoutes(): NativeChannelControlRoute[] {
    return this.active.flatMap(({ runtime, descriptor }) =>
      runtime.controls ? [{ channel: descriptor.channelInstanceId, handler: runtime.controls }] : [],
    );
  }

  presenceDeliveries(): NativePresenceDelivery[] {
    return this.active.flatMap(({ runtime }) => (runtime.presence ? [runtime.presence] : []));
  }

  health(): ChannelAdapterHealth[] {
    const statuses = new Map(this.statuses);
    for (const active of this.active) {
      if (statuses.get(active.healthId)?.reason === "stop_failed") continue;
      let health: NativeChannelRuntimeHealth;
      try {
        health = NativeChannelRuntimeHealthSchema.parse(active.runtime.health());
      } catch {
        health = { status: "failed", reason: "health_invalid" };
      }
      statuses.set(active.healthId, {
        id: active.healthId,
        channelId: active.descriptor.provider,
        ...health,
      });
    }
    return [...statuses.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  private async startChannel(channel: ChannelConfig, index: number): Promise<void> {
    const pendingId = pendingHealthId(channel, index);
    let provider: string;
    try {
      provider = ChannelBackendWireKindSchema.parse(channel.provider);
      ChannelBackendOpaqueIdSchema.parse(channel.name);
    } catch {
      this.statuses.set(pendingId, {
        id: pendingId,
        channelId: "native",
        status: "failed",
        reason: "invalid_channel_configuration",
      });
      return;
    }

    const driver = this.options.registry.get(provider);
    if (!driver) {
      this.statuses.set(pendingId, {
        id: pendingId,
        channelId: provider,
        status: "failed",
        reason: this.options.registry.failure(provider) ?? "driver_not_registered",
      });
      return;
    }

    this.statuses.set(pendingId, {
      id: pendingId,
      channelId: provider,
      status: "starting",
    });
    const createHostLease =
      this.options.createHostLease ??
      ((configuredChannel, configuredProvider) =>
        createNativeChannelDriverHostLease({
          channel: configuredChannel,
          provider: configuredProvider,
        }));
    let lease: NativeChannelDriverHostLease | undefined;
    let runtime: NativeChannelDriverRuntime | undefined;
    try {
      lease = createHostLease(channel, provider);
      const driverDescriptor = parseDriverDescriptor(driver.descriptor);
      const rowMode = (channel as { mode?: unknown }).mode;
      runtime = await driver.createRuntime({
        channel: {
          name: channel.name,
          provider,
          ...(channel.credentialConnection ? { credentialConnection: channel.credentialConnection } : {}),
          ...(channel.defaults ? { defaults: channel.defaults } : {}),
          // The row's `mode` column belongs to the channel mode change; read loosely so this does not depend on it.
          ...(typeof rowMode === "string" ? { mode: rowMode } : {}),
        },
        host: lease.host,
      });
      const descriptor = validateRuntime(driverDescriptor, channel, runtime);
      const healthId = runtimeHealthId(descriptor);
      if (this.active.some((active) => active.healthId === healthId)) {
        throw new NativeChannelDriverContractError("runtime_descriptor_invalid");
      }
      if (!this.stopping) await runtime.start();
      this.statuses.delete(pendingId);
      this.active.push({ runtime, descriptor, healthId, lease });
    } catch (error) {
      let cleanupFailed = false;
      if (runtime) {
        try {
          await runtime.stop();
        } catch (cleanupError) {
          cleanupFailed = true;
          this.startupCleanupFailures.push(cleanupError);
        }
      }
      if (!cleanupFailed) {
        try {
          lease?.dispose();
        } catch (cleanupError) {
          this.startupCleanupFailures.push(cleanupError);
        }
      }
      const reason = driverFailureReason(error, "startup_failed");
      const detail = driverFailureDetail(error);
      this.statuses.set(pendingId, {
        id: pendingId,
        channelId: provider,
        status: "failed",
        reason,
        ...(detail ? { detail } : {}),
      });
      // Only stable codes go to the log: a raw message can echo part of a
      // malformed secret (for example a JSON.parse error on the payload).
      log.warn("Native channel adapter failed to start; it is not retried until the runner restarts", {
        channel: channel.name,
        provider,
        reason,
        ...(detail ? { detail } : {}),
        ...(channel.credentialConnection ? { credentialConnection: channel.credentialConnection } : {}),
      });
    }
  }
}

function extractDriver(moduleValue: unknown): NativeChannelDriver {
  if (!isRecord(moduleValue) || !("nativeChannelDriver" in moduleValue)) {
    throw new NativeChannelDriverContractError("invalid_module_export");
  }
  const driver = moduleValue.nativeChannelDriver;
  if (!isRecord(driver) || typeof driver.createRuntime !== "function") {
    throw new NativeChannelDriverContractError("invalid_module_export");
  }
  return driver as unknown as NativeChannelDriver;
}

function parseDriverDescriptor(value: unknown): NativeChannelDriverDescriptor {
  const parsed = NativeChannelDriverDescriptorSchema.safeParse(value);
  if (!parsed.success) {
    const record = isRecord(value) ? value : undefined;
    if (
      record?.protocol !== NATIVE_CHANNEL_DRIVER_PROTOCOL ||
      record?.schemaVersion !== NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION
    ) {
      throw new NativeChannelDriverContractError("incompatible_abi");
    }
    throw new NativeChannelDriverContractError("invalid_module_export");
  }
  return parsed.data;
}

function validateRuntime(
  driver: NativeChannelDriverDescriptor,
  channel: ChannelConfig,
  runtime: NativeChannelDriverRuntime,
): NativeChannelRuntimeDescriptor {
  if (!isRecord(runtime)) {
    throw new NativeChannelDriverContractError("runtime_descriptor_invalid");
  }
  const parsed = NativeChannelRuntimeDescriptorSchema.safeParse(runtime.descriptor);
  if (!parsed.success) {
    throw new NativeChannelDriverContractError("runtime_descriptor_invalid");
  }
  const descriptor = parsed.data;
  if (
    descriptor.driverId !== driver.driverId ||
    descriptor.provider !== driver.provider ||
    descriptor.channelInstanceId !== channel.name
  ) {
    throw new NativeChannelDriverContractError("runtime_descriptor_invalid");
  }
  if (descriptor.capabilities.some((capability) => !driver.capabilities.includes(capability))) {
    throw new NativeChannelDriverContractError("runtime_capability_mismatch");
  }
  if (!sameStrings(descriptor.inboundActions ?? [], driver.inboundActions ?? [])) {
    throw new NativeChannelDriverContractError("runtime_capability_mismatch");
  }
  if (
    typeof runtime.start !== "function" ||
    typeof runtime.stop !== "function" ||
    typeof runtime.health !== "function"
  ) {
    throw new NativeChannelDriverContractError("runtime_surface_mismatch");
  }
  validateOptionalSurface(descriptor, "text_delivery", runtime.delivery, "deliverText");
  validateOptionalSurface(descriptor, "chat_actions", runtime.actions, "executeChatAction");
  validateOptionalSurface(descriptor, "media_delivery", runtime.media, "deliverMedia");
  validateOptionalSurface(descriptor, "presence", runtime.presence, "sendPresence");
  const declaresInboundActions = descriptor.capabilities.includes("inbound_actions");
  const hasInboundActions =
    isRecord(runtime.inboundActions) &&
    typeof runtime.inboundActions.supports === "function" &&
    typeof runtime.inboundActions.handle === "function";
  if (declaresInboundActions !== hasInboundActions) {
    throw new NativeChannelDriverContractError("runtime_surface_mismatch");
  }
  // Controls are optional and not a declared capability: when present they must be a real handler.
  if (
    runtime.controls !== undefined &&
    !(
      isRecord(runtime.controls) &&
      typeof runtime.controls.supports === "function" &&
      typeof runtime.controls.handle === "function"
    )
  ) {
    throw new NativeChannelDriverContractError("runtime_surface_mismatch");
  }
  for (const action of descriptor.inboundActions ?? []) {
    let supported = false;
    try {
      supported = runtime.inboundActions?.supports(action) === true;
    } catch {
      supported = false;
    }
    if (!supported) {
      throw new NativeChannelDriverContractError("runtime_surface_mismatch");
    }
  }
  return descriptor;
}

function validateOptionalSurface(
  descriptor: NativeChannelRuntimeDescriptor,
  capability: Exclude<NativeChannelDriverCapability, "inbound" | "inbound_actions">,
  surface: unknown,
  method: string,
): void {
  const declared = descriptor.capabilities.includes(capability);
  const valid =
    isRecord(surface) &&
    surface.channelId === descriptor.provider &&
    typeof surface.supports === "function" &&
    typeof surface[method] === "function";
  if (declared !== valid) {
    throw new NativeChannelDriverContractError("runtime_surface_mismatch");
  }
}

function pendingHealthId(channel: ChannelConfig, index: number): string {
  const provider = ChannelBackendWireKindSchema.safeParse(channel.provider);
  const name = ChannelBackendOpaqueIdSchema.safeParse(channel.name);
  if (provider.success && name.success) return `${provider.data}:${name.data}`;
  return `native:invalid-${index + 1}`;
}

function runtimeHealthId(descriptor: NativeChannelRuntimeDescriptor): string {
  return `${descriptor.provider}:${descriptor.channelInstanceId}:${descriptor.runtimeId}`;
}

function driverFailureReason(
  error: unknown,
  fallback: NativeChannelDriverFailureReason,
): NativeChannelDriverFailureReason {
  if (error instanceof NativeChannelDriverContractError) return error.reason;
  if (isCredentialBrokerError(error)) {
    // Only an absent or disabled connection is a credentials problem; an
    // unreachable backend or a failed read stays a startup failure, with its
    // code as the detail.
    return error.code === "connection_not_found" || error.code === "connection_disabled"
      ? "missing_credentials"
      : fallback;
  }
  return fallback;
}

/** Non-secret code narrowing a failure reason, when the error carries one. */
const STABLE_DETAIL_CODE = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * A stable code, never a message: credential broker codes, and the `startupDetail` an error offers on purpose. A code that
 * is not lowercase snake_case is dropped, so a message cannot slip through this door.
 */
function driverFailureDetail(error: unknown): string | undefined {
  if (isCredentialBrokerError(error)) return error.code;
  if (typeof error === "object" && error !== null && "startupDetail" in error) {
    const detail = (error as { startupDetail: unknown }).startupDetail;
    if (typeof detail === "string" && STABLE_DETAIL_CODE.test(detail)) return detail;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
