import { getContext } from "../cli/context.js";
import { authorizeCredentialUse, type CredentialBrokerAuthority } from "./authorization.js";
export type { CredentialBrokerAuthority } from "./authorization.js";
import { readSecret, redactSecretRef } from "./backends.js";
import { CredentialBrokerError } from "./errors.js";
import { getCredentialConnection, recordCredentialAuditEvent, type CredentialStoreOptions } from "./store.js";
import type { CredentialConnectionRecord, CredentialPolicyExplanation, PublicCredentialConnection } from "./types.js";

/**
 * What a write touches, declared by the host code that performs it from the
 * same values it sends to the provider. It never widens or narrows
 * authorization. No approval card shows it any more (04/12/2026); its removal,
 * with the YouTube description that fills it, is a follow-up.
 */
export interface CredentialActionTarget {
  /** Where the action lands: a conversation, a channel, a document. */
  where?: string;
  /** The item it changes: a message, a file, a canvas section. */
  item?: string;
  /** The beginning of the content it writes. */
  preview?: string;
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
  /** What the write touches. Description only; never changes the decision (no card shows it since 04/12/2026). */
  target?: CredentialActionTarget;
  /** Host-only additional guard, after authorization and immediately before backend access. */
  beforeResolve?: () => Promise<void>;
  options?: CredentialStoreOptions;
}): Promise<{ connection: CredentialConnectionRecord; secret: string; policy: CredentialPolicyExplanation }> {
  const connection = requireActiveConnection(input);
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
    const authorization = authorizeCredentialUse({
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
      // No approval is asked in a chat (owner decision, 04/12/2026: "essas
      // autorizações não podem mais chegar. ou passa, ou falha"). A write that
      // needs approval fails here, before any card, with the cause; the operator
      // runs it from the terminal, outside an agent turn, where it passes.
      // Refused in the turn: nothing is pending anywhere, no card exists.
      approvalStatus = "refused_in_turn";
      throw new CredentialBrokerError("approval_required", "Credential write cannot run from an agent turn.", {
        approval: "refused_in_turn",
        detail: `Credential action ${connection.provider}:${connection.connection} / ${input.action} is a write that cannot run from an agent turn. Nobody is asked to approve it in the chat. The operator can run it from their own terminal.`,
      });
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
      // An external authority that keeps its own approval open reports it pending; the in-turn refusal set its own status.
      approvalStatus = approvalStatus ?? "pending";
    } else if (["caller_invalid", "authorization_denied", "connection_disabled"].includes(code)) {
      decision = "deny";
    }
    audit("failed", code);
    // Backend/parser causes can contain the plaintext. Do not retain them on
    // an error that CLI diagnostics or a runner may serialize.
    // An approval refusal keeps its reason and its cause: both are fixed text
    // written where it was thrown (this function or the external authority
    // check), so the caller can show the way out without echoing an exception.
    const detail =
      code === "caller_invalid"
        ? "O chamador da operação não está mais válido. Inicie uma nova tentativa."
        : error instanceof CredentialBrokerError && code === "approval_required"
          ? error.detail
          : undefined;
    const approval =
      error instanceof CredentialBrokerError && code === "approval_required" ? error.approval : undefined;
    throw new CredentialBrokerError(
      code,
      `Credential operation failed (${code}): ${input.provider}:${input.connection}`,
      {
        ...(detail ? { detail } : {}),
        ...(approval ? { approval } : {}),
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

// Provider reads that change nothing. Anything else is a write: from an agent
// turn it fails as approval_required (nobody is asked), from the operator's
// terminal it runs, except for a provider in PROVIDERS_WITHOUT_APPROVAL, which
// runs either way.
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
