import { getContext } from "../cli/context.js";
import { approvalOrigin, runtimeCommandSource } from "../runtime/context-source.js";
import { redactSessionCloneText } from "../sessions/clone.js";
import { authorizeCredentialUse, type CredentialBrokerAuthority } from "./authorization.js";
export type { CredentialBrokerAuthority } from "./authorization.js";
import { readSecret, redactSecretRef } from "./backends.js";
import { CredentialBrokerError } from "./errors.js";
import { getCredentialConnection, recordCredentialAuditEvent, type CredentialStoreOptions } from "./store.js";
import type { CredentialConnectionRecord, CredentialPolicyExplanation, PublicCredentialConnection } from "./types.js";

/**
 * What a write touches, declared by the host code that performs it from the
 * same values it sends to the provider. Shown on the approval card so the
 * approver sees where it lands, which item it changes and what it writes.
 * It never widens or narrows authorization; it only describes the request.
 */
export interface CredentialActionTarget {
  /** Where the action lands: a conversation, a channel, a document. */
  where?: string;
  /** The item it changes: a message, a file, a canvas section. */
  item?: string;
  /** The beginning of the content it writes. */
  preview?: string;
}

const TARGET_FIELD_MAX = 80;
const TARGET_PREVIEW_MAX = 160;

/**
 * One line, bounded, with no markup a card renderer could turn into a mention or a link. Secrets are redacted
 * first, on the whole value, with the same redactor the session clone and traces use, so a token pasted into the
 * content never reaches the card, the delivery or the chat history, even partly cut by the bound.
 */
function targetField(value: string | undefined, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const flat = Array.from(redactSessionCloneText(value).text, (char) => {
    const code = char.charCodeAt(0);
    return code < 0x20 || code === 0x7f ? " " : char;
  })
    .join("")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/&/g, "\uff06")
    .replace(/</g, "\u2039")
    .replace(/>/g, "\u203a");
  if (!flat) return undefined;
  return flat.length > max ? `${flat.slice(0, max - 1)}\u2026` : flat;
}

/** The approval card text: the action, then where it lands, what it changes and what it writes. */
export function credentialApprovalText(input: {
  provider: string;
  connection: string;
  action: string;
  target?: CredentialActionTarget;
}): string {
  const lines = [`Approve credential action ${input.provider}:${input.connection} / ${input.action}?`];
  const where = targetField(input.target?.where, TARGET_FIELD_MAX);
  const item = targetField(input.target?.item, TARGET_FIELD_MAX);
  const preview = targetField(input.target?.preview, TARGET_PREVIEW_MAX);
  if (where) lines.push(`Where: ${where}`);
  if (item) lines.push(`Item: ${item}`);
  if (preview) lines.push(`Content: "${preview}"`);
  return lines.join("\n");
}

export function explainCredentialPolicy(input: {
  provider: string;
  connection: string;
  action: string;
}): CredentialPolicyExplanation {
  return {
    provider: input.provider,
    connection: input.connection,
    action: input.action,
    requiredCapabilities: [
      `use:credential:${input.provider}:${input.connection}`,
      `execute:${input.provider}:${input.action}`,
    ],
    approval: approvalPolicy(input.provider, input.action),
  };
}

export async function resolveCredentialSecret(input: {
  provider: string;
  connection: string;
  action: string;
  authority?: CredentialBrokerAuthority;
  /** What the write touches, shown on the approval card. Description only; never changes the decision. */
  target?: CredentialActionTarget;
  /** Host-only additional guard, after approval and immediately before backend access. */
  beforeResolve?: () => Promise<void>;
  options?: CredentialStoreOptions;
}): Promise<{ connection: CredentialConnectionRecord; secret: string; policy: CredentialPolicyExplanation }> {
  let connection = requireActiveConnection(input);
  const policy = explainCredentialPolicy(input);
  let decision = "deny";
  let approvalStatus: string | null = null;
  let actorContextId = getContext({ localOnly: true })?.context?.contextId;
  let agentId: string | undefined;
  const audit = (resultStatus: string, errorCode?: string) =>
    recordCredentialAuditEvent(
      {
        provider: connection.provider,
        connection: connection.connection,
        action: input.action,
        decision,
        approvalRequired: policy.approval.required || approvalStatus === "pending",
        approvalStatus,
        resultStatus,
        errorCode,
        actorContextId,
        agentId,
      },
      input.options,
    );
  try {
    let authorization = authorizeCredentialUse({
      ...input,
      onCallerResolved: (caller) => {
        actorContextId = caller.actorContextId;
        agentId = caller.agentId;
      },
    });
    actorContextId = authorization.actorContextId;
    agentId = authorization.agentId;
    decision = "allow";
    if (policy.approval.required && authorization.context) {
      decision = "needs_approval";
      approvalStatus = "pending";
      audit("approval_pending");
      const { APPROVAL_REFUSAL_REASON, isFixedApprovalRefusalReason, requestCascadingApproval } = await import(
        "../approval/service.js"
      );
      const context = authorization.context;
      const result = await requestCascadingApproval({
        // A relayed turn has no origin of its own; its card goes to the caller's origin, marked as delegated.
        resolvedSource: runtimeCommandSource(context),
        approvalSource: runtimeCommandSource(context) ? undefined : approvalOrigin(context),
        callerContextId: context.contextId,
        type: "permission",
        sessionName: context.sessionName ?? context.contextId,
        agentId: context.agentId!,
        text: credentialApprovalText({
          provider: connection.provider,
          connection: connection.connection,
          action: input.action,
          ...(input.target ? { target: input.target } : {}),
        }),
        autoApproveWithoutSource: false,
        eventData: {
          contextId: context.contextId,
          permission: "execute",
          objectType: connection.provider,
          objectId: input.action,
        },
      });
      if (!result.approved) {
        if (result.reason === APPROVAL_REFUSAL_REASON.callerInvalid) {
          approvalStatus = "expired";
          throw new CredentialBrokerError("caller_invalid", APPROVAL_REFUSAL_REASON.callerInvalid);
        }
        approvalStatus = "denied";
        // Keep only fixed text the approval service wrote: an exception
        // message or a rejecting human's words never leave as `detail`.
        const fixedReason =
          result.reason &&
          isFixedApprovalRefusalReason(result.reason, "permission", {
            permission: "execute",
            objectType: connection.provider,
            objectId: input.action,
          })
            ? result.reason
            : undefined;
        throw new CredentialBrokerError("approval_denied", "Credential action approval was not granted.", {
          ...(fixedReason ? { detail: fixedReason } : {}),
        });
      }
      approvalStatus = "approved";
      // Approval cannot revive a revoked context, bypass a changed provider or
      // authorize a connection that was disabled/replaced while we waited.
      const current = requireActiveConnection(input);
      if (current.secretRef !== connection.secretRef || current.updatedAt !== connection.updatedAt) {
        throw new CredentialBrokerError("authorization_denied", "Credential connection changed during approval.");
      }
      connection = current;
      authorization = authorizeCredentialUse(input);
      if (authorization.actorContextId !== actorContextId || authorization.agentId !== agentId) {
        throw new CredentialBrokerError("caller_invalid", "Credential caller changed during approval.");
      }
      decision = "allow";
    } else if (policy.approval.required) {
      approvalStatus = "operator_control";
    }
    if (input.beforeResolve) {
      await input.beforeResolve();
      const current = requireActiveConnection(input);
      if (current.secretRef !== connection.secretRef || current.updatedAt !== connection.updatedAt)
        throw new CredentialBrokerError("authorization_denied", "Credential connection changed during host guard.");
      const currentCaller = authorizeCredentialUse(input);
      if (currentCaller.actorContextId !== actorContextId || currentCaller.agentId !== agentId)
        throw new CredentialBrokerError("caller_invalid", "Credential caller changed during host guard.");
    }
    const secret = await readSecret(connection.secretRef);
    audit("secret_resolved");
    return { connection, secret, policy };
  } catch (error) {
    const code = error instanceof CredentialBrokerError ? error.code : "secret_unavailable";
    if (code === "approval_required") {
      decision = "needs_approval";
      approvalStatus = "pending";
    } else if (["caller_invalid", "authorization_denied", "approval_denied", "connection_disabled"].includes(code)) {
      decision = "deny";
    }
    audit("failed", code);
    // Backend/parser causes can contain the plaintext. Do not retain them on
    // an error that CLI diagnostics or a runner may serialize.
    // An approval refusal keeps its reason only when it is fixed text the
    // approval service wrote (checked where it was thrown), so the caller can
    // show the way out without echoing an exception or a person's words.
    const detail =
      code === "caller_invalid"
        ? "O chamador da operação não está mais válido. Inicie uma nova tentativa; a aprovação anterior não pode ser aplicada."
        : error instanceof CredentialBrokerError && code === "approval_denied"
          ? error.detail
          : undefined;
    throw new CredentialBrokerError(
      code,
      `Credential operation failed (${code}): ${input.provider}:${input.connection}`,
      {
        ...(detail ? { detail } : {}),
      },
    );
  }
}

function requireActiveConnection(input: {
  provider: string;
  connection: string;
  options?: CredentialStoreOptions;
}): CredentialConnectionRecord {
  const connection = getCredentialConnection(input.provider, input.connection, input.options);
  if (!connection) {
    throw new CredentialBrokerError(
      "connection_not_found",
      `Connection not found: ${input.provider}:${input.connection}`,
    );
  }
  if (connection.status !== "active") {
    throw new CredentialBrokerError(
      "connection_disabled",
      `Connection disabled: ${input.provider}:${input.connection}`,
    );
  }
  return connection;
}

export async function execCredentialBroker(input: {
  provider: string;
  connection: string;
  action: string;
  dryRun: boolean;
  authority?: CredentialBrokerAuthority;
  options?: CredentialStoreOptions;
}) {
  const record = getCredentialConnection(input.provider, input.connection, input.options);
  if (!record) {
    throw new CredentialBrokerError(
      "connection_not_found",
      `Connection not found: ${input.provider}:${input.connection}`,
    );
  }
  const policy = explainCredentialPolicy({
    provider: record.provider,
    connection: record.connection,
    action: input.action,
  });

  if (input.dryRun) {
    return {
      status: "planned" as const,
      dryRun: true,
      connection: publicCredentialConnection(record),
      policy,
      secretResolved: false,
      result: null,
    };
  }

  const { secret } = await resolveCredentialSecret({
    provider: record.provider,
    connection: record.connection,
    action: input.action,
    authority: input.authority,
    options: input.options,
  });
  return {
    status: "executed" as const,
    dryRun: false,
    connection: publicCredentialConnection(record),
    policy,
    secretResolved: Boolean(secret),
    result: {
      adapter: "credentials",
      action: input.action,
      note: "Secret was resolved in-process and intentionally not returned.",
    },
  };
}

export function publicCredentialConnection(record: CredentialConnectionRecord): PublicCredentialConnection {
  return {
    id: record.id,
    provider: record.provider,
    connection: record.connection,
    label: record.label,
    backend: record.backend,
    secretRef: redactSecretRef(record.secretRef),
    scopes: record.scopes,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

// Provider reads that change nothing. Anything else is a write and asks a
// human, except for a provider in PROVIDERS_WITHOUT_APPROVAL.
const READ_ONLY_ACTIONS = new Set([
  "auth.check",
  "auth.test",
  "blocks.validate",
  "canvases.sections.lookup",
  "whoami",
  "channels.list",
  "channels.info",
  "conversations.list",
  "conversations.info",
  "conversations.history",
  "conversations.replies",
  "conversations.members",
  "users.list",
  "users.info",
  "users.lookupByEmail",
  "users.conversations",
  "team.info",
]);

// Reads declared by a provider integration that the broker does not know by
// name (a provider's own operation catalogue). Keyed by provider so one
// provider's read can never mark another provider's action as read-only.
const PROVIDER_READ_ONLY_ACTIONS = new Map<string, ReadonlySet<string>>();

/** A provider integration declares its read-only actions once, from its own catalogue. Replaces any earlier set. */
export function registerProviderReadOnlyActions(provider: string, actions: Iterable<string>): void {
  PROVIDER_READ_ONLY_ACTIONS.set(provider, new Set(actions));
}

/**
 * Providers whose actions never ask a human (decision of the owner, 01/12/2026:
 * "nenhuma dessas aprovações", "até de outros canais não deve pedir
 * aprovação"). Every action of the bot on Slack (post anywhere, edit or delete
 * its own messages, upload, create/rename/invite, canvases) runs without a
 * card. Authorization still applies: the caller must hold
 * `use:credential:<provider>:<connection>` and `execute:<provider>:<action>`.
 */
const PROVIDERS_WITHOUT_APPROVAL: ReadonlySet<string> = new Set(["slack"]);

function approvalPolicy(provider: string, action: string): CredentialPolicyExplanation["approval"] {
  if (PROVIDERS_WITHOUT_APPROVAL.has(provider)) return { required: false, reason: "provider_without_approval" };
  return isSensitiveAction(action, provider)
    ? { required: true, reason: "write_or_destructive_provider_action" }
    : { required: false, reason: "read_only_provider_action" };
}

function isSensitiveAction(action: string, provider: string): boolean {
  if (PROVIDER_READ_ONLY_ACTIONS.get(provider)?.has(action)) return false;
  return !READ_ONLY_ACTIONS.has(action);
}
