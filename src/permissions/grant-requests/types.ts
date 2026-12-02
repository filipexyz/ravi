/**
 * Grant requests: a channel-free ask for a durable permission grant that a
 * human with authority must approve.
 *
 * This module and its siblings belong to the core. They know contacts, chats,
 * agents and capabilities; they never know Slack, WhatsApp or any other
 * channel. A channel enters only through a `GrantApprovalChannelAdapter`
 * (delivery) and through a *verified actor* that an adapter hands back from a
 * platform event (identity comes from the platform sender, never from text).
 */

export type GrantRequestStatus = "pending" | "approved" | "rejected" | "expired" | "failed";
export type GrantRequestOutcome = "applied" | "failed";

/**
 * What a request grants. `full-access`: admin for one contact in one chat.
 * `agent-full-access`: an agent's own runtime profile raised to full-access,
 * which reaches every chat that agent serves.
 */
export type GrantRequestProfile = "full-access" | "agent-full-access" | "agent-contact-sandbox";

export interface GrantRequestRequester {
  readonly agentId?: string;
  readonly sessionName?: string;
  /** The human whose message drove the turn, when the turn had a verified one. */
  readonly contactId?: string;
  /** Provenance only: the channel the turn came from. Never used to decide anything. */
  readonly channel?: string;
}

/** The exact plan an approver is asked to approve. */
export type GrantRequestPlan = ContactChatGrantPlan | AgentFullAccessGrantPlan | AgentContactSandboxGrantPlan;

/** Full access for one contact in one chat. */
export interface ContactChatGrantPlan {
  readonly profile: "full-access";
  readonly contactId: string;
  /** Canonical chat id the grant is scoped to. */
  readonly chatId: string;
  /** The executor that serves that chat. Its own permissions change only when `raiseExecutorCeiling` is set. */
  readonly executorAgentId: string;
  readonly contactLabel: string;
  readonly chatLabel: string;
  /**
   * The executor does not hold admin on its own, so the contact grant would do
   * nothing in its turns. Set, the same approval also adds `admin:system:*` to
   * the executor's ceiling, which reaches every chat it serves; only the owner
   * is asked, and the prompt says so.
   */
  readonly raiseExecutorCeiling?: true;
  /**
   * With `raiseExecutorCeiling`: the executor's runtime profile when asked. If it
   * changed before the approval, nothing is applied (the owner approved that plan).
   */
  readonly executorBeforeProfile?: string;
}

/**
 * An agent's own runtime profile raised to full-access. The plan pins the
 * profile it had when asked: if it changed before the approval, nothing is
 * applied and the asker must ask again.
 */
export interface AgentFullAccessGrantPlan {
  readonly profile: "agent-full-access";
  readonly agentId: string;
  readonly agentLabel: string;
  /** Runtime profile when the request was made (`bootstrap` when unset). */
  readonly beforeProfile: string;
}

/**
 * `contactSandbox: "agent"` on one agent: the people who talk to it run in the
 * agent's own sandbox, so the agent's disk becomes theirs. The plan pins the
 * sandbox mode it had when asked (`restricted` when unset): if it changed before the
 * approval, nothing is applied.
 */
export interface AgentContactSandboxGrantPlan {
  readonly profile: "agent-contact-sandbox";
  readonly agentId: string;
  readonly agentLabel: string;
  readonly beforeContactSandbox: string;
}

export function isAgentContactSandboxGrantPlan(plan: GrantRequestPlan): plan is AgentContactSandboxGrantPlan {
  return plan.profile === "agent-contact-sandbox";
}

export function isAgentFullAccessGrantPlan(plan: GrantRequestPlan): plan is AgentFullAccessGrantPlan {
  return plan.profile === "agent-full-access";
}

export function isContactChatGrantPlan(plan: GrantRequestPlan): plan is ContactChatGrantPlan {
  return plan.profile === "full-access";
}

/** Plans only the installation owner may approve: anything that widens an agent. */
export function planNeedsOwner(plan: GrantRequestPlan): boolean {
  if (plan.profile === "agent-full-access" || plan.profile === "agent-contact-sandbox") return true;
  return plan.raiseExecutorCeiling === true;
}

export interface GrantRequestRecord {
  readonly id: string;
  readonly plan: GrantRequestPlan;
  readonly requester: GrantRequestRequester;
  /** Contacts the request was offered to (they held admin when it was created). */
  readonly grantorContactIds: readonly string[];
  readonly status: GrantRequestStatus;
  readonly decidedByContactId: string | null;
  /** Provenance of the decision: which channel the approver answered on. */
  readonly decidedVia: string | null;
  readonly outcome: GrantRequestOutcome | null;
  readonly reason: string | null;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly decidedAt: number | null;
}

/** One place where one grantor was asked. `ref` is opaque to the core. */
export interface GrantRequestDelivery {
  readonly requestId: string;
  readonly contactId: string;
  readonly channel: string;
  readonly ref: Record<string, unknown>;
  readonly createdAt: number;
}

/** A contact an adapter could reach, with an opaque address only that adapter understands. */
export interface ReachableContact {
  readonly contactId: string;
  readonly address: Record<string, unknown>;
}

export interface GrantApprovalChannelAdapter {
  readonly channel: string;
  /** Cheap, side-effect free. The core filters the result by capability. */
  listReachableContacts(): readonly ReachableContact[];
  /** Ask one grantor. Throws when the message could not be delivered. */
  deliver(input: {
    readonly request: GrantRequestRecord;
    readonly contactId: string;
    readonly address: Record<string, unknown>;
  }): Promise<{ readonly ref: Record<string, unknown> }>;
}

/**
 * Who answered, as verified by the platform event the adapter received.
 * `senderId` is the platform's own sender id; text typed by the sender is not
 * part of this and is never consulted.
 */
export interface VerifiedActor {
  readonly channel: string;
  readonly senderId: string;
  /** Other forms of the same verified sender id (for example a namespaced LID). */
  readonly senderAliases?: readonly string[];
  readonly accountId?: string;
  readonly instanceId?: string;
}

export type GrantDecision = "approve" | "reject";

export type GrantDecisionRefusal =
  | "not_found"
  | "expired"
  | "already_decided"
  | "unknown_actor"
  | "not_grantor"
  | "grantee_cannot_decide";

export type GrantDecisionResult =
  | { readonly kind: "decided"; readonly request: GrantRequestRecord }
  | { readonly kind: "refused"; readonly reason: GrantDecisionRefusal; readonly request?: GrantRequestRecord };
