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
export type GrantRequestProfile =
  | "full-access"
  | "agent-full-access"
  | "agent-contact-sandbox"
  | "app-trust"
  | "app-install"
  | "app-allow";

export interface GrantRequestRequester {
  readonly agentId?: string;
  readonly sessionName?: string;
  /** The human whose message drove the turn, when the turn had a verified one. */
  readonly contactId?: string;
  /** Provenance only: the channel the turn came from. Never used to decide anything. */
  readonly channel?: string;
}

/** The exact plan an approver is asked to approve. */
export type GrantRequestPlan =
  | ContactChatGrantPlan
  | AgentFullAccessGrantPlan
  | AgentContactSandboxGrantPlan
  | AppTrustGrantPlan
  | AppInstallGrantPlan
  | AppAllowGrantPlan
  | OwnerCommandGrantPlan;

/**
 * One operator command a turn asked to run, pinned to what the owner reads.
 * The core does not know the command: a definition registered by the module
 * that owns it describes it, says whether it is already in place, and applies
 * it after re-checking the pins (see `owner-commands.ts`).
 */
export interface OwnerCommandGrantPlan {
  readonly profile: "owner-command";
  /** Registry name of the command, e.g. `bridge.enroll`. */
  readonly command: string;
  /** What a "no" closes for 30 minutes, e.g. the enrollment id or the signed file. */
  readonly target: string;
  /** Every value the owner reads and the apply re-checks; values the asker gave are labelled by the definition. */
  readonly pins: Readonly<Record<string, string | number | boolean | null>>;
}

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

/**
 * Trust one installed app's exact manifest for restricted turns
 * (`sandbox.callableFromRestrictedTurns`): people whose turns run restricted
 * (contacts in their DMs) may then call it. The plan pins the manifest file and
 * its sha256: if either changed before the approval, nothing is applied.
 */
export interface AppTrustGrantPlan {
  readonly profile: "app-trust";
  readonly appId: string;
  readonly appLabel: string;
  readonly manifestPath: string;
  readonly manifestSha256: string;
  /** The manifest sha256 trusted when asked, or null when the app was not trusted. */
  readonly trustedBeforeSha256: string | null;
  /** The operations restricted turns may call once trusted, as the manifest declares them. */
  readonly operations?: readonly { readonly id: string; readonly mutating: boolean }[];
}

/**
 * Install (or update) an app from a local folder into the store, and optionally
 * trust the installed manifest for restricted turns in the same approval. The
 * plan pins the folder's tree hash and the version it replaces: if the folder
 * or the installed app changed before the approval, nothing is applied.
 */
export interface AppInstallGrantPlan {
  readonly profile: "app-install";
  readonly appId: string;
  readonly appLabel: string;
  /**
   * Where the version comes from. `folder` (also when absent, plans stored
   * before this field): a folder the agent named. `official`: the signed index,
   * downloaded and verified when asked and kept in the store's staging folder.
   * `rollback`: the earlier version the store kept.
   */
  readonly origin?: "folder" | "official" | "rollback";
  /**
   * Absolute folder path on the host that serves the approval: the agent's
   * folder, the store's staged copy (`official`), or the kept package
   * (`rollback`).
   */
  readonly sourceDir: string;
  /** `official` update only: the 24-hour wait after publication was skipped on request. */
  readonly skipCooldown?: boolean;
  /** Agents that see the app today and stop seeing it because its grants change. */
  readonly exposureDropped?: readonly string[];
  readonly version: string;
  readonly treeHash: string;
  /** `code`: the app runs commands other than ravi, with the operator's authority. */
  readonly appClass: string;
  readonly allowCode: boolean;
  /** The installed version this replaces, or null for a first install. */
  readonly from: { readonly version: string; readonly treeHash: string } | null;
  /** What the new version may do that the installed one could not, as the store computed it. */
  readonly grantsAdded: readonly string[];
  readonly grantsRemoved: readonly string[];
  /**
   * The credential providers the new version starts and stops declaring (`grants.connections`), kept apart from
   * `grantsAdded` and `grantsRemoved`: the card names every provider and caps only the other grants. Absent when no
   * provider changes.
   */
  readonly credentialProviders?: { readonly added: readonly string[]; readonly removed: readonly string[] };
  /** Agents that will see and run it after the install (sorted, unique). */
  readonly allowAgents: readonly string[];
  /** Set: the same approval also trusts the installed manifest for restricted turns. */
  readonly trust: boolean;
  /**
   * The sha256 of the folder's `ravi.app.json` when asked. With `trust`, only
   * this manifest is trusted (also when the folder was already installed).
   */
  readonly manifestSha256?: string;
}

/**
 * Let one agent see and run one installed store app. The plan pins the version
 * and tree hash installed when asked: if the app changed before the approval,
 * nothing is applied.
 */
export interface AppAllowGrantPlan {
  readonly profile: "app-allow";
  readonly appId: string;
  readonly appLabel: string;
  readonly agentId: string;
  readonly version: string;
  readonly treeHash: string;
  /** `code`: the app runs commands other than ravi, with the operator's authority. */
  readonly appClass: string;
  /** What the agent may then run through the app, as the receipt records it. */
  readonly contextAllow: readonly string[];
  readonly operations: readonly { readonly id: string; readonly mutating: boolean }[];
  /**
   * The turn hooks the app runs once an agent sees it (spec apps/hooks), one line each as the receipt records them.
   * Absent on a request made before hooks existed.
   */
  readonly hooks?: Readonly<Record<string, string>>;
}

export function isAppAllowGrantPlan(plan: GrantRequestPlan): plan is AppAllowGrantPlan {
  return plan.profile === "app-allow";
}

export function isAppTrustGrantPlan(plan: GrantRequestPlan): plan is AppTrustGrantPlan {
  return plan.profile === "app-trust";
}

export function isAppInstallGrantPlan(plan: GrantRequestPlan): plan is AppInstallGrantPlan {
  return plan.profile === "app-install";
}

export function isAppGrantPlan(
  plan: GrantRequestPlan,
): plan is AppTrustGrantPlan | AppInstallGrantPlan | AppAllowGrantPlan {
  return plan.profile === "app-trust" || plan.profile === "app-install" || plan.profile === "app-allow";
}

export function isOwnerCommandGrantPlan(plan: GrantRequestPlan): plan is OwnerCommandGrantPlan {
  return plan.profile === "owner-command";
}

/** Plans whose card text comes from a core description (apps and operator commands), not from labels. */
export function isOwnerDescribedPlan(
  plan: GrantRequestPlan,
): plan is AppTrustGrantPlan | AppInstallGrantPlan | AppAllowGrantPlan | OwnerCommandGrantPlan {
  return isAppGrantPlan(plan) || isOwnerCommandGrantPlan(plan);
}

/** Plans about one agent (its profile or its contact sandbox). */
export function isAgentGrantPlan(
  plan: GrantRequestPlan,
): plan is AgentFullAccessGrantPlan | AgentContactSandboxGrantPlan {
  return plan.profile === "agent-full-access" || plan.profile === "agent-contact-sandbox";
}

/**
 * What a request is about, whatever it pinned: a rejection of one target closes
 * new requests for that target. Every profile has its own namespace, so two
 * plans of different profiles are never the same target.
 */
export function planTargetKey(plan: GrantRequestPlan): string {
  switch (plan.profile) {
    case "full-access":
      return `full-access\u0000${plan.contactId}\u0000${plan.chatId}`;
    case "agent-full-access":
    case "agent-contact-sandbox":
      return `${plan.profile}\u0000${plan.agentId}`;
    case "app-trust":
    case "app-install":
      // One target per app: after a no, asking again by the other route (install with --trust) is still insisting.
      return `app\u0000${plan.appId}`;
    case "app-allow":
      // A no for one agent does not close the app for another agent.
      return `app-allow\u0000${plan.appId}\u0000${plan.agentId}`;
    case "owner-command":
      return `owner-command\u0000${plan.command}\u0000${plan.target}`;
  }
}

/**
 * Every field the approver sees (for app installs also `--now` and the agents
 * that lose the app): equal keys are the same request; anything else is a new one.
 */
export function planExactKey(plan: GrantRequestPlan): string {
  switch (plan.profile) {
    case "full-access":
      return JSON.stringify([
        plan.profile,
        plan.contactId,
        plan.chatId,
        plan.executorAgentId,
        plan.raiseExecutorCeiling === true,
        plan.executorBeforeProfile ?? null,
      ]);
    case "agent-full-access":
      return JSON.stringify([plan.profile, plan.agentId, plan.beforeProfile]);
    case "agent-contact-sandbox":
      return JSON.stringify([plan.profile, plan.agentId, plan.beforeContactSandbox]);
    case "app-trust":
      return JSON.stringify([
        plan.profile,
        plan.appId,
        plan.manifestPath,
        plan.manifestSha256,
        plan.trustedBeforeSha256,
      ]);
    case "app-install":
      return JSON.stringify([
        plan.profile,
        plan.origin ?? "folder",
        plan.appId,
        plan.sourceDir,
        plan.treeHash,
        plan.allowCode,
        plan.from?.treeHash ?? null,
        plan.allowAgents,
        plan.trust,
        plan.manifestSha256 ?? null,
        plan.skipCooldown === true,
        plan.exposureDropped ?? [],
      ]);
    case "app-allow":
      return JSON.stringify([plan.profile, plan.appId, plan.agentId, plan.treeHash]);
    case "owner-command":
      return JSON.stringify([
        plan.profile,
        plan.command,
        plan.target,
        Object.keys(plan.pins)
          .sort()
          .map((key) => [key, plan.pins[key]]),
      ]);
  }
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
