// Is this turn held below the agent? One place for the answer (PR 1b-1 of the permission source): a person held below the
// agent's break-glass, a relay whose caller did not carry the agent's whole authority, a turn narrowed to a contact's chat
// grants, and why automation may not be written in each case. Moved from `actor-limit.ts`, `automation-hold.ts` and
// `user-overlay-automation.ts` without a change of logic (the golden `hold.golden.json` is byte for byte the one taken
// before), except the held mark (`deny_use:turn:below-agent`) added in #1565, pinned by held-turn-read-confinement.test.ts. Pure, no imports: the daemon's guards, the remote CLI and the gateway all read it, none of them needs the store.

/**
 * Whether a turn is a person held below the agent's break-glass. Read from
 * the capabilities (`deny_admin:system:*` / `deny_execute:executable:*` / `deny_use:tool:Bash` / the held mark), not
 * only from the `actorBreakGlassWithheld` metadata, so derived contexts that
 * inherit the capabilities (context issue --inherit, app-runtime) keep the
 * limit even when the metadata is not copied. Pure: no storage imports.
 */
export interface ActorLimitContextLike {
  metadata?: Record<string, unknown> | null;
  capabilities?: ReadonlyArray<{ permission: string; objectType: string; objectId: string }> | null;
}

export function isActorBreakGlassLimitedContext(context: ActorLimitContextLike | null | undefined): boolean {
  if (!context) return false;
  const withheld = context.metadata?.actorBreakGlassWithheld;
  if (Array.isArray(withheld) && withheld.length > 0) return true;
  return (context.capabilities ?? []).some(
    (capability) =>
      (capability.permission === "deny_admin" && capability.objectType === "system" && capability.objectId === "*") ||
      (capability.permission === "deny_execute" &&
        capability.objectType === "executable" &&
        capability.objectId === "*") ||
      // The withheld shell (`SHELL_TOOL_CAPABILITY`): a person's turn in an agent without break-glass.
      (capability.permission === "deny_use" && capability.objectType === "tool" && capability.objectId === "Bash") ||
      // The held mark (`HELD_TURN_MARK`): a person who keeps the shell without break-glass.
      (capability.permission === "deny_use" &&
        capability.objectType === "turn" &&
        capability.objectId === "below-agent"),
  );
}

/**
 * Whether a relayed turn (a session relay, a Slack thread bootstrap, a report)
 * is held below the agent. `relayNarrowing` only says the turn carries its
 * caller's capabilities as a ceiling (the lineage a revocation follows); it is
 * set for every verified human work handoff, and a relay whose caller holds the
 * target agent's whole authority loses nothing. The relay is held when its
 * caller was: narrowed to a contact's chat grants, held below the agent's
 * break-glass, revoked, or itself a held relay, or when the caller's ceiling
 * does not cover the target agent's own authority (a plain contact relaying to
 * a full-access agent). Otherwise it is stamped `relayCallerUnrestricted` when
 * it is built; a relay without the stamp (an older context, a chain through a
 * held one) stays held.
 */
export function isRelayHeldBelowAgent(metadata: Record<string, unknown> | null | undefined): boolean {
  return metadata?.relayNarrowing === true && metadata.relayCallerUnrestricted !== true;
}

/**
 * Set by the daemon on the runtime env of a turn held below the agent
 * (`isTurnHeldBelowAgent`). The provider reads it in the daemon to drop the
 * execution power it would otherwise grant (Codex: the read-only sandbox).
 */
export const RAVI_TURN_HELD_BELOW_AGENT_ENV = "RAVI_TURN_HELD_BELOW_AGENT";

/**
 * Set by the daemon on the runtime env of a turn carrying owner authority
 * (`permissions/owner-authority`) that is not held. The provider reads it in the
 * daemon so the agent profile's sandbox does not bound the owner (Codex: the
 * read-only sandbox of a `chat-only` or exec-less `explicit-only` agent).
 */
export const RAVI_TURN_OWNER_AUTHORITY_ENV = "RAVI_TURN_OWNER_AUTHORITY";

/**
 * Set by the daemon on the runtime env of a turn confined to the session workspace that has no shell
 * (`confinedShellDenial`: no shell permission and no break-glass). The provider reads it in the daemon and does not
 * show the shell at all: Claude drops `Bash`, Codex switches `shell_tool` and `unified_exec` off. The person reaches
 * Ravi through the native tools the turn may use (spec `runtime/native-tools`).
 */
export const RAVI_TURN_NO_SHELL_ENV = "RAVI_TURN_NO_SHELL";

export type NativeTaskTurnAuthority = "restricted" | "unrestricted" | "unknown";

/** A native outcome has no caller to narrow a later model turn. Snapshot only the
 * decision, never the person's identity, capabilities or context credential. */
export function nativeTaskTurnAuthority(context: ActorLimitContextLike | null | undefined): NativeTaskTurnAuthority {
  if (holdCauseOfContext(context)) return "restricted";
  const actor = context?.metadata?.actorResolution;
  if ((actor !== "resolved" && actor !== "not_applicable") || !context?.capabilities?.length) return "unknown";
  return "unrestricted";
}

/** A person held below the agent's break-glass, or a relay held below the agent. */
export function isTurnHeldBelowAgent(context: ActorLimitContextLike | null | undefined): boolean {
  if (!context) return false;
  return isActorBreakGlassLimitedContext(context) || isRelayHeldBelowAgent(context.metadata);
}

/** `USER_OVERLAY_AUTHORIZATION_MODE` of the contact-policy provider (no imports here); pinned by test. */
export const CHAT_GRANTS_AUTHORIZATION_MODE = "user-overlay";

/**
 * Whether a turn's file tools read and write only in the session workspace (and the session's own temp directory): a
 * person held below the agent, a held relay, or a person narrowed to their chat grants. Such a turn has the shell only
 * when it holds the shell permission (`use:tool:Bash`), and then its commands are checked by executable, not by path:
 * an executable that reads files reads outside the workspace too (the operator's choice when granting the shell). A
 * grant to read or write a file never covers the operator's files; break-glass, checked by each denial itself, does.
 */
export function confinedToSessionWorkspace(context: ActorLimitContextLike | null | undefined): boolean {
  if (!context) return false;
  return isTurnHeldBelowAgent(context) || context.metadata?.actorAuthorizationMode === CHAT_GRANTS_AUTHORIZATION_MODE;
}

/**
 * Why a turn may not write automation that runs later as the executor agent,
 * and the fixed advice for each cause. Pure, no imports: the daemon's guard
 * (`user-overlay-automation.ts`) sends the cause as the `automationHold` control
 * field, and the remote CLI turns it back into this same copy instead of
 * forwarding server text or the generic "request the permission" advice.
 *
 * - `contact-chat-grants`: the turn is narrowed to a contact's chat grants
 *   (`actorAuthorizationMode: user-overlay`); automation written there would
 *   outlive those grants, so no chat grant lifts it. A contact whose own power
 *   (global permission tags) holds full access is never narrowed there: the
 *   overlay is lifted (`userOverlay: lifted`), so this cause does not name them.
 * - `held-relay`: the turn was relayed (a thread, a thread's return, a session
 *   message) from a turn that does not carry the agent's whole authority: a held
 *   caller, or a relay without the `relayCallerUnrestricted` stamp. It is not
 *   about anyone's grants.
 * - `person-without-chat-grant`: a person's turn in a chat with no grants, held
 *   below the agent's break-glass (`actorBreakGlassWithheld`).
 */
export const AUTOMATION_HOLD_CAUSES = ["contact-chat-grants", "held-relay", "person-without-chat-grant"] as const;

export type AutomationHoldCause = (typeof AUTOMATION_HOLD_CAUSES)[number];

export const AUTOMATION_HOLD_SUGGESTED_ACTION: Readonly<Record<AutomationHoldCause, string>> = {
  "contact-chat-grants":
    "Ask the operator to set it up. More chat permissions do not lift this: what it writes would outlive them.",
  "held-relay":
    "The limit is the relay, not anyone's grant: requesting access for a contact does not lift it. Do it in a turn that starts from the operator's own message, or ask the operator to set it up.",
  "person-without-chat-grant": "Ask the operator to set it up.",
};

export function isAutomationHoldCause(value: unknown): value is AutomationHoldCause {
  return typeof value === "string" && (AUTOMATION_HOLD_CAUSES as readonly string[]).includes(value);
}

/**
 * A turn narrowed to a contact's chat grants (`actorAuthorizationMode:
 * user-overlay`) cannot write work that runs later as the executor agent:
 * triggers, followups, hooks, tasks and signals carry no binding to the
 * contact's grants, so they would outlive and exceed them. A turn relayed from
 * such a turn (`relayNarrowing`) is held to the same rule, and so is a
 * person's turn in an ungoverned chat that was held below the agent's
 * break-glass (`actorBreakGlassWithheld`). Cron jobs record the overlay chat
 * instead (`creatorChat`). The operator's own relay (a thread they asked for)
 * carries `relayNarrowing` too, but holds the agent's authority
 * (`relayCallerUnrestricted`) and writes automation as itself. The operator
 * speaking in a governed chat is not narrowed either: a contact whose own
 * power holds full access gets a lifted overlay (`userOverlay: lifted`), not
 * an overlay turn (`permissions/user-overlay`, "Lifted Overlay").
 *
 * Why a turn may not write automation that runs later as the executor agent (causes above), or null when it may. A held
 * relay is named first, also when the relayed turn is narrowed to a contact's chat grants too (a thread opened from a
 * governed chat): no grant lifts it, and that is what the caller must read. The refusal names the cause because the
 * remedy differs; whether the turn is refused does not depend on the order.
 */
export function holdCauseOfContext(context: ActorLimitContextLike | null | undefined): AutomationHoldCause | null {
  const metadata = context?.metadata ?? undefined;
  const withheld = isActorBreakGlassLimitedContext(context);
  // A relay carrying its caller's withheld break-glass is held by the relay, not by its own actor.
  if (metadata?.relayNarrowing === true && (withheld || isRelayHeldBelowAgent(metadata))) return "held-relay";
  if (metadata?.actorAuthorizationMode === "user-overlay") return "contact-chat-grants";
  return withheld ? "person-without-chat-grant" : null;
}
