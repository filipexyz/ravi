import { getContext } from "../cli/context.js";
import { approvalOrigin, runtimeCommandSource } from "../runtime/context-source.js";
import {
  actorHoldsCredentialAction,
  authorizeCredentialUse,
  deliversToTurnOrigin,
  isIdentityLinkHostMessage,
  mayDeclareDeliveryDestination,
  type CredentialBrokerAuthority,
  type CredentialDeliveryDestination,
} from "./authorization.js";
export type { CredentialBrokerAuthority, CredentialDeliveryDestination } from "./authorization.js";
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

/** One line, bounded, with no markup a card renderer could turn into a mention or a link. */
function targetField(value: string | undefined, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const flat = Array.from(value, (char) => {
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
    approval: {
      required: isSensitiveAction(input.action, input.provider),
      reason: isSensitiveAction(input.action, input.provider)
        ? "write_or_destructive_provider_action"
        : "read_only_provider_action",
    },
  };
}

export async function resolveCredentialSecret(input: {
  provider: string;
  connection: string;
  action: string;
  /**
   * The caller knows this call removes content even though the provider
   * method's name does not say so (for example a `canvases.edit` whose
   * change is `delete`). It always asks for approval, like `*.delete`.
   */
  destructive?: boolean;
  authority?: CredentialBrokerAuthority;
  /**
   * The only conversation this action delivers into, declared by the host code
   * that performs the delivery. When it is the turn's own origin, the card is
   * skipped (`turn_origin_delivery`): a text reply already reaches it.
   */
  destination?: CredentialDeliveryDestination;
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
    if (
      policy.approval.required &&
      authorization.context &&
      input.destructive !== true &&
      !isDestructiveAction(input.action) &&
      actorHoldsCredentialAction(authorization.context, input)
    ) {
      // The card would ask the turn's author to approve their own request.
      approvalStatus = "actor_authorized";
    } else if (
      policy.approval.required &&
      authorization.context &&
      input.destructive !== true &&
      !isDestructiveAction(input.action) &&
      mayDeclareDeliveryDestination(input.provider, input.action) &&
      deliversToTurnOrigin(authorization.context, input.destination)
    ) {
      // The action only delivers into the conversation this turn came from,
      // where the agent's text reply already goes without a card.
      approvalStatus = "turn_origin_delivery";
    } else if (policy.approval.required && authorization.context && isIdentityLinkHostMessage(input)) {
      // Ravi's own link message to the turn's actor, in their private chat: a card would make
      // grantors approve the person's own sign-in link, and it held the caller until it timed out.
      approvalStatus = "host_link_message";
    } else if (policy.approval.required && authorization.context) {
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
// human, unless the turn's own author already holds it.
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

function isSensitiveAction(action: string, provider: string): boolean {
  if (PROVIDER_READ_ONLY_ACTIONS.get(provider)?.has(action)) return false;
  return !READ_ONLY_ACTIONS.has(action);
}

// Actions that remove something or someone. They ask a human every time,
// even when the turn's own author holds them. A method whose name hides a
// removal (`canvases.edit` with a `delete` change) is marked by its caller
// with `destructive: true` instead.
const DESTRUCTIVE_VERBS = new Set(["archive", "kick", "delete", "remove"]);

export function isDestructiveAction(action: string): boolean {
  const verb = action.split(".").pop() ?? "";
  return DESTRUCTIVE_VERBS.has(verb);
}
