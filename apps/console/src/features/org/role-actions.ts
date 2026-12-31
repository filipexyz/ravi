// What each authorization action means, in words a person deciding a role reads. The keys are the catalog actions
// (`src/server/console/authorization/catalog.ts`); `role-actions.test.ts` fails when an action has no entry here.

export type ActionGroup = {
  title: string;
  /** Actions of the group, with what holding each one lets the person do. */
  actions: Array<{ action: string; label: string }>;
};

/** Groups for an organization role. Project actions held here apply to every project. */
export const ORGANIZATION_ACTION_GROUPS: ActionGroup[] = [
  {
    title: "People and organization",
    actions: [
      {
        action: "organization.members.manage",
        label: "Change members' roles and remove members",
      },
      { action: "organization.invites.manage", label: "Invite people" },
      {
        action: "organization.owners.manage",
        label: "Make or remove owners, and edit roles",
      },
      {
        action: "organization.settings.manage",
        label: "Change the organization's name and settings",
      },
    ],
  },
  {
    title: "Every project",
    actions: [
      { action: "project.read", label: "Open every project" },
      {
        action: "project.write",
        label: "Change every project: pages, bases, connectors",
      },
      {
        action: "project.admin",
        label: "Manage every project: settings and members",
      },
      {
        action: "base.manage",
        label: "Create and change bases in every project",
      },
      { action: "organization.projects.create", label: "Create projects" },
    ],
  },
  {
    title: "Pages",
    actions: [
      { action: "organization.pages.publish", label: "Publish pages" },
      {
        action: "organization.pages_sites.create",
        label: "Create and import sites",
      },
      { action: "organization.domains.read", label: "See custom domains" },
      {
        action: "organization.domains.manage",
        label: "Add and remove custom domains",
      },
    ],
  },
  {
    title: "Agents and runs",
    actions: [
      {
        action: "organization.cloud_agents.write",
        label: "Run, approve and schedule cloud agents",
      },
      {
        action: "organization.cloud_agents.manage",
        label: "Manage agent keys, secrets, limits and credits",
      },
      {
        action: "organization.runtime_traces.write",
        label: "Upload runtime traces from the CLI",
      },
      {
        action: "organization.watches.write",
        label: "Create watches outside projects",
      },
    ],
  },
  {
    title: "Integrations",
    actions: [
      {
        action: "organization.connectors.manage",
        label: "Connect and remove connectors",
      },
      {
        action: "organization.channels.manage",
        label: "Manage channels and WhatsApp numbers",
      },
      { action: "organization.github.manage", label: "Connect GitHub" },
      {
        action: "organization.installations.manage",
        label: "See and revoke Ravi installations",
      },
      {
        action: "organization.installations.control",
        label: "Drive Ravi installations that turned Console control on",
      },
      {
        action: "organization.vault.read",
        label: "See credential inventories",
      },
      {
        action: "organization.vault.report",
        label: "Report credential inventories",
      },
    ],
  },
  {
    title: "Mail, calendar and meetings",
    actions: [
      { action: "organization.mail.read", label: "Read mailboxes" },
      {
        action: "organization.mail.write",
        label: "Manage mailboxes and send mail",
      },
      {
        action: "organization.calendar_policy.manage",
        label: "Change the calendar policy",
      },
      {
        action: "organization.meeting_policy.manage",
        label: "Change the meeting sharing policy",
      },
    ],
  },
  {
    title: "Knowledge and library",
    actions: [
      {
        action: "organization.knowledge.review",
        label: "Approve knowledge proposals",
      },
      {
        action: "organization.library.propose",
        label: "Propose library items",
      },
      {
        action: "organization.library.publish",
        label: "Publish to the library and set themes",
      },
      {
        action: "organization.library_scripts.publish",
        label: "Publish library items with scripts",
      },
    ],
  },
  {
    title: "Ravi, in chats they linked with ravi link",
    actions: [
      { action: "ravi.exec", label: "Make Ravi run programs and shell commands" },
      {
        action: "ravi.sessions.manage",
        label: "Manage Ravi sessions and threads beyond their own conversation",
      },
      {
        action: "ravi.automation.manage",
        label: "Create and change Ravi crons, triggers and observers",
      },
      { action: "ravi.agents.manage", label: "Create and configure Ravi agents" },
      {
        action: "ravi.channels.manage",
        label: "Change Ravi channels, instances and routes",
      },
      { action: "ravi.apps.use", label: "Use installed Ravi apps" },
      { action: "ravi.apps.manage", label: "Install and configure Ravi apps" },
      {
        action: "ravi.admin",
        label: "Administer Ravi: settings, updates, restarts, credentials",
      },
    ],
  },
  {
    title: "Screens they can open",
    actions: [
      { action: "console.projects.access", label: "Projects" },
      { action: "console.pages.access", label: "Pages" },
      {
        action: "console.pages.custom_domains.access",
        label: "Page custom domains",
      },
      { action: "console.pages.chat.access", label: "Page chat" },
      { action: "console.bases.access", label: "Bases" },
      { action: "console.artifacts.access", label: "Artifacts" },
      { action: "console.knowledge.access", label: "Knowledge" },
      { action: "console.library.access", label: "Library" },
      { action: "console.meetings.access", label: "Meetings" },
      { action: "console.salas.access", label: "Salas profiles and room requests (from Pages)" },
      { action: "console.mail.access", label: "Mail" },
      { action: "console.domains.access", label: "Domains" },
      { action: "console.channels.access", label: "Channels" },
      { action: "console.connectors.access", label: "Connectors" },
      { action: "console.github.access", label: "GitHub" },
      { action: "console.vault.access", label: "Vault" },
      { action: "console.cloud_agents.access", label: "Cloud agents" },
      { action: "console.managed_runtime.access", label: "Managed runtime" },
      { action: "console.runtime_runs.access", label: "Runs" },
      { action: "console.event_plane.access", label: "Events" },
      { action: "console.audit.access", label: "Audit log" },
      { action: "console.feedback.access", label: "Feedback" },
      { action: "console.bugs.access", label: "Bug reports" },
      { action: "console.billing.access", label: "Billing" },
      { action: "console.settings.access", label: "Settings" },
      { action: "console.internal_control.access", label: "Internal control" },
    ],
  },
];

/** Groups for a project role: it applies only to the projects the person is added to. */
export const PROJECT_ACTION_GROUPS: ActionGroup[] = [
  {
    title: "In the projects they're added to",
    actions: [
      { action: "project.read", label: "Open the project" },
      { action: "project.write", label: "Change pages, bases and connectors" },
      { action: "base.manage", label: "Create and change bases" },
      {
        action: "project.admin",
        label: "Manage the project: settings and members",
      },
    ],
  },
];

export function actionGroups(scope: "organization" | "project") {
  return scope === "project" ? PROJECT_ACTION_GROUPS : ORGANIZATION_ACTION_GROUPS;
}

const LABELS = new Map(
  ORGANIZATION_ACTION_GROUPS.flatMap((group) => group.actions.map((item) => [item.action, item.label])),
);

/** The readable label of an action; the action itself when unknown. */
export function actionLabel(action: string, scope: "organization" | "project" = "organization") {
  if (scope === "project") {
    const item = PROJECT_ACTION_GROUPS[0]!.actions.find((entry) => entry.action === action);
    if (item) return item.label;
  }
  return LABELS.get(action) ?? action;
}
