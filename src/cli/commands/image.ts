import { BUN_CWD_CONFIG_GUARD_ARGS } from "../../runtime/bun-cwd-guard.js";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";
/**
 * Image Commands — provider-agnostic image generation.
 */

import "reflect-metadata";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve, basename } from "node:path";
import { resolveCallerPath } from "../caller-cwd.js";
import { Group, Command, CommandAccess, Arg, Option, Returns } from "../decorators.js";
import { getContext, fail, type ToolContext } from "../context.js";
import { contractDryRun, contractFail } from "../agent-contract.js";
import { generateImage, normalizeImageProvider, type ImageMode } from "../../image/generator.js";
import { getAgent } from "../../router/config.js";
import { dbGetInstance, dbGetInstanceByInstanceId, dbGetSetting } from "../../router/router-db.js";
import {
  appendArtifactEvent,
  attachArtifact,
  createArtifact,
  getArtifact,
  updateArtifact,
  type ArtifactRecord,
} from "../../artifacts/store.js";
import { sanitizeAtlasCellName, splitImageAtlas, type AtlasSplitFit, type AtlasSplitMode } from "../../image/atlas.js";
import { resolveMediaSendTarget, sendMediaWithOmniCli, type MediaSendTargetInput } from "../media-send.js";
import { imageAtlasSplitReturnSchema, imageGenerateReturnSchema } from "./operational-return-schemas.js";
import { imageOptionWarnings, mergeWarnings, pickDefaultImageModel } from "../../image/options.js";

function stringDefault(defaults: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = defaults?.[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function summarizeMediaSendTarget(target: ReturnType<typeof resolveMediaSendTarget>) {
  return {
    channel: target.channel ?? null,
    accountId: target.accountId,
    chatIdPresent: Boolean(target.chatId),
    threadIdPresent: Boolean(target.threadId),
  };
}

function summarizeMediaSendContext(context: ReturnType<typeof getContext>) {
  const source = context?.source;
  return {
    channel: source?.channel ?? null,
    accountId: source?.accountId ?? null,
    chatIdPresent: Boolean(source?.chatId),
    threadIdPresent: Boolean(source?.threadId),
  };
}

function failImageProviderNotConfigured(asJson?: boolean): never {
  return contractFail(
    "image generate",
    "IMAGE_PROVIDER_NOT_CONFIGURED",
    "No image provider configured. Pass --provider openai|gemini or set image_provider on the agent/instance/default settings.",
    {
      ...{
        asJson,
        details: {
          suggestedAction:
            "Pass --provider openai|gemini or configure image_provider on the agent, instance or global settings",
          acceptedValues: ["openai", "gemini"],
        },
      },
      diagnostic: errorDiagnostic(
        "No image provider configured. Pass --provider openai|gemini or set image_provider on the agent/instance/default settings.",
        { operation: "image generate" },
      ),
    },
  );
}

function parseCompression(value?: string): number | undefined {
  if (!value?.trim()) return undefined;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || String(parsed) !== value.trim() || parsed < 0 || parsed > 100) {
    fail("Invalid compression. Must be an integer between 0 and 100.");
  }
  return parsed;
}

function numericUsageField(usage: unknown, key: string): number | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const value = (usage as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function serializeCliValue(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

function pushOption(args: string[], flag: string, value?: unknown): void {
  if (value === undefined || value === null || value === "") return;
  args.push(flag, serializeCliValue(value));
}

function spawnDetachedCli(args: string[]): number | undefined {
  const entrypoint = process.argv[1];
  if (!entrypoint) {
    throw new Error("Cannot resolve Ravi CLI entrypoint for async worker.");
  }
  const child = spawn(process.execPath, [...BUN_CWD_CONFIG_GUARD_ARGS, entrypoint, ...args], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
  return child.pid;
}

function notifyOwnerSession(artifact: ArtifactRecord, status: "completed" | "failed", message: string): void {
  const target = artifact.sessionName ?? artifact.sessionKey;
  if (!target) return;
  try {
    const pid = spawnDetachedCli([
      "sessions",
      "inform",
      target,
      `Artifact ${artifact.id} ${status}: ${message}`,
      "--barrier",
      "after_response",
    ]);
    appendArtifactEvent(artifact.id, {
      eventType: "notified",
      status,
      message: `Owner session notification queued${pid ? ` (pid ${pid})` : ""}`,
      source: "ravi.image",
      ...(artifact.agentId ? { actor: artifact.agentId } : {}),
    });
  } catch (error) {
    appendArtifactEvent(artifact.id, {
      eventType: "notification_failed",
      status,
      message: error instanceof Error ? error.message : String(error),
      source: "ravi.image",
      ...(artifact.agentId ? { actor: artifact.agentId } : {}),
    });
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function contextArtifactFields(ctx: ToolContext | undefined): {
  sessionKey?: string;
  sessionName?: string;
  agentId?: string;
  channel?: string;
  accountId?: string;
  chatId?: string;
  threadId?: string;
} {
  return {
    ...(ctx?.sessionKey ? { sessionKey: ctx.sessionKey } : {}),
    ...(ctx?.sessionName ? { sessionName: ctx.sessionName } : {}),
    ...(ctx?.agentId ? { agentId: ctx.agentId } : {}),
    ...(ctx?.source?.channel ? { channel: ctx.source.channel } : {}),
    ...(ctx?.source?.accountId ? { accountId: ctx.source.accountId } : {}),
    ...(ctx?.source?.chatId ? { chatId: ctx.source.chatId } : {}),
    ...(ctx?.source?.threadId ? { threadId: ctx.source.threadId } : {}),
  };
}

export function resolveImageArtifactMediaTarget(
  artifact: ArtifactRecord | undefined,
  ctx: ToolContext | undefined,
): MediaSendTargetInput | undefined {
  const accountId = artifact?.accountId ?? ctx?.source?.accountId;
  const chatId = artifact?.chatId ?? ctx?.source?.chatId;
  if (!accountId || !chatId) return undefined;
  return {
    ...((artifact?.channel ?? ctx?.source?.channel) ? { channel: artifact?.channel ?? ctx?.source?.channel } : {}),
    accountId,
    chatId,
    ...((artifact?.threadId ?? ctx?.source?.threadId) ? { threadId: artifact?.threadId ?? ctx?.source?.threadId } : {}),
  };
}

function parsePositiveInteger(value: string | undefined, label: string, fallback: number): number {
  if (!value?.trim()) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || String(parsed) !== value.trim() || parsed < 1) {
    fail(`${label} must be a positive integer.`);
  }
  return parsed;
}

function parseNonNegativeInteger(value: string | undefined, label: string, fallback: number): number {
  if (!value?.trim()) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || String(parsed) !== value.trim() || parsed < 0) {
    fail(`${label} must be an integer >= 0.`);
  }
  return parsed;
}

function parseAtlasNames(value: string | undefined): string[] | undefined {
  if (!value?.trim()) return undefined;
  return value
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
}

function parseAtlasMode(value: string | undefined): AtlasSplitMode {
  if (!value?.trim()) return "raw";
  if (value === "raw" || value === "trim") return value;
  fail("--mode must be raw or trim.");
}

function parseAtlasFit(value: string | undefined): AtlasSplitFit {
  if (!value?.trim()) return "contain";
  if (value === "contain" || value === "cover") return value;
  fail("--fit must be contain or cover.");
}

function renderCropCaption(template: string | undefined, name: string): string {
  if (!template?.trim()) return name;
  return template.replace(/\{name\}/g, name);
}

@Group({
  name: "image",
  description: "Image generation tools",
  scope: "open",
})
export class ImageCommands {
  @Command({
    name: "generate",
    description: "Generate an image from a text prompt",
  })
  @CommandAccess({ kind: "mutate", resource: "image", action: "generate", risk: "high", requiresConfirmation: true })
  @Returns(imageGenerateReturnSchema)
  async generate(
    @Arg("prompt", { description: "Text prompt describing the image to generate" })
    prompt: string,
    @Option({ flags: "--provider <provider>", description: "Image provider: gemini or openai" })
    provider?: string,
    @Option({ flags: "--model <model>", description: "Provider image model override" })
    model?: string,
    @Option({
      flags: "--mode <type>",
      description:
        "fast (default) or quality. Picks the Gemini model (flash vs pro) and, on OpenAI, the default quality: low for fast, high for quality (an explicit --quality wins)",
    })
    mode?: string,
    @Option({ flags: "--source <path>", description: "Source image path for editing/reference" })
    source?: string,
    @Option({ flags: "-o, --output <path>", description: "Output directory (default: /tmp)" })
    output?: string,
    @Option({ flags: "--aspect <ratio>", description: "Aspect ratio: 1:1, 2:3, 3:2, 3:4, 4:3, 9:16, 16:9, 21:9" })
    aspect?: string,
    @Option({
      flags: "--size <size>",
      description:
        "Image size: 1K, 2K, 4K, or WxH (OpenAI only). On OpenAI, 2K/4K are sent as auto and an aspect is approximated to a native size (see warnings)",
    })
    size?: string,
    @Option({
      flags: "--quality <quality>",
      description:
        "OpenAI quality: low, medium, high, auto. Default follows --mode (low for fast, high for quality). Ignored by gemini",
    })
    quality?: string,
    @Option({ flags: "--format <format>", description: "OpenAI output format: png, jpeg, webp. Ignored by gemini" })
    format?: string,
    @Option({
      flags: "--compression <0-100>",
      description: "OpenAI jpeg/webp output compression. Ignored by gemini",
    })
    compression?: string,
    @Option({
      flags: "--background <mode>",
      description: "OpenAI background: transparent, opaque, auto. Ignored by gemini",
    })
    background?: string,
    @Option({ flags: "--send", description: "Auto-send generated image to the current chat" })
    send?: boolean,
    @Option({ flags: "--caption <text>", description: "Caption when sending (used with --send)" })
    caption?: string,
    @Option({ flags: "--async", description: "Compatibility no-op: image generation is async by default" })
    asyncMode?: boolean,
    @Option({ flags: "--sync", description: "Wait for provider completion before returning" })
    syncMode?: boolean,
    @Option({ flags: "--artifact-id <id>", description: "Internal artifact id for async worker continuation" })
    artifactId?: string,
    @Option({ flags: "--async-worker", description: "Internal background worker mode" })
    asyncWorker?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    @Option({
      flags: "--execute",
      description: "Confirm delivery when the generated image will be sent; generation alone runs immediately",
    })
    execute?: boolean,
  ) {
    const ctx = getContext();
    const sourcePath = source ? resolveCallerPath(source) : undefined;
    if (sourcePath && !existsSync(sourcePath)) fail(`Source image not found: ${sourcePath}`);
    const outputDir = output ? resolveCallerPath(output, "write") : undefined;
    const compressionValue = parseCompression(compression);
    if (asyncMode && syncMode) {
      fail("--async and --sync cannot be used together. Async is already the default; use --sync only when needed.");
    }
    if (artifactId && !asyncWorker) {
      fail("--artifact-id is reserved for internal image async workers.");
    }
    const explicitProvider = provider ? normalizeImageProvider(provider) : undefined;
    if (provider && !explicitProvider) failImageProviderNotConfigured(asJson);
    const shouldRunAsync = syncMode !== true && asyncWorker !== true;
    const hasOriginChat = Boolean(ctx?.source?.accountId && ctx.source.chatId);
    const shouldSend = send === true || hasOriginChat;

    if (shouldSend && execute !== true) {
      // Confirmation must precede defaults/settings/artifact/provider/target
      // resolution. The plan uses only explicit inputs and context presence.
      contractDryRun(
        "image generate",
        {
          promptChars: prompt.length,
          provider: explicitProvider ?? null,
          model: model ?? null,
          mode: mode === "quality" ? "quality" : "fast",
          aspect: aspect ?? null,
          size: size ?? null,
          quality: quality ?? null,
          format: format ?? null,
          compression: compressionValue ?? null,
          background: background ?? null,
          sourceName: sourcePath ? basename(sourcePath) : null,
          outputDirPresent: Boolean(outputDir),
          async: shouldRunAsync,
          send: shouldSend,
          target: summarizeMediaSendContext(ctx),
          captionPresent: Boolean(caption),
        },
        { asJson },
      );
    }

    // Resolve defaults: explicit flag > agent > instance > global setting > env.
    // There is intentionally no implicit provider fallback: if the selected
    // provider fails, the command fails. Operators can retry with --provider.
    const agentId = ctx?.agentId;
    const defaults = (agentId ? getAgent(agentId)?.defaults : undefined) ?? undefined;
    const accountId = ctx?.source?.accountId;
    const instance = accountId ? (dbGetInstance(accountId) ?? dbGetInstanceByInstanceId(accountId)) : undefined;
    const instanceDefaults = instance?.defaults ?? undefined;

    const resolvedProvider =
      provider ??
      stringDefault(defaults, "image_provider") ??
      stringDefault(instanceDefaults, "image_provider") ??
      dbGetSetting("image.provider") ??
      process.env.RAVI_IMAGE_PROVIDER;
    const normalizedProvider = normalizeImageProvider(resolvedProvider);
    if (!normalizedProvider) failImageProviderNotConfigured(asJson);

    // An explicit --model always wins and is passed through as given. A default
    // model (agent, instance, setting or env) only applies to the provider it
    // belongs to: one that clearly belongs to the other provider is skipped with
    // a warning instead of being sent to a provider that does not have it.
    const modelPick =
      model !== undefined
        ? { model, warnings: [] as string[] }
        : pickDefaultImageModel(normalizedProvider, [
            { source: "agent image_model", value: stringDefault(defaults, "image_model") },
            { source: "instance image_model", value: stringDefault(instanceDefaults, "image_model") },
            { source: "setting image.model", value: dbGetSetting("image.model") },
            { source: "env RAVI_IMAGE_MODEL", value: process.env.RAVI_IMAGE_MODEL },
          ]);
    const resolvedModel = modelPick.model;

    const modeVal =
      mode ??
      stringDefault(defaults, "image_mode") ??
      stringDefault(instanceDefaults, "image_mode") ??
      dbGetSetting("image.mode") ??
      "fast";
    const resolvedMode: ImageMode = modeVal === "quality" ? "quality" : "fast";
    const resolvedAspect =
      aspect ??
      stringDefault(defaults, "image_aspect") ??
      stringDefault(instanceDefaults, "image_aspect") ??
      dbGetSetting("image.aspect") ??
      undefined;
    const resolvedSize =
      size ??
      stringDefault(defaults, "image_size") ??
      stringDefault(instanceDefaults, "image_size") ??
      dbGetSetting("image.size") ??
      undefined;
    const resolvedQuality =
      quality ??
      stringDefault(defaults, "image_quality") ??
      stringDefault(instanceDefaults, "image_quality") ??
      dbGetSetting("image.quality") ??
      undefined;
    const resolvedFormat =
      format ??
      stringDefault(defaults, "image_format") ??
      stringDefault(instanceDefaults, "image_format") ??
      dbGetSetting("image.format") ??
      undefined;
    const compressionDefault =
      compression ??
      stringDefault(defaults, "image_compression") ??
      stringDefault(instanceDefaults, "image_compression") ??
      dbGetSetting("image.compression") ??
      undefined;
    const resolvedBackground =
      background ??
      stringDefault(defaults, "image_background") ??
      stringDefault(instanceDefaults, "image_background") ??
      dbGetSetting("image.background") ??
      undefined;

    const resolvedCompressionValue = parseCompression(compressionDefault);
    const computedWarnings = [
      ...modelPick.warnings,
      ...imageOptionWarnings({
        provider: normalizedProvider,
        mode: resolvedMode,
        aspect: resolvedAspect,
        size: resolvedSize,
        quality: resolvedQuality,
        format: resolvedFormat,
        compression: resolvedCompressionValue,
        background: resolvedBackground,
      }),
    ];
    const artifactContext = contextArtifactFields(ctx);
    const asyncHint = shouldSend
      ? "No polling needed: this artifact emits lifecycle events and will be sent to the origin chat when completed. Use events only for manual inspection or debugging."
      : ctx?.sessionName || ctx?.sessionKey
        ? "No polling needed: this artifact emits lifecycle events and the owner session is notified on completed/failed. Use events only for manual inspection or debugging."
        : "No polling needed: this artifact emits lifecycle events. Use events only for manual inspection or debugging.";
    const optionsPayload = {
      provider: normalizedProvider,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      mode: resolvedMode,
      ...(resolvedAspect ? { aspect: resolvedAspect } : {}),
      ...(resolvedSize ? { size: resolvedSize } : {}),
      ...(resolvedQuality ? { quality: resolvedQuality } : {}),
      ...(resolvedFormat ? { format: resolvedFormat } : {}),
      ...(resolvedCompressionValue !== undefined ? { compression: resolvedCompressionValue } : {}),
      ...(resolvedBackground ? { background: resolvedBackground } : {}),
      ...(sourcePath ? { source: sourcePath } : {}),
      ...(outputDir ? { outputDir } : {}),
    };
    const baseArtifactInput = {
      kind: "image",
      status: "pending",
      title: prompt.slice(0, 120),
      summary: `Image generation queued for ${normalizedProvider}${resolvedModel ? `/${resolvedModel}` : ""}`,
      provider: normalizedProvider,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      prompt,
      command: "ravi image generate",
      ...artifactContext,
      metadata: {
        mode: resolvedMode,
        aspect: resolvedAspect ?? null,
        size: resolvedSize ?? null,
        quality: resolvedQuality ?? null,
        outputFormat: resolvedFormat ?? null,
        background: resolvedBackground ?? null,
        sourcePath: sourcePath ?? null,
        async: shouldRunAsync || asyncWorker === true,
        send: shouldSend,
        ...(computedWarnings.length ? { warnings: computedWarnings } : {}),
      },
      lineage: {
        source: "ravi image generate",
        provider: normalizedProvider,
        model: resolvedModel ?? null,
        promptSha256: sha256Text(prompt),
      },
      input: {
        prompt,
        source: sourcePath ?? null,
        options: optionsPayload,
      },
      tags: ["generated", "image", normalizedProvider],
    };

    if (shouldRunAsync) {
      const artifact = createArtifact(baseArtifactInput);
      appendArtifactEvent(artifact.id, {
        eventType: "queued",
        status: "pending",
        message: "Image generation queued",
        payload: { options: optionsPayload, send: shouldSend, delivery: shouldSend ? artifactContext : null },
        source: "ravi.image",
        ...(ctx?.agentId ? { actor: ctx.agentId } : {}),
      });

      const workerArgs = ["image", "generate", prompt, "--provider", normalizedProvider, "--mode", resolvedMode];
      pushOption(workerArgs, "--model", resolvedModel);
      pushOption(workerArgs, "--source", sourcePath);
      pushOption(workerArgs, "--output", outputDir);
      pushOption(workerArgs, "--aspect", resolvedAspect);
      pushOption(workerArgs, "--size", resolvedSize);
      pushOption(workerArgs, "--quality", resolvedQuality);
      pushOption(workerArgs, "--format", resolvedFormat);
      pushOption(workerArgs, "--compression", resolvedCompressionValue);
      pushOption(workerArgs, "--background", resolvedBackground);
      if (shouldSend) workerArgs.push("--send");
      pushOption(workerArgs, "--caption", caption);
      workerArgs.push("--artifact-id", artifact.id, "--async-worker", "--json");
      if (shouldSend) workerArgs.push("--execute");

      const pid = spawnDetachedCli(workerArgs);
      appendArtifactEvent(artifact.id, {
        eventType: "worker_started",
        status: "pending",
        message: `Background image worker started${pid ? ` (pid ${pid})` : ""}`,
        payload: { pid: pid ?? null },
        source: "ravi.image",
        ...(ctx?.agentId ? { actor: ctx.agentId } : {}),
      });

      const queuedPayload = {
        success: true,
        artifact_id: artifact.id,
        artifactId: artifact.id,
        status: artifact.status,
        hint: asyncHint,
        autoSend: shouldSend,
        ...(shouldSend
          ? {
              delivery: {
                channel: ctx?.source?.channel ?? null,
                accountId: ctx?.source?.accountId ?? null,
                chatId: ctx?.source?.chatId ?? null,
                threadId: ctx?.source?.threadId ?? null,
              },
            }
          : {}),
        events: `ravi artifacts events ${artifact.id}`,
        ...(pid ? { workerPid: pid } : {}),
        ...(computedWarnings.length ? { warnings: computedWarnings } : {}),
      };
      if (asJson) {
        console.log(JSON.stringify(queuedPayload, null, 2));
      } else {
        console.log(`✓ Image generation queued: ${artifact.id}`);
        console.log(`  Hint: ${asyncHint}`);
        for (const warning of computedWarnings) console.log(`  Warning: ${warning}`);
        console.log(`  Debug: ravi artifacts show ${artifact.id}`);
      }
      return queuedPayload;
    }

    const primaryArtifact = artifactId
      ? getArtifact(artifactId)
      : createArtifact({
          ...baseArtifactInput,
          summary: `Image generation pending for ${normalizedProvider}${resolvedModel ? `/${resolvedModel}` : ""}`,
        });
    if (!primaryArtifact) fail(`Artifact not found: ${artifactId}`);
    // A background worker receives the model the parent already resolved, so it
    // cannot rebuild the parent's model warning; keep what the parent recorded.
    const warnings = mergeWarnings(primaryArtifact.metadata?.warnings, computedWarnings);

    const runningArtifact = updateArtifact(
      primaryArtifact.id,
      {
        status: "running",
        summary: `Image generation running for ${normalizedProvider}${resolvedModel ? `/${resolvedModel}` : ""}`,
        provider: normalizedProvider,
        ...(resolvedModel ? { model: resolvedModel } : {}),
        metadata: { ...baseArtifactInput.metadata, ...(warnings.length ? { warnings } : {}) },
        lineage: baseArtifactInput.lineage,
        input: baseArtifactInput.input,
      },
      { actor: ctx?.agentId, mergeMetadata: true, mergeLineage: true },
    );
    appendArtifactEvent(runningArtifact.id, {
      eventType: "started",
      status: "running",
      message: "Image generation started",
      payload: { options: optionsPayload },
      source: "ravi.image",
      ...(ctx?.agentId ? { actor: ctx.agentId } : {}),
    });
    appendArtifactEvent(runningArtifact.id, {
      eventType: "provider_requested",
      status: "running",
      message: `Requested ${normalizedProvider}${resolvedModel ? `/${resolvedModel}` : ""}`,
      payload: { provider: normalizedProvider, model: resolvedModel ?? null },
      source: "ravi.image",
      ...(ctx?.agentId ? { actor: ctx.agentId } : {}),
    });

    if (!asJson && !asyncWorker) {
      console.log(
        `Generating image (${normalizedProvider}${resolvedModel ? `/${resolvedModel}` : ""}, ${resolvedMode})...`,
      );
    }

    const startedAt = Date.now();
    let results: Awaited<ReturnType<typeof generateImage>>;
    let artifacts: ArtifactRecord[];
    try {
      results = await generateImage(prompt, {
        provider: normalizedProvider,
        model: resolvedModel,
        mode: resolvedMode,
        aspect: resolvedAspect,
        size: resolvedSize,
        quality: resolvedQuality,
        format: resolvedFormat,
        compression: resolvedCompressionValue,
        background: resolvedBackground,
        source: sourcePath,
        outputDir,
      });
      const durationMs = Date.now() - startedAt;

      artifacts = results.map((img, index) => {
        const inputTokens = numericUsageField(img.usage, "input_tokens");
        const outputTokens = numericUsageField(img.usage, "output_tokens");
        const totalTokens = numericUsageField(img.usage, "total_tokens");
        const completedInput = {
          status: "completed",
          summary: `Imagem gerada por ${img.provider}/${img.model}`,
          filePath: img.filePath,
          mimeType: img.mimeType,
          provider: img.provider,
          model: img.model,
          prompt,
          command: "ravi image generate",
          ...artifactContext,
          durationMs,
          ...(inputTokens !== undefined ? { inputTokens } : {}),
          ...(outputTokens !== undefined ? { outputTokens } : {}),
          ...(totalTokens !== undefined ? { totalTokens } : {}),
          metadata: {
            quality: img.quality ?? resolvedQuality ?? null,
            size: img.size ?? resolvedSize ?? null,
            outputFormat: img.outputFormat ?? resolvedFormat ?? null,
            sourcePath: sourcePath ?? null,
            usage: img.usage ?? null,
            ...(warnings.length ? { warnings } : {}),
          },
          metrics: {
            durationMs,
            inputTokens: inputTokens ?? null,
            outputTokens: outputTokens ?? null,
            totalTokens: totalTokens ?? null,
          },
          lineage: {
            source: "ravi image generate",
            provider: img.provider,
            model: img.model,
            promptSha256: sha256Text(prompt),
          },
          input: {
            prompt,
            source: sourcePath ?? null,
            options: {
              ...optionsPayload,
              model: resolvedModel ?? img.model,
            },
          },
          output: {
            filePath: img.filePath,
            mimeType: img.mimeType,
            provider: img.provider,
            model: img.model,
            usage: img.usage ?? null,
          },
          tags: ["generated", "image", img.provider],
        };
        const artifact =
          index === 0
            ? updateArtifact(runningArtifact.id, completedInput, {
                actor: ctx?.agentId,
                mergeMetadata: true,
                mergeMetrics: true,
                mergeLineage: true,
              })
            : createArtifact({
                kind: "image",
                title: prompt.slice(0, 120),
                ...completedInput,
              });
        appendArtifactEvent(artifact.id, {
          eventType: "file_saved",
          status: "completed",
          message: `Image file saved: ${img.filePath}`,
          payload: { filePath: img.filePath, mimeType: img.mimeType },
          source: "ravi.image",
          ...(ctx?.agentId ? { actor: ctx.agentId } : {}),
        });
        if (artifact.blobPath) {
          appendArtifactEvent(artifact.id, {
            eventType: "blob_ingested",
            status: "completed",
            message: `Artifact blob ingested: ${artifact.blobPath}`,
            payload: { blobPath: artifact.blobPath, sha256: artifact.sha256 ?? null },
            source: "ravi.image",
            ...(ctx?.agentId ? { actor: ctx.agentId } : {}),
          });
        }
        appendArtifactEvent(artifact.id, {
          eventType: "completed",
          status: "completed",
          message: `Image generation completed by ${img.provider}/${img.model}`,
          payload: { filePath: img.filePath, provider: img.provider, model: img.model },
          source: "ravi.image",
          ...(ctx?.agentId ? { actor: ctx.agentId } : {}),
        });
        return artifact;
      });
    } catch (error) {
      const message = errorMessage(error);
      const failedArtifact = updateArtifact(
        runningArtifact.id,
        {
          status: "failed",
          summary: `Image generation failed: ${message}`,
          durationMs: Date.now() - startedAt,
          metadata: { error: message },
          metrics: { durationMs: Date.now() - startedAt },
          output: { error: message },
        },
        { actor: ctx?.agentId, mergeMetadata: true, mergeMetrics: true },
      );
      appendArtifactEvent(failedArtifact.id, {
        eventType: "failed",
        status: "failed",
        message,
        payload: { error: message },
        source: "ravi.image",
        ...(ctx?.agentId ? { actor: ctx.agentId } : {}),
      });
      if (asyncWorker) {
        notifyOwnerSession(failedArtifact, "failed", message);
      }
      throw error;
    }

    const payload: {
      success: true;
      images: Array<{
        filePath: string;
        mimeType: string;
        prompt: string;
        provider: string;
        model: string;
        quality?: string;
        size?: string;
        outputFormat?: string;
        usage?: unknown;
        artifactId: string;
        sendCommand: string;
      }>;
      options: {
        provider: string;
        model?: string;
        mode: "fast" | "quality";
        aspect?: string;
        size?: string;
        quality?: string;
        format?: string;
        compression?: number;
        background?: string;
        source?: string;
        outputDir?: string;
      };
      warnings?: string[];
      sent: Array<{
        transport: "omni-send" | "slack-native" | "channel-outbound";
        channel?: string;
        accountId: string;
        instanceId: string;
        chatId: string;
        threadId?: string;
        filename: string;
        caption: string;
        messageId?: string;
        status?: string;
      }>;
    } = {
      success: true,
      images: results.map((img, index) => ({
        filePath: img.filePath,
        mimeType: img.mimeType,
        prompt: img.prompt,
        provider: img.provider,
        model: img.model,
        ...(img.quality ? { quality: img.quality } : {}),
        ...(img.size ? { size: img.size } : {}),
        ...(img.outputFormat ? { outputFormat: img.outputFormat } : {}),
        ...(img.usage ? { usage: img.usage } : {}),
        artifactId: artifacts[index]?.id ?? "",
        sendCommand: `ravi media send "${img.filePath}" --execute`,
      })),
      options: {
        ...optionsPayload,
      },
      ...(warnings.length ? { warnings } : {}),
      sent: [],
    };

    if (!asJson && !asyncWorker) {
      for (const img of results) {
        console.log(`\n✓ Image saved: ${img.filePath}`);
        const artifact = artifacts.find((item) => item.filePath === img.filePath);
        if (artifact) console.log(`  Artifact: ${artifact.id}`);
        console.log(`  Send to chat: ravi media send "${img.filePath}" --execute`);
      }

      for (const warning of warnings) console.log(`Warning: ${warning}`);
      console.log(`\nPrompt: ${prompt}`);
      if (source) console.log(`Source: ${source}`);
      console.log(
        `Provider: ${normalizedProvider} | Model: ${results[0]?.model ?? resolvedModel ?? "(default)"} | Mode: ${resolvedMode} | Aspect: ${resolvedAspect ?? "auto"} | Size: ${resolvedSize ?? "auto"}`,
      );
    }

    if (shouldSend && results.length > 0) {
      try {
        for (const img of results) {
          const artifact = artifacts.find((item) => item.filePath === img.filePath) ?? runningArtifact;
          const delivered = await sendMediaWithOmniCli({
            filePath: img.filePath,
            caption: caption ?? prompt,
            type: "image",
            filename: basename(img.filePath),
            target: resolveImageArtifactMediaTarget(artifact, ctx),
          });
          const delivery = {
            transport: delivered.delivery.transport,
            ...(delivered.target.channel ? { channel: delivered.target.channel } : {}),
            accountId: delivered.target.accountId,
            instanceId: delivered.target.instanceId,
            chatId: delivered.target.chatId,
            ...(delivered.target.threadId ? { threadId: delivered.target.threadId } : {}),
            filename: delivered.filename,
            caption: caption ?? prompt,
            ...(delivered.delivery.messageId ? { messageId: delivered.delivery.messageId } : {}),
            ...(delivered.delivery.status ? { status: delivered.delivery.status } : {}),
          };
          payload.sent.push(delivery);
          if (artifact) {
            appendArtifactEvent(artifact.id, {
              eventType: "sent",
              status: "completed",
              message: `Image sent to ${delivered.target.chatId}`,
              payload: delivery,
              source: "ravi.image",
              ...(ctx?.agentId ? { actor: ctx.agentId } : {}),
            });
          }
          if (!asJson && !asyncWorker) {
            console.log(`✓ Sent to chat: ${delivered.filename}`);
          }
        }
      } catch (error) {
        const message = errorMessage(error);
        for (const artifact of artifacts) {
          appendArtifactEvent(artifact.id, {
            eventType: "send_failed",
            status: "completed",
            message,
            payload: { error: message },
            source: "ravi.image",
            ...(ctx?.agentId ? { actor: ctx.agentId } : {}),
          });
        }
        if (asyncWorker) {
          notifyOwnerSession(artifacts[0] ?? runningArtifact, "completed", `generated; send failed: ${message}`);
        } else {
          throw error;
        }
      }
    }

    if (asyncWorker) {
      notifyOwnerSession(artifacts[0] ?? runningArtifact, "completed", "image generation completed");
    }

    if (asJson) {
      console.log(JSON.stringify(payload, null, 2));
    }

    return payload;
  }
}

@Group({
  name: "image.atlas",
  description: "Image atlas/contact sheet tools",
  scope: "open",
})
export class ImageAtlasCommands {
  @Command({
    name: "split",
    description: "Split an image atlas/contact sheet into deterministic crop artifacts",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "image.atlas",
    action: "split",
    risk: "medium",
    requiresConfirmation: true,
  })
  @Returns(imageAtlasSplitReturnSchema)
  async split(
    @Arg("input", { description: "Atlas/contact sheet image path" })
    input: string,
    @Option({ flags: "--cols <n>", description: "Grid columns (default: 3)" })
    cols?: string,
    @Option({ flags: "--rows <n>", description: "Grid rows (default: 2)" })
    rows?: string,
    @Option({ flags: "--names <csv>", description: "Comma-separated crop names, one per cell" })
    names?: string,
    @Option({ flags: "-o, --output <dir>", description: "Output directory for crops and manifest" })
    output?: string,
    @Option({ flags: "--mode <mode>", description: "Split mode: raw or trim. Default: raw" })
    mode?: string,
    @Option({ flags: "--size <px>", description: "Output square size for trim mode (default: 512)" })
    size?: string,
    @Option({ flags: "--fuzz <n>", description: "ImageMagick trim fuzz percentage for trim mode (default: 3)" })
    fuzz?: string,
    @Option({ flags: "--pad <px>", description: "Padding around trimmed crop for trim mode (default: 0)" })
    pad?: string,
    @Option({ flags: "--fit <mode>", description: "Trim mode square fit: contain or cover (default: contain)" })
    fit?: string,
    @Option({ flags: "--background <color>", description: "Trim mode padding background (default: auto)" })
    background?: string,
    @Option({ flags: "--parent-artifact <id>", description: "Atlas artifact id to use as provenance" })
    parentArtifactId?: string,
    @Option({ flags: "--send", description: "Send each crop to the current or explicit chat target" })
    send?: boolean,
    @Option({ flags: "--caption <template>", description: "Caption template for sent crops. Supports {name}" })
    caption?: string,
    @Option({ flags: "--account <id>", description: "Explicit Ravi/Omni account id for --send" })
    accountId?: string,
    @Option({ flags: "--to <chatId>", description: "Explicit chat id for --send" })
    chatId?: string,
    @Option({ flags: "--channel <channel>", description: "Explicit channel for --send" })
    channel?: string,
    @Option({ flags: "--thread-id <id>", description: "Explicit thread/topic id for --send" })
    threadId?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    @Option({
      flags: "--execute",
      description: "Confirm delivery when --send is used; local atlas splitting runs immediately",
    })
    execute?: boolean,
  ) {
    const ctx = getContext();
    const artifactContext = contextArtifactFields(ctx);
    const resolvedCols = parsePositiveInteger(cols, "--cols", 3);
    const resolvedRows = parsePositiveInteger(rows, "--rows", 2);
    const resolvedMode = parseAtlasMode(mode);
    const inputPath = resolveCallerPath(input);
    if (!existsSync(inputPath)) fail(`Input image not found: ${inputPath}`);
    const outputDir = output ? resolveCallerPath(output, "write") : resolve(`/tmp/ravi-image-atlas-${Date.now()}`);
    const parentArtifact = parentArtifactId ? getArtifact(parentArtifactId) : null;
    if (parentArtifactId && !parentArtifact) fail(`Parent artifact not found: ${parentArtifactId}`);
    const resolvedNames = parseAtlasNames(names);
    if (resolvedNames && resolvedNames.length !== resolvedCols * resolvedRows) {
      fail(`--names must include exactly ${resolvedCols * resolvedRows} values.`);
    }
    const sanitizedNames = resolvedNames?.map(sanitizeAtlasCellName);
    if (sanitizedNames && new Set(sanitizedNames).size !== sanitizedNames.length) {
      fail("--names must be unique after sanitization.");
    }
    const resolvedSize = parsePositiveInteger(size, "--size", 512);
    const resolvedFuzz = Number(fuzz ?? "3");
    if (!Number.isFinite(resolvedFuzz) || resolvedFuzz < 0) fail("--fuzz must be a number >= 0.");
    const resolvedPad = parseNonNegativeInteger(pad, "--pad", 0);
    const resolvedFit = parseAtlasFit(fit);
    const resolvedBackground = background ?? "auto";

    if (send === true && execute !== true) {
      const target = resolveMediaSendTarget({ channel, accountId, chatId, threadId });
      contractDryRun(
        "image atlas split",
        {
          inputName: basename(inputPath),
          outputDirMode: output ? "explicit" : "generated",
          cols: resolvedCols,
          rows: resolvedRows,
          mode: resolvedMode,
          send: true,
          target: summarizeMediaSendTarget(target),
          captionPresent: Boolean(caption),
        },
        { asJson },
      );
    }

    const manifest = splitImageAtlas({
      input: inputPath,
      outputDir,
      cols: resolvedCols,
      rows: resolvedRows,
      names: resolvedNames,
      mode: resolvedMode,
      size: resolvedSize,
      fuzz: resolvedFuzz,
      pad: resolvedPad,
      fit: resolvedFit,
      background: resolvedBackground,
    });

    const splitArtifact = createArtifact({
      kind: "image.atlas.split",
      title: `Atlas split: ${manifest.source}`,
      summary: `${manifest.results.length} crops from ${manifest.cols}x${manifest.rows} atlas`,
      status: "completed",
      filePath: manifest.manifestPath,
      command: "ravi image atlas split",
      ...artifactContext,
      metadata: {
        cols: manifest.cols,
        rows: manifest.rows,
        mode: manifest.mode,
        rawCells: manifest.rawCells,
        trim: manifest.trim,
        outputDir: manifest.output,
      },
      lineage: {
        source: "ravi image atlas split",
        inputPath: manifest.input,
        ...(parentArtifact ? { parentArtifactId: parentArtifact.id } : {}),
      },
      input: {
        input: manifest.input,
        cols: manifest.cols,
        rows: manifest.rows,
        names: manifest.results.map((cell) => cell.name),
        mode: manifest.mode,
      },
      output: manifest,
      tags: ["image", "atlas", "split", "manifest"],
    });

    if (parentArtifact) {
      attachArtifact(splitArtifact.id, "artifact", parentArtifact.id, "derived-from", {
        operation: "atlas.split",
      });
    }

    appendArtifactEvent(splitArtifact.id, {
      eventType: "split_completed",
      status: "completed",
      message: `Atlas split completed with ${manifest.results.length} crops`,
      payload: { manifestPath: manifest.manifestPath, outputDir: manifest.output },
      source: "ravi.image.atlas",
      ...(ctx?.agentId ? { actor: ctx.agentId } : {}),
    });

    const cropArtifacts = manifest.results.map((cell) => {
      const artifact = createArtifact({
        kind: "image.crop",
        title: cell.name,
        summary: `Crop ${cell.index + 1} from ${manifest.source}`,
        status: "completed",
        filePath: cell.output,
        command: "ravi image atlas split",
        ...artifactContext,
        metadata: {
          name: cell.name,
          index: cell.index,
          row: cell.row,
          col: cell.col,
          grid: cell.grid,
          outputSize: cell.outputSize,
          atlas: {
            width: manifest.width,
            height: manifest.height,
            cols: manifest.cols,
            rows: manifest.rows,
            mode: manifest.mode,
          },
        },
        lineage: {
          source: "ravi image atlas split",
          inputPath: manifest.input,
          splitArtifactId: splitArtifact.id,
          ...(parentArtifact ? { parentArtifactId: parentArtifact.id } : {}),
        },
        input: {
          source: manifest.input,
          grid: cell.grid,
          row: cell.row,
          col: cell.col,
        },
        output: {
          filePath: cell.output,
          name: cell.name,
          outputSize: cell.outputSize,
        },
        tags: ["image", "crop", "atlas", cell.name],
      });
      attachArtifact(artifact.id, "artifact", splitArtifact.id, "derived-from", {
        operation: "atlas.split",
        index: cell.index,
      });
      if (parentArtifact) {
        attachArtifact(artifact.id, "artifact", parentArtifact.id, "derived-from", {
          operation: "atlas.split",
          index: cell.index,
        });
      }
      appendArtifactEvent(artifact.id, {
        eventType: "derived",
        status: "completed",
        message: `Derived crop ${cell.name} from atlas split ${splitArtifact.id}`,
        payload: { splitArtifactId: splitArtifact.id, grid: cell.grid },
        source: "ravi.image.atlas",
        ...(ctx?.agentId ? { actor: ctx.agentId } : {}),
      });
      return artifact;
    });

    const sent: Array<Record<string, unknown>> = [];
    if (send) {
      for (const cell of manifest.results) {
        const delivered = await sendMediaWithOmniCli({
          filePath: cell.output,
          caption: renderCropCaption(caption, cell.name),
          type: "image",
          filename: basename(cell.output),
          target: {
            ...(channel ? { channel } : {}),
            ...(accountId ? { accountId } : {}),
            ...(chatId ? { chatId } : {}),
            ...(threadId ? { threadId } : {}),
          },
        });
        const delivery = {
          name: cell.name,
          transport: delivered.delivery.transport,
          ...(delivered.target.channel ? { channel: delivered.target.channel } : {}),
          accountId: delivered.target.accountId,
          instanceId: delivered.target.instanceId,
          chatId: delivered.target.chatId,
          ...(delivered.target.threadId ? { threadId: delivered.target.threadId } : {}),
          filename: delivered.filename,
          caption: renderCropCaption(caption, cell.name),
          ...(delivered.delivery.messageId ? { messageId: delivered.delivery.messageId } : {}),
          ...(delivered.delivery.status ? { status: delivered.delivery.status } : {}),
        };
        sent.push(delivery);
        const artifact = cropArtifacts.find((item) => item.title === cell.name);
        if (artifact) {
          appendArtifactEvent(artifact.id, {
            eventType: "sent",
            status: "completed",
            message: `Crop sent to ${delivered.target.chatId}`,
            payload: delivery,
            source: "ravi.image.atlas",
            ...(ctx?.agentId ? { actor: ctx.agentId } : {}),
          });
        }
      }
      appendArtifactEvent(splitArtifact.id, {
        eventType: "sent",
        status: "completed",
        message: `Sent ${sent.length} atlas crops`,
        payload: { sent },
        source: "ravi.image.atlas",
        ...(ctx?.agentId ? { actor: ctx.agentId } : {}),
      });
    }

    const payload = {
      success: true,
      artifactId: splitArtifact.id,
      artifact_id: splitArtifact.id,
      manifestPath: manifest.manifestPath,
      outputDir: manifest.output,
      parentArtifactId: parentArtifact?.id ?? null,
      crops: manifest.results.map((cell, index) => ({
        name: cell.name,
        filePath: cell.output,
        artifactId: cropArtifacts[index]?.id ?? null,
        grid: cell.grid,
        row: cell.row,
        col: cell.col,
      })),
      sent,
    };

    if (asJson) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(`✓ Atlas split: ${splitArtifact.id}`);
      console.log(`  Manifest: ${manifest.manifestPath}`);
      console.log(`  Output: ${manifest.output}`);
      console.log(`  Crops: ${manifest.results.length}`);
      if (sent.length > 0) console.log(`  Sent: ${sent.length}`);
    }

    return payload;
  }
}
