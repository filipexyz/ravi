import {
  PAGE_COMMENT_CREATED_MESSAGE,
  PAGE_COMMENT_CREATED_TEMPLATE_ID,
  PAGE_COMMENT_CREATED_TOPIC,
  PAGE_COMMENT_RESOLVED_MESSAGE,
  PAGE_COMMENT_RESOLVED_TEMPLATE_ID,
  PAGE_COMMENT_RESOLVED_TOPIC,
} from "../watch/page-comment.js";

export type TriggerTopicCategory =
  | "inbound"
  | "cli"
  | "approval"
  | "audit"
  | "delivery"
  | "inbox"
  | "watch"
  | "tasks"
  | "custom";

export type TriggerTopicSchemaFieldType = "string" | "number" | "boolean" | "object" | "array" | "null";

export interface TriggerTopicSchemaField {
  path: string;
  type: TriggerTopicSchemaFieldType | TriggerTopicSchemaFieldType[];
  required?: boolean;
  description: string;
  example?: unknown;
}

export interface TriggerTopicPayloadSchema {
  version: 1;
  fields: TriggerTopicSchemaField[];
}

export interface TriggerTopicMessageTemplate {
  id: string;
  description: string;
  template: string;
  variables: string[];
}

export interface TriggerTopicCatalogEntry {
  id: string;
  category: TriggerTopicCategory;
  pattern: string;
  title: string;
  description: string;
  payload: string;
  schema?: TriggerTopicPayloadSchema;
  messageTemplate?: TriggerTopicMessageTemplate;
  examples: string[];
  filters?: string[];
  notes?: string[];
}

export interface TriggerTopicDiagnostic {
  level: "warning";
  message: string;
  suggestedPattern?: string;
}

const TOPICS: readonly TriggerTopicCatalogEntry[] = [
  {
    id: "inbound.reaction",
    category: "inbound",
    pattern: "ravi.inbound.reaction",
    title: "Inbound reaction",
    description: "Emoji reaction received from a channel.",
    payload: "{ targetMessageId, emoji, senderId }",
    schema: {
      version: 1,
      fields: [
        {
          path: "targetMessageId",
          type: "string",
          required: true,
          description: "External message id that received the reaction.",
        },
        { path: "emoji", type: "string", required: true, description: "Reaction emoji text." },
        { path: "senderId", type: "string", required: true, description: "Channel sender identifier that reacted." },
      ],
    },
    examples: [
      'ravi triggers add "Approval by reaction" --topic "ravi.inbound.reaction" --filter \'data.emoji includes "👍"\' --message "..."',
    ],
    filters: [
      'data.emoji includes "👍"',
      'data.senderId == "5511999999999"',
      'data.senderId == "5511999999999" && data.emoji includes "👍"',
    ],
    notes: [
      "This is the canonical reaction trigger subject.",
      "Producers: Omni `reaction.received` and native Slack `reaction_added`.",
      "The payload identifies the reacted message as targetMessageId. Keep domain mappings keyed by external message id when a routine needs to recover business state.",
    ],
  },
  {
    id: "inbound.reply",
    category: "inbound",
    pattern: "ravi.inbound.reply",
    title: "Inbound quote reply",
    description: "Quote reply to a bot message.",
    payload: "{ targetMessageId, text, senderId }",
    schema: {
      version: 1,
      fields: [
        {
          path: "targetMessageId",
          type: "string",
          required: true,
          description: "External bot message id being replied to.",
        },
        { path: "text", type: "string", required: true, description: "Reply text extracted from the channel event." },
        {
          path: "senderId",
          type: "string",
          required: true,
          description: "Channel sender identifier that sent the reply.",
        },
      ],
    },
    examples: [
      'ravi triggers add "Reply approval" --topic "ravi.inbound.reply" --filter \'data.text includes "approve"\' --message "..."',
    ],
  },
  {
    id: "inbound.pollVote",
    category: "inbound",
    pattern: "ravi.inbound.pollVote",
    title: "Inbound poll vote",
    description: "Poll vote event from a supported channel.",
    payload: "{ pollMessageId, votes: [{ name, voters[] }] }",
    schema: {
      version: 1,
      fields: [
        { path: "pollMessageId", type: "string", required: true, description: "External poll message id." },
        { path: "votes", type: "array", required: true, description: "Selected options with voter identifiers." },
        { path: "votes[].name", type: "string", description: "Poll option label." },
        { path: "votes[].voters", type: "array", description: "Voter identifiers for this option." },
      ],
    },
    examples: ['ravi triggers add "Poll vote" --topic "ravi.inbound.pollVote" --message "..."'],
    notes: ["Subscriber support exists in approval flows; publisher availability depends on the channel provider."],
  },
  {
    id: "inbound.thread.created",
    category: "inbound",
    pattern: "ravi.inbound.thread.created",
    title: "Inbound thread created",
    description: "A native channel thread was bound to a newly created Ravi session.",
    payload:
      "{ provider, eventType, channelId, threadTs, messageTs, userId, sessionKey, sessionName, agentId, canonicalChatId }",
    schema: {
      version: 1,
      fields: [
        { path: "provider", type: "string", required: true, description: "Channel provider, for example slack." },
        {
          path: "eventType",
          type: "string",
          required: true,
          description: "Normalized lifecycle event type. Currently thread.created.",
        },
        { path: "accountId", type: "string", description: "Provider account/workspace route identifier." },
        { path: "instanceId", type: "string", description: "Ravi channel instance identifier." },
        { path: "channelId", type: "string", required: true, description: "Provider channel/conversation id." },
        { path: "threadTs", type: "string", required: true, description: "Provider thread identifier." },
        {
          path: "messageTs",
          type: "string",
          required: true,
          description: "Provider message id that caused the thread/session creation.",
        },
        { path: "userId", type: "string", description: "Provider user id that sent the message." },
        { path: "canonicalChatId", type: "string", description: "Ravi canonical chat id for the thread." },
        { path: "sessionKey", type: "string", required: true, description: "Created Ravi session key." },
        { path: "sessionName", type: "string", required: true, description: "Created Ravi session name." },
        { path: "agentId", type: "string", required: true, description: "Agent selected by routing." },
        { path: "routePattern", type: "string", description: "Route pattern that matched the inbound message." },
        { path: "createdAt", type: "number", description: "Local timestamp when the event was emitted." },
      ],
    },
    examples: [
      'ravi triggers add "Slack thread bootstrap" --topic "ravi.inbound.thread.created" --filter \'data.provider == "slack"\' --message "..."',
      'ravi triggers add "Ravi workflow thread" --topic "ravi.inbound.thread.created" --filter \'data.provider == "slack" && data.channelId == "C123"\' --shell "bun scripts/thread-created.ts"',
    ],
    filters: [
      'data.provider == "slack"',
      'data.provider == "slack" && data.channelId == "C123"',
      'data.provider == "slack" && data.agentId == "ravi-hil"',
    ],
    notes: [
      "The event is emitted once per newly created session-backed thread, not for every message in the thread.",
      "Use canonicalChatId/sessionKey/sessionName to recover durable state instead of parsing Slack timestamps.",
    ],
  },
  {
    id: "inbound.session.created",
    category: "inbound",
    pattern: "ravi.inbound.session.created",
    title: "Inbound session created",
    description: "A Ravi session was created from a native channel message, on the root channel or inside a thread.",
    payload: "{ provider, eventType, channelId, userId, sessionKey, sessionName, agentId, canonicalChatId, threadTs? }",
    schema: {
      version: 1,
      fields: [
        { path: "provider", type: "string", required: true, description: "Channel provider, for example slack." },
        {
          path: "eventType",
          type: "string",
          required: true,
          description: "Normalized lifecycle event type. Currently session.created.",
        },
        { path: "accountId", type: "string", description: "Provider account/workspace route identifier." },
        { path: "instanceId", type: "string", description: "Ravi channel instance identifier." },
        { path: "channelId", type: "string", required: true, description: "Provider channel/conversation id." },
        { path: "userId", type: "string", description: "Provider user id that sent the message." },
        { path: "messageTs", type: "string", description: "Provider message id that caused the session creation." },
        {
          path: "threadTs",
          type: "string",
          description: "Provider thread identifier when the session was created from a thread.",
        },
        { path: "canonicalChatId", type: "string", description: "Ravi canonical chat id for the conversation." },
        { path: "sessionKey", type: "string", required: true, description: "Created Ravi session key." },
        { path: "sessionName", type: "string", required: true, description: "Created Ravi session name." },
        { path: "agentId", type: "string", required: true, description: "Agent selected by routing." },
        { path: "routePattern", type: "string", description: "Route pattern that matched the inbound message." },
        { path: "createdAt", type: "number", description: "Local timestamp when the event was emitted." },
      ],
    },
    examples: [
      'ravi triggers add "Slack session bootstrap" --topic "ravi.inbound.session.created" --filter \'data.provider == "slack"\' --message "..."',
      'ravi triggers add "Configure new channel session" --topic "ravi.inbound.session.created" --filter \'data.provider == "slack" && !(data.threadTs != "")\' --message "..."',
    ],
    filters: [
      'data.provider == "slack"',
      'data.provider == "slack" && data.channelId == "C123"',
      'data.provider == "slack" && data.agentId == "ravi-hil"',
    ],
    notes: [
      "Emitted once per newly created channel session, including root-channel and thread sessions.",
      "The thread-specific ravi.inbound.thread.created remains available for thread-only automations.",
      "Use sessionKey/sessionName/canonicalChatId to recover durable state instead of parsing provider timestamps.",
    ],
  },
  {
    id: "inbound.interaction",
    category: "inbound",
    pattern: "ravi.inbound.interaction",
    title: "Inbound interactive component",
    description: "Interactive component event from a native channel surface such as Slack Block Kit.",
    payload:
      "{ provider, interactionType, userId, channelId, messageTs, actionId, blockId, value, selectedOption, responseUrlId }",
    schema: {
      version: 1,
      fields: [
        { path: "provider", type: "string", required: true, description: "Channel provider, for example slack." },
        {
          path: "interactionType",
          type: "string",
          required: true,
          description: "Provider interaction payload type, for example block_actions or view_submission.",
        },
        {
          path: "userId",
          type: "string",
          required: true,
          description: "Platform user identifier that triggered the interaction.",
        },
        { path: "channelId", type: "string", description: "Platform channel or conversation identifier." },
        {
          path: "messageTs",
          type: "string",
          description: "Platform message identifier when the interaction came from a message.",
        },
        {
          path: "triggerId",
          type: "string",
          description: "Provider trigger id for short-lived interactive follow-up flows.",
        },
        { path: "actionId", type: "string", description: "Block Kit action_id or equivalent provider action id." },
        { path: "blockId", type: "string", description: "Block Kit block_id or equivalent provider block id." },
        { path: "value", type: "string", description: "Action value when the provider includes one." },
        {
          path: "selectedOption",
          type: ["string", "array"],
          description: "Selected option value or values for select-like controls.",
        },
        {
          path: "responseUrlId",
          type: "string",
          description:
            "Opaque handle for responding to the original interaction without exposing the provider response URL.",
        },
      ],
    },
    examples: [
      'ravi triggers add "Slack approve button" --topic "ravi.inbound.interaction" --filter \'data.provider == "slack" && data.actionId == "approve"\' --message "..."',
      'ravi triggers add "Slack ticket flow" --topic "ravi.inbound.interaction" --filter \'data.provider == "slack" && data.blockId startsWith "ravi_ticket_"\' --shell "bun scripts/slack-ticket-flow.ts"',
    ],
    filters: [
      'data.provider == "slack"',
      'data.interactionType == "block_actions"',
      'data.actionId == "approve"',
      'data.provider == "slack" && data.actionId == "approve"',
    ],
    notes: [
      "Response URLs and channel tokens must not be exposed in trigger payloads.",
      "Use actionId and blockId as stable automation keys; values are user-controlled input.",
      "Use shell triggers for deterministic Block Kit automations that only need state updates and channel mutations.",
    ],
  },
  {
    id: "cli.session-command",
    category: "cli",
    pattern: "ravi.*.cli.*.*",
    title: "Session CLI command audit",
    description: "CLI command execution audit events emitted from an agent session.",
    payload: "{ tool, input, isError, status, durationMs, timestamp, sessionKey, cliInvocation }",
    schema: {
      version: 1,
      fields: [
        { path: "tool", type: "string", required: true, description: "CLI tool identifier." },
        { path: "input", type: "object", required: true, description: "Sanitized CLI input metadata." },
        { path: "isError", type: "boolean", required: true, description: "Whether the command failed." },
        { path: "status", type: "string", required: true, description: "Command status label." },
        { path: "durationMs", type: "number", description: "Command duration in milliseconds." },
        { path: "timestamp", type: "string", description: "Event timestamp." },
        { path: "sessionKey", type: "string", description: "Runtime session key that emitted the audit event." },
        { path: "cliInvocation", type: "object", description: "Sanitized invocation facts." },
      ],
    },
    examples: ['ravi triggers add "Agent contact CLI audit" --topic "ravi.*.cli.contacts.*" --message "..."'],
    filters: ['data.isError == "true"', 'data.sessionKey == "dev"', 'data.tool == "contacts_add"'],
    notes: [
      "The wildcard between ravi and cli matches the emitting session key.",
      "Standalone CLI invocations that are not tied to a session use ravi._cli.cli.<group>.<command>.",
    ],
  },
  {
    id: "cli.standalone-command",
    category: "cli",
    pattern: "ravi._cli.cli.*.*",
    title: "Standalone CLI command audit",
    description: "Ravi CLI command execution audit events emitted outside an agent session.",
    payload: "{ tool, input, isError, status, durationMs, timestamp, sessionKey, cliInvocation }",
    schema: {
      version: 1,
      fields: [
        { path: "tool", type: "string", required: true, description: "CLI tool identifier." },
        { path: "input", type: "object", required: true, description: "Sanitized CLI input metadata." },
        { path: "isError", type: "boolean", required: true, description: "Whether the command failed." },
        { path: "status", type: "string", required: true, description: "Command status label." },
        { path: "durationMs", type: "number", description: "Command duration in milliseconds." },
        { path: "timestamp", type: "string", description: "Event timestamp." },
        { path: "sessionKey", type: ["string", "null"], description: "Runtime session key when available." },
        { path: "cliInvocation", type: "object", description: "Sanitized invocation facts." },
      ],
    },
    examples: ['ravi triggers add "Standalone contact CLI audit" --topic "ravi._cli.cli.contacts.*" --message "..."'],
    filters: ['data.isError == "true"', 'data.tool == "contacts_add"'],
  },
  {
    id: "approval.request",
    category: "approval",
    pattern: "ravi.approval.request",
    title: "Approval request",
    description: "Runtime approval request emitted by host hooks/services.",
    payload: "{ type, sessionName, agentId, prompt, timestamp, ... }",
    schema: {
      version: 1,
      fields: [
        { path: "type", type: "string", required: true, description: "Approval request type." },
        { path: "sessionName", type: "string", required: true, description: "Session requesting approval." },
        { path: "agentId", type: "string", required: true, description: "Agent requesting approval." },
        { path: "prompt", type: "string", description: "Safe approval prompt or summary." },
        { path: "timestamp", type: "string", description: "Event timestamp." },
      ],
    },
    examples: ['ravi triggers add "Approval requested" --topic "ravi.approval.request" --message "..."'],
  },
  {
    id: "approval.exit",
    category: "approval",
    pattern: "ravi.approval.exit",
    title: "Plan or spec exit",
    description:
      "How the exit of a plan or spec ended: asked of the owner, refused, passed with no chat, or failed. Never carries the text or a person's words.",
    payload: "{ type, outcome, reason?, sessionName, agentId, textSha256, ownerContactId?, decidedBy?, timestamp }",
    schema: {
      version: 1,
      fields: [
        { path: "type", type: "string", required: true, description: "`plan` or `spec`." },
        {
          path: "outcome",
          type: "string",
          required: true,
          description:
            "`approved`, `rejected` (the owner decided), `expired`, `undeliverable`, `refused`, `auto_approved` or `failed`.",
        },
        {
          path: "reason",
          type: "string",
          description:
            "Closed cause: `not_owner`, `owner_unreachable`, `no_source`, `owner_rejected`, `timeout`, `delivery_failed`, `caller_ended`, `wait_failed`.",
        },
        { path: "sessionName", type: "string", required: true, description: "Session that asked to leave the mode." },
        { path: "agentId", type: "string", required: true, description: "Agent that asked." },
        { path: "textSha256", type: "string", required: true, description: "SHA-256 of the plan or spec text." },
        { path: "ownerContactId", type: "string", description: "The owner it was asked of, when it was asked." },
        { path: "decidedBy", type: "string", description: "Platform id of who decided, when somebody did." },
        { path: "timestamp", type: "number", description: "Event timestamp." },
      ],
    },
    examples: [
      'ravi triggers add "Plan exit refused" --topic "ravi.approval.exit" --filter \'data.outcome == "refused"\' --message "..."',
    ],
  },
  {
    id: "approval.response",
    category: "approval",
    pattern: "ravi.approval.response",
    title: "Approval response",
    description: "Runtime approval decision.",
    payload: "{ type, sessionName, agentId, approved, reason?, answers?, timestamp }",
    schema: {
      version: 1,
      fields: [
        { path: "type", type: "string", required: true, description: "Approval response type." },
        { path: "sessionName", type: "string", required: true, description: "Session receiving the decision." },
        { path: "agentId", type: "string", required: true, description: "Agent receiving the decision." },
        { path: "approved", type: "boolean", required: true, description: "Whether the request was approved." },
        { path: "reason", type: "string", description: "Optional decision reason." },
        { path: "answers", type: "object", description: "Optional structured answers." },
        { path: "timestamp", type: "string", description: "Event timestamp." },
      ],
    },
    examples: [
      'ravi triggers add "Approval denied" --topic "ravi.approval.response" --filter \'data.approved == "false"\' --message "..."',
    ],
  },
  {
    id: "audit.denied",
    category: "audit",
    pattern: "ravi.audit.denied",
    title: "Permission denied",
    description: "Permission or policy denial event.",
    payload:
      "{ type, agentId, denied, reason, dedupeKey, command?, detail?, blockType?, missingPrincipals?, missingPrincipalDetails?, recommendedGrantSubjects?, denialId?, context?, timestamp }",
    schema: {
      version: 1,
      fields: [
        { path: "type", type: "string", required: true, description: "Audit event type." },
        { path: "agentId", type: "string", required: true, description: "Agent denied by policy." },
        { path: "denied", type: "string", required: true, description: "Denied capability or resource facts." },
        {
          path: "reason",
          type: "string",
          required: true,
          description:
            "Policy denial reason, published and stored redacted as content ([REDACTED:content length=N]) because it can carry paths and command text. blockType says why.",
        },
        {
          path: "dedupeKey",
          type: "string",
          required: true,
          description: "Stable semantic key for repeated equivalent denials. It must not include denialId.",
        },
        { path: "command", type: "string", description: "CLI command or Bash command that triggered the denial." },
        {
          path: "detail",
          type: "string",
          description:
            "Optional safe semantic diagnosis. Scope denials describe the missing agent-identity capability when available.",
        },
        {
          path: "blockType",
          type: "string",
          description:
            "Denial category Ravi writes, a snake_case code and never text from the refused call, e.g. bash_executable_missing_grant. Always present on a denial recorded in the ledger (denialId), which keeps it as detail.blockType.",
        },
        {
          path: "missingPrincipals",
          type: "array",
          description: "Optional machine principals that had no effective capabilities for the denied scope.",
        },
        {
          path: "missingPrincipalDetails",
          type: "array",
          description: "Optional branch/principal/displayName records for human-readable audit explanations.",
        },
        {
          path: "recommendedGrantSubjects",
          type: "array",
          description: "Optional subjects that should receive the denied grant when the denial is approved.",
        },
        { path: "denialId", type: "number", description: "Optional permission_denials ledger id." },
        {
          path: "context",
          type: "object",
          description:
            "Safe runtime provenance: contextId, kind, session, actorPrincipal, actorDisplayName, surfacePrincipal, surfaceDisplayName and capability counts. Never includes contextKey.",
        },
        { path: "timestamp", type: "string", description: "Event timestamp." },
      ],
    },
    examples: ['ravi triggers add "Permission alert" --topic "ravi.audit.denied" --message "..."'],
  },
  {
    id: "audit.permission_grant",
    category: "audit",
    pattern: "ravi.audit.permission_grant",
    title: "Permission granted",
    description: "Provider-owned permission grant applied from an approval card.",
    payload:
      "{ type, agentId, requestId, denialId?, capability, intent, scope, clicker, profile, capabilities, agentCeiling, changed, replay, applied, resolvedDenials, operations, error?, timestamp }",
    schema: {
      version: 1,
      fields: [
        { path: "type", type: "string", required: true, description: "Audit event type." },
        { path: "agentId", type: "string", required: true, description: "Agent whose call was denied." },
        { path: "requestId", type: "string", required: true, description: "Approval request the click belongs to." },
        { path: "denialId", type: "number", description: "Optional permission_denials ledger id." },
        { path: "capability", type: "string", required: true, description: "Capability the grant covers." },
        {
          path: "intent",
          type: "string",
          required: true,
          description: "full-access or exact, as chosen on the card.",
        },
        {
          path: "scope",
          type: "string",
          required: true,
          description: "Validated scope: chat, contact, chat-tag:<slug>, or agent.",
        },
        {
          path: "clicker",
          type: "object",
          required: true,
          description: "Who clicked: channel, Slack user id and resolved actor id. Never a context key.",
        },
        {
          path: "profile",
          type: ["string", "null"],
          description: "Provider-owned profile applied; null when the grant was not applied.",
        },
        { path: "capabilities", type: "array", description: "Capabilities the profile carries." },
        { path: "agentCeiling", type: "object", description: "Executor agent ceiling change: agentId and changed." },
        { path: "changed", type: "boolean", description: "Whether anything was written." },
        { path: "replay", type: "boolean", description: "True when an idempotent replay returned a stored result." },
        { path: "applied", type: "boolean", description: "False when the grant failed and nothing was written." },
        { path: "resolvedDenials", type: "number", description: "Open denial rows closed by this grant." },
        { path: "operations", type: "array", description: "Applied/unchanged provider-owned operations." },
        { path: "error", type: "string", description: "Failure reason when applied is false." },
        { path: "timestamp", type: "string", description: "Event timestamp." },
      ],
    },
    examples: ['ravi triggers add "Permission grants" --topic "ravi.audit.permission_grant" --message "..."'],
  },
  {
    id: "contacts.pending",
    category: "approval",
    pattern: "ravi.contacts.pending",
    title: "Pending contact",
    description: "New direct contact pending approval.",
    payload: "{ contactId, platformIdentityId?, channel, accountId, ... }",
    schema: {
      version: 1,
      fields: [
        { path: "contactId", type: "string", required: true, description: "Local contact id pending approval." },
        { path: "platformIdentityId", type: "string", description: "Platform identity id when known." },
        { path: "channel", type: "string", required: true, description: "Channel type." },
        { path: "accountId", type: "string", required: true, description: "Channel account or instance id." },
      ],
    },
    examples: ['ravi triggers add "Pending contact" --topic "ravi.contacts.pending" --message "..."'],
    notes: [
      "Group/chat approvals use ravi.chats.pending. ravi.contacts.pending may be emitted as a deprecated compatibility alias for some group events.",
    ],
  },
  {
    id: "chats.pending",
    category: "approval",
    pattern: "ravi.chats.pending",
    title: "Pending chat",
    description: "New group/chat pending approval.",
    payload: "{ chatId, channel, accountId, groupId?, subject?, ... }",
    schema: {
      version: 1,
      fields: [
        { path: "chatId", type: "string", required: true, description: "Local chat id pending approval." },
        { path: "channel", type: "string", required: true, description: "Channel type." },
        { path: "accountId", type: "string", required: true, description: "Channel account or instance id." },
        { path: "groupId", type: "string", description: "Provider group id when available." },
        { path: "subject", type: "string", description: "Group/chat title when available." },
      ],
    },
    examples: ['ravi triggers add "Pending chat" --topic "ravi.chats.pending" --message "..."'],
  },
  {
    id: "chats.created",
    category: "approval",
    pattern: "ravi.chats.created",
    title: "Chat created",
    description:
      "A group, room or channel chat was created for the first time by the daemon or the channel runner, on any channel, whatever its route or group policy. Not emitted for DMs or thread chats, nor for chats created by a CLI process (for example `ravi group create`); announcing those is backlog.",
    payload: '{ type: "chat", chatId, channel, instanceId, platformChatId, chatType, title? }',
    schema: {
      version: 1,
      fields: [
        { path: "type", type: "string", required: true, description: 'Always "chat".' },
        { path: "chatId", type: "string", required: true, description: "Canonical chat id (chat_<hex>)." },
        { path: "channel", type: "string", required: true, description: "Channel type." },
        { path: "instanceId", type: "string", required: true, description: "Channel account or instance id." },
        { path: "platformChatId", type: "string", required: true, description: "The provider's id of the chat." },
        { path: "chatType", type: "string", required: true, description: "group, room or channel." },
        { path: "title", type: "string", description: "Group/chat title when known at creation." },
      ],
    },
    examples: [
      'ravi triggers add "New group" --topic "ravi.chats.created" --filter \'data.chatType == "group"\' --message "..."',
    ],
    notes: [
      "Emitted once per chat, when the daemon or the channel runner first inserts the canonical chat row; a repeated or concurrent upsert announces nothing. Best effort: a crash or NATS outage between the insert and the emit loses the event. Unlike ravi.chats.pending it does not depend on the instance group policy.",
      "`title` is text written by a third party (the group creator). In the prompt's Data/Events block it is fenced as data (angle brackets escaped), never an instruction. Paths that bypass that block do not fence it: `{{data.title}}` in the message inserts the raw value, and `{{data}}` inserts the full event JSON (the last event in a batch). Do not template `title` into an instruction.",
    ],
  },
  {
    id: "instances.unregistered",
    category: "audit",
    pattern: "ravi.instances.unregistered",
    title: "Unregistered instance",
    description: "Inbound event arrived from an Omni instance not registered in Ravi.",
    payload: "{ instanceId, channelType, subject, from, chatId, isGroup, contentType, timestamp }",
    schema: {
      version: 1,
      fields: [
        {
          path: "instanceId",
          type: "string",
          required: true,
          description: "Omni instance id that emitted the inbound event.",
        },
        { path: "channelType", type: "string", required: true, description: "Channel type." },
        { path: "subject", type: "string", required: true, description: "Inbound NATS subject." },
        { path: "from", type: "string", description: "Raw sender id." },
        { path: "chatId", type: "string", description: "Raw chat id." },
        { path: "isGroup", type: "boolean", description: "Whether the event came from a group chat." },
        { path: "contentType", type: "string", description: "Inbound content type." },
        { path: "timestamp", type: "string", description: "Event timestamp." },
      ],
    },
    examples: ['ravi triggers add "Unknown instance" --topic "ravi.instances.unregistered" --message "..."'],
  },
  {
    id: "tts.request",
    category: "delivery",
    pattern: "ravi.tts",
    title: "Text-to-speech request",
    description: "ElevenLabs TTS request for extension playback.",
    payload: "{ id?, text, agentId?, sessionName?, sessionKey?, target?, playback?, voice?, metadata?, createdAt? }",
    schema: {
      version: 1,
      fields: [
        { path: "id", type: "string", description: "Optional request id; generated when omitted." },
        { path: "text", type: "string", required: true, description: "Text to synthesize." },
        { path: "agentId", type: "string", description: "Agent whose voice defaults should be used." },
        { path: "sessionName", type: "string", description: "Runtime session name associated with the audio." },
        { path: "sessionKey", type: "string", description: "Runtime session key associated with the audio." },
        {
          path: "target",
          type: "object",
          description: "Channel target metadata such as channel, accountId and chatId.",
        },
        {
          path: "playback",
          type: "object",
          description: "Playback target metadata; extension playback uses { target: 'extension', autoplay: true }.",
        },
        {
          path: "voice",
          type: "object",
          description:
            "ElevenLabs voice config: voiceId, modelId, lang, outputFormat, voiceSettings and full API options.",
        },
        { path: "metadata", type: "object", description: "Optional safe request provenance." },
        { path: "createdAt", type: "number", description: "Unix timestamp in milliseconds." },
      ],
    },
    examples: [
      'ravi triggers add "TTS requested" --topic "ravi.tts" --filter \'data.agentId == "main"\' --message "..."',
    ],
    notes: [
      "The gateway consumes this topic in a queue group, generates audio through ElevenLabs and emits ravi.tts.started, ravi.tts.ready or ravi.tts.failed.",
      "The WhatsApp overlay polls generated playback items and plays ravi.tts.ready audio in the browser.",
    ],
  },
  {
    id: "tts.lifecycle",
    category: "delivery",
    pattern: "ravi.tts.*",
    title: "Text-to-speech lifecycle",
    description: "TTS generation lifecycle event such as started, ready or failed.",
    payload: "{ id, status?, filePath?, error?, sessionName?, agentId?, createdAt? }",
    schema: {
      version: 1,
      fields: [
        { path: "id", type: "string", required: true, description: "TTS request or playback item id." },
        { path: "status", type: "string", description: "Lifecycle status when present." },
        { path: "filePath", type: "string", description: "Generated local audio path when ready." },
        { path: "error", type: "string", description: "Failure reason when generation failed." },
        { path: "sessionName", type: "string", description: "Runtime session associated with the request." },
        { path: "agentId", type: "string", description: "Agent associated with the request." },
        { path: "createdAt", type: "number", description: "Unix timestamp in milliseconds." },
      ],
    },
    examples: ['ravi triggers add "TTS ready" --topic "ravi.tts.ready" --message "..."'],
    filters: ['data.status == "ready"', 'data.agentId == "main"'],
  },
  {
    id: "inbox.system.runtime_recovery_exhausted",
    category: "inbox",
    pattern: "ravi.inbox.system.runtime_recovery_exhausted",
    title: "Runtime recovery exhausted",
    description: "Automatic runtime recovery stopped and created an urgent local inbox item.",
    payload:
      "{ version, eventType, inboxItemId, sourceDomain, sourceType, sourceId, dedupeKey, severity, sessionName, agentId?, provider?, reason, restartAttempts, stashedQueueSize, occurredAt, createdAt }",
    schema: {
      version: 1,
      fields: [
        { path: "version", type: "number", required: true, description: "Payload contract version." },
        {
          path: "eventType",
          type: "string",
          required: true,
          description: "Always inbox.system.runtime_recovery_exhausted.",
        },
        { path: "inboxItemId", type: ["string", "null"], description: "Urgent local inbox item id." },
        { path: "sourceDomain", type: "string", required: true, description: "Always system." },
        {
          path: "sourceType",
          type: "string",
          required: true,
          description: "Always runtime_recovery_exhausted.",
        },
        { path: "sourceId", type: "string", required: true, description: "Privacy-safe recovery episode id." },
        { path: "dedupeKey", type: "string", required: true, description: "Stable recovery episode dedupe key." },
        { path: "severity", type: "string", required: true, description: "Always critical." },
        { path: "sessionName", type: "string", required: true, description: "Session requiring operator attention." },
        { path: "agentId", type: "string", description: "Agent associated with the session." },
        { path: "provider", type: "string", description: "Runtime provider used by the failed session." },
        { path: "reason", type: "string", required: true, description: "Normalized recovery reason." },
        {
          path: "restartAttempts",
          type: "number",
          required: true,
          description: "Automatic restart attempts consumed by the recovery episode.",
        },
        {
          path: "stashedQueueSize",
          type: "number",
          required: true,
          description: "Messages retained for an explicit retry.",
        },
        { path: "occurredAt", type: "string", required: true, description: "ISO occurrence timestamp." },
        { path: "createdAt", type: "string", required: true, description: "ISO event creation timestamp." },
      ],
    },
    messageTemplate: {
      id: "runtime-recovery-exhausted-default",
      description: "Default operator notification for exhausted runtime recovery.",
      template:
        "[ravi runtime] session {{data.sessionName}} exhausted automatic recovery after {{data.restartAttempts}} attempts. Inspect it with: ravi sessions trace {{data.sessionName}}",
      variables: ["data.sessionName", "data.restartAttempts"],
    },
    examples: ['ravi triggers add "Runtime recovery alert" --topic "ravi.inbox.system.runtime_recovery_exhausted"'],
  },
  {
    id: "inbox.mail.received",
    category: "inbox",
    pattern: "ravi.inbox.mail.received",
    title: "Local inbox mail received",
    description: "New email projected into the native local inbox.",
    payload:
      "{ version, eventType, inboxItemId, sourceDomain, sourceType, sourceId, mail: { messageId, threadId, mailboxId, fromText, toText, subject, snippet, ... }, inbox, occurredAt, createdAt }",
    schema: {
      version: 1,
      fields: [
        { path: "version", type: "number", required: true, description: "Payload contract version." },
        { path: "eventType", type: "string", required: true, description: "Always inbox.mail.received." },
        { path: "inboxItemId", type: "string", required: true, description: "Native local inbox item id." },
        { path: "sourceDomain", type: "string", required: true, description: "Always mail for this topic." },
        { path: "sourceType", type: "string", required: true, description: "Always mail_message for this topic." },
        { path: "sourceId", type: "string", required: true, description: "Local mail message id." },
        {
          path: "mail.messageId",
          type: "string",
          required: true,
          description: "Local mail message id for ravi mail messages read.",
        },
        { path: "mail.threadId", type: "string", required: true, description: "Local mail thread id." },
        { path: "mail.mailboxId", type: "string", required: true, description: "Local mailbox id." },
        { path: "mail.accountId", type: "string", required: true, description: "Local mail account id." },
        { path: "mail.providerMessageId", type: ["string", "null"], description: "Provider message id when known." },
        { path: "mail.rfcMessageId", type: ["string", "null"], description: "RFC Message-ID when known." },
        { path: "mail.subject", type: ["string", "null"], description: "Safe email subject." },
        { path: "mail.snippet", type: ["string", "null"], description: "Safe email snippet." },
        {
          path: "mail.bodyRedactionStatus",
          type: "string",
          required: true,
          description: "Whether the body is stored/redacted.",
        },
        { path: "mail.receivedAt", type: ["number", "null"], description: "Received timestamp in ms when known." },
        { path: "mail.from", type: "array", required: true, description: "Safe sender addresses." },
        { path: "mail.fromText", type: "string", required: true, description: "Agent-facing sender address text." },
        { path: "mail.to", type: "array", required: true, description: "Safe recipient addresses." },
        { path: "mail.toText", type: "string", required: true, description: "Agent-facing recipient address text." },
        {
          path: "mail.attachments",
          type: "array",
          description: "Metadata-only attachment list; never raw bytes or remote URLs.",
        },
        { path: "inbox.title", type: ["string", "null"], description: "Native inbox item title." },
        { path: "inbox.summary", type: ["string", "null"], description: "Native inbox item summary." },
        { path: "inbox.status", type: "string", required: true, description: "Native inbox item status." },
        { path: "inbox.priority", type: "string", required: true, description: "Native inbox item priority." },
        { path: "occurredAt", type: ["string", "null"], description: "ISO occurrence timestamp." },
        { path: "createdAt", type: "string", required: true, description: "ISO local event creation timestamp." },
      ],
    },
    messageTemplate: {
      id: "mail-inbox-default",
      description: "Default agent-facing notification for a new local email.",
      template:
        "[ravi mail] novo email no inbox: {{data.mail.messageId}}. De: {{data.mail.fromText}}. Para: {{data.mail.toText}}. Assunto: {{data.mail.subject}}. Use ravi mail messages read {{data.mail.messageId}} para ler.",
      variables: ["data.mail.messageId", "data.mail.fromText", "data.mail.toText", "data.mail.subject"],
    },
    examples: ['ravi triggers add "New local email" --topic "ravi.inbox.mail.received"'],
    notes: [
      "Use this for email automations. ravi.console.inbox.item is only the Console delivery mirror and should not be the durable email trigger.",
      "Attachment entries are metadata-only. Use ravi mail commands to read/download attachment content explicitly.",
    ],
  },
  {
    id: "console.inbox.item",
    category: "watch",
    pattern: "ravi.console.inbox.item",
    title: "Console inbox item",
    description: "Delivered Console inbox item, including watch events and Bases events (category bases).",
    payload: "{ eventId, eventType, category, actor, source, payload, links, occurredAt, createdAt, ... }",
    schema: {
      version: 1,
      fields: [
        { path: "eventId", type: "string", required: true, description: "Console event id." },
        { path: "eventType", type: "string", required: true, description: "Console event type." },
        { path: "category", type: "string", description: "Console category, e.g. bases." },
        {
          path: "actor",
          type: "object",
          description: "Who caused the event: { type, id } (Bases: user, cli, system).",
        },
        { path: "source", type: "object", description: "Console source metadata." },
        { path: "payload", type: "object", description: "Console-delivered payload." },
        {
          path: "payload.baseId",
          type: "string",
          description: "Bases: base id (also baseSlug, projectId, rowId, version, surface).",
        },
        {
          path: "payload.propertyId",
          type: "string",
          description: "Bases approval.* and agent.*: the approval or agent property.",
        },
        {
          path: "payload.state",
          type: "string",
          description: "Bases approval.*: pending, approved or rejected (never the note).",
        },
        { path: "payload.inputsHash", type: "string", description: "Bases agent.requested: hash of the agent inputs." },
        {
          path: "payload.subscriptionId",
          type: "string",
          description: "Bases: present only for a filtered subscription (bases subscribe --view/--props/--events).",
        },
        {
          path: "payload.row",
          type: "object",
          description:
            "Bases items about one row: { rowId, version, values, archivedAt } read locally at delivery (no body).",
        },
        {
          path: "payload.rowEnrichment",
          type: "object",
          description: "Bases: { status: ok } or { status: failed, code } when the local row read failed.",
        },
        { path: "links", type: "object", description: "Console link metadata." },
        { path: "occurredAt", type: "string", description: "ISO occurrence timestamp." },
        { path: "createdAt", type: "string", description: "ISO creation timestamp." },
      ],
    },
    examples: [
      'ravi triggers add "Console watch item" --topic "ravi.console.inbox.item" --message "..."',
      "ravi bases subscribe <base> --events approval.requested --trigger --agent <agentId> --session <name>",
    ],
    filters: [
      'data.category == "bases" && data.payload.baseSlug == "<base>" && data.actor.type == "user"',
      'data.category == "bases" && data.eventType == "bases.approval.decided"',
      'data.category == "bases" && data.eventType == "bases.agent.requested" && data.payload.subscriptionId == "<subscription>"',
    ],
    notes: [
      "For local email, listen to ravi.inbox.mail.received instead.",
      "Bases event types: bases.row.created, bases.row.updated, bases.row.archived, bases.row.restored, bases.rows.bulk_changed, bases.approval.requested, bases.approval.decided, bases.agent.requested, bases.agent.backfill.",
      "Bases items about one row (row.*, approval.*, agent.requested) carry payload.row; bulk_changed and agent.backfill name no row.",
      "Turn delivery on per base with ravi bases subscribe; --trigger also creates this trigger (a disabled draft from an agent session).",
    ],
  },
  {
    id: "watch.console.bug.status",
    category: "watch",
    pattern: "ravi.watch.console.bug.status",
    title: "Followed Console bug status",
    description: "Normalized watch event after Console delivers watch.console.bug.status to subscribers of that bugId.",
    payload:
      "{ version, eventId, watchId, connector, placement, eventType, subject, source, payload: { bugId, title, status, consoleUrl }, occurredAt }",
    schema: {
      version: 1,
      fields: [
        { path: "eventType", type: "string", required: true, description: "Always bug.status." },
        { path: "connector", type: "string", required: true, description: "Always console." },
        { path: "payload.bugId", type: "string", required: true, description: "Followed Console bug id." },
        { path: "payload.title", type: "string", description: "Bug title." },
        { path: "payload.status", type: "string", description: "New Console bug status." },
        { path: "payload.consoleUrl", type: "string", description: "Tracking URL on Console." },
        { path: "bugId", type: "string", description: "Flattened bug id when Console puts it on the event root." },
      ],
    },
    examples: [
      'ravi triggers add "Follow bug" --topic "ravi.watch.console.bug.status" --filter \'data.payload.bugId == "<bugId>" || data.bugId == "<bugId>"\' --session main --cooldown 30s --message "..."',
    ],
    filters: ['data.payload.bugId == "<bugId>"', 'data.bugId == "<bugId>"'],
    notes: [
      "Console push delivery eventType is watch.console.bug.status. Local NATS after the delivery bridge is ravi.watch.console.bug.status.",
      "Subscribe with POST /api/cli/bugs/:id/subscribe (installation identity in the body) so only this CLI installation receives that bugId.",
      "Always filter by this bugId. Do not create a broad all-my-bugs trigger.",
    ],
  },
  {
    id: "page.comment.created",
    category: "watch",
    pattern: PAGE_COMMENT_CREATED_TOPIC,
    title: "Page comment created",
    description:
      "Normalized watch event after Console delivers page.comment.created through the Agent Inbox for a shipped page.",
    payload:
      "{ version, eventId, connector, eventType, subject, payload: { pageId, siteId, routePath, path, orgId, projectId, commentId, parentId, body, url, author, target: { text, tag, selector }, routeId, releaseId }, pageId, routePath, orgId, projectId, occurredAt }",
    schema: {
      version: 1,
      fields: [
        { path: "eventType", type: "string", required: true, description: "Always page.comment.created." },
        { path: "connector", type: "string", required: true, description: "Always console." },
        {
          path: "payload.pageId",
          type: "string",
          required: true,
          description: "Stable page id. Pages ship binds this to the site id Console returned.",
        },
        { path: "payload.siteId", type: "string", description: "Site id when Console sends it beside pageId." },
        {
          path: "payload.routePath",
          type: "string",
          description:
            "Path of the published route the comment is on, e.g. / or /weekly. Pages ship binds one trigger per route.",
        },
        { path: "payload.path", type: "string", description: "Page path the comment was left on (under routePath)." },
        { path: "payload.commentId", type: "string", description: "Console comment id." },
        { path: "payload.parentId", type: ["string", "null"], description: "Parent comment id when this is a reply." },
        { path: "payload.author.displayName", type: ["string", "null"], description: "Who commented." },
        { path: "payload.author.id", type: "string", description: "Console user id of who commented." },
        {
          path: "payload.target.text",
          type: ["string", "null"],
          description: "Text of the page element the comment is anchored to (what the reader marked).",
        },
        { path: "payload.target.tag", type: ["string", "null"], description: "HTML tag of the anchored element." },
        {
          path: "payload.target.selector",
          type: ["string", "null"],
          description: "CSS selector of the anchored element. Absent when the comment is on the page as a whole.",
        },
        { path: "payload.routeId", type: "string", description: "Console route id." },
        { path: "payload.releaseId", type: "string", description: "Console release id of the commented version." },
        { path: "payload.orgId", type: "string", description: "Console organization id." },
        { path: "payload.organizationId", type: "string", description: "Organization id when Console uses that name." },
        { path: "payload.projectId", type: "string", description: "Console project id. Slugs are not project ids." },
        { path: "payload.body", type: "string", description: "Comment text. Inbox text/comment.body is copied here." },
        {
          path: "payload.url",
          type: "string",
          description:
            "Page URL. Console payload.url when set; otherwise the Page link, else the first http(s) link, else the Console link.",
        },
        { path: "pageId", type: "string", description: "pageId hoisted to the event root for filters." },
        { path: "routePath", type: "string", description: "routePath hoisted to the event root for filters." },
        { path: "orgId", type: "string", description: "orgId hoisted to the event root for filters." },
        { path: "projectId", type: "string", description: "projectId hoisted to the event root for filters." },
      ],
    },
    messageTemplate: {
      id: PAGE_COMMENT_CREATED_TEMPLATE_ID,
      description: "Default agent-facing notice for a new page comment.",
      template: PAGE_COMMENT_CREATED_MESSAGE,
      variables: [
        "data.payload.routePath",
        "data.payload.body",
        "data.payload.url",
        "data.payload.author.displayName",
        "data.payload.target.text",
        "data.payload.target.tag",
        "data.payload.target.selector",
        "data.payload.parentId",
        "data.payload.commentId",
        "data.payload.path",
      ],
    },
    examples: [
      `ravi triggers add "Page comment" --topic "${PAGE_COMMENT_CREATED_TOPIC}" --filter '(data.payload.pageId == "<pageId>" || data.pageId == "<pageId>" || data.payload.siteId == "<pageId>" || data.siteId == "<pageId>") && (data.payload.routePath == "/" || data.routePath == "/") && (data.payload.orgId == "<orgId>" || data.orgId == "<orgId>") && (data.payload.projectId == "<projectId>" || data.projectId == "<projectId>")' --session main --cooldown 0s`,
    ],
    filters: [
      'data.payload.pageId == "<pageId>"',
      'data.pageId == "<pageId>"',
      'data.payload.siteId == "<pageId>"',
      'data.siteId == "<pageId>"',
      'data.payload.routePath == "/weekly"',
      'data.routePath == "/weekly"',
      'data.payload.orgId == "<orgId>"',
      'data.orgId == "<orgId>"',
      'data.payload.projectId == "<projectId>"',
      'data.projectId == "<projectId>"',
    ],
    notes: [
      "Console Agent Inbox eventType is page.comment.created. Local NATS after the inbox bridge is ravi.watch.console.page.comment.created.",
      "pages ship creates or reuses one trigger per shipped route (site id + route path) that wakes the session that shipped it last. Console sends the event only to the installation that published the commented version. Fanout and history stay in Console.",
      "Always filter by this page id. Do not create a broad all-pages trigger. Invalid filters fail closed and are not saved.",
      "payload.url comes from Console when present. Older inbox items only have links; the bridge copies Page, else the first http(s) link, else Console.",
      "The default notice is rebuilt from the event at fire time (src/watch/page-comment.ts renderPageCommentNotice): comment, author, anchor (payload.target text, tag and selector), reply parent id, comment id, page URL and a `ravi pages read` line. Console sends only the parent id of a reply, not the earlier messages of the thread. A comment written by the creator still wakes that agent.",
    ],
  },
  {
    id: "page.comment.resolved",
    category: "watch",
    pattern: PAGE_COMMENT_RESOLVED_TOPIC,
    title: "Page comment resolved",
    description:
      "Reserved normalized watch event after Console delivers page.comment.resolved through the Agent Inbox. v0 ship does not arm this topic.",
    payload:
      "{ version, eventId, connector, eventType, subject, payload: { pageId, siteId, routePath, path, orgId, projectId, commentId, parentId, body, url, author }, pageId, routePath, orgId, projectId, occurredAt }",
    schema: {
      version: 1,
      fields: [
        { path: "eventType", type: "string", required: true, description: "Always page.comment.resolved." },
        { path: "connector", type: "string", required: true, description: "Always console." },
        { path: "payload.pageId", type: "string", required: true, description: "Stable page id." },
        { path: "payload.body", type: "string", description: "Resolved comment text." },
        {
          path: "payload.url",
          type: "string",
          description:
            "Page URL. Console payload.url when set; otherwise the Page link, else the first http(s) link, else the Console link.",
        },
        { path: "pageId", type: "string", description: "pageId hoisted to the event root for filters." },
        { path: "routePath", type: "string", description: "routePath hoisted to the event root for filters." },
      ],
    },
    messageTemplate: {
      id: PAGE_COMMENT_RESOLVED_TEMPLATE_ID,
      description: "Default agent-facing notice for a resolved page comment.",
      template: PAGE_COMMENT_RESOLVED_MESSAGE,
      variables: ["data.payload.pageId", "data.payload.body", "data.payload.url"],
    },
    examples: [
      `ravi triggers add "Page comment resolved" --topic "${PAGE_COMMENT_RESOLVED_TOPIC}" --filter 'data.payload.pageId == "<pageId>" || data.pageId == "<pageId>"' --session main --cooldown 30s`,
    ],
    filters: ['data.payload.pageId == "<pageId>"', 'data.pageId == "<pageId>"'],
    notes: [
      "Reserved. The inbox bridge publishes this subject when Console sends page.comment.resolved. pages ship does not create a trigger for it in v0.",
    ],
  },
  {
    id: "watch.event",
    category: "watch",
    pattern: "ravi.watch.*.*",
    title: "Normalized watch event",
    description: "Normalized event produced from a local or Console watch.",
    payload: "{ version, eventId, watchId, connector, placement, eventType, subject, source, payload, occurredAt }",
    schema: {
      version: 1,
      fields: [
        { path: "version", type: "number", required: true, description: "Payload contract version." },
        { path: "eventId", type: "string", required: true, description: "Local watch event id." },
        { path: "watchId", type: "string", required: true, description: "Watch definition id." },
        { path: "connector", type: "string", required: true, description: "Watch connector name." },
        { path: "placement", type: "string", description: "Where this watch event should be handled." },
        { path: "eventType", type: "string", required: true, description: "Connector event type." },
        { path: "subject", type: "string", required: true, description: "Event subject." },
        { path: "source", type: "object", description: "Connector source metadata." },
        { path: "payload", type: "object", description: "Connector payload." },
        { path: "occurredAt", type: "string", description: "ISO occurrence timestamp." },
      ],
    },
    examples: ['ravi triggers add "GitHub release" --topic "ravi.watch.github.release.published" --message "..."'],
    filters: ['data.watchId == "watch_123"'],
  },
  {
    id: "task.event",
    category: "tasks",
    pattern: "ravi.task.*.event",
    title: "Task event",
    description: "Task lifecycle event for one task id.",
    payload: "{ task, event, reportToSessionName?, reportEvents?, ... }",
    schema: {
      version: 1,
      fields: [
        { path: "task", type: "object", required: true, description: "Task snapshot." },
        { path: "event", type: "object", required: true, description: "Task lifecycle event." },
        { path: "event.type", type: "string", description: "Lifecycle event type." },
        { path: "reportToSessionName", type: "string", description: "Session that should receive reports." },
        { path: "reportEvents", type: "array", description: "Requested report event types." },
      ],
    },
    examples: [
      'ravi triggers add "Task done" --topic "ravi.task.*.event" --filter \'data.event.type == "task.completed"\' --message "..."',
    ],
  },
  {
    id: "artifacts.lifecycle",
    category: "custom",
    pattern: "ravi.artifacts.*",
    title: "Artifact lifecycle",
    description: "Artifact lifecycle event such as created, running, completed, failed or archived.",
    payload: "{ version, eventType, lifecycle, artifact, event, occurredAt }",
    schema: {
      version: 1,
      fields: [
        { path: "version", type: "number", required: true, description: "Payload contract version." },
        { path: "eventType", type: "string", required: true, description: "Always artifact.lifecycle." },
        { path: "lifecycle", type: "string", required: true, description: "Lifecycle state from the topic suffix." },
        { path: "artifact.id", type: "string", required: true, description: "Artifact id." },
        { path: "artifact.kind", type: "string", required: true, description: "Artifact kind." },
        { path: "artifact.status", type: "string", required: true, description: "Current artifact status." },
        { path: "event.id", type: "string", required: true, description: "Artifact event id." },
        { path: "occurredAt", type: "string", required: true, description: "ISO occurrence timestamp." },
      ],
    },
    examples: [
      'ravi triggers add "Image completed" --topic "ravi.artifacts.completed" --filter \'data.artifact.kind == "image"\' --message "..."',
    ],
    filters: ['data.lifecycle == "completed"', 'data.artifact.kind == "image"'],
  },
  {
    id: "meetings.lifecycle",
    category: "custom",
    pattern: "ravi.meetings.*",
    title: "Meeting lifecycle",
    description: "Meeting lifecycle event such as ended, transcript_available or artifact_generated.",
    payload:
      "{ version, eventType, meetingId, provider, originSessionName?, artifactId?, title?, startedAt?, endedAt?, occurredAt }",
    schema: {
      version: 1,
      fields: [
        { path: "version", type: "number", required: true, description: "Payload contract version." },
        { path: "eventType", type: "string", required: true, description: "Always meeting.lifecycle." },
        { path: "meetingId", type: "string", required: true, description: "Meeting session id." },
        { path: "provider", type: "string", required: true, description: "Meeting provider." },
        { path: "originSessionName", type: ["string", "null"], description: "Origin Ravi session name." },
        { path: "artifactId", type: ["string", "null"], description: "Generated artifact id when available." },
        { path: "title", type: ["string", "null"], description: "Meeting title." },
        { path: "startedAt", type: ["number", "null"], description: "Meeting start timestamp in ms." },
        { path: "endedAt", type: ["number", "null"], description: "Meeting end timestamp in ms." },
        { path: "occurredAt", type: "string", required: true, description: "ISO occurrence timestamp." },
      ],
    },
    examples: ['ravi triggers add "Meeting transcript" --topic "ravi.meetings.transcript_available" --message "..."'],
    filters: ['data.artifactId != ""', 'data.originSessionName == "meetings"'],
  },
  {
    id: "tags.rule.applied",
    category: "custom",
    pattern: "ravi.tags.rule.applied",
    title: "Tag rule applied",
    description: "Auto-tagging rule applied a tag.",
    payload: "{ ruleId, targetType, targetId, tagSlug, cascadeDepth?, ... }",
    schema: {
      version: 1,
      fields: [
        { path: "ruleId", type: "string", required: true, description: "Tag rule id." },
        { path: "targetType", type: "string", required: true, description: "Tagged target type." },
        { path: "targetId", type: "string", required: true, description: "Tagged target id." },
        { path: "tagSlug", type: "string", required: true, description: "Applied tag slug." },
        { path: "cascadeDepth", type: "number", description: "Cascade depth when the tag came from propagation." },
      ],
    },
    examples: ['ravi triggers add "Tag applied" --topic "ravi.tags.rule.applied" --message "..."'],
  },
];

const CHANNEL_ALIAS_RE = /^(whatsapp|matrix)(?:\.([*.>]|[^.]+))?\.(inbound|reaction)$/;

function matchesTopicPattern(topic: string, pattern: string): boolean {
  const topicParts = topic.split(".");
  const patternParts = pattern.split(".");

  for (let i = 0; i < patternParts.length; i += 1) {
    const patternPart = patternParts[i];
    if (patternPart === ">") return true;
    if (i >= topicParts.length) return false;
    if (patternPart === "*") continue;
    if (patternPart !== topicParts[i]) return false;
  }

  return topicParts.length === patternParts.length;
}

function cloneTopicEntry(entry: TriggerTopicCatalogEntry): TriggerTopicCatalogEntry {
  return {
    ...entry,
    ...(entry.schema
      ? {
          schema: {
            ...entry.schema,
            fields: entry.schema.fields.map((field) => ({
              ...field,
              type: Array.isArray(field.type) ? [...field.type] : field.type,
            })),
          },
        }
      : {}),
    ...(entry.messageTemplate
      ? {
          messageTemplate: {
            ...entry.messageTemplate,
            variables: [...entry.messageTemplate.variables],
          },
        }
      : {}),
    examples: [...entry.examples],
    ...(entry.filters ? { filters: [...entry.filters] } : {}),
    ...(entry.notes ? { notes: [...entry.notes] } : {}),
  };
}

export function getTriggerTopicCatalog(): TriggerTopicCatalogEntry[] {
  return TOPICS.map(cloneTopicEntry);
}

export function findTriggerTopicCatalogEntry(topic: string): TriggerTopicCatalogEntry | undefined {
  const trimmed = topic.trim();
  const entry = TOPICS.find((item) => trimmed === item.pattern || matchesTopicPattern(trimmed, item.pattern));
  return entry ? cloneTopicEntry(entry) : undefined;
}

export function isTriggerTopicInCatalog(topic: string): boolean {
  return findTriggerTopicCatalogEntry(topic) !== undefined;
}

export function getTriggerTopicDiagnostic(topic: string): TriggerTopicDiagnostic | undefined {
  const trimmed = topic.trim();
  const channelAlias = trimmed.match(CHANNEL_ALIAS_RE);
  if (channelAlias) {
    const [, channel, , eventKind] = channelAlias;
    if (eventKind === "reaction") {
      return {
        level: "warning",
        suggestedPattern: "ravi.inbound.reaction",
        message: `Topic '${trimmed}' is not in the built-in templates. Ravi reactions are normally published as 'ravi.inbound.reaction' for ${channel} emoji reactions.`,
      };
    }
    return {
      level: "warning",
      message: `Topic '${trimmed}' is not in the built-in templates. Channel messages are normally consumed by the session router; custom NATS subjects are still accepted.`,
    };
  }

  if (/^ravi\.\*\.tool$/.test(trimmed) || /^ravi\.\*\.response$/.test(trimmed)) {
    return {
      level: "warning",
      message: `Topic '${trimmed}' is not in the built-in templates. Session runtime publishers usually live under 'ravi.session.*'; custom NATS subjects are still accepted.`,
    };
  }

  if (!isTriggerTopicInCatalog(trimmed)) {
    return {
      level: "warning",
      message: `Topic '${trimmed}' is not in the built-in trigger topic templates. It will be accepted as a custom NATS subject; make sure a publisher emits it.`,
    };
  }

  return undefined;
}
