import { CliExpectedError } from "../cli/expected-error.js";
import { dbGetSetting } from "../router/router-db.js";

/**
 * "Block revokes, and only the owner lifts it" (permission design, PR 2).
 *
 * The behaviour is behind `permissions.block.revokes`. Like every `permissions.*` setting it is refused to any
 * enforced scope (`settings set` checks the prefix), so an agent or a contact can never flip it. Anything but the
 * exact value `on` keeps today's behaviour, including an unreadable setting.
 */
export const BLOCK_REVOKES_SETTING = "permissions.block.revokes";

/** Slug of the tag that marks the installation owner. The owner is never blocked. */
export const OWNER_PERMISSION_TAG = "permission-owner";

export function blockRevokesEnabled(): boolean {
  try {
    return dbGetSetting(BLOCK_REVOKES_SETTING) === "on";
  } catch {
    // no-cause: an unreadable setting means "not switched on", which is the unchanged behaviour.
    return false;
  }
}

let ownerSideCheck: () => boolean = () => true;

/**
 * The owner-side predicate is registered by `privileged-contact-writes.ts` (it already holds the scope machinery), so
 * the contacts store does not import the scope chain just to judge a status write. Until it is registered (a process that
 * never loaded the contact commands: the daemon's own intake, a test) there is no limited caller to refuse.
 */
export function registerOwnerSideCheck(check: () => boolean): void {
  ownerSideCheck = check;
}

/** The caller is the owner side: the local operator or a principal that holds admin on system:*. */
export function callerIsOwnerSide(): boolean {
  return ownerSideCheck();
}

export type BlockPolicyCode =
  | "OWNER_REQUIRED_TO_BLOCK"
  | "OWNER_REQUIRED_TO_UNBLOCK"
  | "OWNER_PROTECTED"
  | "IDENTITY_OF_BLOCKED_CONTACT";

function refusal(code: BlockPolicyCode, message: string, nextStep: string): CliExpectedError {
  return new CliExpectedError(message, code, 1, nextStep);
}

export interface BlockTransitionInput {
  contactId: string;
  previousStatus: string | null;
  nextStatus: string | null | undefined;
  tags: readonly string[];
}

/**
 * Judge a contact status write before it happens. Called from the one function that writes a contact's status, so every
 * door (allow, approve, set status, merge, intake) is judged the same way. No-op unless the flag is on.
 */
export function assertBlockTransitionAllowed(input: BlockTransitionInput): void {
  if (!blockRevokesEnabled()) return;
  const { contactId, previousStatus, nextStatus } = input;
  if (nextStatus === undefined || nextStatus === null || nextStatus === previousStatus) return;
  if (nextStatus === "blocked") {
    if (input.tags.includes(OWNER_PERMISSION_TAG)) {
      throw refusal(
        "OWNER_PROTECTED",
        `Contact ${contactId} is the installation owner and cannot be blocked.`,
        "Remove the permission-owner tag first, from a terminal or an owner turn, if you really mean to block this contact.",
      );
    }
    if (!callerIsOwnerSide()) {
      throw refusal(
        "OWNER_REQUIRED_TO_BLOCK",
        `Blocking contact ${contactId} needs the installation owner.`,
        "Ask the owner to block it, or revoke only the access you granted: ravi permissions deny <profile> --to contact:<id> --chat <chat> --apply.",
      );
    }
    return;
  }
  if (previousStatus === "blocked" && !callerIsOwnerSide()) {
    throw refusal(
      "OWNER_REQUIRED_TO_UNBLOCK",
      `Contact ${contactId} is blocked, and only the installation owner lifts a block (this includes allow, approve and set status).`,
      "Ask the owner to unblock it; the owner can run `ravi contacts allow <contact>` from a terminal or from an owner turn.",
    );
  }
}

/** An identity owned by a blocked contact is not moved or detached while the flag is on: the block stays with it. */
export function assertIdentityNotOfBlockedContact(
  action: string,
  contactId: string,
  contactStatus: string | null,
): void {
  if (!blockRevokesEnabled() || contactStatus !== "blocked") return;
  throw refusal(
    "IDENTITY_OF_BLOCKED_CONTACT",
    `${action}: contact ${contactId} is blocked, so its identities stay with it.`,
    "Unblock the contact first (only the owner does that), then change its identities.",
  );
}
