import { errorDiagnostic } from "../../utils/error-diagnostic.js";
/**
 * Artifacts Commands - generic Ravi artifact ledger.
 */

import "reflect-metadata";
import { file as bunFile } from "bun";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { ZodError } from "zod";
import { Arg, Command, CommandAccess, Group, Option, Returns } from "../decorators.js";
import {
  ContractError,
  contractDryRun,
  contractFail,
  pickFields,
  sanitizePublicContractMessage,
  suggestSimilar,
} from "../agent-contract.js";
import {
  assertHeldTurnMayPublishArtifact,
  heldTurnArtifactScope,
  isArtifactHiddenFromHeldTurn,
} from "../../permissions/source/artifact-publish.js";
import { assertCallerFileAccess, resolveCallerPath } from "../caller-cwd.js";
import { fail, getContext } from "../context.js";
import { CliExpectedError } from "../expected-error.js";
import { buildCliOffsetPagination, parseCliListLimit, parseCliListOffset } from "../pagination.js";
import { redactAbsolutePathsInText } from "../payload-error-message.js";
import {
  artifactCreateReturnSchema,
  artifactDetailsReturnSchema,
  artifactEventReturnSchema,
  artifactEventsReturnSchema,
  artifactListReturnSchema,
  artifactMutationReturnSchema,
  artifactPublishReturnSchema,
  artifactReleaseActivateReturnSchema,
  artifactRestoreReturnSchema,
  artifactSnapshotReturnSchema,
  artifactVersionShowReturnSchema,
  artifactVersionsReturnSchema,
} from "./operational-return-schemas.js";
import {
  ArtifactInputError,
  archiveArtifact,
  appendArtifactEvent,
  attachArtifact,
  createArtifact,
  createArtifactPackage,
  createArtifactVersion,
  getArtifactVersion,
  getArtifact,
  getArtifactDetails,
  inspectArtifactPublishStateReadOnly,
  listArtifactEvents,
  listArtifactVersions,
  listArtifactsPage,
  restoreArtifactVersion,
  updateArtifact,
  type ArtifactEvent,
  type ArtifactRecord,
  type ArtifactVersion,
} from "../../artifacts/store.js";
import {
  buildOverlayArtifactsPayload,
  normalizeLifecycle,
  resolveArtifactBlob,
} from "../../whatsapp-overlay/artifacts.js";
import { cloudAuthErrorFromUnknown } from "../../cloud-auth/errors.js";
import { activateArtifactReleaseInConsole, publishArtifactToConsole } from "../../artifacts/publish-client.js";

function printJson(payload: unknown): void {
  console.log(JSON.stringify(payload, null, 2));
}

function parseRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function parseJsonObject(value: string | undefined, label: string): Record<string, unknown> | undefined {
  if (!value?.trim()) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      fail(`${label} must be a JSON object.`);
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof Error && error.message.endsWith("must be a JSON object.")) throw error;
    fail(`${label} must be valid JSON.`);
  }
}

function parseJsonValue(value: string | undefined, label: string): unknown {
  if (!value?.trim()) return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    fail(`${label} must be valid JSON.`);
  }
}

function parseCsv(value: string | undefined): string[] | undefined {
  if (!value?.trim()) return undefined;
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseNumber(value: string | undefined, label: string): number | undefined {
  if (!value?.trim()) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) fail(`${label} must be a non-negative number.`);
  return parsed;
}

function parseInteger(value: string | undefined, label: string): number | undefined {
  const parsed = parseNumber(value, label);
  if (parsed === undefined) return undefined;
  if (!Number.isInteger(parsed)) fail(`${label} must be an integer.`);
  return parsed;
}

function parseArtifactOrderBy(value: string | undefined): "createdAt" | "updatedAt" | undefined {
  if (!value?.trim()) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "created" || normalized === "createdat" || normalized === "created_at") return "createdAt";
  if (normalized === "updated" || normalized === "updatedat" || normalized === "updated_at") return "updatedAt";
  fail(`Invalid --order-by: ${value}. Use createdAt|updatedAt.`);
}

function contextDefaults() {
  const ctx = getContext();
  return {
    sessionKey: ctx?.sessionKey,
    sessionName: ctx?.sessionName,
    agentId: ctx?.agentId,
    channel: ctx?.source?.channel,
    accountId: ctx?.source?.accountId,
    chatId: ctx?.source?.chatId,
  };
}

function summarizeArtifact(artifact: ArtifactRecord): Record<string, unknown> {
  return {
    id: artifact.id,
    kind: artifact.kind,
    title: artifact.title ?? null,
    status: artifact.status,
    filePath: artifact.filePath ?? null,
    blobPath: artifact.blobPath ?? null,
    sha256: artifact.sha256 ?? null,
    provider: artifact.provider ?? null,
    model: artifact.model ?? null,
    sessionName: artifact.sessionName ?? null,
    taskId: artifact.taskId ?? null,
    durationMs: artifact.durationMs ?? null,
    costUsd: artifact.costUsd ?? null,
    totalTokens: artifact.totalTokens ?? null,
    tags: artifact.tags,
    createdAt: artifact.createdAt,
    updatedAt: artifact.updatedAt,
    deletedAt: artifact.deletedAt ?? null,
  };
}

function summarizeEvent(event: ArtifactEvent): Record<string, unknown> {
  return {
    id: event.id,
    artifactId: event.artifactId,
    eventType: event.eventType,
    status: event.status ?? null,
    message: event.message ?? null,
    source: event.source ?? null,
    actor: event.actor ?? null,
    payload: event.payload ?? null,
    createdAt: event.createdAt,
  };
}

function summarizeVersion(version: ArtifactVersion): Record<string, unknown> {
  return {
    id: version.id,
    artifactId: version.artifactId,
    versionNumber: version.versionNumber,
    status: version.status,
    label: version.label ?? null,
    source: version.source,
    createdBy: version.createdBy ?? null,
    createdAt: version.createdAt,
    assetCount: version.assets.length,
    assets: version.assets.map((asset) => ({
      id: asset.id,
      path: asset.path,
      role: asset.role,
      visibility: asset.visibility,
      uri: asset.uri ?? null,
      filePath: asset.filePath ?? null,
      blobPath: asset.blobPath ?? null,
      mimeType: asset.mimeType ?? null,
      sizeBytes: asset.sizeBytes ?? null,
      sha256: asset.sha256 ?? null,
      metadata: asset.metadata ?? null,
    })),
    manifest: version.manifest,
    metadata: version.metadata ?? null,
  };
}

function printPublishResult(result: {
  artifact: unknown;
  artifactVersion: unknown;
  publish: unknown;
  release: unknown;
  routes: unknown[];
  url: string | null;
  upload: { attempted: number; skipped: number };
  localSync?: {
    status: string;
    artifactId?: string;
    versionNumber?: number;
    error?: string;
  };
}): void {
  const artifact = objectSummary(result.artifact);
  const version = objectSummary(result.artifactVersion);
  const publish = objectSummary(result.publish);
  const release = objectSummary(result.release);

  console.log("✓ Artifact publish finalized");
  if (artifact.id) console.log(`  Artifact: ${artifact.id}`);
  if (version.id) console.log(`  Version:  ${version.id}`);
  if (publish.id) console.log(`  Publish:  ${publish.id}`);
  if (release.id) console.log(`  Release:  ${release.id}`);
  if (result.routes.length > 0) console.log(`  Routes:   ${result.routes.length}`);
  console.log(`  Upload:   ${result.upload.attempted} direct, ${result.upload.skipped} staged`);
  console.log(`  URL:      ${result.url ?? "not returned by Console"}`);
  if (result.localSync?.status === "recorded") {
    console.log(
      `  Local:    recorded on ${result.localSync.artifactId ?? "artifact"} v${result.localSync.versionNumber ?? "?"}`,
    );
  } else if (result.localSync?.status === "failed") {
    console.log(`  Local:    remote published, but local sync failed: ${result.localSync.error ?? "unknown error"}`);
  }
}

function printReleaseActivationResult(result: {
  release: unknown;
  site: unknown;
  routes: unknown[];
  url: string | null;
  localSync?: {
    status: string;
    artifactId?: string;
    versionNumber?: number;
    error?: string;
  };
}): void {
  const release = objectSummary(result.release);
  const site = objectSummary(result.site);

  console.log("✓ Artifact release activated");
  if (site.id) console.log(`  Site:     ${site.id}`);
  if (release.id) console.log(`  Release:  ${release.id}`);
  if (result.routes.length > 0) console.log(`  Routes:   ${result.routes.length}`);
  console.log(`  URL:      ${result.url ?? "not returned by Console"}`);
  if (result.localSync?.status === "recorded") {
    console.log(
      `  Local:    recorded on ${result.localSync.artifactId ?? "artifact"}${
        result.localSync.versionNumber ? ` v${result.localSync.versionNumber}` : ""
      }`,
    );
  } else if (result.localSync?.status === "failed") {
    console.log(`  Local:    release activated, but local sync failed: ${result.localSync.error ?? "unknown error"}`);
  }
}

function objectSummary(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const id = (value as Record<string, unknown>).id;
  return typeof id === "string" ? { id } : {};
}

interface ArtifactInputIssue {
  path: Array<string | number>;
  code: string;
  message: string;
}

function displayArtifactPath(path: string): string {
  const trimmed = path.trim();
  if (!isAbsolute(trimmed)) return trimmed;
  return basename(trimmed) || "[REDACTED:path]";
}

function failArtifactInput(op: string, message: string, issues: ArtifactInputIssue[], asJson?: boolean): never {
  contractFail(op, "USAGE_ERROR", message, {
    ...{
      asJson,
      exitCode: 2,
      details: {
        suggestedAction: `Correct the command input and retry '${op}'.`,
        ...(issues.length > 0 ? { issues } : {}),
      },
    },
    diagnostic: errorDiagnostic(message, { operation: op }),
  });
}

function failArtifactPath(op: string, code: string, message: string, asJson?: boolean): never {
  contractFail(op, "USAGE_ERROR", message, {
    ...{
      asJson,
      exitCode: 2,
      details: {
        suggestedAction: `Pass an existing, readable local path to --path; relative paths resolve against the caller working directory. Then retry '${op}'.`,
        issues: [{ path: ["path"], code, message }],
      },
    },
    diagnostic: errorDiagnostic(message, { operation: op }),
  });
}

/**
 * Gateway and host-socket dispatch run the handler inside the daemon, so a
 * relative `--path` must resolve against the caller cwd, never the daemon's.
 */
function resolveArtifactSourcePath(
  op: string,
  path: string,
  options: { allowDirectory: boolean; asJson?: boolean },
): { path: string; isDirectory: boolean } {
  const resolved = resolveCallerPath(path);
  const display = displayArtifactPath(path);
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(resolved);
  } catch (error) {
    const errno = (error as NodeJS.ErrnoException).code;
    if (errno === "EACCES" || errno === "EPERM") {
      failArtifactPath(op, "not_readable", `--path is not readable: ${display}`, options.asJson);
    }
    failArtifactPath(op, "not_found", `--path was not found: ${display}`, options.asJson);
  }
  const isDirectory = stat.isDirectory();
  if (isDirectory && !options.allowDirectory) {
    failArtifactPath(op, "invalid_type", `--path must be a file: ${display}`, options.asJson);
  }
  if (!isDirectory && !stat.isFile()) {
    failArtifactPath(
      op,
      "invalid_type",
      options.allowDirectory
        ? `--path must be a regular file or directory: ${display}`
        : `--path must be a file: ${display}`,
      options.asJson,
    );
  }
  try {
    accessSync(resolved, isDirectory ? fsConstants.R_OK | fsConstants.X_OK : fsConstants.R_OK);
  } catch {
    failArtifactPath(op, "not_readable", `--path is not readable: ${display}`, options.asJson);
  }
  return { path: resolved, isDirectory };
}

const ARTIFACT_INPUT_FIELD_OPTIONS: Record<string, string> = {
  filePath: "path",
  mimeType: "mime",
  taskId: "task",
  sessionKey: "session",
  sessionName: "session",
  messageId: "message",
};

function optionFlag(option: string): string {
  return `--${option.replace(/[A-Z]/g, (character) => `-${character.toLowerCase()}`)}`;
}

function artifactValidationIssues(error: ZodError): ArtifactInputIssue[] {
  return error.issues.map((issue) => {
    const [field, ...rest] = issue.path.map((segment) => (typeof segment === "number" ? segment : String(segment)));
    const option = typeof field === "string" ? (ARTIFACT_INPUT_FIELD_OPTIONS[field] ?? field) : field;
    return {
      path: option === undefined ? [] : [option, ...rest],
      code: issue.code,
      message: issue.message,
    };
  });
}

/**
 * Store schema violations and caller-input failures are expected outcomes:
 * surface them as USAGE_ERROR with field issues instead of UNHANDLED_ERROR.
 */
function failOnArtifactInputError(op: string, error: unknown, asJson?: boolean): void {
  if (error instanceof ZodError) {
    const issues = artifactValidationIssues(error);
    const first = issues[0];
    const option = typeof first?.path[0] === "string" ? first.path[0] : undefined;
    const message = first
      ? `Invalid ${option ? optionFlag(option) : "artifact input"}: ${first.message}`
      : "Invalid artifact input.";
    failArtifactInput(op, message, issues, asJson);
  }
  if (error instanceof ArtifactInputError) {
    const message = redactAbsolutePathsInText(
      sanitizePublicContractMessage(error.message) ?? "Artifact input was invalid.",
    );
    failArtifactInput(op, message, [{ path: error.field ? [error.field] : [], code: "invalid", message }], asJson);
  }
}

function withArtifactInputContract<T>(op: string, asJson: boolean | undefined, run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof ContractError) throw error;
    failOnArtifactInputError(op, error, asJson);
    throw error;
  }
}

function failArtifactUsage(op: string, message: string, asJson?: boolean): never {
  contractFail(op, "USAGE_ERROR", message, {
    ...{
      asJson,
      exitCode: 2,
      details: { suggestedAction: `Inspect the command input and retry '${op}'.` },
    },
    diagnostic: errorDiagnostic(message, { operation: op }),
  });
}

function validateLocalPublishTarget(
  target: string,
  artifactVersion: number | undefined,
  asJson?: boolean,
): { kind: "artifact"; artifactId: string } | { kind: "file" | "directory" } {
  const reference = target.trim();
  if (!reference) failArtifactUsage("artifacts publish", "target is required.", asJson);

  if (reference.startsWith("art_")) {
    failIfHiddenFromHeldTurn("artifacts publish", reference, asJson);
    const inspection = inspectArtifactPublishStateReadOnly(reference, artifactVersion);
    if (!inspection.artifactExists) {
      failArtifactNotFound("artifacts publish", reference, asJson, inspection.candidates);
    }
    if (artifactVersion !== undefined && inspection.versionExists !== true) {
      failArtifactVersionNotFound("artifacts publish", reference, artifactVersion, asJson);
    }
    // A turn held below the agent publishes only the artifacts its OWN session made: the ledger entry points at a
    // file or a blob the daemon uploads with its own authority, so another session's artifact is another person's
    // file. The path the entry points at is checked as it is now (a link swapped since the artifact was made).
    if (inspection.artifact) {
      assertHeldTurnMayPublishArtifact(inspection.artifact, getContext()?.context);
      if (inspection.artifact.filePath) assertCallerFileAccess(inspection.artifact.filePath, "read");
    }
    return { kind: "artifact", artifactId: reference };
  }

  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(resolveCallerPath(reference, "read"));
  } catch {
    failArtifactUsage("artifacts publish", "Local publish target was not found.", asJson);
  }
  if (!stat.isFile() && !stat.isDirectory()) {
    failArtifactUsage("artifacts publish", "Publish target must be a file, directory, or local artifact id.", asJson);
  }
  return { kind: stat.isDirectory() ? "directory" : "file" };
}

function validateLocalReleaseActivation(
  id: string,
  artifactVersion: number | undefined,
  release: string | undefined,
  site: string | undefined,
  asJson?: boolean,
): void {
  if (!id.trim()) failArtifactUsage("artifacts release activate", "id is required.", asJson);
  failIfHiddenFromHeldTurn("artifacts release activate", id, asJson);
  const inspection = inspectArtifactPublishStateReadOnly(id, artifactVersion);
  if (!inspection.artifactExists) {
    failArtifactNotFound("artifacts release activate", id, asJson, inspection.candidates);
  }
  if (artifactVersion !== undefined && inspection.versionExists !== true) {
    failArtifactVersionNotFound("artifacts release activate", id, artifactVersion, asJson);
  }
  // Activating a release makes another session's artifact live on the hosted site: a turn held below the agent
  // does it only for the artifacts its OWN session made.
  if (inspection.artifact) assertHeldTurnMayPublishArtifact(inspection.artifact, getContext()?.context);
  if (artifactVersion === undefined && !release?.trim()) {
    failArtifactUsage(
      "artifacts release activate",
      "Missing release selector. Use --version <n> or --release <id> to activate an existing Pages release.",
      asJson,
    );
  }
  const releaseId = release?.trim() || undefined;
  const publishedEvent = [...inspection.publishedEvents].reverse().find((event) => {
    const payload = parseRecord(event.payload);
    const local = parseRecord(payload.local);
    const remote = parseRecord(payload.remote);
    const versionMatches = artifactVersion === undefined || Number(local.versionNumber) === artifactVersion;
    const releaseMatches = !releaseId || String(remote.releaseId ?? "") === releaseId;
    return versionMatches && releaseMatches;
  });
  if (!publishedEvent && (!releaseId || !site?.trim())) {
    const message =
      artifactVersion !== undefined
        ? `No Pages release is recorded for ${id} v${artifactVersion}. Publish that version first.`
        : "Activating an explicit release not recorded locally requires --site.";
    failArtifactUsage("artifacts release activate", message, asJson);
  }
}

// ============================================================
// Manual v2 contract helpers (error envelope + suggestions).
// Text mode keeps the legacy `fail()` behavior; `--json` emits the
// {success:false, op, error:{code, ...}} envelope. Exit taxonomy:
// 1 not-found/provider · 2 usage · 3 policy (write brake / dry-run).
// ============================================================

/**
 * A turn held below the agent sees only the artifacts its OWN session made. Another session's artifact answers
 * exactly like one that does not exist (same error, no suggestions), so the turn learns neither its content nor
 * whether the id exists. The operator and a turn with break-glass are not narrowed.
 */
function failIfHiddenFromHeldTurn(op: string, id: string, asJson?: boolean): void {
  const context = getContext()?.context;
  if (!heldTurnArtifactScope(context)) return;
  const artifact = getArtifact(id);
  // An unknown id answers the same as another session's: the turn cannot tell them apart, so this runs BEFORE any
  // argument validation (a missing --version, an unreadable --file) that would otherwise answer differently.
  if (!artifact || isArtifactHiddenFromHeldTurn(artifact, context)) failArtifactNotFound(op, id, asJson);
}

const ARTIFACT_ID_IN_TEXT = /art_[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*/g;

/** For a held turn: replace every artifact id of ANOTHER session found inside a value (strings, arrays, objects). */
function redactForeignArtifactIds<T>(value: T, ownId: string): T {
  const context = getContext()?.context;
  if (!heldTurnArtifactScope(context)) return value;
  const verdict = new Map<string, boolean>();
  const hidden = (artifactId: string): boolean => {
    if (artifactId === ownId) return false;
    let known = verdict.get(artifactId);
    if (known === undefined) {
      const record = getArtifact(artifactId);
      known = Boolean(record && isArtifactHiddenFromHeldTurn(record, context));
      verdict.set(artifactId, known);
    }
    return known;
  };
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") {
      return node.replace(ARTIFACT_ID_IN_TEXT, (match) => (hidden(match) ? "art_[hidden]" : match));
    }
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === "object") {
      return Object.fromEntries(Object.entries(node).map(([key, entry]) => [key, walk(entry)]));
    }
    return node;
  };
  return walk(value) as T;
}

function failArtifactNotFound(op: string, artifactRef: string, asJson?: boolean, readOnlyCandidates?: string[]): never {
  // Artifact ids from the cheap local SQLite ledger feed suggestions without
  // exposing artifact titles or content. A held turn gets none: the ids of other sessions' artifacts are not its.
  const held = heldTurnArtifactScope(getContext()?.context);
  const candidates = held
    ? []
    : (readOnlyCandidates ?? listArtifactsPage({ limit: 40 }).items.map((artifact) => artifact.id));
  contractFail(op, "ARTIFACT_NOT_FOUND", `Artifact not found: ${artifactRef}`, {
    ...{
      asJson,
      details: {
        suggestedAction: "Check the artifact id (see suggestions; list with: ravi artifacts list --json)",
        suggestions: suggestSimilar(artifactRef, candidates),
      },
    },
    diagnostic: errorDiagnostic(`Artifact not found: ${artifactRef}`, { operation: op }),
  });
}

function failArtifactVersionNotFound(
  op: string,
  artifactRef: string,
  versionNumber: number | undefined,
  asJson?: boolean,
): never {
  // Version numbers are dense integers per artifact; similarity suggestions
  // would be noise, so point at the version listing instead.
  contractFail(
    op,
    "ARTIFACT_VERSION_NOT_FOUND",
    `Artifact version not found: ${artifactRef}${versionNumber !== undefined ? ` v${versionNumber}` : ""}`,
    {
      ...{
        asJson,
        details: { suggestedAction: `List versions with: ravi artifacts versions ${artifactRef} --json` },
      },
      diagnostic: errorDiagnostic(
        `Artifact version not found: ${artifactRef}${versionNumber !== undefined ? ` v${versionNumber}` : ""}`,
        { operation: op },
      ),
    },
  );
}

/**
 * The artifact store throws `Artifact not found: <id>` / `Artifact version not
 * found: <id> vN` on unknown refs instead of returning null; map those throws
 * to the contract envelope (model: tasks getTaskDetailsForContract).
 */
function withArtifactContract<T>(op: string, artifactRef: string, asJson: boolean | undefined, run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof ContractError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    if (/^artifact version not found/i.test(message)) {
      const versionMatch = /v(\d+)\s*$/.exec(message);
      failArtifactVersionNotFound(op, artifactRef, versionMatch ? Number(versionMatch[1]) : undefined, asJson);
    }
    if (/^artifact not found/i.test(message)) failArtifactNotFound(op, artifactRef, asJson);
    failOnArtifactInputError(op, error, asJson);
    throw error;
  }
}

@Group({
  name: "artifacts",
  description: "Generic artifact ledger and lineage tools",
  scope: "open",
})
export class ArtifactsCommands {
  @Command({ name: "create", description: "Create a generic Ravi artifact record" })
  @CommandAccess({ kind: "mutate", resource: "artifacts", action: "create", risk: "medium" })
  @Returns(artifactCreateReturnSchema)
  create(
    @Option({ flags: "--kind <kind>", description: "Optional semantic artifact kind, e.g. image, report, trace" })
    kind?: string,
    @Option({ flags: "--title <text>", description: "Human title" }) title?: string,
    @Option({ flags: "--summary <text>", description: "Human summary" }) summary?: string,
    @Option({ flags: "--path <path>", description: "Local file or directory to ingest into artifact blob storage" })
    filePath?: string,
    @Option({ flags: "--entrypoint <path>", description: "Package entrypoint when --path is a directory" })
    entrypoint?: string,
    @Option({ flags: "--base-path <path>", description: "Package base path intent when --path is a directory" })
    basePath?: string,
    @Option({ flags: "--asset-base <path>", description: "Package asset base intent when --path is a directory" })
    assetBase?: string,
    @Option({ flags: "--uri <uri>", description: "External URI/reference" }) uri?: string,
    @Option({ flags: "--mime <type>", description: "MIME type override" }) mimeType?: string,
    @Option({ flags: "--provider <provider>", description: "Provider that produced the artifact" }) provider?: string,
    @Option({ flags: "--model <model>", description: "Model that produced the artifact" }) model?: string,
    @Option({ flags: "--prompt <text>", description: "Prompt or user instruction that generated the artifact" })
    prompt?: string,
    @Option({ flags: "--command <text>", description: "Command that produced the artifact" }) command?: string,
    @Option({ flags: "--duration-ms <n>", description: "Generation duration in milliseconds" }) durationMs?: string,
    @Option({ flags: "--cost-usd <n>", description: "Known cost in USD" }) costUsd?: string,
    @Option({ flags: "--input-tokens <n>", description: "Input token count" }) inputTokens?: string,
    @Option({ flags: "--output-tokens <n>", description: "Output token count" }) outputTokens?: string,
    @Option({ flags: "--total-tokens <n>", description: "Total token count" }) totalTokens?: string,
    @Option({ flags: "--metadata <json>", description: "Metadata JSON object" }) metadata?: string,
    @Option({ flags: "--metrics <json>", description: "Metrics JSON object" }) metrics?: string,
    @Option({ flags: "--lineage <json>", description: "Lineage JSON object" }) lineage?: string,
    @Option({ flags: "--input <json>", description: "Raw/structured input JSON" }) input?: string,
    @Option({ flags: "--output <json>", description: "Raw/structured output JSON" }) output?: string,
    @Option({ flags: "--tags <csv>", description: "Comma-separated tags" }) tags?: string,
    @Option({ flags: "--session <nameOrKey>", description: "Override session key/name" }) session?: string,
    @Option({ flags: "--task <id>", description: "Task id" }) taskId?: string,
    @Option({ flags: "--message <id>", description: "Channel message id" }) messageId?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const op = "artifacts create";
    const source = filePath?.trim()
      ? resolveArtifactSourcePath(op, filePath, { allowDirectory: true, asJson })
      : undefined;
    const ctx = contextDefaults();
    const artifactInput = {
      ...(kind?.trim() ? { kind } : {}),
      ...(title?.trim() ? { title } : {}),
      ...(summary?.trim() ? { summary } : {}),
      ...(source ? { filePath: source.path } : {}),
      ...(uri?.trim() ? { uri } : {}),
      ...(mimeType?.trim() ? { mimeType } : {}),
      ...(provider?.trim() ? { provider } : {}),
      ...(model?.trim() ? { model } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(command?.trim() ? { command } : {}),
      ...(session?.trim() ? { sessionName: session } : {}),
      // a held turn always stamps its own session key (--session stays a label): it must see what it creates
      ...(ctx.sessionKey && (!session || heldTurnArtifactScope(getContext()?.context))
        ? { sessionKey: ctx.sessionKey }
        : {}),
      ...(ctx.sessionName && !session ? { sessionName: ctx.sessionName } : {}),
      ...(ctx.agentId ? { agentId: ctx.agentId } : {}),
      ...(taskId?.trim() ? { taskId } : {}),
      ...(messageId?.trim() ? { messageId } : {}),
      ...(ctx.channel ? { channel: ctx.channel } : {}),
      ...(ctx.accountId ? { accountId: ctx.accountId } : {}),
      ...(ctx.chatId ? { chatId: ctx.chatId } : {}),
      ...(durationMs ? { durationMs: parseInteger(durationMs, "--duration-ms") } : {}),
      ...(costUsd ? { costUsd: parseNumber(costUsd, "--cost-usd") } : {}),
      ...(inputTokens ? { inputTokens: parseInteger(inputTokens, "--input-tokens") } : {}),
      ...(outputTokens ? { outputTokens: parseInteger(outputTokens, "--output-tokens") } : {}),
      ...(totalTokens ? { totalTokens: parseInteger(totalTokens, "--total-tokens") } : {}),
      ...(metadata ? { metadata: parseJsonObject(metadata, "--metadata") } : {}),
      ...(metrics ? { metrics: parseJsonObject(metrics, "--metrics") } : {}),
      ...(lineage ? { lineage: parseJsonObject(lineage, "--lineage") } : {}),
      ...(input ? { input: parseJsonValue(input, "--input") } : {}),
      ...(output ? { output: parseJsonValue(output, "--output") } : {}),
      tags: parseCsv(tags) ?? [],
    };

    const { artifact, packageResult } = withArtifactInputContract(op, asJson, () => {
      if (!source?.isDirectory) return { artifact: createArtifact(artifactInput), packageResult: null };
      const created = createArtifactPackage({
        rootPath: source.path,
        artifact: artifactInput,
        ...(entrypoint?.trim() ? { entrypoint } : {}),
        ...(basePath?.trim() ? { basePath } : {}),
        ...(assetBase?.trim() ? { assetBase } : {}),
        ...(ctx.agentId ? { createdBy: ctx.agentId } : {}),
      });
      return { artifact: created.artifact, packageResult: created };
    });

    const payload = {
      success: true,
      artifact,
      ...(packageResult
        ? {
            version: summarizeVersion(packageResult.version),
            package: packageResult.package,
          }
        : {}),
    };
    if (asJson) {
      printJson(payload);
    } else {
      console.log(`✓ Artifact created: ${artifact.id}`);
      if (artifact.blobPath) console.log(`  Blob: ${artifact.blobPath}`);
      if (packageResult) {
        console.log(`  Version: v${packageResult.version.versionNumber}`);
        console.log(`  Package: ${packageResult.package.fileCount} files, ${packageResult.package.entrypoint}`);
      }
    }
    return payload;
  }

  @Command({ name: "list", description: "List artifacts" })
  @CommandAccess({ kind: "read", resource: "artifacts", action: "list", risk: "low" })
  @Returns(artifactListReturnSchema)
  list(
    @Option({ flags: "--kind <kind>", description: "Filter by artifact kind" }) kind?: string,
    @Option({ flags: "--session <nameOrKey>", description: "Filter by session key or name" }) session?: string,
    @Option({ flags: "--task <id>", description: "Filter by task id" }) taskId?: string,
    @Option({ flags: "--tag <tag>", description: "Filter by tag" }) tag?: string,
    @Option({ flags: "--limit <n>", description: "Page size (default: 50, max: 500; rich max: 200)" }) limit?: string,
    @Option({ flags: "--offset <n>", description: "Number of matching artifacts to skip (default: 0)" })
    offset?: string,
    @Option({ flags: "--order-by <field>", description: "Sort by createdAt or updatedAt (default: createdAt)" })
    orderBy?: string,
    @Option({ flags: "--include-deleted", description: "Include archived/deleted artifacts" }) includeDeleted?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({
      flags: "--rich",
      description:
        "Return rich projection with stats and per-item lineage (task/session/agent refs). Honors --kind/--session/--task/--tag/--limit/--lifecycle/--agent; ignores --include-deleted.",
    })
    rich?: boolean,
    @Option({
      flags: "--lifecycle <type>",
      description: "Filter rich projection by lifecycle: pending|running|completed|failed|archived",
    })
    lifecycle?: string,
    @Option({ flags: "--agent <id>", description: "Filter rich projection by agent id" })
    agentId?: string,
    @Option({
      flags: "--fields <list>",
      description: "Comma-separated fields to keep on each listed item (standard listing; ignored with --rich)",
    })
    fields?: string,
  ) {
    // A turn held below the agent lists only its OWN session's artifacts, whatever --session says.
    const ownScope = heldTurnArtifactScope(getContext()?.context);
    if (rich) {
      const normalizedLifecycle = lifecycle?.trim() ? normalizeLifecycle(lifecycle.trim()) : null;
      if (lifecycle?.trim() && !normalizedLifecycle) {
        fail(`Invalid --lifecycle: ${lifecycle}. Use pending|running|completed|failed|archived.`);
      }
      const payload = buildOverlayArtifactsPayload({
        ...(limit ? { limit: parseInteger(limit, "--limit") } : {}),
        ...(offset ? { offset: parseCliListOffset(offset) } : {}),
        ...(orderBy ? { orderBy: parseArtifactOrderBy(orderBy) } : {}),
        ...(normalizedLifecycle ? { lifecycle: normalizedLifecycle } : {}),
        ...(kind?.trim() ? { kind: kind.trim() } : {}),
        ...(tag?.trim() ? { tag: tag.trim() } : {}),
        ...(taskId?.trim() ? { taskId: taskId.trim() } : {}),
        ...(session?.trim() ? { sessionId: session.trim() } : {}),
        ...(agentId?.trim() ? { agentId: agentId.trim() } : {}),
        ...(ownScope ? { sessionKey: ownScope.sessionKey } : {}),
      });
      printJson(payload);
      return payload;
    }

    const pageLimit = parseCliListLimit(limit);
    const pageOffset = parseCliListOffset(offset);
    const parsedOrderBy = parseArtifactOrderBy(orderBy);
    const filterOptions = {
      ...(kind?.trim() ? { kind: kind.trim() } : {}),
      ...(session?.trim() ? { session: session.trim() } : {}),
      ...(ownScope ? { sessionKey: ownScope.sessionKey } : {}),
      ...(taskId?.trim() ? { taskId: taskId.trim() } : {}),
      ...(tag?.trim() ? { tag: tag.trim() } : {}),
      ...(parsedOrderBy ? { orderBy: parsedOrderBy } : {}),
      includeDeleted: includeDeleted === true,
    };
    const page = listArtifactsPage({
      ...filterOptions,
      limit: pageLimit,
      offset: pageOffset,
    });
    const artifacts = page.items;
    const pagination = buildCliOffsetPagination({
      fields,
      baseCommand: ["ravi", "artifacts", "list"],
      limit: pageLimit,
      offset: pageOffset,
      returned: artifacts.length,
      total: page.total,
      options: [
        "--kind",
        kind?.trim() || null,
        "--session",
        session?.trim() || null,
        "--task",
        taskId?.trim() || null,
        "--tag",
        tag?.trim() || null,
        "--order-by",
        parsedOrderBy && parsedOrderBy !== "createdAt" ? parsedOrderBy : null,
        includeDeleted ? "--include-deleted" : null,
      ],
    });
    const payload = {
      total: page.total,
      pagination,
      items: pickFields(artifacts.map(summarizeArtifact), fields),
      artifacts: pickFields(artifacts.map(summarizeArtifact), fields),
    };
    if (asJson) {
      printJson(payload);
    } else if (artifacts.length === 0) {
      console.log("No artifacts found.");
    } else {
      console.log(
        `Artifacts (${artifacts.length} returned of ${page.total}, limit ${pageLimit}, offset ${pageOffset}):`,
      );
      for (const artifact of artifacts) {
        const label = artifact.title ?? artifact.summary ?? artifact.filePath ?? artifact.uri ?? artifact.kind;
        console.log(`${artifact.id} — ${artifact.kind} — ${label}`);
      }
      if (pagination.nextCommand) {
        console.log("\nNext page:");
        console.log(`  ${pagination.nextCommand}`);
      }
    }
    return payload;
  }

  @Command({ name: "show", description: "Show artifact details, links and events" })
  @CommandAccess({ kind: "read", resource: "artifacts", action: "show", risk: "low" })
  @Returns(artifactDetailsReturnSchema)
  show(
    @Arg("id", { description: "Artifact id" }) id: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const details = getArtifactDetails(id);
    if (!details || isArtifactHiddenFromHeldTurn(details.artifact, getContext()?.context)) {
      failArtifactNotFound("artifacts show", id, asJson);
    }
    // A held turn sees its own artifact, but links, events and lineage can name artifacts of other sessions (a derived
    // image, a package source): those ids are replaced, so the id of someone else's artifact is not learned here either.
    const payload = redactForeignArtifactIds({ ...details }, id);
    if (asJson) {
      printJson(payload);
    } else {
      const artifact = details.artifact;
      console.log(`${artifact.id} — ${artifact.kind}`);
      if (artifact.title) console.log(artifact.title);
      if (artifact.summary) console.log(artifact.summary);
      if (artifact.filePath) console.log(`File: ${artifact.filePath}`);
      if (artifact.blobPath) console.log(`Blob: ${artifact.blobPath}`);
      console.log(`Status: ${artifact.status}`);
      console.log(
        `Links: ${details.links.length} | Events: ${details.events.length} | Versions: ${details.versions.length}`,
      );
    }
    return payload;
  }

  @Command({ name: "snapshot", description: "Create an immutable version snapshot for an artifact" })
  @CommandAccess({ kind: "mutate", resource: "artifacts", action: "snapshot", risk: "medium" })
  @Returns(artifactSnapshotReturnSchema)
  snapshot(
    @Arg("id", { description: "Artifact id" }) id: string,
    @Option({ flags: "--label <text>", description: "Human label for this version" }) label?: string,
    @Option({ flags: "--status <status>", description: "Version status (default: active)" }) status?: string,
    @Option({ flags: "--source <source>", description: "Snapshot source" }) source?: string,
    @Option({ flags: "--message <text>", description: "Event message for the snapshot" }) message?: string,
    @Option({ flags: "--manifest <json>", description: "Extra manifest JSON object" }) manifest?: string,
    @Option({ flags: "--metadata <json>", description: "Version metadata JSON object" }) metadata?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    // A turn held below the agent changes only the artifacts its OWN session made: another session's answers as not found.
    failIfHiddenFromHeldTurn("artifacts snapshot", id, asJson);
    const ctx = contextDefaults();
    const version = withArtifactContract("artifacts snapshot", id, asJson, () =>
      createArtifactVersion(id, {
        ...(label?.trim() ? { label } : {}),
        ...(status?.trim() ? { status } : {}),
        ...(source?.trim() ? { source } : {}),
        ...(message?.trim() ? { message } : {}),
        ...(manifest ? { manifest: parseJsonObject(manifest, "--manifest") } : {}),
        ...(metadata ? { metadata: parseJsonObject(metadata, "--metadata") } : {}),
        ...(ctx.agentId ? { createdBy: ctx.agentId } : {}),
      }),
    );
    const payload = { success: true, version: summarizeVersion(version) };
    if (asJson) {
      printJson(payload);
    } else {
      console.log(`✓ Artifact version created: ${version.artifactId} v${version.versionNumber}`);
    }
    return payload;
  }

  @Command({ name: "versions", description: "List immutable versions for an artifact" })
  @CommandAccess({ kind: "read", resource: "artifacts", action: "versions", risk: "low" })
  @Returns(artifactVersionsReturnSchema)
  versions(
    @Arg("id", { description: "Artifact id" }) id: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    failIfHiddenFromHeldTurn("artifacts versions", id, asJson);
    const versions = redactForeignArtifactIds(
      withArtifactContract("artifacts versions", id, asJson, () => listArtifactVersions(id)),
      id,
    );
    const payload = {
      artifactId: id,
      total: versions.length,
      versions: versions.map(summarizeVersion),
    };
    if (asJson) {
      printJson(payload);
    } else if (versions.length === 0) {
      console.log("No artifact versions found.");
    } else {
      for (const version of versions) {
        console.log(`v${version.versionNumber} ${version.id} — ${version.status} — ${version.assets.length} asset(s)`);
      }
    }
    return payload;
  }

  @Command({ name: "version", description: "Show one immutable artifact version" })
  @CommandAccess({ kind: "read", resource: "artifacts", action: "version", risk: "low" })
  @Returns(artifactVersionShowReturnSchema)
  version(
    @Arg("id", { description: "Artifact id" }) id: string,
    @Option({ flags: "--version <n>", description: "Version number (default: latest)" }) versionNumber?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const parsedVersion = versionNumber ? parseInteger(versionNumber, "--version") : undefined;
    failIfHiddenFromHeldTurn("artifacts version", id, asJson);
    const version = redactForeignArtifactIds(
      withArtifactContract("artifacts version", id, asJson, () => getArtifactVersion(id, parsedVersion)),
      id,
    );
    if (!version) failArtifactVersionNotFound("artifacts version", id, parsedVersion, asJson);
    const payload = { artifactId: id, version: summarizeVersion(version) };
    if (asJson) {
      printJson(payload);
    } else {
      console.log(`${version.artifactId} v${version.versionNumber} — ${version.status}`);
      for (const asset of version.assets) {
        console.log(`  ${asset.role}: ${asset.path}${asset.sha256 ? ` (${asset.sha256.slice(0, 12)})` : ""}`);
      }
    }
    return payload;
  }

  @Command({ name: "restore", description: "Restore current artifact content from an immutable version" })
  @CommandAccess({ kind: "mutate", resource: "artifacts", action: "restore", risk: "medium" })
  @Returns(artifactRestoreReturnSchema)
  restore(
    @Arg("id", { description: "Artifact id" }) id: string,
    @Option({ flags: "--version <n>", description: "Version number to restore" }) versionNumber?: string,
    @Option({ flags: "--message <text>", description: "Event message for the restore" }) message?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    // A turn held below the agent changes only the artifacts its OWN session made: another session's answers as not found.
    failIfHiddenFromHeldTurn("artifacts restore", id, asJson);
    if (!versionNumber?.trim()) fail("--version is required.");
    const parsedVersion = parseInteger(versionNumber, "--version");
    if (parsedVersion === undefined) fail("--version is required.");
    const ctx = contextDefaults();
    // Declared UNBRAKED (Manual v2): restore is the reverse half of the
    // snapshot/restore pair and every restore records a new immutable version,
    // so the previous content is never lost.
    const result = withArtifactContract("artifacts restore", id, asJson, () =>
      restoreArtifactVersion(id, parsedVersion, {
        ...(ctx.agentId ? { actor: ctx.agentId } : {}),
        ...(message?.trim() ? { message } : {}),
      }),
    );
    const payload = {
      success: true,
      artifact: summarizeArtifact(result.artifact),
      restoredFrom: summarizeVersion(result.restoredFrom),
      restoreVersion: summarizeVersion(result.restoreVersion),
    };
    if (asJson) {
      printJson(payload);
    } else {
      console.log(
        `✓ Artifact restored: ${id} v${result.restoredFrom.versionNumber} -> v${result.restoreVersion.versionNumber}`,
      );
    }
    return payload;
  }

  @Command({ name: "update", description: "Edit artifact metadata and high-level fields" })
  @CommandAccess({ kind: "mutate", resource: "artifacts", action: "update", risk: "medium" })
  @Returns(artifactMutationReturnSchema)
  update(
    @Arg("id", { description: "Artifact id" }) id: string,
    @Option({ flags: "--title <text>", description: "Replace title" }) title?: string,
    @Option({ flags: "--summary <text>", description: "Replace summary" }) summary?: string,
    @Option({ flags: "--status <status>", description: "Replace status" }) status?: string,
    @Option({ flags: "--path <path>", description: "Replace/ingest file path" }) filePath?: string,
    @Option({ flags: "--uri <uri>", description: "Replace external URI/reference" }) uri?: string,
    @Option({ flags: "--mime <type>", description: "Replace MIME type" }) mimeType?: string,
    @Option({ flags: "--provider <provider>", description: "Replace provider" }) provider?: string,
    @Option({ flags: "--model <model>", description: "Replace model" }) model?: string,
    @Option({ flags: "--prompt <text>", description: "Replace prompt" }) prompt?: string,
    @Option({ flags: "--command <text>", description: "Replace command" }) command?: string,
    @Option({ flags: "--duration-ms <n>", description: "Replace duration in milliseconds" }) durationMs?: string,
    @Option({ flags: "--cost-usd <n>", description: "Replace known cost in USD" }) costUsd?: string,
    @Option({ flags: "--input-tokens <n>", description: "Replace input token count" }) inputTokens?: string,
    @Option({ flags: "--output-tokens <n>", description: "Replace output token count" }) outputTokens?: string,
    @Option({ flags: "--total-tokens <n>", description: "Replace total token count" }) totalTokens?: string,
    @Option({ flags: "--session <nameOrKey>", description: "Replace session name/key reference" }) session?: string,
    @Option({ flags: "--task <id>", description: "Replace task id" }) taskId?: string,
    @Option({ flags: "--message <id>", description: "Replace channel message id" }) messageId?: string,
    @Option({ flags: "--metadata <json>", description: "Merge metadata JSON object" }) metadata?: string,
    @Option({ flags: "--metrics <json>", description: "Merge metrics JSON object" }) metrics?: string,
    @Option({ flags: "--lineage <json>", description: "Merge lineage JSON object" }) lineage?: string,
    @Option({ flags: "--input <json>", description: "Replace raw/structured input JSON" }) input?: string,
    @Option({ flags: "--output <json>", description: "Replace raw/structured output JSON" }) output?: string,
    @Option({ flags: "--tags <csv>", description: "Replace tags" }) tags?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    // A turn held below the agent changes only the artifacts its OWN session made: another session's answers as not found.
    failIfHiddenFromHeldTurn("artifacts update", id, asJson);
    const source = filePath?.trim()
      ? resolveArtifactSourcePath("artifacts update", filePath, { allowDirectory: false, asJson })
      : undefined;
    const artifact = withArtifactContract("artifacts update", id, asJson, () =>
      updateArtifact(
        id,
        {
          ...(title?.trim() ? { title } : {}),
          ...(summary?.trim() ? { summary } : {}),
          ...(status?.trim() ? { status } : {}),
          ...(source ? { filePath: source.path } : {}),
          ...(uri?.trim() ? { uri } : {}),
          ...(mimeType?.trim() ? { mimeType } : {}),
          ...(provider?.trim() ? { provider } : {}),
          ...(model?.trim() ? { model } : {}),
          ...(prompt !== undefined ? { prompt } : {}),
          ...(command?.trim() ? { command } : {}),
          ...(durationMs ? { durationMs: parseInteger(durationMs, "--duration-ms") } : {}),
          ...(costUsd ? { costUsd: parseNumber(costUsd, "--cost-usd") } : {}),
          ...(inputTokens ? { inputTokens: parseInteger(inputTokens, "--input-tokens") } : {}),
          ...(outputTokens ? { outputTokens: parseInteger(outputTokens, "--output-tokens") } : {}),
          ...(totalTokens ? { totalTokens: parseInteger(totalTokens, "--total-tokens") } : {}),
          ...(session?.trim() ? { sessionName: session } : {}),
          ...(taskId?.trim() ? { taskId } : {}),
          ...(messageId?.trim() ? { messageId } : {}),
          ...(metadata ? { metadata: parseJsonObject(metadata, "--metadata") } : {}),
          ...(metrics ? { metrics: parseJsonObject(metrics, "--metrics") } : {}),
          ...(lineage ? { lineage: parseJsonObject(lineage, "--lineage") } : {}),
          ...(input ? { input: parseJsonValue(input, "--input") } : {}),
          ...(output ? { output: parseJsonValue(output, "--output") } : {}),
          ...(tags ? { tags: parseCsv(tags) ?? [] } : {}),
        },
        { actor: contextDefaults().agentId, mergeMetadata: true, mergeMetrics: true, mergeLineage: true },
      ),
    );
    const payload = { success: true, artifact };
    if (asJson) {
      printJson(payload);
    } else {
      console.log(`✓ Artifact updated: ${artifact.id}`);
    }
    return payload;
  }

  @Command({ name: "attach", description: "Attach an artifact to a task, session, message or any target" })
  @CommandAccess({ kind: "mutate", resource: "artifacts", action: "attach", risk: "medium" })
  @Returns(artifactMutationReturnSchema)
  attach(
    @Arg("id", { description: "Artifact id" }) id: string,
    @Arg("targetType", { description: "Target type, e.g. task, session, message, project" }) targetType: string,
    @Arg("targetId", { description: "Target id" }) targetId: string,
    @Option({ flags: "--relation <name>", description: "Relation name (default: related)" }) relation?: string,
    @Option({ flags: "--metadata <json>", description: "Link metadata JSON object" }) metadata?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    // A turn held below the agent changes only the artifacts its OWN session made: another session's answers as not found.
    failIfHiddenFromHeldTurn("artifacts attach", id, asJson);
    const link = withArtifactContract("artifacts attach", id, asJson, () =>
      attachArtifact(id, targetType, targetId, relation?.trim() || "related", parseJsonObject(metadata, "--metadata")),
    );
    const payload = { success: true, link };
    if (asJson) {
      printJson(payload);
    } else {
      console.log(`✓ Artifact attached: ${id} -> ${targetType}:${targetId}`);
    }
    return payload;
  }

  @Command({ name: "archive", description: "Soft-archive an artifact" })
  @CommandAccess({ kind: "mutate", resource: "artifacts", action: "archive", risk: "medium" })
  @Returns(artifactMutationReturnSchema)
  archive(
    @Arg("id", { description: "Artifact id" }) id: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    // A turn held below the agent changes only the artifacts its OWN session made: another session's answers as not found.
    failIfHiddenFromHeldTurn("artifacts archive", id, asJson);
    // Declared UNBRAKED (Manual v2): archive is a reversible soft-delete — the
    // artifact stays consultable with --include-deleted and its content stays
    // recoverable through `artifacts restore` — so no --execute brake applies.
    const artifact = withArtifactContract("artifacts archive", id, asJson, () =>
      archiveArtifact(id, contextDefaults().agentId),
    );
    const payload = { success: true, artifact };
    if (asJson) {
      printJson(payload);
    } else {
      console.log(`✓ Artifact archived: ${artifact.id}`);
    }
    return payload;
  }

  @Command({ name: "event", description: "Append an artifact lifecycle event" })
  @CommandAccess({ kind: "mutate", resource: "artifacts", action: "event", risk: "medium" })
  @Returns(artifactEventReturnSchema)
  event(
    @Arg("id", { description: "Artifact id" }) id: string,
    @Arg("eventType", { description: "Event type, e.g. started, completed, failed" }) eventType: string,
    @Option({ flags: "--status <status>", description: "Lifecycle status for this event" }) status?: string,
    @Option({ flags: "--message <text>", description: "Human-readable event message" }) message?: string,
    @Option({ flags: "--source <source>", description: "Event source" }) source?: string,
    @Option({ flags: "--payload <json>", description: "Structured event payload JSON object" }) payload?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    // A turn held below the agent changes only the artifacts its OWN session made: another session's answers as not found.
    failIfHiddenFromHeldTurn("artifacts event", id, asJson);
    const ctx = contextDefaults();
    const { artifact, event } = withArtifactContract("artifacts event", id, asJson, () => ({
      artifact: status?.trim() ? updateArtifact(id, { status }, { actor: ctx.agentId }) : undefined,
      event: appendArtifactEvent(id, {
        eventType,
        ...(status?.trim() ? { status } : {}),
        ...(message?.trim() ? { message } : {}),
        ...(source?.trim() ? { source } : {}),
        ...(payload ? { payload: parseJsonObject(payload, "--payload") } : {}),
        ...(ctx.agentId ? { actor: ctx.agentId } : {}),
      }),
    }));
    const result = { success: true, event, ...(artifact ? { artifact } : {}) };
    if (asJson) {
      printJson(result);
    } else {
      console.log(`✓ Artifact event appended: ${event.eventType}`);
    }
    return result;
  }

  @Command({ name: "events", description: "List artifact lifecycle events" })
  @CommandAccess({ kind: "read", resource: "artifacts", action: "events", risk: "low" })
  @Returns(artifactEventsReturnSchema)
  events(
    @Arg("id", { description: "Artifact id" }) id: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    try {
      failIfHiddenFromHeldTurn("artifacts events", id, asJson);
      const events = redactForeignArtifactIds(
        withArtifactContract("artifacts events", id, asJson, () => listArtifactEvents(id)),
        id,
      );
      const payload = { artifactId: id, total: events.length, events: events.map(summarizeEvent) };
      if (asJson) {
        printJson(payload);
      } else if (events.length === 0) {
        console.log("No artifact events found.");
      } else {
        for (const event of events) {
          console.log(
            `${new Date(event.createdAt).toISOString()} ${event.eventType}${event.status ? ` [${event.status}]` : ""}${
              event.message ? ` — ${event.message}` : ""
            }`,
          );
        }
      }
      return payload;
    } catch (error) {
      // Manual v2: contract errors already carry their envelope/exit code —
      // never let the legacy text funnel flatten them (model: agents.ts).
      if (error instanceof ContractError) throw error;
      fail(error instanceof Error ? error.message : String(error));
    }
  }

  @Command({
    name: "publish",
    description: "Upload a local artifact/file/directory to Console and optionally release it to Ravi Pages",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "artifacts",
    action: "publish",
    risk: "high",
    redactions: ["target", "description", "idempotencyKey", "reason"],
    requiresConfirmation: true,
  })
  @Returns(artifactPublishReturnSchema)
  async publish(
    @Arg("target", { description: "Local artifact id, file, or directory; use a directory with index.html for Pages" })
    target: string,
    @Option({ flags: "--project <project>", description: "Console project id or slug" }) project?: string,
    @Option({ flags: "--site <site>", description: "Console site id or slug to release to" }) site?: string,
    @Option({ flags: "--route <path>", description: "Site route path to mount the artifact at" }) route?: string,
    @Option({ flags: "--visibility <visibility>", description: "Requested visibility: private|protected_link|public" })
    visibility?: string,
    @Option({ flags: "--name <name>", description: "Published artifact name" }) name?: string,
    @Option({ flags: "--slug <slug>", description: "Published artifact slug" }) slug?: string,
    @Option({ flags: "--description <text>", description: "Published artifact description" }) description?: string,
    @Option({ flags: "--entrypoint <path>", description: "Package entrypoint path" }) entrypoint?: string,
    @Option({ flags: "--artifact-version <n>", description: "Local artifact version number (default: latest)" })
    artifactVersion?: string,
    @Option({ flags: "--base-path <path>", description: "Package base path intent" }) basePath?: string,
    @Option({ flags: "--asset-base <path>", description: "Package asset base intent" }) assetBase?: string,
    @Option({ flags: "--upload-session <id>", description: "Use an existing Console upload session" })
    uploadSession?: string,
    @Option({ flags: "--idempotency-key <key>", description: "Idempotency key for Console retries" })
    idempotencyKey?: string,
    @Option({ flags: "--reason <text>", description: "Release reason sent to Console" }) reason?: string,
    @Option({ flags: "--replace-release", description: "Replace the full active route map instead of merging" })
    replaceRelease?: boolean,
    @Option({ flags: "--no-activate", description: "Create publish records without activating a site release" })
    noActivate?: boolean,
    @Option({ flags: "--console <url>", description: "Console base URL" }) consoleUrl?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({
      flags: "--execute",
      description: "Actually upload/release to Console; default is a dry-run that only shows the plan (exit 3)",
    })
    execute?: boolean,
  ) {
    const parsedArtifactVersion = artifactVersion ? parseInteger(artifactVersion, "--artifact-version") : undefined;
    // The caller's file authority comes FIRST: before the plan or the "not found" answer, which would tell a caller
    // without Read whether a file exists. The daemon reads the bytes of a local target with its own authority.
    const publishSource = target.trim().startsWith("art_") ? target : resolveCallerPath(target, "read");
    const targetPlan = validateLocalPublishTarget(publishSource, parsedArtifactVersion, asJson);
    if (execute !== true) {
      // Write brake (Manual v2 7.8): publish uploads local bytes to Console
      // and (unless --no-activate) exposes them on a hosted Pages URL —
      // external exposure. Dry-run by default and exit 3 before any upload
      // session or Console call.
      contractDryRun(
        "artifacts publish",
        {
          target: targetPlan,
          project: project ?? null,
          site: site ?? null,
          routePresent: Boolean(route),
          visibility: visibility ?? null,
          namePresent: Boolean(name),
          slug: slug ?? null,
          entrypointPresent: Boolean(entrypoint),
          artifactVersion: parsedArtifactVersion ?? null,
          activate: !noActivate,
          replaceRelease: Boolean(replaceRelease),
        },
        { asJson },
      );
    }
    try {
      const result = await publishArtifactToConsole(publishSource, {
        project,
        site,
        route,
        visibility,
        name,
        slug,
        description,
        entrypoint,
        artifactVersion: parsedArtifactVersion,
        basePath,
        assetBase,
        uploadSession,
        idempotencyKey,
        reason,
        replaceRelease,
        activate: !noActivate,
        console: consoleUrl,
        json: asJson,
      });
      if (asJson) {
        printJson(result);
      } else {
        printPublishResult(result);
      }
      return result;
    } catch (error) {
      // Manual v2: contractFail/contractDryRun already emitted their envelope
      // and carry the exit taxonomy — never let the CloudAuthError funnel
      // swallow them (model: mail.ts).
      if (error instanceof ContractError || error instanceof CliExpectedError) throw error;
      throw cloudAuthErrorFromUnknown(error);
    }
  }

  @Command({ name: "blob", description: "Stream raw artifact bytes" })
  @CommandAccess({ kind: "read", resource: "artifacts", action: "blob", risk: "low" })
  @Returns.binary()
  async blob(@Arg("id", { description: "Artifact id" }) id: string): Promise<Response> {
    // A turn held below the agent reads the bytes of its own session's artifacts only; another session's artifact is
    // answered as not found (the same 404 as an unknown id).
    const heldContext = getContext()?.context;
    const result = await resolveArtifactBlob({
      artifactId: id,
      getArtifact: (artifactId) => {
        const record = getArtifact(artifactId);
        return record && isArtifactHiddenFromHeldTurn(record, heldContext) ? null : record;
      },
    });
    if (!result.ok) {
      return Response.json({ ok: false, error: result.error, code: result.code }, { status: result.status });
    }
    const headers = {
      "Content-Type": result.mimeType,
      "Content-Length": String(result.sizeBytes),
      "Cache-Control": "private, max-age=60",
    };
    return new Response(bunFile(result.path), { headers });
  }
}

@Group({
  name: "artifacts.release",
  description: "Manage hosted artifact releases",
  scope: "open",
})
export class ArtifactReleaseCommands {
  @Command({ name: "activate", description: "Activate an existing Pages release for a local artifact" })
  @CommandAccess({
    kind: "mutate",
    resource: "artifacts.release",
    action: "activate",
    risk: "high",
    requiresConfirmation: true,
  })
  @Returns(artifactReleaseActivateReturnSchema)
  async activate(
    @Arg("id", { description: "Local artifact id" }) id: string,
    @Option({
      flags: "--version <n>",
      description: "Local artifact version whose recorded release should be activated",
    })
    artifactVersion?: string,
    @Option({ flags: "--release <id>", description: "Explicit Console release id to activate" })
    release?: string,
    @Option({
      flags: "--site <site>",
      description: "Console site id or slug, required when --release is not recorded locally",
    })
    site?: string,
    @Option({ flags: "--console <url>", description: "Console base URL" }) consoleUrl?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({
      flags: "--execute",
      description: "Actually activate the release in Console; default is a dry-run that only shows the plan (exit 3)",
    })
    execute?: boolean,
  ) {
    const parsedArtifactVersion = artifactVersion ? parseInteger(artifactVersion, "--version") : undefined;
    validateLocalReleaseActivation(id, parsedArtifactVersion, release, site, asJson);
    if (execute !== true) {
      // Write brake (Manual v2 7.8): activating a release flips which content
      // is live on the hosted site — external exposure. Dry-run by default and
      // exit 3 before any Console call.
      contractDryRun(
        "artifacts release activate",
        {
          artifactId: id,
          artifactVersion: parsedArtifactVersion ?? null,
          release: release ?? null,
          site: site ?? null,
        },
        { asJson },
      );
    }
    try {
      const result = await activateArtifactReleaseInConsole(id, {
        artifactVersion: parsedArtifactVersion,
        release,
        site,
        console: consoleUrl,
        json: asJson,
      });
      if (asJson) {
        printJson(result);
      } else {
        printReleaseActivationResult(result);
      }
      return result;
    } catch (error) {
      // Manual v2: contractFail/contractDryRun already emitted their envelope
      // and carry the exit taxonomy — never let the CloudAuthError funnel
      // swallow them (model: mail.ts).
      if (error instanceof ContractError) throw error;
      throw cloudAuthErrorFromUnknown(error);
    }
  }
}
