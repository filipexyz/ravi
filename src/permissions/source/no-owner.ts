import { dbGetSetting, dbSetSetting } from "../../router/router-db.js";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import { logger } from "../../utils/logger.js";
import { getLocalPermissionSource } from "./local-default.js";
import type { PermissionSource } from "./types.js";
import { installationOwnerContactIds } from "./owner-contacts.js";

const log = logger.child("permissions:no-owner");

/**
 * Spec permissions/owner-claim ("an installation with no owner"). An installation with no owner has nobody the shared
 * DM session of the operator's agent can be protected for, so a DM from anyone lands in it. Closing that door in one
 * step would lock an installation whose operator has not claimed ownership yet (the NBA in 02/12), so the order is:
 * state the problem (boot, `doctor`), give the operator a grace period, and only after it is over (and only with the
 * owner claim read before every guard, PR 2b-2) close the DM.
 *
 * This module is the answer to one question, "is there an owner?", and the clock of the grace period. It has no
 * effect on any message: nothing in this file closes a door.
 */

/** Stable error code for a DM refused because the installation has no owner after the grace period (PR 2b-2). */
export const NO_OWNER_ERROR_CODE = "NO_OWNER";

/** When the installation was first seen without an owner: epoch milliseconds, empty once an owner exists. */
export const NO_OWNER_SINCE_SETTING = "permissions.no_owner.since";
/** Days the operator has to claim ownership before the DM closes. Default {@link DEFAULT_NO_OWNER_GRACE_DAYS}. */
export const NO_OWNER_GRACE_DAYS_SETTING = "permissions.no_owner.grace_days";
export const DEFAULT_NO_OWNER_GRACE_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The owner is a contact that holds the owner tag and is not blocked. Whatever status the contact came in with
 * (`pending` included) counts as an owner here: the question is whether somebody holds the tag, so that an owner who
 * is not approved yet is never treated as "no owner" and locked out of their own installation. Whether that contact
 * holds any capability is a different question, answered by `PermissionSource.decide`.
 *
 * The question goes to the permission source (the one door), so that where the answer lives can change without this
 * module learning it. A read that fails is "unreadable", never "no owner" and never "owner".
 */
export type OwnerReading =
  | { readonly kind: "owner"; readonly ownerContactIds: readonly string[]; readonly blockedOwnerCount: number }
  | { readonly kind: "no_owner"; readonly blockedOwnerCount: number }
  | { readonly kind: "unreadable"; readonly cause: string };

export interface OwnerPresenceDeps {
  /** The source to ask. Default: the local permission source of this installation. */
  readonly source?: Pick<PermissionSource, "ownerPresence">;
}

export function readOwnerPresence(deps: OwnerPresenceDeps = {}): OwnerReading {
  try {
    return (deps.source ?? getLocalPermissionSource()).ownerPresence();
  } catch (error) {
    // The owner set could not be read: say so. It is never "no owner" (which starts a clock and warns) and never
    // "owner" (which would hide the problem): the caller treats it as unknown and acts on neither.
    const diagnostic = errorDiagnostic(error);
    log.warn("Owner contacts unreadable; the owner presence is unknown", { error: diagnostic });
    return { kind: "unreadable", cause: diagnostic.cause };
  }
}

/**
 * The owners who can act now: `readOwnerPresence` narrowed to the contacts `installationOwnerContactIds` calls owners
 * (tagged and `allowed`). A tagged contact still `pending` or `discovered` holds no capability, so a decision is never
 * routed to it and it never makes the owner set look ambiguous (#1604 security review N1). The narrowing that empties
 * the set reads as "no owner"; one that cannot be read reads as unknown.
 */
export function readActingOwnerPresence(deps: OwnerPresenceDeps & { allowed?: () => Set<string> } = {}): OwnerReading {
  const presence = readOwnerPresence(deps);
  if (presence.kind !== "owner") return presence;
  let allowed: Set<string>;
  try {
    allowed = (deps.allowed ?? installationOwnerContactIds)();
  } catch (error) {
    const diagnostic = errorDiagnostic(error);
    log.warn("Owner contacts unreadable; the owner presence is unknown", { error: diagnostic });
    return { kind: "unreadable", cause: diagnostic.cause };
  }
  const ownerContactIds = presence.ownerContactIds.filter((id) => allowed.has(id));
  return ownerContactIds.length
    ? { ...presence, ownerContactIds }
    : { kind: "no_owner", blockedOwnerCount: presence.blockedOwnerCount };
}

export interface NoOwnerClockDeps extends OwnerPresenceDeps {
  /** An owner reading the caller already made: used as is, so the owner set is read once per decision. */
  readonly presence?: OwnerReading;
  /**
   * Read the clock without touching it: never start it, never clear it. For a caller on the message path (the DM
   * guard), where a write per message is not acceptable; the clock is started at boot and by `ravi doctor`. With no
   * recorded clock a read-only reading counts the grace period as just started, so it never closes anything.
   */
  readonly readOnly?: boolean;
  readonly now?: () => number;
  readonly getSetting?: (key: string) => string | null;
  readonly setSetting?: (key: string, value: string) => void;
}

export type NoOwnerState =
  | { readonly kind: "owner"; readonly ownerContactIds: readonly string[] }
  | { readonly kind: "unknown"; readonly cause: string }
  | {
      readonly kind: "no_owner";
      /** Epoch ms the installation was first seen without an owner. */
      readonly since: number;
      readonly graceDays: number;
      readonly graceEndsAt: number;
      readonly graceExpired: boolean;
      /** Whole days left in the grace period, 0 once it is over. */
      readonly daysLeft: number;
      /** Contacts that hold the owner tag but are blocked: with some, the installation has an owner nobody can use. */
      readonly blockedOwnerCount: number;
    };

function readGraceDays(getSetting: (key: string) => string | null): number {
  let raw: string | null = null;
  try {
    raw = getSetting(NO_OWNER_GRACE_DAYS_SETTING);
  } catch {
    // no-cause: an unreadable setting means the default grace period, which is the longer, safer choice.
    return DEFAULT_NO_OWNER_GRACE_DAYS;
  }
  const value = Number(raw?.trim());
  // Anything but a whole number from 1 to 365 is the default: a typo can neither close the door at once (0) nor
  // postpone it for good.
  return Number.isInteger(value) && value >= 1 && value <= 365 ? value : DEFAULT_NO_OWNER_GRACE_DAYS;
}

/**
 * Read the owner presence and keep the clock of the grace period: the first time the installation is seen without an
 * owner the moment is recorded, and the record is cleared as soon as an owner exists. Safe to call from anywhere
 * (boot, `doctor`, a guard): it never throws and never changes how a message is handled.
 */
export function observeNoOwner(deps: NoOwnerClockDeps = {}): NoOwnerState {
  const now = (deps.now ?? Date.now)();
  const getSetting = deps.getSetting ?? dbGetSetting;
  const setSetting = deps.setSetting ?? dbSetSetting;
  const presence = deps.presence ?? readOwnerPresence(deps);
  if (presence.kind === "unreadable") return { kind: "unknown", cause: presence.cause };
  const readOnly = deps.readOnly === true;

  let recorded: number | null = null;
  try {
    const raw = getSetting(NO_OWNER_SINCE_SETTING)?.trim();
    const parsed = raw ? Number(raw) : Number.NaN;
    recorded = Number.isFinite(parsed) && parsed > 0 && parsed <= now ? parsed : null;
  } catch (error) {
    // The clock could not be read: this reading starts it again below (the longer grace period, never the shorter).
    log.warn("The no-owner clock could not be read", { error: errorDiagnostic(error) });
  }

  if (presence.kind === "owner") {
    if (recorded !== null && !readOnly) {
      try {
        setSetting(NO_OWNER_SINCE_SETTING, "");
      } catch (error) {
        log.warn("The no-owner clock could not be cleared", { error: errorDiagnostic(error) });
      }
    }
    return { kind: "owner", ownerContactIds: presence.ownerContactIds };
  }

  let since = recorded;
  if (since === null) {
    since = now;
    if (!readOnly) {
      try {
        setSetting(NO_OWNER_SINCE_SETTING, String(now));
      } catch (error) {
        log.warn("The no-owner clock could not be started", { error: errorDiagnostic(error) });
      }
    }
  }
  const graceDays = readGraceDays(getSetting);
  const graceEndsAt = since + graceDays * DAY_MS;
  const graceExpired = now >= graceEndsAt;
  return {
    kind: "no_owner",
    since,
    graceDays,
    graceEndsAt,
    graceExpired,
    daysLeft: graceExpired ? 0 : Math.ceil((graceEndsAt - now) / DAY_MS),
    blockedOwnerCount: presence.blockedOwnerCount,
  };
}

/** The sentence the operator reads, at boot and in `doctor`: what is wrong, how long it can wait, what to do. */
export function noOwnerNotice(state: Extract<NoOwnerState, { kind: "no_owner" }>): string {
  const when = new Date(state.graceEndsAt).toISOString().slice(0, 10);
  const lead =
    state.blockedOwnerCount > 0
      ? `This installation has no usable owner: the only owner contact(s) (${state.blockedOwnerCount}) are blocked. Unblock one at the host terminal, or claim a new owner.`
      : "This installation has no owner: no contact holds the owner tag, so a direct message from anyone lands in the operator's own agent session.";
  const claim = "`ravi owner claim` at the host terminal, then send the code to the bot in a direct message";
  if (state.graceExpired) {
    return `${lead} The ${state.graceDays}-day grace period ended on ${when}. Claim ownership now with ${claim}.`;
  }
  return `${lead} Claim ownership with ${claim}; ${state.daysLeft} day(s) left of the ${state.graceDays}-day grace period (ends ${when}).`;
}

/**
 * Closing the DM of an installation with no owner after the grace period (spec permissions/owner-claim, PR-D). It is how
 * the guard works, with no switch: the setting that guarded it while it was migrated is retired (`retired-settings.ts`). The owner claim is read at the channel's first point (PR 2b-2a), so the operator can
 * always come back with a code sent in a DM (the code itself is issued at the host terminal).
 */
export type NoOwnerDmDecision =
  | { readonly closed: false; readonly why: "has_owner" | "in_grace" | "unknown" }
  | { readonly closed: true; readonly since: number; readonly graceEndsAt: number };

/**
 * Whether a DM to the shared session of an installation with no owner is closed: the installation has been seen without
 * an owner for the whole grace period. An unknown owner set never closes (a failed read is not "no owner"; the guard
 * already fails closed on an unreadable set by itself). Read-only: one owner reading (the caller's, when it made one)
 * and no write to the clock, which the boot, the daily tick and `ravi doctor` keep.
 */
export function decideNoOwnerDm(deps: NoOwnerClockDeps = {}): NoOwnerDmDecision {
  const state = observeNoOwner({ ...deps, readOnly: true });
  if (state.kind === "owner") return { closed: false, why: "has_owner" };
  if (state.kind === "unknown") return { closed: false, why: "unknown" };
  if (!state.graceExpired) return { closed: false, why: "in_grace" };
  return { closed: true, since: state.since, graceEndsAt: state.graceEndsAt };
}

/**
 * Clear the clock when an owner is claimed, so a later loss of the owner starts a fresh grace period instead of
 * inheriting an old start. Never throws: the next boot, tick or `ravi doctor` clears it anyway.
 */
export function clearNoOwnerClock(setSetting: (key: string, value: string) => void = dbSetSetting): void {
  try {
    setSetting(NO_OWNER_SINCE_SETTING, "");
  } catch (error) {
    log.warn("The no-owner clock could not be cleared after a claim", { error: errorDiagnostic(error) });
  }
}
