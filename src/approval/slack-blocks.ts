import {
  validateSlackBlockKitMessage,
  type SlackBlockKitBlock,
  type SlackBlockKitMessagePayload,
} from "../channels/slack/block-kit.js";
import type { PermissionGrantIntent } from "../permissions/apply-grant.js";
import { safeId } from "../permissions/grant-requests/labels.js";
import type { ApprovalDecisionValue, ApprovalRequestType } from "./store.js";

export const SLACK_APPROVAL_ACTION_APPROVE = "ravi.approval.v1.approve";
export const SLACK_APPROVAL_ACTION_REJECT = "ravi.approval.v1.reject";
export const SLACK_PERMISSION_GRANT_ACTION_FULL_ACCESS = "ravi.grant.v1.full-access";
export const SLACK_PERMISSION_GRANT_ACTION_EXACT = "ravi.grant.v1.exact";
export const SLACK_PERMISSION_GRANT_ACTION_SCOPE = "ravi.grant.v1.scope";
export const SLACK_PERMISSION_GRANT_ACTION_IGNORE = "ravi.grant.v1.ignore";
export const SLACK_APPROVAL_ACTIONS_BLOCK_ID = "ravi.approval.v1.actions";
export const SLACK_APPROVAL_HEADER_BLOCK_ID = "ravi.approval.v1.header";
export const SLACK_APPROVAL_BODY_BLOCK_ID = "ravi.approval.v1.body";
export const SLACK_APPROVAL_CONTEXT_BLOCK_ID = "ravi.approval.v1.context";
export const SLACK_APPROVAL_STATUS_BLOCK_ID = "ravi.approval.v1.status";
export const SLACK_APPROVAL_SCOPE_BLOCK_ID = "ravi.approval.v1.scope";

/**
 * How a click on a runtime grant card is read. Those cards are no longer posted
 * (since 04/12/2026); a click on one is answered with `retired_card`.
 */
export type SlackPermissionGrantClick = PermissionGrantIntent | "ignore" | "scope";

export interface SlackApprovalMessageInput {
  readonly requestId: string;
  readonly type: ApprovalRequestType;
  readonly text: string;
  readonly agentId?: string;
  readonly sessionName?: string;
  readonly delegated?: boolean;
}

export interface SlackApprovalFinalMessageInput {
  readonly type: ApprovalRequestType;
  readonly outcome: ApprovalDecisionValue | "expired";
  readonly reason?: string;
  /** Slack user id of who decided, shown as a mention. */
  readonly decidedBy?: string;
  /** What actually happened, appended to the approved headline (e.g. what an approved `ravi permissions request` granted). */
  readonly detail?: string;
}

/** Why a click did not decide anything, told privately to whoever clicked. */
/**
 * `retired_card` answers a grant button on a runtime grant card (no longer
 * posted since 04/12/2026). It states only this click's effect: whatever the
 * request was decided before, this click changed no permission.
 */
export type SlackApprovalClickNotice = "unauthorized" | "expired" | "already_decided" | "unknown" | "retired_card";

const TITLE_BY_TYPE: Record<ApprovalRequestType, string> = {
  permission: "Permission requested",
  plan: "Plan pending",
  spec: "Spec pending",
  elicitation: "Question pending",
};

export function isSlackApprovalActionId(
  actionId: string | undefined,
): actionId is typeof SLACK_APPROVAL_ACTION_APPROVE | typeof SLACK_APPROVAL_ACTION_REJECT {
  return actionId === SLACK_APPROVAL_ACTION_APPROVE || actionId === SLACK_APPROVAL_ACTION_REJECT;
}

export function isSlackPermissionGrantActionId(actionId: string | undefined): boolean {
  return slackPermissionGrantClickFromActionId(actionId) !== null;
}

export function slackPermissionGrantClickFromActionId(actionId: string | undefined): SlackPermissionGrantClick | null {
  if (actionId === SLACK_PERMISSION_GRANT_ACTION_FULL_ACCESS) return "full-access";
  if (actionId === SLACK_PERMISSION_GRANT_ACTION_EXACT) return "exact";
  if (actionId === SLACK_PERMISSION_GRANT_ACTION_IGNORE) return "ignore";
  if (actionId === SLACK_PERMISSION_GRANT_ACTION_SCOPE) return "scope";
  return null;
}

/**
 * A grant button carries the request id. Cards sent by earlier builds appended
 * `|<scope>`; the request id is read the same way from both.
 */
export function parseSlackGrantActionValue(value: string | undefined): {
  readonly requestId: string;
  readonly scope?: string;
} {
  const raw = value?.trim() ?? "";
  const separator = raw.indexOf("|");
  if (separator < 0) return { requestId: raw };
  const requestId = raw.slice(0, separator).trim();
  const scope = raw.slice(separator + 1).trim();
  return scope ? { requestId, scope } : { requestId };
}

export function slackApprovalDecisionFromActionId(actionId: string | undefined): ApprovalDecisionValue | null {
  if (actionId === SLACK_APPROVAL_ACTION_APPROVE) return "approved";
  if (actionId === SLACK_APPROVAL_ACTION_REJECT) return "rejected";
  return null;
}

/**
 * Who gets access and where, for a request someone asked for on purpose. Labels
 * are already plain text; ids are always shown next to them.
 */
export type SlackExplicitGrantTarget =
  | SlackExplicitContactGrantTarget
  | SlackExplicitAgentGrantTarget
  | SlackExplicitDescribedGrantTarget;

/**
 * A plan the core already described (app install or trust): the card shows its
 * title, lines and scope as plain text, escaped here.
 */
export interface SlackExplicitDescribedGrantTarget {
  readonly described: {
    readonly title: string;
    readonly lines: readonly string[];
    readonly scope: string;
    readonly capabilityText: string;
  };
}

function isDescribedGrantTarget(target: SlackExplicitGrantTarget): target is SlackExplicitDescribedGrantTarget {
  return "described" in target;
}

/** Full access for one contact in one chat. */
export interface SlackExplicitContactGrantTarget {
  readonly contactLabel: string;
  readonly chatLabel: string;
  readonly contactId: string;
  readonly chatId: string;
  readonly executorAgentId?: string;
  /** The same approval also gives the executor admin in every chat it serves. */
  readonly raiseExecutorCeiling?: boolean;
  /** The executor's runtime profile when asked, shown when it is raised. */
  readonly executorBeforeProfile?: string;
}

/** An agent's own runtime profile raised to full-access (every chat it serves). */
export interface SlackExplicitAgentGrantTarget {
  readonly agentId: string;
  readonly agentLabel: string;
  /** For a contact-sandbox request: the agent's sandbox mode when asked. */
  readonly beforeProfile: string;
  /** Set: the plan turns on `contactSandbox: agent` instead of raising the profile. */
  readonly contactSandbox?: true;
}

function isAgentGrantTarget(target: SlackExplicitGrantTarget): target is SlackExplicitAgentGrantTarget {
  return "agentId" in target;
}

export interface SlackPermissionGrantMessageInput {
  readonly requestId: string;
  readonly capabilityText: string;
  readonly agentId?: string;
  readonly sessionName?: string;
  /** The person this card is sent to; mentioned so they know it is for them. */
  readonly recipientUserId: string;
  /** Names who gets access and where. */
  readonly explicit: SlackExplicitGrantTarget;
}

/**
 * A card for a request someone asked for on purpose (`ravi permissions
 * request`, owner claim, contact sandbox, app plans): what the plan grants, to
 * whom and where, with one approve button and one ignore button. A runtime
 * denial never produces this card: it is refused with its cause instead.
 */
export function buildSlackPermissionGrantMessage(input: SlackPermissionGrantMessageInput): SlackBlockKitMessagePayload {
  const explicit = input.explicit;
  const title = isDescribedGrantTarget(explicit)
    ? explicit.described.title
    : isAgentGrantTarget(explicit) && explicit.contactSandbox
      ? "Contact sandbox requested"
      : "Full access requested";
  const bodyLines: string[] = [];
  const mention = slackMention(input.recipientUserId);
  const mentionPrefix = mention ? `${mention} — ` : "";
  const asker = input.agentId ? `agent \`${safeId(input.agentId)}\`` : "an agent";
  if (isDescribedGrantTarget(explicit)) {
    bodyLines.push(`${mentionPrefix}${explicit.described.lines.map(escapeSlackText).join("\n")}`);
  } else if (isAgentGrantTarget(explicit) && explicit.contactSandbox) {
    bodyLines.push(
      `${mentionPrefix}${asker} asks to let the people who talk to agent *${explicit.agentLabel}* (\`agent:${safeId(explicit.agentId)}\`) run in the agent's own sandbox (\`contactSandbox: agent\`); today it is \`${safeId(explicit.beforeProfile)}\`.`,
    );
    bodyLines.push(
      "They get *the agent's disk*, in *every chat* it serves. If its sandbox mode changes before you approve, nothing is applied.",
    );
  } else if (isAgentGrantTarget(explicit)) {
    bodyLines.push(
      `${mentionPrefix}${asker} asks to raise agent *${explicit.agentLabel}* (\`agent:${safeId(explicit.agentId)}\`) to *full-access*; today it is \`${safeId(explicit.beforeProfile)}\`.`,
    );
    bodyLines.push(
      "That reaches *every chat* this agent serves. If its profile changes before you approve, nothing is applied.",
    );
  } else {
    bodyLines.push(
      `${mentionPrefix}${asker} asks for *full access* for *${explicit.contactLabel}* (\`contact:${explicit.contactId}\`) in *${explicit.chatLabel}* (\`chat:${explicit.chatId}\`) only.`,
    );
    if (explicit.executorAgentId && explicit.raiseExecutorCeiling) {
      bodyLines.push(
        `Executor: \`${explicit.executorAgentId}\`${explicit.executorBeforeProfile ? ` (today \`${safeId(explicit.executorBeforeProfile)}\`)` : ""}. It does not hold admin, so approving also gives it admin in *every chat* it serves.`,
      );
    } else if (explicit.executorAgentId) {
      bodyLines.push(`Executor: \`${explicit.executorAgentId}\` (its own permissions are not changed).`);
    }
  }
  bodyLines.push(
    `*Needed:* \`${isDescribedGrantTarget(explicit) ? explicit.described.capabilityText : input.capabilityText}\``,
  );
  bodyLines.push("");
  bodyLines.push(
    isDescribedGrantTarget(explicit)
      ? "Only the owner can approve it, once. Nothing changes until then."
      : isAgentGrantTarget(explicit)
        ? "Approving changes that agent's own profile, nothing else. Only the owner can approve it, once. Nothing changes until then."
        : explicit.raiseExecutorCeiling
          ? "Approving grants the admin profile to that contact in that chat and admin to the executor in every chat it serves. Only the owner can approve it. Nothing changes until then."
          : "Approving grants the admin profile to that contact in that chat, nothing else: no agent's permissions change. Nothing changes until the installation owner approves.",
  );

  const blocks: SlackBlockKitBlock[] = [
    {
      type: "header",
      block_id: SLACK_APPROVAL_HEADER_BLOCK_ID,
      text: { type: "plain_text", text: title, emoji: true },
    },
    ...slackSectionTexts(bodyLines.join("\n")).map((text, index) => ({
      type: "section",
      block_id: index === 0 ? SLACK_APPROVAL_BODY_BLOCK_ID : `${SLACK_APPROVAL_BODY_BLOCK_ID}.${index + 1}`,
      text: { type: "mrkdwn", text },
    })),
  ];

  const contextLine = buildApprovalContextLine({
    requestId: input.requestId,
    type: "permission",
    text: "",
    ...(input.agentId ? { agentId: input.agentId } : {}),
    ...(input.sessionName ? { sessionName: input.sessionName } : {}),
  });
  if (contextLine) {
    blocks.push({
      type: "context",
      block_id: SLACK_APPROVAL_CONTEXT_BLOCK_ID,
      elements: [{ type: "mrkdwn", text: contextLine }],
    });
  }
  blocks.push({
    type: "context",
    block_id: SLACK_APPROVAL_SCOPE_BLOCK_ID,
    elements: [
      {
        type: "mrkdwn",
        text: isDescribedGrantTarget(explicit)
          ? escapeSlackText(explicit.described.scope)
          : isAgentGrantTarget(explicit)
            ? `Scope: every chat of \`agent:${safeId(explicit.agentId)}\``
            : `Scope: *${explicit.chatLabel}* only`,
      },
    ],
  });

  blocks.push({
    type: "actions",
    block_id: SLACK_APPROVAL_ACTIONS_BLOCK_ID,
    elements: [
      {
        type: "button",
        action_id: SLACK_PERMISSION_GRANT_ACTION_FULL_ACCESS,
        // An app plan is not full access: its button says what it does (same action, same gate).
        text: { type: "plain_text", text: isDescribedGrantTarget(explicit) ? "Approve" : "Full access", emoji: true },
        style: "primary",
        value: input.requestId,
      },
      {
        type: "button",
        action_id: SLACK_PERMISSION_GRANT_ACTION_IGNORE,
        text: { type: "plain_text", text: "Ignore", emoji: true },
        style: "danger",
        value: input.requestId,
      },
    ],
  });

  const payload = { text: `${title}: ${input.capabilityText}`, blocks };
  validateSlackBlockKitMessage(payload);
  return payload;
}

/** Plain text inside mrkdwn: the three characters Slack parses as markup, escaped. */
function escapeSlackText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Slack refuses a section whose text is longer than this, and with it the whole card. */
const SLACK_SECTION_TEXT_LIMIT = 3000;

/**
 * A card's body as the texts of consecutive sections: whole lines packed up to Slack's limit, and a longer line (every
 * credential provider an app gains) cut after a `, ` or `; ` between its items, so nothing is dropped or reordered.
 */
function slackSectionTexts(body: string, limit = SLACK_SECTION_TEXT_LIMIT): string[] {
  const sections: string[] = [];
  let section = "";
  for (const line of body.split("\n").flatMap((whole) => splitLongLine(whole, limit))) {
    if (section && section.length + 1 + line.length <= limit) {
      section = `${section}\n${line}`;
      continue;
    }
    if (section.trim()) sections.push(section);
    section = line;
  }
  if (section.trim()) sections.push(section);
  return sections;
}

function splitLongLine(line: string, limit: number): string[] {
  const pieces: string[] = [];
  let rest = line;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const separator = Math.max(window.lastIndexOf(", "), window.lastIndexOf("; "));
    if (separator > 0) {
      pieces.push(rest.slice(0, separator + 1));
      rest = rest.slice(separator + 2);
      continue;
    }
    const end = hardCut(rest, limit);
    pieces.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  pieces.push(rest);
  return pieces;
}

/** Where to cut a run with no separator: at the limit, moved back so an `&amp;`-style escape or an emoji stays whole. */
function hardCut(text: string, limit: number): number {
  let end = limit;
  const escape = text.lastIndexOf("&", end - 1);
  if (escape > 0 && escape > end - 5 && !text.slice(escape, end).includes(";")) end = escape;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff && end > 1) end -= 1;
  return end;
}

export function buildSlackApprovalRequestMessage(input: SlackApprovalMessageInput): SlackBlockKitMessagePayload {
  const title = TITLE_BY_TYPE[input.type];
  const request = input.text.trim() || title;
  const contextLine = buildApprovalContextLine(input);
  const blocks: SlackBlockKitBlock[] = [
    {
      type: "header",
      block_id: SLACK_APPROVAL_HEADER_BLOCK_ID,
      text: { type: "plain_text", text: title, emoji: true },
    },
    {
      type: "section",
      block_id: SLACK_APPROVAL_BODY_BLOCK_ID,
      text: { type: "mrkdwn", text: request },
    },
  ];
  if (contextLine) {
    blocks.push({
      type: "context",
      block_id: SLACK_APPROVAL_CONTEXT_BLOCK_ID,
      elements: [{ type: "mrkdwn", text: contextLine }],
    });
  }
  blocks.push({
    type: "actions",
    block_id: SLACK_APPROVAL_ACTIONS_BLOCK_ID,
    elements: [
      {
        type: "button",
        action_id: SLACK_APPROVAL_ACTION_APPROVE,
        text: { type: "plain_text", text: "Approve", emoji: true },
        style: "primary",
        value: input.requestId,
      },
      {
        type: "button",
        action_id: SLACK_APPROVAL_ACTION_REJECT,
        text: { type: "plain_text", text: "Reject", emoji: true },
        style: "danger",
        value: input.requestId,
      },
    ],
  });

  const payload = { text: title, blocks };
  validateSlackBlockKitMessage(payload);
  return payload;
}

export function buildSlackApprovalFinalMessage(input: SlackApprovalFinalMessageInput): SlackBlockKitMessagePayload {
  const title = TITLE_BY_TYPE[input.type];
  const status = compactApprovalStatus(input.outcome, input.reason, input.decidedBy, input.detail);
  const payload = {
    text: `${title}: ${status}`,
    blocks: [
      {
        type: "section",
        block_id: SLACK_APPROVAL_STATUS_BLOCK_ID,
        text: { type: "mrkdwn", text: `*${title}*\n${status}` },
      },
    ] satisfies SlackBlockKitBlock[],
  };
  validateSlackBlockKitMessage(payload);
  return payload;
}

function buildApprovalContextLine(input: SlackApprovalMessageInput): string | undefined {
  const parts: string[] = [];
  if (input.agentId?.trim()) {
    parts.push(input.delegated ? `Agent: _${input.agentId.trim()}_` : `Agent: ${input.agentId.trim()}`);
  }
  if (input.sessionName?.trim()) {
    parts.push(`Session: ${input.sessionName.trim()}`);
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export function buildSlackApprovalClickNotice(
  notice: SlackApprovalClickNotice,
  request?: { readonly decision?: ApprovalDecisionValue | null; readonly decidedBy?: string | null },
): string {
  if (notice === "unauthorized") return "You can't decide this request: you don't have the permission it asks for.";
  if (notice === "expired") return "This request expired, so nothing was granted.";
  if (notice === "retired_card") return "This card has expired. This click made no changes to permissions.";
  if (notice === "already_decided") {
    const by = slackMention(request?.decidedBy);
    const verb = request?.decision === "rejected" ? "rejected" : "approved";
    return by ? `This request was already ${verb} by ${by}.` : `This request was already ${verb}.`;
  }
  return "This request no longer exists.";
}

function compactApprovalStatus(
  outcome: ApprovalDecisionValue | "expired",
  reason?: string,
  decidedBy?: string,
  detail?: string,
): string {
  const by = slackMention(decidedBy);
  const extra = detail?.trim();
  if (outcome === "approved") {
    const approved = by ? `Approved by ${by}` : "Approved";
    return extra ? `${approved}: ${extra}` : approved;
  }
  if (outcome === "expired") return "Expired — no decision in 5 minutes.";
  const reasonText = reason?.trim();
  const rejected = by ? `Rejected by ${by}` : "Rejected";
  return reasonText && reasonText !== "rejected" ? `${rejected}: ${reasonText}` : rejected;
}

function slackMention(userId: string | null | undefined): string | undefined {
  const id = userId?.trim();
  return id && /^[UW][A-Z0-9]+$/i.test(id) ? `<@${id.toUpperCase()}>` : undefined;
}
