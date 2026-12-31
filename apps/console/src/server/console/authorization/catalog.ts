// Authorization catalog: the typed actions the Console decides on. Who holds them is data: each organization's roles
// (`organization_roles`, see `roles.ts`) list the actions they grant. This file only says which actions exist and
// what each one covers.
//
// Rules:
// - Actions are explicit and do not imply each other. `project.read` is listed in every role that has it, even when
//   the same role also has `project.write`.
// - Organization actions apply to the organization. Project actions apply to every project when held through an
//   organization role, and to one project when held through a project membership.
// - Feature actions (`<feature>.access`) open a Console feature to the role; the feature's plan and entitlement
//   still decide whether it is available to the organization (`feature-access.ts`).
// - Adding an action needs no migration (the owner role reads it at once; see `roles.ts`). Removing one makes it
//   hold nothing in the roles that still list it.
// - The module has no imports, so services that keep a small dependency graph (operations, workers) may use it.

export const ORGANIZATION_ACTIONS = Object.freeze([
  /** Organization name and settings, organization roles. */
  "organization.settings.manage",
  /** Change roles, remove members. */
  "organization.members.manage",
  /** Give or take the owner role, invite owners. */
  "organization.owners.manage",
  /** Create, list and revoke invites. */
  "organization.invites.manage",
  /** Local Ravi installations: see and revoke all of them (CLI, connectors, billing). */
  "organization.installations.manage",
  /** Drive a Ravi installation whose owner turned Console control on (`ravi console control on`). */
  "organization.installations.control",
  /** Organization connector installations and connect flows. */
  "organization.connectors.manage",
  /** Channel hosts and WhatsApp instances. */
  "organization.channels.manage",
  /** Calendar policy. */
  "organization.calendar_policy.manage",
  /** Meeting sharing policy. */
  "organization.meeting_policy.manage",
  /** Decide organization-level knowledge proposals. */
  "organization.knowledge.review",
  /** Publish to and review the organization library, set organization themes. */
  "organization.library.publish",
  /** Publish library items that carry widget scripts, audit scripts. */
  "organization.library_scripts.publish",
  /** Propose library items and ask the directory. */
  "organization.library.propose",
  /** Create projects. */
  "organization.projects.create",
  /** Create and import Pages sites. */
  "organization.pages_sites.create",
  /** Publish Pages, use the Pages kit, ship. */
  "organization.pages.publish",
  /** Deploy, run, approve and schedule cloud agents; launch external agents. */
  "organization.cloud_agents.write",
  /** Organization keys, secrets, caps, credits, see every run. */
  "organization.cloud_agents.manage",
  /** Upload runtime traces from the CLI. */
  "organization.runtime_traces.write",
  /** Read mailboxes. */
  "organization.mail.read",
  /** Manage mailboxes and send mail. */
  "organization.mail.write",
  /** Read custom domains. */
  "organization.domains.read",
  /** Add, verify and remove custom domains. */
  "organization.domains.manage",
  /** Watches with no project. */
  "organization.watches.write",
  /** Read the credential inventories of the organization's installations. */
  "organization.vault.read",
  /** Report a credential inventory through the sync upload. */
  "organization.vault.report",
  /** GitHub App connection of the organization. */
  "organization.github.manage",
] as const);

export const PROJECT_ACTIONS = Object.freeze(["project.read", "project.write", "project.admin", "base.manage"] as const);

/** One action per Console feature: holding it opens the feature to the member (plan and entitlement still apply). */
export const FEATURE_ACTIONS = Object.freeze([
  "console.projects.access",
  "console.artifacts.access",
  "console.knowledge.access",
  "console.library.access",
  "console.pages.access",
  "console.pages.custom_domains.access",
  "console.pages.chat.access",
  "console.domains.access",
  "console.mail.access",
  "console.meetings.access",
  "console.channels.access",
  "console.runtime_runs.access",
  "console.github.access",
  "console.connectors.access",
  "console.vault.access",
  "console.audit.access",
  "console.feedback.access",
  "console.bugs.access",
  "console.bases.access",
  "console.salas.access",
  "console.billing.access",
  "console.settings.access",
  "console.event_plane.access",
  "console.cloud_agents.access",
  "console.managed_runtime.access",
  "console.internal_control.access",
] as const);

/**
 * What a person may make a Ravi installation do, through a turn written by them (`ravi link`). They are held through an
 * organization role and apply to every installation of the organization. The Console does not decide them: it writes
 * them in each installation's signed authority document (`../authority`), and the daemon decides from that document.
 */
export const RAVI_ACTIONS = Object.freeze([
  /** Run executables: shell, tools that execute programs. */
  "ravi.exec",
  /** Create, change, reset and close sessions and threads beyond the person's own conversation. */
  "ravi.sessions.manage",
  /** Create and change crons, triggers, observers and other automations. */
  "ravi.automation.manage",
  /** Create, configure and archive agents. */
  "ravi.agents.manage",
  /** Change channels, instances and routes. */
  "ravi.channels.manage",
  /** Run the operations of installed Ravi apps. */
  "ravi.apps.use",
  /** Install, configure and remove Ravi apps. */
  "ravi.apps.manage",
  /** Daemon administration: settings, updates, restarts, credentials. */
  "ravi.admin",
] as const);

export type OrganizationAction = (typeof ORGANIZATION_ACTIONS)[number];
export type ProjectAction = (typeof PROJECT_ACTIONS)[number];
export type FeatureAction = (typeof FEATURE_ACTIONS)[number];
export type RaviAction = (typeof RAVI_ACTIONS)[number];
export type AuthorizationAction = OrganizationAction | ProjectAction | FeatureAction | RaviAction;

export const ALL_ACTIONS: readonly AuthorizationAction[] = Object.freeze([
  ...ORGANIZATION_ACTIONS,
  ...PROJECT_ACTIONS,
  ...FEATURE_ACTIONS,
  ...RAVI_ACTIONS,
]);

const ORGANIZATION_ACTION_SET = new Set<string>(ORGANIZATION_ACTIONS);
const PROJECT_ACTION_SET = new Set<string>(PROJECT_ACTIONS);
const FEATURE_ACTION_SET = new Set<string>(FEATURE_ACTIONS);
const RAVI_ACTION_SET = new Set<string>(RAVI_ACTIONS);

export function isOrganizationAction(action: string): action is OrganizationAction {
  return ORGANIZATION_ACTION_SET.has(action);
}

export function isProjectAction(action: string): action is ProjectAction {
  return PROJECT_ACTION_SET.has(action);
}

export function isFeatureAction(action: string): action is FeatureAction {
  return FEATURE_ACTION_SET.has(action);
}

export function isRaviAction(action: string): action is RaviAction {
  return RAVI_ACTION_SET.has(action);
}

export function isAuthorizationAction(action: string): action is AuthorizationAction {
  return isOrganizationAction(action) || isProjectAction(action) || isFeatureAction(action) || isRaviAction(action);
}

/** The action that opens a Console feature (`console.bases` → `console.bases.access`). */
export function featureAction(featureKey: string): FeatureAction | null {
  const action = `${featureKey}.access`;
  return isFeatureAction(action) ? action : null;
}
