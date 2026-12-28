// Console mode of mcp.ravi.so: the Console operation registry served as MCP
// tools, run as the person who signed in through the bridge's OAuth. The
// Worker resolves the token to (organizationId, userId, bridgeId, scopes) and
// calls the internal routes under `/api/internal/mcp/console/**` with the
// Worker HMAC; this module re-checks the membership, builds the actor and
// runs the registry. Writes take two calls: the first returns a preview and a
// short-lived confirmation token, the second (same input + token, or the
// token alone when it carries the input) runs it. The token (`rmc2`,
// `confirmations.ts`) is bound to the person, organization, bridge and OAuth
// client, and is consumed before the write runs: it confirms one run only.
// A 2026-07-28 client that declared elicitation confirms without a token in sight: the first call answers `input_required`
// with a one-boolean form whose `requestState` is that same token, and the retry carries the person's answer. When a Cursor or
// Devin launch lacks the organization's key, a client that declared URL elicitation is sent to the Console's secrets page
// first (owners and admins only). A client that declared the tasks extension gets a task to poll instead of the result of a
// confirmed call of an operation that opts in (`mcpTask`: a cloud run, a background call); `console-tasks.ts` owns them.
// A client that declared file uploads (the files extension) lists the files of `ravi.pages.ship` as file inputs: once the
// person confirmed, the call answers `upload_required` with one target per file, and the retry publishes what arrived.
// Neither the targets nor the state reach the model or a log.
// A bridge whose capability classes lack `write` neither lists nor runs a write, whoever calls through it
// (`capability-classes.ts`).
// An agent run (a token of a bridge that a module manages for the runs it starts,
// the contribution point `mcp/agent-bridges`) skips that step: its writes run only
// against an approval the person gave in the Console, or at once when the agent's
// writes are automatic.
// See `.ravi/specs/console/mcp-bridges/SPEC.md` (Console mode).

import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { ZodError, z } from "zod";

import { consoleLinkBase } from "@/lib/console-origin-config";
import { orgPath, orgSegment } from "@/lib/console-paths";
import { ConsoleApiError, type ConsoleApiErrorPayload } from "@/server/console/api-error";
import { inCloudRunScope } from "@/server/console/run-scope";
import {
  describeOperationChange,
  listOperationsForActor,
  operationAllowedForBoundProject,
  runOperation,
  type OperationActor,
  type OperationChangeLine,
  type OperationClass,
  type OperationConfirmationAudit,
  type OperationDefinition,
  type OperationMcpFiles,
  type OperationMcpTaskKind,
  type OperationPreflightNeed,
  type OperationPrepared,
  type OperationRunResult,
  type OperationUploadTarget,
} from "@/server/console/operations";
import { getPagesConnectorCatalogEntry, validateCatalogInput } from "@/server/console/pages/connectors/catalog";
import { db, schema } from "@/server/db";
import { type AgentBridge, agentBridges, bridgeAudience } from "@/server/mcp/agent-bridges";
import { storedBridgeKind } from "@/server/mcp/bridge-kind";
import { capabilityClassesAllowWrites, normalizeCapabilityClasses } from "@/server/mcp/capability-classes";
import {
  canonicalInputHash,
  canonicalJson,
  CONFIRMATION_STAGE_TTL_MS,
  UPLOAD_SESSION_TTL_MS,
  confirmationKeysFromEnv,
  confirmationStage,
  confirmationTokenDigest,
  CONSOLE_MCP_CONFIRMATION_TTL_MS,
  consumeConfirmation,
  mintConfirmation,
  mintConfirmationCarryingIfFits,
  oauthClientIdForCaller,
  verifyConfirmation,
  type ConfirmationBinding,
  type ConfirmationStage,
  type ConsoleMcpConfirmationKeys,
  type ConsumeConfirmationInput,
} from "@/server/mcp/confirmations";
import {
  cancelConsoleMcpTask,
  createCloudRunTask,
  readConsoleMcpTask,
  startBackgroundTask,
  taskKindFor,
  taskNotFound,
  updateConsoleMcpTask,
  type ConsoleMcpTaskDeps,
  type ConsoleMcpTaskView,
  type McpTaskBinding,
} from "@/server/mcp/console-tasks";
import { getMcpHmacConfig, McpHmacError, verifyMcpHmacRequest, type McpHmacConfig } from "@/server/mcp/internal-hmac";
import { CONSOLE_MCP_SCOPES } from "@/server/mcp/scopes";
import type { MemberRole } from "@/server/console/authorization";
import { loadRole } from "@/server/console/authorization";

/** OAuth scopes of the Console mode, from the one catalog (`scopes.ts`). Granted on the bridge consent screen. */
export { CONSOLE_MCP_SCOPES };

/** The confirmation token helpers live in `confirmations.ts`; these names stay importable from here. */
export { canonicalInputHash, canonicalJson, confirmationKeysFromEnv, CONSOLE_MCP_CONFIRMATION_TTL_MS, type ConsoleMcpConfirmationKeys };

/** Largest internal request body accepted from the Worker. */
export const CONSOLE_MCP_MAX_BODY_BYTES = 256 * 1024;

const CONFIRMATION_ARGUMENT = "confirmationToken";
/** Largest run input (canonical JSON) a token carries, so the confirm call can send the token alone. */
const CONFIRMATION_INLINE_INPUT_MAX_CHARS = 2048;

// One sentence per write tool, by audience: the whole rule (two routes, never confirming for the person) is in the modern
// generation's instructions (`CONSOLE_MODERN_INSTRUCTIONS` in `workers/mcp/src`), so a tool list of sixty tools does not repeat
// it sixty times. `tool-descriptions.test.ts` pins these and their length.

/**
 * A person's client that confirms with a token (every legacy client, and a 2026-07-28 client without confirmation forms). The
 * legacy `initialize` instructions keep their bytes and never say the model must not confirm for the person, so this sentence
 * does.
 */
export const WRITE_CONFIRMATION_GUIDANCE =
  "Changes data in two steps: the first call returns a preview and a confirmationToken; show the preview to the person and call again with the same arguments plus that token only after they agree; never confirm for them.";

/** A person's 2026-07-28 client that declared `elicitation.form`: no token in sight. */
export const ELICITATION_WRITE_GUIDANCE =
  "Changes data only after your client asks the person to confirm this exact change; if they do not, nothing changes, so do not call it again unless they ask.";

/** For a form client, a write whose preview may give the model steps to do first (files to upload): replaces the guidance above. */
export const ELICITATION_CALLER_STEPS_GUIDANCE =
  "Changes data only after your client asks the person to confirm; when a preview lists steps for you first (files to upload), do them, then call again with the same arguments plus that preview's confirmationToken.";

/** An agent run's token: its writes wait for the person's approval in the Console. */
export const AGENT_RUN_WRITE_GUIDANCE =
  "Changes data only after the person approves this exact call in the Ravi Console (agents set to automatic writes run it at once); if it is refused, do not retry it.";

const AGENT_RUN_WRITE_NOT_APPROVED =
  "The person denied this change or has not approved it. Do not retry it; tell the person what you wanted to change.";

export type ConsoleMcpCaller = {
  organizationId: string;
  userId: string;
  bridgeId: string;
  /** The OAuth scopes of the access token, as the Worker resolved them. */
  scopes: readonly string[];
  requestId: string;
  /** The access token's row id, sent by the Worker; ties a cloud bridge call to its run. */
  tokenId?: string | null;
  /**
   * The protocol generation of the request and what its client declared, sent by a Worker that serves MCP 2026-07-28.
   * Null for the legacy generation and for a Worker that predates it: the call then behaves as for every legacy client.
   */
  protocol?: ConsoleMcpProtocol | null;
};

/** The `protocol` block of a modern request (`.ravi/specs/console/mcp-bridges/SPEC.md`, Worker ↔ Console contract). */
export type ConsoleMcpProtocol = {
  era: "modern";
  version: "2026-07-28";
  client: { elicitationForm: boolean; elicitationUrl: boolean; tasks: boolean; filesUpload: boolean };
};

export type ConsoleMcpMember = {
  /** The member's organization role, loaded with its actions. */
  orgRole: MemberRole;
  /** The organization's slug, for links into the Console (`orgSegment`); the id is used when it is missing. */
  organizationSlug?: string | null;
  email: string | null;
  /**
   * The `kind` the bridge's metadata stores (`storedBridgeKind`): `undefined` or `null` for a person's bridge, the kind of a bridge a
   * module manages for its agent runs, and anything else (a symbol for metadata that is no object) is refused.
   */
  bridgeKind?: unknown;
  /**
   * The bridge's capability classes (`allowed_capability_classes_json`), read with the membership. A bridge without `write`
   * neither lists nor runs a write, whatever the token's scopes; a missing or malformed value reads as `["read"]`.
   */
  capabilityClasses: readonly string[];
};

export type ConsoleMcpToolAnnotations = {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
};

export type ConsoleMcpTool = {
  operationId: string;
  title: string;
  description: string;
  class: OperationClass;
  needsConfirmation: boolean;
  inputSchema: Record<string, unknown>;
  annotations: ConsoleMcpToolAnnotations;
};

/** The answer a client returns for one of the Console's `inputRequests` (2026-07-28), as the Worker forwards it. */
export type ConsoleMcpInputResponse = { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> };

/** One request embedded in an `input_required` answer: always `elicitation/create`, in form or URL mode. */
export type ConsoleMcpInputRequest = {
  method: "elicitation/create";
  params:
    | { mode: "form"; message: string; requestedSchema: Record<string, unknown> }
    | { mode: "url"; message: string; url: string };
};

export type ConsoleMcpCallResult =
  | { status: "ok"; operationId: string; class: OperationClass; output: unknown }
  | {
      status: "input_required";
      operationId: string;
      class: OperationClass;
      inputRequests: Record<string, ConsoleMcpInputRequest>;
      /** An `rmc2` token (stage `confirm` or `secret`); the retry sends it back byte for byte. Never shown to the model. */
      requestState: string;
    }
  /** The person answered the form or the link with anything but a yes: nothing ran. */
  | { status: "declined"; operationId: string; class: OperationClass }
  /**
   * The person confirmed a call whose files go through the files extension: the client uploads each file to its target, then
   * retries with the same arguments and this `requestState` (an `rmc2` of stage `upload`). Neither reaches the model.
   */
  | {
      status: "upload_required";
      operationId: string;
      class: OperationClass;
      uploads: OperationUploadTarget[];
      requestState: string;
    }
  /**
   * The confirmed call goes on as a task the client polls (`console-tasks.ts`): a 2026-07-28 request from a person's bridge that
   * declared the tasks extension, for an operation with `mcpTask`. The task's row exists before this answer.
   */
  | { status: "task"; operationId: string; class: OperationClass; task: ConsoleMcpTaskView }
  | {
      status: "confirmation_required";
      operationId: string;
      class: OperationClass;
      summary: string;
      changes: OperationChangeLine[];
      confirmationToken: string;
      expiresAt: string;
    };

export type ConsoleMcpToolsDeps = Pick<ConsoleMcpTaskDeps, "taskStore" | "newTaskId" | "scheduleBackground"> & {
  loadMember?: (input: { organizationId: string; userId: string; bridgeId: string }) => Promise<ConsoleMcpMember | null>;
  listOperations?: typeof listOperationsForActor;
  runOperation?: (input: Parameters<typeof runOperation>[0]) => Promise<OperationRunResult>;
  describeChange?: typeof describeOperationChange;
  /** Checks a write's input before a preview is issued; throws ConsoleApiError/ZodError when invalid. */
  validateWriteInput?: (definition: OperationDefinition, input: Record<string, unknown>) => void;
  /** Defaults to the definition's own `prepareConfirmation`. */
  prepareConfirmation?: (
    definition: OperationDefinition,
    call: Parameters<NonNullable<OperationDefinition["prepareConfirmation"]>>[0],
  ) => Promise<OperationPrepared | null>;
  confirmationKeys?: () => ConsoleMcpConfirmationKeys | null;
  /** The OAuth client row a person's write token is bound to. Defaults to the caller's `mcp_oauth_tokens` row. */
  oauthClientId?: (caller: ConsoleMcpCaller) => Promise<string | null>;
  /** Marks a verified token used, once; false when it already was (`confirmation_used`). Defaults to `mcp_confirmations`. */
  consumeConfirmation?: (input: ConsumeConfirmationInput) => Promise<boolean>;
  now?: () => number;
  /** The `jti` of a new confirmation token; must be a UUID. */
  randomId?: () => string;
  /** The Console origin of links handed to the person (URL elicitation). Defaults to `consoleLinkBase()`. */
  linkBase?: () => string;
  /**
   * The agent bridges installed, by `kind`, read only when a bridge names a kind: a person's call never calls it. Defaults to the
   * contributions of the installed modules (`mcp/agent-bridges`).
   */
  bridges?: () => ReadonlyMap<string, AgentBridge>;
};

/**
 * Tools this person may call through this token: reads with the read scope, writes also with the write scope and only on a
 * bridge whose capability classes include `write`.
 */
export async function listConsoleMcpTools(caller: ConsoleMcpCaller, deps: ConsoleMcpToolsDeps = {}) {
  requireScope(caller, CONSOLE_MCP_SCOPES.read);
  const { actor, bridge, writesAllowed } = await actorFor(caller, deps);
  const definitions = (deps.listOperations ?? listOperationsForActor)(actor);
  const audience: ToolAudience = bridge ? "agent_run" : elicitationOf(caller).form ? "person_elicitation" : "person";
  // The files variant only for a person's bridge whose 2026-07-28 client declared file uploads.
  const filesExtension = !bridge && filesUploadDeclared(caller);
  const tools: ConsoleMcpTool[] = [];
  for (const definition of definitions) {
    if (!toolAllowedOnMcp(definition)) continue;
    if (definition.class === "write" && !caller.scopes.includes(CONSOLE_MCP_SCOPES.write)) continue;
    if (definition.class === "write" && !writesAllowed) continue;
    if (bridge?.deniedOperations.includes(definition.id)) continue;
    // An agent run sees only what stays in its project: no calendar, bugs, Library or control of other runs.
    if (bridge && !operationAllowedForBoundProject(definition.id)) continue;
    tools.push(toolFor(definition, audience, filesExtension));
  }
  // One order for every caller and every call (the registry's order follows module composition), so the Worker can keep
  // it and two answers for one caller are byte-identical.
  tools.sort((left, right) => (left.operationId < right.operationId ? -1 : left.operationId > right.operationId ? 1 : 0));
  return { tools };
}

/**
 * Calls one operation. A read runs at once. A write on a bridge whose capability classes lack `write` never runs, before any
 * other check (`403 capability_class_not_allowed`): no scope, preview or approval can change that. A write without a valid
 * `confirmationToken` never runs: it returns the preview and an `rmc2` token bound to (person, organization, bridge, OAuth
 * client, operation, input); the same call with the token runs it. A token that carries its run input (small inputs, and every
 * input an operation prepared) also confirms on its own: the call sends only the token. A token is consumed right before the
 * write runs (`runOperation`'s `beforeDispatch`, after the registry's rate limit), so it confirms one run: a second use is
 * `409 confirmation_used`, whatever the first run's outcome. A call the registry refuses before running keeps its token.
 *
 * On a 2026-07-28 request from a person's bridge, a client that declared `elicitation.form` gets the same token as the
 * `requestState` of an `input_required` form instead of a preview, and a `confirmationToken` it sends is `confirmation_invalid`,
 * except the token of a preview that gave the model steps to do first (files to upload), which opens that form (and is
 * repeated next to the answer to it, since the client repeats the call that opened the form; it never runs on route 1); a client that declared `elicitation.url` is first sent to the Console's secrets page when the
 * operation's `preflight` finds the organization's key missing. A retry carries `requestState` and `inputResponses`: a yes
 * consumes the token and goes on, anything else consumes it as `declined` and runs nothing. A `requestState` where no input
 * was asked (a read, an agent run, a legacy request) is `400 request_state_invalid`.
 */
export async function callConsoleMcpTool(
  caller: ConsoleMcpCaller,
  input: {
    operationId: string;
    arguments: Record<string, unknown>;
    requestState?: string;
    inputResponses?: Record<string, ConsoleMcpInputResponse>;
  },
  deps: ConsoleMcpToolsDeps = {},
): Promise<ConsoleMcpCallResult> {
  requireScope(caller, CONSOLE_MCP_SCOPES.read);
  const { actor, bridge, writesAllowed, organizationSlug } = await actorFor(caller, deps);
  const definition = (deps.listOperations ?? listOperationsForActor)(actor).find(
    (candidate) => candidate.id === input.operationId,
  );
  if (!definition || !toolAllowedOnMcp(definition)) {
    throw new ConsoleApiError(404, { error: "operation_not_found" });
  }
  // Checked before the write scope, so a client is not sent to ask the person for a scope this bridge would still refuse.
  if (definition.class !== "read" && !writesAllowed) {
    throw new ConsoleApiError(403, { error: "capability_class_not_allowed" });
  }
  // An agent run's bridge never gets elicitation, whatever its client declared: its writes wait for an approval instead.
  const elicitation = bridge ? NO_ELICITATION : elicitationOf(caller);
  // Nor the files extension: its uploads are a person's client's, after the person confirmed.
  const filesExtension = !bridge && filesUploadDeclared(caller) && Boolean(definition.mcpFiles);
  const answering = input.requestState !== undefined || input.inputResponses !== undefined;
  // The retry after `upload_required` from a 2026-07-28 client that no longer declares `files.upload` is told which capability
  // is missing before its state is verified, whatever else it declares (only the stage is peeked, to tell it from a form answer).
  if (
    !bridge &&
    definition.mcpFiles &&
    !filesExtension &&
    caller.protocol?.era === "modern" &&
    input.requestState !== undefined &&
    confirmationStage(input.requestState) === "upload"
  ) {
    throw capabilityRequired();
  }
  if (answering && (!definition.needsConfirmation || !(elicitation.form || elicitation.url || filesExtension))) {
    throw requestStateInvalid();
  }
  const run = deps.runOperation ?? ((args) => runOperation(args));

  if (bridge) return callAsAgentRun(caller, actor, bridge, definition, input.arguments, deps);

  if (!definition.needsConfirmation) {
    const result = await run({ id: definition.id, actor, input: input.arguments });
    return { status: "ok", operationId: result.id, class: result.class, output: result.output };
  }

  requireScope(caller, CONSOLE_MCP_SCOPES.write);
  const { [CONFIRMATION_ARGUMENT]: rawToken, ...operationInput } = input.arguments;
  const sentToken = Object.hasOwn(input.arguments, CONFIRMATION_ARGUMENT);
  const keys = (deps.confirmationKeys ?? confirmationKeysFromEnv)();
  if (!keys) throw new ConsoleApiError(503, { error: "operation_unavailable", reason: "confirmation_not_configured" });
  const oauthClientId = await (deps.oauthClientId ?? oauthClientIdForCaller)(caller);
  const now = (deps.now ?? Date.now)();
  const binding = {
    userId: caller.userId,
    organizationId: caller.organizationId,
    bridgeId: caller.bridgeId,
    oauthClientId,
    operationId: definition.id,
  };
  const files = filesFlowOf(caller, definition, operationInput, filesExtension);
  const flow: WriteFlow = { caller, actor, definition, operationInput, keys, binding, now, elicitation, files, organizationSlug, deps };

  if (answering) {
    // The retry after the upload: the client repeats the call that got `upload_required` (its arguments, and the token it
    // confirmed with, if any) plus the state.
    if (input.requestState !== undefined && confirmationStage(input.requestState) === "upload") {
      return runAfterUpload(flow, input.requestState, sentToken ? { token: rawToken } : null);
    }
    if (input.requestState === undefined) throw confirmationInvalid();
    // The person answers the form. The client repeats the call that opened it, so a form a token opened (a preview with steps
    // first) is answered with that very token as an argument again; any other token next to an answer would be the model's
    // word instead (`answerInputRequest` checks the state is such a form).
    if (sentToken && rawToken !== input.requestState) throw confirmationInvalid();
    return answerInputRequest(flow, input.requestState, input.inputResponses ?? {}, sentToken);
  }

  // A form client confirms in the form, never with a token: the only token it is handed is the preview of an operation that
  // gives the model steps to do first (files to upload), and sending that one back opens the form instead of running. Files
  // of the extension give the model no step, so their calls never take a token from a form client.
  if (elicitation.form && sentToken) {
    if (files) throw confirmationInvalid();
    return formAfterCallerSteps(flow, rawToken);
  }

  if (rawToken === undefined || rawToken === null || rawToken === "") {
    validateWrite(flow);
    if (files) await zodAsPayloadInvalid(() => files.hook.precheck(actor, files.input));
    if (elicitation.url && definition.preflight) {
      const need = await preflightOf(flow);
      if (need) return secretRequest(flow, need);
    }
    return requestConfirmation(flow);
  }

  if (typeof rawToken !== "string") throw new ConsoleApiError(400, { error: "confirmation_invalid" });
  const tokenOnly = Object.keys(operationInput).length === 0;
  const inputHash = tokenOnly ? null : canonicalInputHash(operationInput);
  const verified = verifyConfirmation(rawToken, { ...binding, stage: "confirm", inputHash }, keys, now);
  if (!verified.ok) throw new ConsoleApiError(409, { error: verified.error });
  // A token handed to a form client only opens the form: the person confirms there, never the model with it.
  if (verified.formOnly) throw confirmationInvalid();
  return runConfirmed(flow, verified, { via: "token", token: rawToken });
}

/** What the person's write call carries from one step of the confirmation to the next. */
type WriteFlow = {
  caller: ConsoleMcpCaller;
  actor: OperationActor;
  definition: OperationDefinition;
  /** The arguments without `confirmationToken`. */
  operationInput: Record<string, unknown>;
  keys: ConsoleMcpConfirmationKeys;
  binding: Omit<ConfirmationBinding, "stage">;
  now: number;
  elicitation: ElicitationModes;
  /** The files extension's flow, when the arguments list files as file inputs from a client that declared uploads. */
  files: FilesFlow | null;
  organizationSlug: string | null;
  deps: ConsoleMcpToolsDeps;
};

/** The operation's files hook and its own input for the arguments (the file inputs in the operation's manifest form). */
type FilesFlow = { hook: OperationMcpFiles; input: Record<string, unknown> };

type ElicitationModes = { form: boolean; url: boolean };

const NO_ELICITATION: ElicitationModes = { form: false, url: false };

/** The form a client shows before a write runs: one required yes or no, no by default. */
const CONFIRM_REQUESTED_SCHEMA = {
  type: "object",
  properties: { confirm: { type: "boolean", title: "Apply this change", default: false } },
  required: ["confirm"],
} as const;

/** The ids of the Console's `inputRequests`: the confirmation form, and the link to a missing secret. */
const CONFIRM_REQUEST_KEY = "confirm";
const SECRET_REQUEST_KEY = "secret";

/** Whether a 2026-07-28 request declared file uploads (`extensions["io.modelcontextprotocol/files"].upload`). */
function filesUploadDeclared(caller: ConsoleMcpCaller): boolean {
  const protocol = caller.protocol;
  return Boolean(protocol && protocol.era === "modern" && protocol.client.filesUpload);
}

/**
 * The files extension's flow of a person's write, or null when the call goes on as before. For a client that declared uploads,
 * file inputs become the operation's own input (inline `data` and paths that do not align are `payload_invalid`), and the
 * operation's own files form is refused: these clients never get an upload link. A 2026-07-28 client that did not declare
 * uploads and sends a file input without its bytes is `400 capability_required` (the Worker's `-32021`); the legacy generation
 * is refused by the operation's own validation, as before.
 */
function filesFlowOf(
  caller: ConsoleMcpCaller,
  definition: OperationDefinition,
  input: Record<string, unknown>,
  filesExtension: boolean,
): FilesFlow | null {
  const hook = definition.mcpFiles;
  if (!hook) return null;
  const carried = hook.filesIn(input);
  if (!filesExtension) {
    if (carried === "file_inputs" && caller.protocol?.era === "modern") {
      if (hook.needsUpload(input)) throw capabilityRequired();
      hook.toOperationInput(input);
    }
    return null;
  }
  if (carried === "own") {
    throw new ConsoleApiError(400, {
      error: "payload_invalid",
      fieldErrors: {
        files: "List each file as a file input, with its path at the same index of paths: your client uploads the files after the person confirms.",
      },
    });
  }
  if (carried === "none") return null;
  return { hook, input: hook.toOperationInput(input) };
}

/** A file input without its bytes from a client that did not declare uploads (files extension, `-32021`). */
function capabilityRequired(): ConsoleApiError {
  const payload: ConsoleApiErrorPayload & { requiredCapabilities: Record<string, unknown> } = {
    error: "capability_required",
    requiredCapabilities: { extensions: { [FILES_EXTENSION]: { upload: {} } } },
  };
  return new ConsoleApiError(400, payload);
}

const FILES_EXTENSION = "io.modelcontextprotocol/files";

/** The elicitation modes a person's call may use: what a 2026-07-28 request declared, nothing on the legacy generation. */
function elicitationOf(caller: ConsoleMcpCaller): ElicitationModes {
  const protocol = caller.protocol;
  if (!protocol || protocol.era !== "modern") return NO_ELICITATION;
  return { form: protocol.client.elicitationForm, url: protocol.client.elicitationUrl };
}

/**
 * Nothing has run yet and the person must agree: a form (`input_required`, the token is the `requestState`) for a client that
 * declared `elicitation.form`, otherwise the preview and its `confirmationToken`. The operation may prepare what the confirmed
 * call needs first; a prepared input rides in the token.
 */
async function requestConfirmation(flow: WriteFlow): Promise<ConsoleMcpCallResult> {
  const { definition, operationInput, deps } = flow;
  const jti = (deps.randomId ?? randomUUID)();
  const expiresAtMs = flow.now + CONSOLE_MCP_CONFIRMATION_TTL_MS;
  const prepare = deps.prepareConfirmation ?? ((target, call) => target.prepareConfirmation?.(call) ?? Promise.resolve(null));
  // Files of the extension are staged only after the person confirmed (`openUploadStage`): nothing to prepare, no link.
  const prepared = flow.files
    ? null
    : await zodAsPayloadInvalid(() => prepare(definition, { actor: flow.actor, input: operationInput, tokenId: jti, expiresAtMs }));
  const unsigned = {
    ...flow.binding,
    stage: "confirm" as const,
    jti,
    inputHash: canonicalInputHash(operationInput),
    expiresAtMs,
  };
  const changes = prepared?.changes ?? (deps.describeChange ?? describeOperationChange)(definition.id, flow.files?.input ?? operationInput);
  const callerSteps = prepared?.callerSteps ?? [];

  if (flow.elicitation.form && callerSteps.length === 0) {
    // The retry always resends the arguments, so only a prepared input (which exists only in the token) rides in it.
    const token = prepared ? mintCarryingPrepared(unsigned, prepared, flow.keys) : mintConfirmation(unsigned, flow.keys);
    return confirmForm(flow, token, changes);
  }

  // A small input rides in the token when the encoded token still fits (multi-byte text takes more room there than its
  // length says); otherwise the confirm call sends the arguments again. A prepared input exists only in the token, since
  // the confirm call cannot send it: one that does not fit is refused as arguments too large, before anyone confirms.
  let minted: { token: string; carriesInput: boolean };
  if (prepared) {
    // A form client's token of a preview with steps first only opens the form (`formAfterCallerSteps`), never route 1.
    const formOnly = flow.elicitation.form;
    minted = { token: mintCarryingPrepared({ ...unsigned, formOnly }, prepared, flow.keys), carriesInput: true };
  } else if (!flow.files && canonicalJson(operationInput).length <= CONFIRMATION_INLINE_INPUT_MAX_CHARS) {
    // Files of the extension confirm with the arguments: the retry after the upload resends them anyway.
    minted = mintConfirmationCarryingIfFits({ ...unsigned, runInput: operationInput }, flow.keys);
  } else {
    minted = { token: mintConfirmation(unsigned, flow.keys), carriesInput: false };
  }
  const confirmWith = minted.carriesInput
    ? `call again with only "confirmationToken" (the token carries these arguments), or with the same arguments plus it, only after they agree.`
    : "call again with the same arguments and confirmationToken only after they agree.";
  // A form client gets a preview only when the model has steps to do first; its token then opens the form, so the person
  // still confirms in their client and the model never does.
  const summary = flow.elicitation.form
    ? `${definition.title}. Nothing has changed yet. Do the steps below first, then call again with the same arguments plus confirmationToken: your client then asks the person to confirm, and nothing changes before they agree.`
    : `${definition.title}. Nothing has changed yet. Show this preview to the person and ${confirmWith}`;
  return {
    status: "confirmation_required",
    operationId: definition.id,
    class: definition.class,
    summary,
    changes: [...changes, ...callerSteps],
    confirmationToken: minted.token,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

/** The one-boolean form a client that declared `elicitation.form` shows the person, with the token as its `requestState`. */
function confirmForm(flow: WriteFlow, token: string, changes: OperationChangeLine[]): ConsoleMcpCallResult {
  const message = [
    `${flow.definition.title}. Nothing changes until you confirm.`,
    ...changes.map((line) => `${line.label}: ${line.value}`),
  ].join("\n");
  return {
    status: "input_required",
    operationId: flow.definition.id,
    class: flow.definition.class,
    inputRequests: {
      [CONFIRM_REQUEST_KEY]: {
        method: "elicitation/create",
        params: { mode: "form", message, requestedSchema: structuredClone(CONFIRM_REQUESTED_SCHEMA) },
      },
    },
    requestState: token,
  };
}

/**
 * A form client sends back the token of a preview that gave the model steps to do first (`callerSteps`: a files-mode
 * `ravi.pages.ship` uploads its files before anyone confirms). The token is verified against these arguments as on route 1,
 * is not spent, and becomes the `requestState` of the form: only the person's yes in the form runs the write, once. The form
 * names the change from the arguments, never the steps. The arguments are required (the retry resends them, and the state binds
 * them). Any other token from a form client is `confirmation_invalid`: the model never confirms for the person. The answer to
 * this form repeats the call that opened it, so it may carry this same token as an argument again (`answerInputRequest`).
 */
function formAfterCallerSteps(flow: WriteFlow, rawToken: unknown): ConsoleMcpCallResult {
  if (typeof rawToken !== "string" || rawToken === "" || Object.keys(flow.operationInput).length === 0) {
    throw confirmationInvalid();
  }
  const verified = verifyConfirmation(
    rawToken,
    { ...flow.binding, stage: "confirm", inputHash: canonicalInputHash(flow.operationInput) },
    flow.keys,
    flow.now,
  );
  if (!verified.ok) throw new ConsoleApiError(409, { error: verified.error });
  // A form client is handed a token only by an operation that prepares its input (which then rides in the token), and only
  // a token minted for a form client opens a form: a route 1 token never does, so no token both opens a form and runs on
  // route 1.
  const prepares = Boolean(flow.deps.prepareConfirmation ?? flow.definition.prepareConfirmation);
  if (!prepares || !verified.input || !verified.formOnly) throw confirmationInvalid();
  const changes = (flow.deps.describeChange ?? describeOperationChange)(flow.definition.id, flow.operationInput);
  return confirmForm(flow, rawToken, changes);
}

function mintCarryingPrepared(
  unsigned: Parameters<typeof mintConfirmation>[0],
  prepared: OperationPrepared,
  keys: ConsoleMcpConfirmationKeys,
): string {
  const minted = mintConfirmationCarryingIfFits({ ...unsigned, runInput: prepared.input }, keys);
  if (!minted.carriesInput) {
    throw new ConsoleApiError(400, {
      error: "payload_invalid",
      fieldErrors: { input: "These arguments are too long to confirm in one step. Shorten them (title, route) and call again." },
    });
  }
  return minted.token;
}

/**
 * The organization lacks what the call needs and this person can set it: a URL elicitation to the Console page where it is set,
 * with a stage `secret` token as `requestState`. The link is the Console's own origin and the organization's path; it carries
 * no secret and signs nobody in.
 */
function secretRequest(flow: WriteFlow, need: OperationPreflightNeed): ConsoleMcpCallResult {
  const jti = (flow.deps.randomId ?? randomUUID)();
  const token = mintConfirmation(
    {
      ...flow.binding,
      stage: "secret",
      jti,
      inputHash: canonicalInputHash(flow.operationInput),
      expiresAtMs: flow.now + CONFIRMATION_STAGE_TTL_MS.secret,
    },
    flow.keys,
  );
  const segment = orgSegment({ id: flow.caller.organizationId, slug: flow.organizationSlug });
  const url = `${(flow.deps.linkBase ?? consoleLinkBase)()}${orgPath(segment, need.path)}`;
  return {
    status: "input_required",
    operationId: flow.definition.id,
    class: flow.definition.class,
    inputRequests: {
      [SECRET_REQUEST_KEY]: { method: "elicitation/create", params: { mode: "url", message: need.message, url } },
    },
    requestState: token,
  };
}

/**
 * The retry of an `input_required`: `requestState` is the token the Console gave, verified against this call as sent (the
 * same arguments, person, organization, bridge, OAuth client and operation) and against what the client still declares.
 * A yes consumes it and goes on: the write runs (stage `confirm`), or the secret is checked again and the call moves on to the
 * confirmation (stage `secret`; still missing is the operation's refusal, never a second link). Anything else consumes it as
 * `declined` and nothing runs. A token is answered once: a second retry is `confirmation_used`. `tokenRepeated`: the call
 * carried a `confirmationToken` argument equal to the state, which only the answer to a form that token opened may do (a stage
 * `confirm` token minted to only open a form); anything else is `confirmation_invalid` and consumes nothing.
 */
async function answerInputRequest(
  flow: WriteFlow,
  requestState: string,
  responses: Record<string, ConsoleMcpInputResponse>,
  tokenRepeated: boolean,
): Promise<ConsoleMcpCallResult> {
  const { definition } = flow;
  const stage = confirmationStage(requestState);
  const allowed =
    stage === "confirm" ? flow.elicitation.form : stage === "secret" ? flow.elicitation.url && Boolean(definition.preflight) : false;
  if (!allowed || !stage) throw confirmationInvalid();
  const verified = verifyConfirmation(
    requestState,
    { ...flow.binding, stage, inputHash: canonicalInputHash(flow.operationInput) },
    flow.keys,
    flow.now,
  );
  if (!verified.ok) throw new ConsoleApiError(409, { error: verified.error });
  if (tokenRepeated && !(stage === "confirm" && verified.formOnly)) throw confirmationInvalid();

  const key = stage === "confirm" ? CONFIRM_REQUEST_KEY : SECRET_REQUEST_KEY;
  const response = Object.hasOwn(responses, key) ? responses[key] : undefined;
  const accepted = response?.action === "accept" && (stage !== "confirm" || response.content?.confirm === true);
  if (!accepted) {
    await spendOrRefuse(flow, verified, stage, "declined");
    return { status: "declined", operationId: definition.id, class: definition.class };
  }
  if (stage === "confirm") return runConfirmed(flow, verified, { via: "elicitation" });

  await spendOrRefuse(flow, verified, "secret", "used");
  const need = await preflightOf(flow);
  if (need) throw new ConsoleApiError(409, need.refusal);
  return requestConfirmation(flow);
}

/**
 * A verified stage `confirm` token: the person agreed. Its write runs once (the token is spent right before the operation
 * runs), or, for files of the extension, the upload opens (`openUploadStage`). `token` is the route 1 token the call sent.
 */
async function runConfirmed(
  flow: WriteFlow,
  verified: VerifiedToken,
  confirmed: { via: "token"; token: string } | { via: "elicitation" },
): Promise<ConsoleMcpCallResult> {
  const { via } = confirmed;
  if (flow.files) return openUploadStage(flow, flow.files, verified, confirmed);
  // An operation that takes files through the extension becomes a task only after the upload.
  const mcpTask = flow.definition.mcpFiles ? undefined : flow.definition.mcpTask;
  return runWrite(flow, verified, { via, stage: "confirm", mcpTask });
}

/**
 * Files of the extension, once the person confirmed: the stage `confirm` token is spent, the operation stages the files in an
 * upload session keyed by the `jti` of a new stage `upload` token, and the answer is `upload_required`: one target per file
 * and that token as `requestState`. It carries the input the retry runs and how the person confirmed; the session outlives
 * it (`UPLOAD_SESSION_TTL_MS`), so a retry the token still accepts finds the session alive. Nothing is published before the
 * retry. When a route 1 token confirmed, the state names it by its digest: the retry repeats that call, token included.
 */
async function openUploadStage(
  flow: WriteFlow,
  files: FilesFlow,
  verified: VerifiedToken,
  confirmed: { via: "token"; token: string } | { via: "elicitation" },
): Promise<ConsoleMcpCallResult> {
  const { via } = confirmed;
  const { definition, deps } = flow;
  await spendOrRefuse(flow, verified, "confirm", "used");
  const jti = (deps.randomId ?? randomUUID)();
  const expiresAtMs = flow.now + CONFIRMATION_STAGE_TTL_MS.upload;
  const sessionExpiresAtMs = flow.now + UPLOAD_SESSION_TTL_MS;
  const opened = await zodAsPayloadInvalid(() =>
    files.hook.openUpload({ actor: flow.actor, input: flow.operationInput, seed: jti, expiresAtMs, sessionExpiresAtMs }),
  );
  const minted = mintConfirmationCarryingIfFits(
    {
      ...flow.binding,
      stage: "upload",
      jti,
      inputHash: canonicalInputHash(flow.operationInput),
      expiresAtMs,
      runInput: opened.input,
      confirmedVia: via,
      ...(confirmed.via === "token" ? { openedByDigest: confirmationTokenDigest(confirmed.token) } : {}),
    },
    flow.keys,
  );
  if (!minted.carriesInput) {
    throw new ConsoleApiError(400, {
      error: "payload_invalid",
      fieldErrors: { input: "These arguments are too long to publish in one step. Shorten them (title, route) and call again." },
    });
  }
  return { status: "upload_required", operationId: definition.id, class: definition.class, uploads: opened.uploads, requestState: minted.token };
}

/**
 * The retry after the upload: the stage `upload` state is verified against this call as sent (the same arguments, person,
 * organization, bridge, OAuth client and operation), then spent right before the operation runs the input it carries, once.
 * The retry repeats the call that got `upload_required`, so a `confirmationToken` argument is accepted only when it is the
 * very route 1 token that confirmed that call (the state names its digest). A state that does not verify, one already spent,
 * and any other `confirmationToken` next to it are `400 request_state_invalid`: the Worker's `-32602`, as the files draft asks.
 */
async function runAfterUpload(
  flow: WriteFlow,
  requestState: string,
  sent: { token: unknown } | null,
): Promise<ConsoleMcpCallResult> {
  if (!flow.files) throw requestStateInvalid();
  const verified = verifyConfirmation(
    requestState,
    { ...flow.binding, stage: "upload", inputHash: canonicalInputHash(flow.operationInput) },
    flow.keys,
    flow.now,
  );
  if (!verified.ok || !verified.input) throw requestStateInvalid();
  if (sent && (typeof sent.token !== "string" || !verified.openedByDigest || confirmationTokenDigest(sent.token) !== verified.openedByDigest)) {
    throw requestStateInvalid();
  }
  return runWrite(flow, verified, { via: verified.confirmedVia ?? "token", stage: "upload", mcpTask: flow.definition.mcpTask });
}

/**
 * Runs a verified token's write once: the token is spent right before the operation runs (or before the answer, for a
 * background task), with the input it carries or the arguments.
 */
async function runWrite(
  flow: WriteFlow,
  verified: VerifiedToken,
  options: { via: OperationConfirmationAudit["via"]; stage: "confirm" | "upload"; mcpTask: OperationMcpTaskKind | undefined },
): Promise<ConsoleMcpCallResult> {
  const { definition, deps } = flow;
  const { via, stage } = options;
  const run = deps.runOperation ?? ((args) => runOperation(args));
  const runInput = verified.input ?? flow.operationInput;
  // Single use: the token is spent right before the write runs, so a replay or a concurrent second use never runs it again.
  // The registry spends it after its own refusals (the per-actor rate limit): a call refused before anything ran keeps it.
  const confirmation: OperationConfirmationAudit = { via, jti: verified.jti, oauthClientId: flow.binding.oauthClientId };
  const call = { id: definition.id, actor: flow.actor, input: runInput, confirmed: true, idempotencySeed: verified.jti, confirmation };

  // Only past the confirmation, and only for a modern request of a person's bridge that declared tasks (an agent run's call
  // never gets here) with an OAuth client to bind the task to.
  const taskKind = taskKindFor({
    tasksDeclared: flow.caller.protocol?.era === "modern" && flow.caller.protocol.client.tasks,
    oauthClientId: flow.binding.oauthClientId,
    mcpTask: options.mcpTask,
  });
  const binding: McpTaskBinding | null = flow.binding.oauthClientId
    ? {
        organizationId: flow.caller.organizationId,
        bridgeId: flow.caller.bridgeId,
        oauthClientId: flow.binding.oauthClientId,
        userId: flow.caller.userId,
      }
    : null;
  const taskDeps: ConsoleMcpTaskDeps = { ...deps, runOperation: run };

  if (taskKind === "background" && binding) {
    // The token is spent before the answer, since the run comes after it: a retry of this call never runs it twice. The
    // run's guard refuses to dispatch once the task was cancelled.
    await spendOrRefuse(flow, verified, stage, "used");
    const task = await startBackgroundTask(
      {
        binding,
        operationId: definition.id,
        inputHash: canonicalInputHash(runInput),
        // Checked when the work dispatches, and claimed right before its irreversible steps (a staged publish's host and
        // finalize), after which a cancel no longer applies.
        work: (guards) => run({ ...call, beforeDispatch: guards.beforeDispatch, beforeCommit: guards.beforeCommit }),
      },
      taskDeps,
    );
    return { status: "task", operationId: definition.id, class: definition.class, task };
  }

  const result = await run({ ...call, beforeDispatch: () => spendOrRefuse(flow, verified, stage, "used") });
  if (taskKind === "cloud_run" && binding) {
    try {
      const task = await createCloudRunTask(
        { binding, operationId: definition.id, inputHash: canonicalInputHash(runInput), output: result.output },
        taskDeps,
      );
      if (task) return { status: "task", operationId: result.id, class: result.class, task };
    } catch (error) {
      // The run started: its output is the answer, as without tasks, rather than an error that hides it.
      console.error("mcp task could not be recorded", { operationId: definition.id, error: error instanceof Error ? error.name : "unknown" });
    }
  }
  return { status: "ok", operationId: result.id, class: result.class, output: result.output };
}

type VerifiedToken = { jti: string; expiresAtMs: number; input?: Record<string, unknown> };

/**
 * Consumes a verified token once (`mcp_confirmations`); `409 confirmation_used` when it already was, or `400
 * request_state_invalid` for a stage `upload` state (the files draft's `-32602` for a consumed state).
 */
async function spendOrRefuse(
  flow: WriteFlow,
  verified: VerifiedToken,
  stage: ConfirmationStage,
  outcome: ConsumeConfirmationInput["outcome"],
) {
  const consumed = await (flow.deps.consumeConfirmation ?? consumeConfirmation)({
    jti: verified.jti,
    organizationId: flow.caller.organizationId,
    bridgeId: flow.caller.bridgeId,
    userId: flow.caller.userId,
    oauthClientId: flow.binding.oauthClientId,
    operationId: flow.definition.id,
    stage,
    outcome,
    expiresAtMs: verified.expiresAtMs,
  });
  if (!consumed) throw stage === "upload" ? requestStateInvalid() : new ConsoleApiError(409, { error: "confirmation_used" });
}

/** The write's input checked with the registry's own validation, before any preview, form or link. */
function validateWrite(flow: WriteFlow) {
  try {
    (flow.deps.validateWriteInput ?? validateWriteInputWithCatalog)(flow.definition, flow.files?.input ?? flow.operationInput);
  } catch (error) {
    if (error instanceof ZodError) throw payloadInvalid(error);
    throw error;
  }
}

function preflightOf(flow: WriteFlow): Promise<OperationPreflightNeed | null> {
  const preflight = flow.definition.preflight;
  if (!preflight) return Promise.resolve(null);
  return zodAsPayloadInvalid(() => preflight(flow.actor, flow.operationInput));
}

async function zodAsPayloadInvalid<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ZodError) throw payloadInvalid(error);
    throw error;
  }
}

function confirmationInvalid() {
  return new ConsoleApiError(409, { error: "confirmation_invalid" });
}

/** A `requestState` or `inputResponses` on a call that asked for no input: the Worker answers `-32602`. */
function requestStateInvalid() {
  return new ConsoleApiError(400, { error: "request_state_invalid" });
}

/**
 * A call through an agent run token (the bridge's module, `bridge`, says which runs the token belongs to and which approvals
 * exist). Every call, reads included, belongs to an active run of the token and stays in that run's project. A run never calls
 * what the bridge denies (it does not start runs). A write needs the person's approval of this exact call (same run, tool and
 * input), consumed once, unless every run it may belong to writes automatically and the bridge does not say the tool always asks.
 */
async function callAsAgentRun(
  caller: ConsoleMcpCaller,
  member: OperationActor,
  bridge: AgentBridge,
  definition: OperationDefinition,
  args: Record<string, unknown>,
  deps: ConsoleMcpToolsDeps,
): Promise<ConsoleMcpCallResult> {
  if (bridge.deniedOperations.includes(definition.id)) {
    throw new ConsoleApiError(403, { error: "operation_forbidden", reason: "This operation is not available to an agent run." });
  }
  const agentRun = await bridge.resolve({
    organizationId: caller.organizationId,
    userId: caller.userId,
    bridgeId: caller.bridgeId,
    tokenId: caller.tokenId ?? null,
  });
  const runs = agentRun?.runs ?? [];
  if (!agentRun || runs.length === 0) {
    throw new ConsoleApiError(403, { error: "cloud_run_not_active", reason: "This agent run has ended; its Ravi tools no longer work." });
  }
  for (const key of ["project", "projectRef"]) {
    const value = args[key];
    if (value === undefined) continue;
    const ref = typeof value === "string" ? value.trim() : "";
    if (ref !== agentRun.project.id && ref.toLowerCase() !== agentRun.project.slug.toLowerCase()) {
      throw new ConsoleApiError(403, {
        error: "operation_forbidden",
        reason: `An agent run works only in its own project (${agentRun.project.slug}).`,
      });
    }
  }
  // The registry keeps every operation in this project, whatever id or URL it is given.
  const actor: OperationActor = { ...member, boundProjectId: agentRun.project.id };

  // What the call writes is marked as the run's (`run-scope.ts`): triggers drop it as a self event.
  const scope = { runIds: runs.map((candidate) => candidate.id), projectId: agentRun.project.id };
  const run = (runInput: Parameters<typeof runOperation>[0]) =>
    inCloudRunScope(scope, () => (deps.runOperation ?? ((input) => runOperation(input)))(runInput));
  if (!definition.needsConfirmation) {
    const result = await run({ id: definition.id, actor, input: args });
    return { status: "ok", operationId: result.id, class: result.class, output: result.output };
  }

  requireScope(caller, CONSOLE_MCP_SCOPES.write);
  const { [CONFIRMATION_ARGUMENT]: _ignored, ...operationInput } = args;
  try {
    (deps.validateWriteInput ?? validateWriteInputWithCatalog)(definition, operationInput);
  } catch (error) {
    if (error instanceof ZodError) throw payloadInvalid(error);
    throw error;
  }

  // Publishing, posting into a conversation, mail and notifications always need the person's approval.
  const alwaysAsk = bridge.alwaysAsk(definition.id);
  let seed: string;
  if (!alwaysAsk && runs.every((candidate) => candidate.writes === "auto")) {
    seed = `cloud:${caller.requestId}`;
  } else {
    const approval = await bridge.consumeApproval({
      runIds: runs.map((candidate) => candidate.id),
      operationId: definition.id,
      inputHash: canonicalInputHash(operationInput),
      now: new Date((deps.now ?? Date.now)()),
    });
    if (!approval) throw new ConsoleApiError(403, { error: "cloud_run_write_not_approved", reason: AGENT_RUN_WRITE_NOT_APPROVED });
    seed = `cloud:${approval.id}`;
  }
  const result = await run({ id: definition.id, actor, input: operationInput, confirmed: true, idempotencySeed: seed });
  return { status: "ok", operationId: result.id, class: result.class, output: result.output };
}

/** Route handler for `POST /api/internal/mcp/console/tools/list`. */
export async function handleConsoleToolsListRequest(
  request: Request,
  deps: ConsoleMcpToolsDeps & { hmacConfig?: McpHmacConfig | null } = {},
): Promise<Response> {
  return handleInternalRequest(request, callerBodySchema, deps, (caller) => listConsoleMcpTools(caller, deps));
}

/** Route handler for `POST /api/internal/mcp/console/tools/call`. */
export async function handleConsoleToolsCallRequest(
  request: Request,
  deps: ConsoleMcpToolsDeps & { hmacConfig?: McpHmacConfig | null } = {},
): Promise<Response> {
  return handleInternalRequest(request, callBodySchema, deps, (caller, body) =>
    callConsoleMcpTool(
      caller,
      {
        operationId: body.operationId,
        arguments: body.arguments ?? {},
        requestState: body.requestState,
        inputResponses: body.inputResponses,
      },
      deps,
    ),
  );
}

/** Route handler for `POST /api/internal/mcp/console/tasks/get`: the task, as the Worker renders it (`{task}`). */
export async function handleConsoleTasksGetRequest(
  request: Request,
  deps: ConsoleMcpToolsDeps & { hmacConfig?: McpHmacConfig | null } = {},
): Promise<Response> {
  return handleInternalRequest(request, taskBodySchema, deps, async (caller, body) => {
    const { actor, binding } = await taskCaller(caller, deps);
    return { task: await readConsoleMcpTask(binding, actor, body.taskId, deps) };
  });
}

/** Route handler for `POST /api/internal/mcp/console/tasks/update`: acknowledged after the lookup (no task asks for input). */
export async function handleConsoleTasksUpdateRequest(
  request: Request,
  deps: ConsoleMcpToolsDeps & { hmacConfig?: McpHmacConfig | null } = {},
): Promise<Response> {
  return handleInternalRequest(request, taskBodySchema, deps, async (caller, body) => {
    const { binding } = await taskCaller(caller, deps);
    await updateConsoleMcpTask(binding, body.taskId, deps);
    return { acknowledged: true };
  });
}

/** Route handler for `POST /api/internal/mcp/console/tasks/cancel`: a working task becomes `cancelled`; a cloud run is detached. */
export async function handleConsoleTasksCancelRequest(
  request: Request,
  deps: ConsoleMcpToolsDeps & { hmacConfig?: McpHmacConfig | null } = {},
): Promise<Response> {
  return handleInternalRequest(request, taskBodySchema, deps, async (caller, body) => {
    const { binding } = await taskCaller(caller, deps);
    await cancelConsoleMcpTask(binding, body.taskId, deps);
    return { acknowledged: true };
  });
}

/**
 * Who asks about a task: the membership is read again (`403 mcp_access_revoked` for a revoked member, the Worker's `-32003`),
 * then the OAuth client of the caller's token. An agent run's bridge and a caller without an OAuth client own no task, so
 * every id is `404 task_not_found` for them, as an unknown one.
 */
async function taskCaller(caller: ConsoleMcpCaller, deps: ConsoleMcpToolsDeps): Promise<{ actor: OperationActor; binding: McpTaskBinding }> {
  requireScope(caller, CONSOLE_MCP_SCOPES.read);
  const { actor, bridge } = await actorFor(caller, deps);
  if (bridge) throw taskNotFound();
  const oauthClientId = await (deps.oauthClientId ?? oauthClientIdForCaller)(caller);
  if (!oauthClientId) throw taskNotFound();
  return {
    actor,
    binding: { organizationId: caller.organizationId, bridgeId: caller.bridgeId, oauthClientId, userId: caller.userId },
  };
}

const protocolSchema = z.object({
  era: z.literal("modern"),
  version: z.literal("2026-07-28"),
  client: z.object({
    elicitationForm: z.boolean(),
    elicitationUrl: z.boolean(),
    tasks: z.boolean(),
    filesUpload: z.boolean(),
  }),
});

// Not strict: a Worker that sends fields this Console does not know yet keeps working, and an older Worker that sends
// none of the optional ones too.
export const callerBodySchema = z.object({
  organizationId: z.string().uuid(),
  userId: z.string().uuid(),
  bridgeId: z.string().uuid(),
  scopes: z.array(z.string().min(1).max(100)).max(32),
  tokenId: z.string().min(1).max(100).optional(),
  protocol: protocolSchema.optional(),
});

const inputResponseSchema = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.record(z.string(), z.unknown()).optional(),
});

const callBodySchema = callerBodySchema.extend({
  operationId: z.string().min(1).max(200),
  arguments: z.record(z.string(), z.unknown()).optional(),
  // A modern retry after input_required or upload_required: forwarded unchanged by the Worker, opaque to it.
  requestState: z.string().min(1).max(4096).optional(),
  inputResponses: z
    .record(z.string().min(1).max(64), inputResponseSchema)
    .refine((responses) => Object.keys(responses).length <= 8, { message: "Too many input responses" })
    .optional(),
});

const taskBodySchema = callerBodySchema.extend({ taskId: z.string().min(1).max(200) });

/**
 * One internal route of the Console mode: body size cap, Worker HMAC, Zod body, then `handler`, with one error envelope
 * (`ConsoleApiError` as its status and payload, anything else `503 operation_unavailable`). Shared by every route under
 * `/api/internal/mcp/console/**`.
 */
export async function handleInternalRequest<Schema extends z.ZodType<z.infer<typeof callerBodySchema>>>(
  request: Request,
  schema: Schema,
  deps: { hmacConfig?: McpHmacConfig | null },
  handler: (caller: ConsoleMcpCaller, body: z.infer<Schema>) => Promise<unknown>,
): Promise<Response> {
  const requestId = request.headers.get("x-request-id")?.slice(0, 200) || randomUUID();
  const bodyText = await request.text();
  if (Buffer.byteLength(bodyText) > CONSOLE_MCP_MAX_BODY_BYTES) return errorResponse(413, { error: "payload_invalid" }, requestId);

  try {
    await verifyMcpHmacRequest({ request, bodyText, config: deps.hmacConfig });
  } catch (error) {
    if (error instanceof McpHmacError && error.code === "server_not_configured") {
      return errorResponse(503, { error: "operation_unavailable" }, requestId);
    }
    return errorResponse(401, { error: "mcp_unauthorized" }, requestId);
  }

  let body: z.infer<Schema>;
  try {
    body = schema.parse(bodyText ? JSON.parse(bodyText) : {});
  } catch {
    return errorResponse(400, { error: "payload_invalid" }, requestId);
  }

  const caller: ConsoleMcpCaller = {
    organizationId: body.organizationId,
    userId: body.userId,
    bridgeId: body.bridgeId,
    scopes: body.scopes,
    requestId,
    tokenId: body.tokenId ?? null,
    protocol: body.protocol ?? null,
  };
  try {
    const result = await handler(caller, body);
    return Response.json(result, { status: 200, headers: { "x-request-id": requestId } });
  } catch (error) {
    if (error instanceof ConsoleApiError) return errorResponse(error.status, error.payload, requestId);
    if (error instanceof ZodError) return errorResponse(400, { error: "payload_invalid" }, requestId);
    // Unexpected: logged by error name and request id only (never the message, which may carry input), so the 503 is visible.
    console.error("mcp console request failed", { requestId, error: error instanceof Error ? error.name : "unknown" });
    return errorResponse(503, { error: "operation_unavailable" }, requestId);
  }
}

function errorResponse(status: number, payload: Record<string, unknown>, requestId: string) {
  return Response.json(payload, { status, headers: { "x-request-id": requestId } });
}

export function requireScope(caller: ConsoleMcpCaller, scope: string) {
  if (!caller.scopes.includes(scope)) {
    throw new ConsoleApiError(403, { error: "scope_required", reason: scope });
  }
}

/** Visibility, invite and delete never reach MCP (K13); `destructive` operations stay off this surface. */
function toolAllowedOnMcp(definition: OperationDefinition) {
  return definition.surfaces.includes("mcp") && definition.class !== "destructive";
}

/**
 * The member behind the token and who is calling: a person (the bridge has no `kind`) or an agent run of the module that manages
 * the bridge. A bridge whose `kind` no installed module contributes is refused, never read as a person (see `bridgeAudience`).
 */
export async function actorFor(
  caller: ConsoleMcpCaller,
  deps: ConsoleMcpToolsDeps,
): Promise<{ actor: OperationActor; bridge: AgentBridge | null; writesAllowed: boolean; organizationSlug: string | null }> {
  const member = await (deps.loadMember ?? loadActiveMember)({
    organizationId: caller.organizationId,
    userId: caller.userId,
    bridgeId: caller.bridgeId,
  });
  if (!member) throw new ConsoleApiError(403, { error: "mcp_access_revoked" });
  const actor: OperationActor = {
    kind: "member",
    organizationId: caller.organizationId,
    userId: caller.userId,
    email: member.email,
    orgRole: member.orgRole,
    surface: "mcp",
    requestId: caller.requestId,
    site: null,
    pagesSessionId: null,
  };
  const audience = bridgeAudience(member.bridgeKind, deps.bridges ?? agentBridges);
  if (audience.type === "refused") throw new ConsoleApiError(403, { error: "mcp_access_revoked" });
  return {
    actor,
    bridge: audience.type === "agent" ? audience.bridge : null,
    writesAllowed: capabilityClassesAllowWrites(member.capabilityClasses),
    organizationSlug: member.organizationSlug ?? null,
  };
}

/**
 * The person's role and email from the Console's own tables: an active
 * membership in an active organization, an active user, and the bridge the
 * token belongs to still active in that organization. Never the Worker's word.
 */
async function loadActiveMember(input: {
  organizationId: string;
  userId: string;
  bridgeId: string;
}): Promise<ConsoleMcpMember | null> {
  const [row] = await db
    .select({
      roleId: schema.organizationMemberships.roleId,
      organizationSlug: schema.organizations.slug,
      email: schema.users.primaryEmail,
      bridgeMetadata: schema.mcpBridges.metadataJson,
      capabilityClasses: schema.mcpBridges.allowedCapabilityClassesJson,
    })
    .from(schema.organizationMemberships)
    .innerJoin(schema.users, eq(schema.users.id, schema.organizationMemberships.userId))
    .innerJoin(schema.organizations, eq(schema.organizations.id, schema.organizationMemberships.organizationId))
    .innerJoin(
      schema.mcpBridges,
      and(
        eq(schema.mcpBridges.organizationId, schema.organizationMemberships.organizationId),
        eq(schema.mcpBridges.id, input.bridgeId),
      ),
    )
    .where(
      and(
        eq(schema.organizationMemberships.organizationId, input.organizationId),
        eq(schema.organizationMemberships.userId, input.userId),
        eq(schema.organizationMemberships.status, "active"),
        eq(schema.users.status, "active"),
        eq(schema.organizations.status, "active"),
        eq(schema.mcpBridges.status, "active"),
      ),
    )
    .limit(1);
  if (!row) return null;
  const orgRole = await loadRole(row.roleId);
  if (!orgRole) return null;
  return {
    orgRole,
    organizationSlug: row.organizationSlug,
    email: row.email?.trim().toLowerCase() || null,
    bridgeKind: storedBridgeKind(row.bridgeMetadata),
    capabilityClasses: normalizeCapabilityClasses(row.capabilityClasses),
  };
}

/**
 * Who reads a tool's schema: a person whose client confirms with a token (`person`), a person whose 2026-07-28 client shows
 * a confirmation form (`person_elicitation`: no token property and no token guidance), or an agent run (`agent_run`).
 */
type ToolAudience = "person" | "person_elicitation" | "agent_run";

const WRITE_GUIDANCE: Record<ToolAudience, string> = {
  person: WRITE_CONFIRMATION_GUIDANCE,
  person_elicitation: ELICITATION_WRITE_GUIDANCE,
  agent_run: AGENT_RUN_WRITE_GUIDANCE,
};

function toolFor(definition: OperationDefinition, audience: ToolAudience, filesExtension: boolean): ConsoleMcpTool {
  // The files variant (file inputs, `x-mcp-file`) only for an operation that takes them, to a client that declared uploads.
  const filesVariant = filesExtension && audience !== "agent_run" && Boolean(definition.mcpFiles);
  const schema = structuredClone(
    filesVariant ? definition.inputSchema("mcp", { filesExtension: true }) : definition.inputSchema("mcp"),
  ) as Record<string, unknown>;
  const isWrite = definition.needsConfirmation;
  // A form client still takes a token for an operation whose preview may give the model steps to do first: that token only
  // opens the form (`formAfterCallerSteps`). Files of the extension give the model no step.
  const callerSteps = isWrite && audience === "person_elicitation" && Boolean(definition.prepareConfirmation) && !filesVariant;
  if (isWrite && (audience === "person" || callerSteps)) {
    const properties = (schema.properties as Record<string, unknown> | undefined) ?? {};
    schema.properties = {
      ...properties,
      [CONFIRMATION_ARGUMENT]: {
        type: "string",
        description: callerSteps
          ? "Leave out, unless a preview listed steps for you to do first (files to upload): after doing them, pass that preview's confirmationToken with the same other arguments. Your client then asks the person to confirm."
          : "Leave out on the first call. After the person agreed to the preview, pass the confirmationToken that preview returned, with the same other arguments.",
      },
    };
  }
  const guidance = callerSteps ? ELICITATION_CALLER_STEPS_GUIDANCE : WRITE_GUIDANCE[audience];
  // What the tool does first (the action and its object, for clients that search tools by name and description), then
  // for a write the one sentence of this audience.
  const description = definition.mcpDescription ?? definition.description;
  return {
    operationId: definition.id,
    title: definition.title,
    description: isWrite ? `${description}\n\n${guidance}` : description,
    class: definition.class,
    needsConfirmation: definition.needsConfirmation,
    inputSchema: schema,
    annotations: {
      title: definition.title,
      readOnlyHint: definition.class === "read",
      destructiveHint: false,
      // Reads repeat without effect. A confirmed write is replay-safe for its own
      // token, but a new preview + token may write again, so writes say false.
      idempotentHint: definition.class === "read",
      openWorldHint: false,
    },
  };
}

/** Rejects a write's input before a preview is issued, with the registry's own validation. */
function validateWriteInputWithCatalog(definition: OperationDefinition, input: Record<string, unknown>) {
  const required = new Set(definition.inputSchema("mcp").required ?? []);
  if (required.has("project") && (typeof input.project !== "string" || !input.project.trim())) {
    throw new ConsoleApiError(400, { error: "payload_invalid", fieldErrors: { project: "Name the project (slug or id)." } });
  }
  definition.validateInput?.(input);
  const entry = getPagesConnectorCatalogEntry(definition.id);
  if (!entry) return;
  const { project: _project, ...rest } = input;
  const catalogInput: Record<string, unknown> = { ...rest };
  const catalogRequired = entry.inputSchema.required ?? [];
  if (catalogRequired.includes("idempotencyKey")) catalogInput.idempotencyKey = `op:${"0".repeat(40)}`;
  validateCatalogInput(entry, catalogInput);
}

function payloadInvalid(error: ZodError) {
  const fieldErrors: Record<string, string> = {};
  for (const issue of error.issues.slice(0, 20)) {
    const key = issue.path.join(".") || "input";
    fieldErrors[key] ??= issue.message;
  }
  return new ConsoleApiError(400, { error: "payload_invalid", fieldErrors });
}
