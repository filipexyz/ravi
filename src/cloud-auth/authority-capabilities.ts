// The fixed map from the Console's Ravi actions to this daemon's capabilities (spec cloud/authority).
//
// After the cut, a linked person's power on a turn is the capabilities of the actions their organization role holds,
// cut by the agent's ceiling: `buildEffectiveCapabilities({ agentCapabilities: ceiling, actorCapabilities })`, the same
// intersection the runtime already applies to chat grants. Version 0 of the map: the parity report (`ravi authority
// parity`) shows what it gives each active person against what they have today, and the cut uses it only after Luís
// accepts that report. Nothing decides from it before then.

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

const SOURCE = "console-authority";

function capability(permission: string, objectType: string, objectId: string): ContextCapability {
  return { permission, objectType, objectId, source: SOURCE };
}

function groups(...names: string[]): ContextCapability[] {
  return names.map((name) => capability("execute", "group", name));
}

/**
 * The command groups every agent starts with (`BASELINE_COMMAND_GROUPS` in `permissions/runtime-bootstrap-provider.ts`):
 * what any person who may make the agent act also runs today.
 */
const EXEC_GROUPS = ["sessions", "tasks", "specs", "skills", "self", "doctor", "identity"];

export const RAVI_ACTION_CAPABILITIES: Readonly<Record<RaviAction, readonly ContextCapability[]>> = {
  // Make the agent act: its tools and skills, the baseline command groups and the baseline Bases reads. No system
  // admin and no arbitrary command: those are `ravi.admin`, as they are break-glass for a person today.
  "ravi.exec": [
    capability("use", "tool", "*"),
    capability("use", "toolgroup", "*"),
    capability("use", "skill", "*"),
    capability("view", "agent", "*"),
    ...groups(...EXEC_GROUPS),
    ...BASELINE_BASES_READ_ACTIONS.map(([resource, action]) => capability("read", resource, action)),
  ],
  "ravi.sessions.manage": groups("sessions.runtime", "sessions.conversations", "sessions.followups", "threads"),
  "ravi.automation.manage": groups("cron", "triggers", "hooks", "watch", "observers", "tasks.automations", "workflows"),
  "ravi.agents.manage": groups("agents", "agents.requests", "skill-gates", "rules", "tags", "tag-rules", "sandbox"),
  "ravi.channels.manage": groups(
    "channels",
    "chats",
    "instances",
    "routes",
    "slack",
    "whatsapp",
    "adapters",
    "contacts",
  ),
  "ravi.apps.use": [capability("mutate", "apps", "run"), ...groups("apps")],
  "ravi.apps.manage": groups("apps.index"),
  "ravi.admin": [capability("admin", "system", "*"), capability("execute", "executable", "*")],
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
