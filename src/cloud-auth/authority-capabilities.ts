// The fixed map from the Console's Ravi actions to this daemon's capabilities (spec cloud/authority).
//
// After the cut, a linked person's power on a turn is the capabilities of the actions their organization role holds,
// cut by the agent's ceiling: `buildEffectiveCapabilities({ agentCapabilities: ceiling, actorCapabilities })`, the same
// intersection the runtime already applies to chat grants. The parity report (`ravi authority parity`) shows what this
// gives each active person against what they have today; the cut uses it only after Luís accepts that report.
//
// Version 1. The command gate matches a group by its exact name, with the segments joined by `_` (`channels_backend`,
// not `channels.backend`), so every group of the command registry is listed by that name: in exactly one action, or in
// `ADMIN_ONLY_GROUPS`, reachable only with `ravi.admin`. A test holds the lists to the registry. Groups whose commands
// are checked by resource (`cron`, `triggers`, `sessions_conversations`) also carry the resource capabilities their
// commands ask for, and contact writes ask for `write_contacts:system:*`.

import { BASELINE_BASES_READ_ACTIONS } from "../permissions/runtime-bootstrap-provider.js";
import type { ContextCapability } from "../router/router-db.js";

export const RAVI_ACTIONS = [
  "ravi.exec",
  "ravi.sessions.manage",
  "ravi.automation.manage",
  "ravi.agents.manage",
  "ravi.channels.manage",
  "ravi.apps.use",
  "ravi.apps.manage",
  "ravi.admin",
] as const;

export type RaviAction = (typeof RAVI_ACTIONS)[number];

export function isRaviAction(value: string): value is RaviAction {
  return (RAVI_ACTIONS as readonly string[]).includes(value);
}

/** Groups gated by name that are root commands rather than registry groups. */
export const ROOT_COMMAND_GROUPS: readonly string[] = ["doctor"];

/**
 * Commands (as `<group>_<command>`) whose access asks for the concrete resource they act on (an agent, a chat, a chat
 * list: `requireConcreteResource`), so no group or action capability opens them. They sit in groups an action opens,
 * keep working only by an explicit grant on that resource, and a test holds this list to the registry.
 */
export const CONCRETE_ONLY_COMMANDS: readonly string[] = [
  "channels_backend_ingress",
  "channels_backend_runtime_interrupt",
  "channels_backend_runtime_readback",
  "chats_ensure",
  "chats_lists_preview",
  "chats_lists_recompute",
  "chats_lists_show",
  "chats_messages_create",
];

/** The command groups each action opens (by the gate's name). `ravi.admin` opens every group through system admin. */
export const RAVI_ACTION_GROUPS: Readonly<Record<Exclude<RaviAction, "ravi.admin">, readonly string[]>> = {
  // Work through the agent: its own content and tools.
  "ravi.exec": [
    "access",
    "agenda",
    "artifacts",
    "artifacts_release",
    "audio",
    "bases",
    "bases_charts",
    "bases_props",
    "bases_rows",
    "bases_views",
    "bug",
    "calendars",
    "calendars_events",
    "cloud_catalog",
    "cloud_catalog_packs",
    "cloud_projects",
    "doctor",
    "feedback",
    "gmail",
    "identity",
    "image",
    "image_atlas",
    "inbox",
    "insights",
    "knowledge",
    "mail",
    "mail_messages",
    "mail_threads",
    "meetings",
    "pages",
    "pages_chat",
    "pr",
    "projects",
    "react",
    "self",
    "sessions",
    "skills",
    "specs",
    "stickers",
    "tasks",
    "tasks_deps",
    "tasks_profiles",
    "themes",
    "tools",
    "transcribe",
    "video",
    "widgets",
    "work-objects",
    "yt",
  ],
  "ravi.sessions.manage": ["decisions", "sessions_conversations", "sessions_followups", "sessions_runtime", "threads"],
  "ravi.automation.manage": [
    "cloud_schedules",
    "cloud_triggers",
    "cloud_webhook",
    "cron",
    "heartbeat",
    "hooks",
    "jobs",
    "observers",
    "observers_profiles",
    "observers_rules",
    "signals",
    "tasks_automations",
    "triggers",
    "watch",
    "workflows_runs",
    "workflows_specs",
  ],
  // Agents and their configuration, and running agents that cost money (cloud agents, Devin).
  "ravi.agents.manage": [
    "agents",
    "agents_requests",
    "cloud_agents",
    "cloud_runs",
    "commands",
    "devin_sessions",
    "eval",
    "meetings_profiles",
    "prox_calls_profiles",
    "prox_calls_tools",
    "prox_calls_voice-agents",
    "rules",
    "runtime_presets",
    "sandbox",
    "sandbox_template",
    "skill-gates",
    "tag-rules",
    "tags",
    "voice_devices",
    "voice_engines",
    "voice_profiles",
    "voice_targets",
    "voice_voices",
  ],
  // The installation's channels and the people on them, and reaching people outside a turn: calls, direct messages,
  // mail sent from the outbox, media sent to a chat, a password that opens a page to outsiders.
  "ravi.channels.manage": [
    "adapters",
    "channels",
    "channels_backend",
    "channels_backend_runtime",
    "chats",
    "chats_lists",
    "chats_messages",
    "contacts",
    "contacts_metadata",
    "crm",
    "crm_account",
    "crm_contact",
    "crm_fact",
    "crm_opportunity",
    "crm_pipeline",
    "crm_pipeline_policy",
    "crm_pipeline_stage",
    "crm_pipeline_stage_topic",
    "crm_task",
    "instances",
    "instances_pending",
    "instances_routes",
    "mail_outbox",
    "media",
    "pages_password",
    "prox_calls",
    "routes",
    "slack",
    "voice_calls",
    "whatsapp_dm",
    "whatsapp_group",
  ],
  "ravi.apps.use": ["apps"],
  // `apps hooks on` from a turn still asks the installation owner on their channel; the group only lets the command run.
  "ravi.apps.manage": ["apps_index", "apps_hooks"],
};

/**
 * Groups no action but `ravi.admin` opens: the daemon and its state, credentials and secrets, permissions, the
 * installation's Console keys and settings, SDK tooling and bridges.
 */
export const ADMIN_ONLY_GROUPS: readonly string[] = [
  "authority",
  "bridge",
  "bridges",
  "cloud_credits",
  "cloud_key",
  "cloud_scope",
  "cloud_secrets",
  "cloud_settings",
  "cloud_worker",
  "cloud_worker_key",
  // ravi connect: terminal-only credential connect (writes a provider secret); spec cli/connect.
  "connect",
  "connectors",
  "context",
  "context_credentials",
  "costs",
  "credentials",
  "credentials_broker",
  "credentials_connections",
  "credentials_destinations",
  "credentials_policies",
  "daemon",
  "db",
  "devin_auth",
  "events",
  "invites",
  "mail_accounts",
  "mail_domains",
  "mail_mailboxes",
  "mail_providers",
  "mail_providers_ravi-mail",
  "mail_providers_ravi-mail_mailboxes",
  "mail_providers_ravi-mail_messages",
  "mcp",
  "mcp_calls",
  "mcp_skills",
  "metrics",
  // The owner claim: makes a person the owner of the installation (spec permissions/owner-claim).
  "owner",
  "pages_assertion_audiences",
  "permissions",
  "runtime_credentials",
  "runtime_env",
  "runtime_providers_claude",
  "runtime_providers_codex_login",
  "runtime_providers_grok_login",
  "sdk_client",
  "sdk_dart",
  "sdk_openapi",
  "sdk_returns",
  "sdk_swift",
  // Security posture: names which files hold secrets and who holds break-glass power.
  "security",
  "service",
  // Saved capacity refusals: replays prompts into the daemon's runtime pool, operator-only like the daemon itself.
  "sessions_retained",
  "settings",
  "sync",
  "whatsapp",
];

const SOURCE = "console-authority";

function capability(permission: string, objectType: string, objectId: string): ContextCapability {
  return { permission, objectType, objectId, source: SOURCE };
}

function readAndMutate(resource: string): ContextCapability[] {
  return [capability("read", resource, "*"), capability("mutate", resource, "*")];
}

/** Capabilities beyond command groups. */
const ACTION_EXTRAS: Readonly<Record<RaviAction, readonly ContextCapability[]>> = {
  // Make the agent act: its tools and skills, and the baseline Bases reads. No system admin and no arbitrary
  // command: those are `ravi.admin`, as they are break-glass for a person today.
  "ravi.exec": [
    capability("use", "tool", "*"),
    capability("use", "toolgroup", "*"),
    capability("use", "skill", "*"),
    capability("view", "agent", "*"),
    ...BASELINE_BASES_READ_ACTIONS.map(([resource, action]) => capability("read", resource, action)),
    // `ravi projects list|create` retired their group grant (`retiredLegacyGroups`): they ask for the resource.
    ...readAndMutate("cloud.projects"),
  ],
  "ravi.sessions.manage": readAndMutate("sessions.conversations"),
  "ravi.automation.manage": [...readAndMutate("cron"), ...readAndMutate("triggers")],
  "ravi.agents.manage": [],
  "ravi.channels.manage": [capability("write_contacts", "system", "*")],
  "ravi.apps.use": [capability("mutate", "apps", "run")],
  "ravi.apps.manage": [],
  "ravi.admin": [capability("admin", "system", "*"), capability("execute", "executable", "*")],
};

function actionCapabilities(action: RaviAction): readonly ContextCapability[] {
  const groups = action === "ravi.admin" ? [] : RAVI_ACTION_GROUPS[action];
  return [...groups.map((group) => capability("execute", "group", group)), ...ACTION_EXTRAS[action]];
}

export const RAVI_ACTION_CAPABILITIES: Readonly<Record<RaviAction, readonly ContextCapability[]>> = {
  "ravi.exec": actionCapabilities("ravi.exec"),
  "ravi.sessions.manage": actionCapabilities("ravi.sessions.manage"),
  "ravi.automation.manage": actionCapabilities("ravi.automation.manage"),
  "ravi.agents.manage": actionCapabilities("ravi.agents.manage"),
  "ravi.channels.manage": actionCapabilities("ravi.channels.manage"),
  "ravi.apps.use": actionCapabilities("ravi.apps.use"),
  "ravi.apps.manage": actionCapabilities("ravi.apps.manage"),
  "ravi.admin": actionCapabilities("ravi.admin"),
};

/** The capabilities of a set of Ravi actions; unknown actions give nothing. */
export function capabilitiesForActions(actions: readonly string[]): ContextCapability[] {
  const seen = new Set<string>();
  const result: ContextCapability[] = [];
  for (const action of actions) {
    if (!isRaviAction(action)) continue;
    for (const entry of RAVI_ACTION_CAPABILITIES[action]) {
      const key = `${entry.permission}:${entry.objectType}:${entry.objectId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(entry);
    }
  }
  return result;
}
