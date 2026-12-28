// The JSON shapes of the cloud agents API (CLI routes and Console UI), as the
// contract names them. camelCase, dates as ISO strings.

export type CloudRunStatus =
  | "starting"
  | "running"
  | "waiting_approval"
  /** Paused on an `ask_human` question. */
  | "waiting_input"
  | "completed"
  | "failed"
  | "stopped"
  | "budget_exceeded";
export type CloudRunTrigger = "manual" | "schedule" | "task" | "page" | "agent" | "event";
export type CloudApprovalStatus = "pending" | "approved" | "denied" | "expired";

export const CLOUD_ACTIVE_RUN_STATUSES: readonly CloudRunStatus[] = ["starting", "running", "waiting_approval", "waiting_input"];
export const CLOUD_TERMINAL_RUN_STATUSES: readonly CloudRunStatus[] = ["completed", "failed", "stopped", "budget_exceeded"];

export type CloudPerson = { id: string; name: string };

/** Where a run's result, approvals and questions go (contract: CONTRACT.md "Delivery target"). */
export type CloudDelivery = {
  kind: "session" | "page_room" | "none";
  /** session: the daemon that delivers. Always the authenticated installation, never taken from a body. */
  installationId?: string;
  /** session: the local session that started it. */
  sessionName?: string;
  /** Informative only; the OSS resolves the real chat from the session. */
  chat?: { channel: string; chatId: string; threadId?: string | null; instanceId?: string | null } | null;
  /** page_room: the Pages chat room. */
  roomId?: string;
  siteId?: string;
};

export type CloudBillingMode = "byok" | "credits";

/** What a deployed agent can do, derived by the compiler from its definition; admins approve it. */
export type CloudManifest = {
  model: string;
  provider: "anthropic" | "ravi";
  placement: "cloud" | "installation";
  writes: "ask" | "auto";
  networking: "limited" | "unrestricted";
  allowedHosts: string[];
  mcpServers: string[];
  raviOps: string[];
  secrets: string[];
  repositories: string[];
  memory: "agent" | "person" | null;
  office: string[];
  web: { search: boolean; fetch: boolean; allowedDomains: string[]; blockedDomains: string[] };
  askHuman: boolean;
  workflows: boolean;
};

export type CloudCredential = {
  provider: "anthropic";
  configured: boolean;
  keyHint: string | null;
  /** `missing` when no key was ever set or the last one was removed. */
  status: "active" | "invalid" | "missing";
  verifiedAt: string | null;
  monthlyAlertUsd: number | null;
  monthCostUsd: number;
};

export type CloudAgent = {
  id: string;
  projectId: string;
  name: string;
  library: { itemId: string; slug: string; scope: string; version: number | null };
  provider: "anthropic" | "ravi";
  model: string | null;
  status: "ready" | "failed" | "archived" | "awaiting_approval";
  deployedAt: string | null;
  deployedBy: CloudPerson | null;
  lastError: string | null;
  config: {
    budgetUsd: number;
    networking: "limited" | "unrestricted";
    webSearch: boolean;
    writes: "ask" | "auto";
    raviMcp: boolean;
    mcpServers: string[];
    repositories: string[];
    schedule: { cron: string; timezone: string } | null;
    office: string[];
    web: { search: boolean; fetch: boolean; allowedDomains: string[]; blockedDomains: string[] };
    askHuman: boolean;
    workflows: boolean;
    secrets: string[];
    memory: "agent" | "person" | null;
    outcome: { rubric: string; maxIterations: number } | null;
    placement: "cloud" | "installation";
    provider: "anthropic" | "ravi";
  };
  manifest: { hash: string | null; approved: boolean; approvedAt: string | null; approvedBy: CloudPerson | null; value: CloudManifest | null };
  /** The monthly cap in force (admin override, else the definition), and whether it paused the agent. */
  cap: { monthlyCapUsd: number | null; monthSpentUsd: number; pausedAt: string | null; pausedReason: string | null };
  placementInstallationId: string | null;
  catalogEntryId: string | null;
  /** `GET agents/<id>` only: the memory scope and its active store count. */
  memory?: { scope: "agent" | "person" | null; storeCount: number };
};

export type CloudApproval = {
  id: string;
  tool: string;
  server: string | null;
  inputPreview: string | null;
  status: CloudApprovalStatus;
  requestedAt: string;
  decidedAt: string | null;
  decidedBy: CloudPerson | null;
};

export type CloudRunOutput = { id: string; name: string; size: number };

export type CloudQuestionStatus = "pending" | "answered" | "expired";

export type CloudQuestion = {
  id: string;
  question: string;
  options: string[];
  status: CloudQuestionStatus;
  answer: string | null;
  askedAt: string;
  answeredAt: string | null;
  answeredBy: CloudPerson | null;
};

export type CloudRunFile = { fileId: string; name: string; size: number };

export type CloudRunOutcome = {
  rubric: string;
  maxIterations: number;
  iterations: number;
  /** The grader's last verdict (`satisfied`, `needs_revision`, `max_iterations_reached`, `failed`, ...); null before the first. */
  lastResult: string | null;
  feedback: string | null;
};

export type CloudRun = {
  id: string;
  agentId: string;
  agentName: string;
  projectId: string;
  status: CloudRunStatus;
  trigger: CloudRunTrigger;
  actor: CloudPerson;
  prompt: string;
  result: string | null;
  budgetUsd: number;
  costUsd: number;
  runningSeconds: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  approvals: CloudApproval[];
  outputs: CloudRunOutput[];
  startedAt: string;
  endedAt: string | null;
  /** The run takes follow-ups until then (its 24-hour hard end). */
  hardEndAt: string;
  error: { code: string; message: string } | null;
  origin: Record<string, unknown> | null;
  url: string;
  questions: CloudQuestion[];
  delivery: CloudDelivery | null;
  deliveredAt: string | null;
  files: CloudRunFile[];
  outcome: CloudRunOutcome | null;
  threadKey: string | null;
  triggerId: string | null;
  billingMode: CloudBillingMode;
  /** Charged credits in BRL (credits mode), else null. */
  chargedBrl: number | null;
  /** costUsd converted at the known FX rate (credits rate or `RAVI_CLOUD_USD_BRL`); null without a rate. */
  costBrl: number | null;
};

export type CloudRunEvent = {
  seq: number;
  at: string;
  type: "message" | "tool_call" | "tool_result" | "status" | "approval" | "question" | "outcome" | "workflow" | "error";
  role?: "agent" | "user";
  text?: string;
  tool?: string;
  status?: string;
};

export type CloudSchedule = {
  id: string;
  agentId: string;
  agentName: string;
  cron: string;
  timezone: string;
  prompt: string | null;
  budgetUsd: number | null;
  enabled: boolean;
  actor: CloudPerson;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRunId: string | null;
  delivery: CloudDelivery | null;
};

export type CloudTriggerSource = "bases" | "mail" | "meetings" | "pages_comments";

export type CloudTrigger = {
  id: string;
  projectId: string;
  agentId: string;
  agentName: string;
  actor: CloudPerson;
  source: CloudTriggerSource;
  filter: { baseId?: string; viewId?: string; events?: string[]; mailboxId?: string; siteId?: string };
  prompt: string;
  delivery: CloudDelivery | null;
  enabled: boolean;
  dailyCap: number;
  batchWindowSeconds: number;
  dedupeWindowSeconds: number;
  budgetUsd: number | null;
  firedToday: number;
  lastFiredAt: string | null;
  lastRunId: string | null;
  pausedReason: string | null;
  pendingEvents: number;
};

export type CloudSecret = {
  id: string;
  projectId: string | null;
  name: string;
  valueHint: string | null;
  allowedHosts: string[];
  updatedAt: string;
  updatedBy: CloudPerson | null;
  lastUsedAt: string | null;
};

export type CloudOrgSettings = {
  billingMode: CloudBillingMode;
  monthlyCapUsd: number | null;
  monthSpentUsd: number;
  pausedAt: string | null;
  pausedReason: string | null;
  dailyEventRunsCap: number;
  webhook: { url: string | null; configured: boolean; lastEventAt: string | null };
  gatewayAvailable: boolean;
};

export type CloudCreditEntry = {
  id: string;
  kind: "topup" | "run" | "adjustment" | "refund";
  amountBrl: number;
  usd: number | null;
  fxRate: string | null;
  runId: string | null;
  status: "pending" | "posted" | "void";
  paymentUrl: string | null;
  pixCopyPaste: string | null;
  createdAt: string;
  postedAt: string | null;
};

export type CloudCredits = {
  mode: CloudBillingMode;
  balanceBrl: number;
  fxRate: string | null;
  monthSpentBrl: number;
  entries: CloudCreditEntry[];
};

export type CloudCatalogEntry = {
  id: string;
  slug: string;
  name: string;
  summary: string;
  sector: string | null;
  publisher: { id: string; name: string };
  manifest: CloudManifest | null;
  manifestHash: string;
  status: "listed" | "unlisted";
  installed: boolean;
};

export type CloudCatalogPack = {
  id: string;
  slug: string;
  name: string;
  summary: string;
  sector: string | null;
  publisher: { id: string; name: string };
  entries: { id: string; slug: string; name: string }[];
  revenueShareBps: number;
  status: "listed" | "unlisted";
};

export type CloudWorker = {
  id: string;
  agentId: string;
  agentName: string;
  projectId: string;
  installationId: string;
  providerEnvironmentId: string;
  status: "waiting_key" | "online" | "offline" | "disabled";
  lastSeenAt: string | null;
  lastError: string | null;
};
