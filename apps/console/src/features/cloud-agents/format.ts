// Words for cloud agents states, money and time, shared by the screens and
// tested on their own.

import type { Tone } from "@/ui/badge";
import type {
  CloudAgent,
  CloudApprovalStatus,
  CloudBillingMode,
  CloudCreditEntry,
  CloudCredential,
  CloudDelivery,
  CloudManifest,
  CloudQuestionStatus,
  CloudRun,
  CloudRunEvent,
  CloudRunStatus,
  CloudRunTrigger,
  CloudTriggerSource,
  CloudWorker,
} from "@/server/console/cloud-agents/types";

/** How often an active run's detail and events refresh. */
export const ACTIVE_RUN_REFRESH_MS = 3_000;
/** How often a list with an active run in it refreshes. */
export const ACTIVE_LIST_REFRESH_MS = 8_000;
/** A run takes follow-ups until this long after it started; then Ravi ends it. */
export const RUN_HARD_END_MS = 24 * 60 * 60_000;
/** Approvals and questions nobody answers expire after this long. */
export const ASK_TTL_MS = 24 * 60 * 60_000;

const RUN_STATUS: Record<CloudRunStatus, { label: string; tone: Tone; hint: string }> = {
  starting: { label: "Starting", tone: "info", hint: "Ravi is preparing the agent's session." },
  running: { label: "Running", tone: "info", hint: "The agent is working." },
  waiting_approval: { label: "Needs approval", tone: "warn", hint: "The agent asked to make a change and waits for a person." },
  waiting_input: { label: "Needs an answer", tone: "warn", hint: "The agent asked a question and waits for the person it acts for." },
  completed: { label: "Completed", tone: "ok", hint: "The agent finished its turn. You can send a follow-up." },
  failed: { label: "Failed", tone: "err", hint: "The run stopped on an error." },
  stopped: { label: "Stopped", tone: "neutral", hint: "Someone stopped the run." },
  budget_exceeded: { label: "Budget reached", tone: "warn", hint: "The run spent its budget and was stopped." },
};

export function runStatus(status: CloudRunStatus) {
  return RUN_STATUS[status] ?? { label: status, tone: "neutral" as Tone, hint: "" };
}

export function isActiveRun(run: Pick<CloudRun, "status">) {
  return run.status === "starting" || run.status === "running" || run.status === "waiting_approval" || run.status === "waiting_input";
}

/** A follow-up reaches the agent while it runs, waits for approval, or after it finished its turn. */
export function canFollowUp(run: Pick<CloudRun, "status">) {
  return run.status === "running" || run.status === "waiting_approval" || run.status === "completed";
}

/** When the run stops taking follow-ups: its hard end, else 24 hours after it started. */
export function continueUntil(run: Pick<CloudRun, "startedAt"> & Partial<Pick<CloudRun, "hardEndAt">>): Date | null {
  const end = run.hardEndAt ? Date.parse(run.hardEndAt) : Number.NaN;
  if (Number.isFinite(end)) return new Date(end);
  const start = Date.parse(run.startedAt);
  return Number.isFinite(start) ? new Date(start + RUN_HARD_END_MS) : null;
}

export type RunPhase = "queued" | "busy" | "approval" | "question" | "can_continue" | "ended";

/**
 * What the run is doing for a person reading it: queued while the session is
 * prepared, busy while the agent works (a message waits for its current step),
 * waiting on someone, open for follow-ups until its hard end, or ended.
 */
export function runPhase(run: Pick<CloudRun, "status" | "startedAt">, now = Date.now()): RunPhase {
  switch (run.status) {
    case "starting":
      return "queued";
    case "running":
      return "busy";
    case "waiting_approval":
      return "approval";
    case "waiting_input":
      return "question";
    case "completed": {
      const until = continueUntil(run);
      return until && until.getTime() > now ? "can_continue" : "ended";
    }
    default:
      return "ended";
  }
}

const TRIGGERS: Record<CloudRunTrigger, string> = {
  manual: "Started by a person",
  schedule: "Schedule",
  task: "Task",
  page: "Page",
  agent: "Agent",
  event: "Event trigger",
};

export function triggerLabel(trigger: CloudRunTrigger) {
  return TRIGGERS[trigger] ?? trigger;
}

export function agentStatus(agent: Pick<CloudAgent, "status" | "lastError">): { label: string; tone: Tone } {
  if (agent.status === "failed") return { label: "Deploy failed", tone: "err" };
  if (agent.status === "archived") return { label: "Archived", tone: "neutral" };
  if (agent.status === "awaiting_approval") return { label: "Awaiting approval", tone: "warn" };
  return { label: "Ready", tone: "ok" };
}

/** Whether the agent's monthly cap paused it, and why, in words. */
export function agentPause(agent: Pick<CloudAgent, "cap">): string | null {
  if (!agent.cap.pausedAt) return null;
  return agent.cap.pausedReason?.trim() || "It reached its monthly cap.";
}

export function approvalStatus(status: CloudApprovalStatus): { label: string; tone: Tone } {
  switch (status) {
    case "pending":
      return { label: "Waiting for you", tone: "warn" };
    case "approved":
      return { label: "Approved", tone: "ok" };
    case "denied":
      return { label: "Denied", tone: "err" };
    case "expired":
      return { label: "Expired", tone: "neutral" };
    default:
      return { label: status, tone: "neutral" };
  }
}

export function questionStatus(status: CloudQuestionStatus): { label: string; tone: Tone } {
  if (status === "pending") return { label: "Waiting for an answer", tone: "warn" };
  if (status === "answered") return { label: "Answered", tone: "ok" };
  if (status === "expired") return { label: "Expired", tone: "neutral" };
  return { label: status, tone: "neutral" };
}

export function credentialState(credential: CloudCredential): { label: string; tone: Tone } {
  if (credential.status === "active") return { label: "Active", tone: "ok" };
  if (credential.status === "invalid") return { label: "Rejected by Anthropic", tone: "err" };
  return { label: "Not set", tone: "neutral" };
}

// ---------------------------------------------------------------------------
// Money

/** US$ with cents; small amounts keep enough digits to be told apart. */
export function formatUsd(value: number) {
  if (!Number.isFinite(value)) return "US$ 0.00";
  const digits = value > 0 && value < 0.01 ? 4 : 2;
  return `US$ ${value.toFixed(digits)}`;
}

/** R$ the Brazilian way: "R$ 1.234,56". Only for amounts that are in BRL. */
export function formatBrl(value: number) {
  if (!Number.isFinite(value)) return "R$ 0,00";
  const [whole = "0", cents = "00"] = Math.abs(value).toFixed(2).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${value < 0 ? "−" : ""}R$ ${grouped},${cents}`;
}

/** A ledger amount with its sign: "+R$ 50,00", "−R$ 0,42". */
export function formatSignedBrl(value: number) {
  if (!Number.isFinite(value) || value === 0) return formatBrl(0);
  return value > 0 ? `+${formatBrl(value)}` : formatBrl(value);
}

export function billingModeLabel(mode: CloudBillingMode) {
  return mode === "credits" ? "Ravi credits" : "Organization's own key";
}

export type RunCost = {
  /** What the run spent so far at list prices, in US$. */
  spentUsd: string;
  /** The same in R$ when Ravi knows the rate. */
  spentBrl: string | null;
  /** What was taken from the credits, once charged. */
  charged: string | null;
  /** How the run is paid, in one sentence. */
  note: string;
};

/** The estimate (list price, USD and BRL) next to what was actually charged. */
export function runCost(run: Pick<CloudRun, "billingMode" | "chargedBrl" | "costBrl" | "costUsd" | "status">): RunCost {
  const spentUsd = formatUsd(run.costUsd);
  const spentBrl = run.costBrl === null || run.costBrl === undefined ? null : formatBrl(run.costBrl);
  if (run.billingMode === "credits") {
    if (run.chargedBrl !== null && run.chargedBrl !== undefined) {
      return { spentUsd, spentBrl, charged: formatBrl(run.chargedBrl), note: "Taken from the organization's Ravi credits at list price." };
    }
    return {
      spentUsd,
      spentBrl,
      charged: null,
      note: isActiveRun(run) ? "Ravi takes it from the credits when the run ends." : "Not taken from the credits yet.",
    };
  }
  return { spentUsd, spentBrl, charged: null, note: "Billed by the provider to the organization's own key, at list prices." };
}

const CREDIT_KINDS: Record<CloudCreditEntry["kind"], string> = {
  topup: "Top-up",
  run: "Run",
  adjustment: "Adjustment",
  refund: "Refund",
};

export function creditEntryLabel(entry: Pick<CloudCreditEntry, "kind" | "status">): { label: string; status: string; tone: Tone } {
  const label = CREDIT_KINDS[entry.kind] ?? entry.kind;
  if (entry.status === "pending") return { label, status: entry.kind === "topup" ? "Waiting for payment" : "Pending", tone: "warn" };
  if (entry.status === "void") return { label, status: "Void", tone: "neutral" };
  return { label, status: "Posted", tone: "ok" };
}

// ---------------------------------------------------------------------------
// Delivery, workers, triggers, outcomes

const CHANNELS: Record<string, string> = { whatsapp: "WhatsApp", slack: "Slack", telegram: "Telegram", discord: "Discord" };

/** Where a run's result, approvals and questions go, in words. */
export function deliveryText(delivery: CloudDelivery | null | undefined): { label: string; detail: string } {
  if (!delivery || delivery.kind === "none") {
    return { label: "Stays in the Console", detail: "Nobody is messaged. The result, approvals and questions wait here." };
  }
  if (delivery.kind === "page_room") {
    return { label: "The page's chat room", detail: "Ravi posts the result and its cost in the room the run started from." };
  }
  const channel = delivery.chat?.channel ? (CHANNELS[delivery.chat.channel.toLowerCase()] ?? delivery.chat.channel) : null;
  const where = delivery.sessionName ? `the session ${delivery.sessionName}` : "the session that started it";
  return {
    label: channel ? `${channel} chat` : "Chat session",
    detail: `Ravi posts the result, approvals and questions in ${where}${channel ? ` on ${channel}` : ""}.`,
  };
}

export function workerStatus(status: CloudWorker["status"]): { label: string; tone: Tone; hint: string } {
  switch (status) {
    case "online":
      return { label: "Online", tone: "ok", hint: "The machine checked in within the last two minutes." };
    case "offline":
      return { label: "Offline", tone: "err", hint: "Runs can't start until Ravi runs on that machine again." };
    case "waiting_key":
      return { label: "Waiting for its key", tone: "warn", hint: "Type the environment key on that machine with ravi cloud worker key set." };
    case "disabled":
      return { label: "Off", tone: "neutral", hint: "The worker is turned off on that machine." };
    default:
      return { label: status, tone: "neutral", hint: "" };
  }
}

const SOURCES: Record<CloudTriggerSource, { label: string; hint: string }> = {
  bases: { label: "Bases", hint: "Rows, approvals and agent columns of a base" },
  mail: { label: "Mail", hint: "Messages that arrive in a mailbox" },
  meetings: { label: "Meetings", hint: "A meeting ends or its transcript is ready" },
  pages_comments: { label: "Page comments", hint: "Someone comments on a page" },
};

export const TRIGGER_SOURCES = (Object.keys(SOURCES) as CloudTriggerSource[]).map((value) => ({ value, ...SOURCES[value] }));

export function triggerSourceLabel(source: CloudTriggerSource) {
  return SOURCES[source]?.label ?? source;
}

/** The grader's last verdict on the run's rubric. */
export function outcomeResult(result: string | null): { label: string; tone: Tone } {
  switch (result) {
    case null:
    case undefined:
      return { label: "Not checked yet", tone: "neutral" };
    case "satisfied":
      return { label: "Meets the rubric", tone: "ok" };
    case "needs_revision":
      return { label: "Revising", tone: "info" };
    case "max_iterations_reached":
      return { label: "Stopped at the attempt limit", tone: "warn" };
    case "failed":
      return { label: "The check failed", tone: "err" };
    default:
      return { label: humanize(result), tone: "neutral" };
  }
}

const OFFICE: Record<string, string> = { xlsx: "Excel", docx: "Word", pptx: "PowerPoint", pdf: "PDF" };

function list(items: readonly string[]) {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * What an agent can do, in plain sentences, from the manifest the compiler
 * derived. Admins approve exactly this before a non-plain agent runs.
 */
export function manifestLines(manifest: CloudManifest): string[] {
  const lines: string[] = [];
  lines.push(
    manifest.writes === "auto"
      ? "Changes things through Ravi's tools without asking. Publishing pages, messages and email still ask first."
      : "Asks a person before it changes anything through Ravi's tools.",
  );
  if (manifest.raviOps.length) lines.push(`Uses Ravi as the person it acts for: ${list(manifest.raviOps)}.`);
  if (manifest.networking === "unrestricted") lines.push("Reaches any address on the internet.");
  else if (manifest.allowedHosts.length) lines.push(`Reaches only package registries, its tool servers and ${list(manifest.allowedHosts)}.`);
  else lines.push("Reaches only package registries and its tool servers.");
  if (manifest.web.search) lines.push("Searches the web.");
  if (manifest.web.fetch) {
    if (manifest.web.allowedDomains.length) lines.push(`Opens web pages only on ${list(manifest.web.allowedDomains)}.`);
    else if (manifest.web.blockedDomains.length) lines.push(`Opens web pages, except on ${list(manifest.web.blockedDomains)}.`);
    else lines.push("Opens web pages.");
  }
  if (manifest.mcpServers.length) lines.push(`Uses other tool servers: ${list(manifest.mcpServers)}.`);
  if (manifest.secrets.length) lines.push(`Uses the secrets ${list(manifest.secrets)}. Their values never enter its sandbox.`);
  if (manifest.repositories.length) lines.push(`Works on the repositories ${list(manifest.repositories)}.`);
  if (manifest.office.length) lines.push(`Creates and reads ${list(manifest.office.map((name) => OFFICE[name] ?? name))} files.`);
  if (manifest.memory === "agent") lines.push("Remembers across runs, with one memory shared by everyone.");
  if (manifest.memory === "person") lines.push("Remembers across runs, with a separate memory for each person.");
  if (manifest.askHuman) lines.push("Can stop and ask the person it acts for a question.");
  if (manifest.workflows) lines.push("Can split its work across parallel sub-agents.");
  if (manifest.placement === "installation") lines.push("Runs on a machine of this organization, not in the cloud.");
  else if (manifest.provider === "ravi") lines.push("Runs in Ravi's own cloud sandbox.");
  else lines.push("Runs in a cloud sandbox at Anthropic.");
  return lines;
}

// ---------------------------------------------------------------------------
// Time, tokens, sizes

export function formatSeconds(totalSeconds: number) {
  const seconds = Math.max(0, Math.round(totalSeconds));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** Wall time from start to end (or now, while it runs). */
export function runDuration(run: Pick<CloudRun, "startedAt" | "endedAt">, now = Date.now()) {
  const start = Date.parse(run.startedAt);
  const end = run.endedAt ? Date.parse(run.endedAt) : now;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return formatSeconds((end - start) / 1000);
}

export function formatTokens(value: number) {
  if (value < 1000) return String(value);
  if (value < 1_000_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}k`;
  return `${(value / 1_000_000).toFixed(1)}M`;
}

export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ---------------------------------------------------------------------------
// Timeline

/**
 * One line for a run event, for the timeline; `null` when the event has
 * nothing to show. `actorName` names the person behind `user` messages.
 */
export function eventLine(event: CloudRunEvent, actorName?: string): { title: string; body: string | null; tone: Tone } | null {
  switch (event.type) {
    case "message":
      return { title: event.role === "user" ? (actorName ?? "Person") : "Agent", body: event.text ?? null, tone: "neutral" };
    case "tool_call":
      return { title: `Used ${event.tool ?? "a tool"}`, body: event.text ?? null, tone: "neutral" };
    case "tool_result":
      return {
        title: event.status === "error" ? `${event.tool ?? "The tool"} failed` : `${event.tool ?? "The tool"} answered`,
        body: event.text ?? null,
        tone: event.status === "error" ? "warn" : "neutral",
      };
    case "approval": {
      const status = event.status ? approvalWord(event.status) : "asked for approval";
      return { title: `${event.tool ?? "A change"} ${status}`, body: event.text ?? null, tone: event.status === "denied" ? "err" : "warn" };
    }
    case "question":
      if (event.status === "answered") return { title: "Got an answer", body: event.text ?? null, tone: "neutral" };
      if (event.status === "expired") return { title: "Nobody answered in time", body: event.text ?? null, tone: "neutral" };
      return { title: "Asked a question", body: event.text ?? null, tone: "warn" };
    case "outcome": {
      const result = outcomeResult(event.status ?? null);
      return { title: `Rubric check: ${result.label.toLowerCase()}`, body: event.text ?? null, tone: result.tone };
    }
    case "workflow":
      return { title: workflowWord(event.status), body: event.text ?? null, tone: event.status === "failed" ? "err" : "info" };
    case "error":
      if (event.status === "retrying") return { title: "Hit an error and tries again", body: event.text ?? null, tone: "warn" };
      return { title: "Error", body: event.text ?? null, tone: "err" };
    case "status":
      if (!event.status && !event.text) return null;
      return { title: event.status ? statusWord(event.status) : "Status", body: event.text ?? null, tone: "info" };
    default:
      return null;
  }
}

function approvalWord(status: string) {
  if (status === "approved") return "was approved";
  if (status === "denied") return "was denied";
  if (status === "expired") return "expired";
  return "asked for approval";
}

function workflowWord(status: string | undefined) {
  switch (status) {
    case "started":
    case "running":
      return "Started a workflow";
    case "completed":
    case "succeeded":
      return "A workflow finished";
    case "failed":
      return "A workflow failed";
    case "cancelled":
    case "canceled":
      return "A workflow was cancelled";
    default:
      return "Workflow update";
  }
}

/** The provider's session states as the run's events carry them (`<status>[:<stop reason>]`). */
const SESSION_STATUS: Record<string, string> = {
  running: "Working",
  rescheduling: "Retrying",
  terminated: "Session ended",
  idle: "Idle",
  "idle:end_turn": "Finished its turn",
  "idle:requires_action": "Waiting for a person",
  "idle:budget_reached": "Reached its budget",
  "idle:retries_exhausted": "Gave up after retries",
  "idle:refusal": "Declined the request",
};

function statusWord(status: string) {
  if (SESSION_STATUS[status]) return SESSION_STATUS[status]!;
  if (status in RUN_STATUS) return RUN_STATUS[status as CloudRunStatus].label;
  return humanize(status) || "Status";
}

function humanize(value: string) {
  const text = value.replace(/[_-]+/g, " ").trim();
  return text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}` : "";
}

// ---------------------------------------------------------------------------
// Schedules

/** The browser's IANA timezone, for new schedules. */
export function browserTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

const CRON_PRESETS: Record<string, string> = {
  "0 9 * * 1-5": "Weekdays at 09:00",
  "0 9 * * *": "Every day at 09:00",
  "0 * * * *": "Every hour",
  "0 9 * * 1": "Mondays at 09:00",
};

export const SCHEDULE_PRESETS = Object.entries(CRON_PRESETS).map(([cron, label]) => ({ cron, label }));

/** A sentence for the common crons; the expression itself otherwise. */
export function describeCron(cron: string) {
  return CRON_PRESETS[cron.trim().split(/\s+/).join(" ")] ?? cron;
}

/** A budget typed by a person, in US$, or an error to show. Empty means the agent's default. */
export function parseBudgetInput(raw: string): { value: number | null; error: string | null } {
  const text = raw.trim().replace(",", ".");
  if (!text) return { value: null, error: null };
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0.5 || value > 200) return { value: null, error: "A budget from US$ 0.50 to US$ 200." };
  return { value: Math.round(value * 100) / 100, error: null };
}
