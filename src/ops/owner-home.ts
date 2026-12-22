/**
 * The owner's Home, decided in the core without any channel (spec channels/slack/block-kit, "App Home do dono").
 *
 * What the panel has (its tabs, in order, and how long each list is) is data, not code in a renderer, so a later
 * "Personalizar" can store another layout per person without touching how a channel draws it. This module also turns
 * the owner's decisions and threads into the rows the panel lists: the decisions waiting for the owner (oldest first),
 * the last ones the owner answered, and the threads grouped by what they wait for. A channel adapter (Slack today)
 * only renders these rows and routes clicks; it never decides who sees what.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getRaviStateDir } from "../utils/paths.js";
import { logger } from "../utils/logger.js";
import type { Decision } from "../decisions/types.js";

/** The tabs the owner's Home can show. */
export type OwnerHomeTabId = "overview" | "decisions" | "threads" | "machine" | "credentials";

export interface OwnerHomeTab {
  readonly id: OwnerHomeTabId;
  readonly label: string;
}

/** What the panel shows: its tabs in order and how many rows each list carries. */
export interface OwnerHomeLayout {
  readonly tabs: readonly OwnerHomeTab[];
  /** Decisions waiting for the owner shown with buttons; the rest are counted. */
  readonly pendingDecisions: number;
  /** Last decisions the owner answered. */
  readonly answeredDecisions: number;
  /** Last decisions replaced or withdrawn. */
  readonly closedDecisions: number;
  /** Threads listed per group; the rest of the group is counted. */
  readonly threadsPerGroup: number;
}

/** The layout everyone gets today (the "Personalizar" of a later version changes a copy of it per person). */
export const DEFAULT_OWNER_HOME_LAYOUT: OwnerHomeLayout = {
  tabs: [
    { id: "overview", label: "Visão geral" },
    { id: "decisions", label: "Decisões" },
    { id: "threads", label: "Threads" },
    { id: "machine", label: "Máquina" },
    { id: "credentials", label: "Credenciais" },
  ],
  pendingDecisions: 8,
  answeredDecisions: 15,
  closedDecisions: 5,
  threadsPerGroup: 8,
};

export const OWNER_HOME_TAB_IDS: readonly OwnerHomeTabId[] = DEFAULT_OWNER_HOME_LAYOUT.tabs.map((tab) => tab.id);

/** A tab id the layout knows, or null: a value from a click is never trusted as is. */
export function ownerHomeTabId(
  value: unknown,
  layout: OwnerHomeLayout = DEFAULT_OWNER_HOME_LAYOUT,
): OwnerHomeTabId | null {
  return typeof value === "string" && layout.tabs.some((tab) => tab.id === value) ? (value as OwnerHomeTabId) : null;
}

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

export interface OwnerHomeDecisionOption {
  readonly id: string;
  readonly label: string;
  readonly recommended: boolean;
}

export interface OwnerHomeThreadRef {
  readonly title: string;
  readonly link: string | null;
  /**
   * Whether the channel drawing the panel can open this decision's own answer form (its thread card lives there).
   * When false the panel lists the decision without buttons and points to where it was asked.
   */
  readonly answerHere?: boolean;
}

/**
 * What the `thread` lookup of `ownerHomeDecisions` returns for a decision asked in a place this panel does not show
 * (another account or instance of the same channel): the decision is left out of every list and only counted.
 */
export const OWNER_HOME_ELSEWHERE = "elsewhere" as const;

export interface OwnerHomePendingDecision {
  readonly id: string;
  readonly revision: number;
  /** The question: the structured one, or the first line of a free-text ask. */
  readonly question: string;
  /** The structured options; empty for a free-text question (answered through the form). */
  readonly options: readonly OwnerHomeDecisionOption[];
  /** Where it was asked: a thread (with its card) or a task (no card; answered through the task). */
  readonly origin: { readonly type: Decision["origin"]["type"]; readonly id: string };
  readonly thread: OwnerHomeThreadRef | null;
  readonly waitingSince: number;
}

export interface OwnerHomeAnsweredDecision {
  readonly id: string;
  readonly question: string;
  /** The option chosen, or the first line of the written answer. */
  readonly answer: string;
  readonly answeredAt: number;
  readonly thread: OwnerHomeThreadRef | null;
}

export interface OwnerHomeClosedDecision {
  readonly id: string;
  readonly question: string;
  readonly closedAt: number;
}

export interface OwnerHomeDecisions {
  readonly pending: readonly OwnerHomePendingDecision[];
  /** Open decisions of the owner here that the read reached, also those beyond the layout's list. */
  readonly pendingTotal: number;
  /** The read stopped at its cap: `pendingTotal` and `pendingElsewhere` are floors, shown as "N+". */
  readonly pendingCapped: boolean;
  /** Open decisions of the owner asked where this panel does not reach (counted, never shown). */
  readonly pendingElsewhere: number;
  /** The last decisions the owner answered personally (newest first). */
  readonly answered: readonly OwnerHomeAnsweredDecision[];
  readonly closed: readonly OwnerHomeClosedDecision[];
}

/** What separates lines: LF, CRLF, CR, NEL, LS and PS. */
/**
 * What ends a line of a title or a question: LF, CR (so CRLF too: the empty piece between them is skipped), VT, FF,
 * NEL, LS and PS, plus the zero-width space (it renders as nothing, so a "line" after it would read as the same one).
 */
export const OWNER_HOME_LINE_SEPARATORS: readonly string[] = [
  "\n",
  "\r",
  "\u000b",
  "\u000c",
  "\u0085",
  "\u2028",
  "\u2029",
  "\u200b",
];
const LINE_SEPARATORS = new RegExp(OWNER_HOME_LINE_SEPARATORS.map((separator) => escapeRegExp(separator)).join("|"));

function escapeRegExp(text: string): string {
  return [...text].map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
}

/** The first non-empty line of a text, whatever separator ends its lines (`OWNER_HOME_LINE_SEPARATORS`). */
export function firstLine(text: string): string {
  return (
    text
      .split(LINE_SEPARATORS)
      .map((line) => line.trim())
      .find(Boolean) ?? ""
  );
}

/** The question a person reads: the structured one, else the first non-empty line of the ask. */
export function decisionHeadline(decision: Pick<Decision, "ask" | "choice">): string {
  const structured = decision.choice?.question?.trim();
  if (structured) return firstLine(structured);
  return firstLine(decision.ask);
}

function answerText(decision: Decision): string {
  if (decision.answerChoiceId && decision.choice) {
    const option = decision.choice.options.find((entry) => entry.id === decision.answerChoiceId);
    if (option) return firstLine(option.label);
  }
  return firstLine(decision.answer ?? "");
}

/**
 * Whether the owner answered this decision personally: their own message was recorded as its source, or their click
 * on its card (`sourceMessageId`). An answer a session recorded without the owner's message is not theirs.
 */
export function answeredByOwner(decision: Pick<Decision, "status" | "sourceMessageId">): boolean {
  return decision.status === "answered" && Boolean(decision.sourceMessageId);
}

/**
 * The owner's decision rows: open ones owned by this person (oldest first), the last ones the owner answered
 * personally (newest first) and the last replaced ones. Only decisions owned by a person are listed: an agent's or an
 * unassigned question is never offered on the Home. `thread` names the thread a decision came from (a title, never an
 * id), null when it has none, or `OWNER_HOME_ELSEWHERE` when it belongs where this panel does not reach.
 */
export function ownerHomeDecisions(
  input: {
    open: readonly Decision[];
    answered: readonly Decision[];
    closed: readonly Decision[];
    /** Open decisions the reader already left out as asked elsewhere, counted in the same read as `open`. */
    openElsewhere?: number;
    /** The read of open decisions stopped at its cap: every count is then a floor. */
    openCapped?: boolean;
  },
  thread: (decision: Decision) => OwnerHomeThreadRef | null | typeof OWNER_HOME_ELSEWHERE,
  layout: OwnerHomeLayout = DEFAULT_OWNER_HOME_LAYOUT,
): OwnerHomeDecisions {
  const place = (decision: Decision) => {
    const ref = thread(decision);
    return { decision, ref };
  };
  const here = <T extends { ref: OwnerHomeThreadRef | null | typeof OWNER_HOME_ELSEWHERE }>(
    entry: T,
  ): entry is T & { ref: OwnerHomeThreadRef | null } => entry.ref !== OWNER_HOME_ELSEWHERE;
  const human = (decision: Decision) => decision.ownerType === "human";
  const openAll = input.open.filter((decision) => decision.status === "open" && human(decision)).map(place);
  const open = openAll.filter(here);
  open.sort((a, b) => a.decision.askedAt - b.decision.askedAt || a.decision.id.localeCompare(b.decision.id));
  const pending = open.slice(0, layout.pendingDecisions).map(({ decision, ref }) => {
    const recommended = decision.choice?.recommendation?.optionId ?? null;
    return {
      id: decision.id,
      revision: decision.revision,
      question: decisionHeadline(decision),
      options: (decision.choice?.options ?? []).map((option) => ({
        id: option.id,
        label: option.label,
        recommended: option.id === recommended,
      })),
      origin: { type: decision.origin.type, id: decision.origin.id },
      thread: ref,
      waitingSince: decision.revisedAt || decision.askedAt,
    };
  });
  const answered = input.answered
    .filter((decision) => answeredByOwner(decision) && human(decision))
    .map(place)
    .filter(here)
    .slice(0, layout.answeredDecisions)
    .map(({ decision, ref }) => ({
      id: decision.id,
      question: decisionHeadline(decision),
      answer: answerText(decision),
      answeredAt: decision.answeredAt ?? decision.updatedAt,
      thread: ref,
    }));
  const closed = input.closed
    .filter((decision) => decision.status === "superseded" && human(decision))
    .map(place)
    .filter(here)
    .slice(0, layout.closedDecisions)
    .map(({ decision }) => ({ id: decision.id, question: decisionHeadline(decision), closedAt: decision.updatedAt }));
  const movedElsewhere = openAll.length - open.length;
  return {
    pending,
    // Counted from the rows themselves: the list and its count always come from the same read.
    pendingTotal: open.length,
    pendingElsewhere: (input.openElsewhere ?? 0) + movedElsewhere,
    pendingCapped: input.openCapped === true,
    answered,
    closed,
  };
}

// ---------------------------------------------------------------------------
// Threads
// ---------------------------------------------------------------------------

/** The groups of the Threads tab, in the order they are shown. */
export type OwnerHomeThreadGroupId = "attention" | "decision" | "review" | "running" | "waiting" | "idle";

export const OWNER_HOME_THREAD_GROUPS: readonly { id: OwnerHomeThreadGroupId; label: string }[] = [
  { id: "attention", label: "Precisa de atenção" },
  { id: "decision", label: "Esperando decisão" },
  { id: "review", label: "Esperando CI, revisão ou merge" },
  { id: "running", label: "Rodando" },
  { id: "waiting", label: "Esperando outra coisa" },
  { id: "idle", label: "Paradas" },
];

export interface OwnerHomeThreadInput {
  readonly title: string;
  /** `running`, `waiting`, `attention`, `idle`, `interrupted`. */
  readonly state: string;
  readonly waitKind?: string | null;
  readonly waitRef?: string | null;
  readonly openDecisions?: number;
  readonly since: number;
  readonly link?: string | null;
}

export interface OwnerHomeThreadRow {
  readonly title: string;
  readonly since: number;
  readonly link: string | null;
  /** The PR the thread waits on, when its wait names one (`owner/repo#123`). */
  readonly pr: string | null;
}

export interface OwnerHomeThreadGroup {
  readonly id: OwnerHomeThreadGroupId;
  readonly label: string;
  readonly total: number;
  readonly rows: readonly OwnerHomeThreadRow[];
}

const REVIEW_WAITS = new Set(["ci", "review", "merge"]);

export function ownerHomeThreadGroupOf(thread: OwnerHomeThreadInput): OwnerHomeThreadGroupId {
  if (thread.state === "attention" || thread.state === "interrupted") return "attention";
  if (thread.state === "running") return "running";
  if ((thread.openDecisions ?? 0) > 0 || thread.waitKind === "decision") return "decision";
  if (thread.waitKind && REVIEW_WAITS.has(thread.waitKind)) return "review";
  if (thread.state === "waiting") return "waiting";
  return "idle";
}

function prOf(ref: string | null | undefined): string | null {
  const match = ref?.match(/(?:^|[\s(])([\w.-]+\/[\w.-]+)?#(\d{1,7})\b/);
  return match ? `#${match[2]}` : null;
}

/** The threads grouped by what they wait for, each group oldest first, cut to the layout's size. */
export function ownerHomeThreadGroups(
  threads: readonly OwnerHomeThreadInput[],
  layout: OwnerHomeLayout = DEFAULT_OWNER_HOME_LAYOUT,
): OwnerHomeThreadGroup[] {
  const byGroup = new Map<OwnerHomeThreadGroupId, OwnerHomeThreadInput[]>();
  for (const thread of threads) {
    const group = ownerHomeThreadGroupOf(thread);
    byGroup.set(group, [...(byGroup.get(group) ?? []), thread]);
  }
  return OWNER_HOME_THREAD_GROUPS.filter((group) => byGroup.has(group.id)).map((group) => {
    const list = [...(byGroup.get(group.id) ?? [])].sort((a, b) => a.since - b.since);
    return {
      id: group.id,
      label: group.label,
      total: list.length,
      rows: list.slice(0, layout.threadsPerGroup).map((thread) => ({
        title: thread.title,
        since: thread.since,
        link: thread.link ?? null,
        pr: prOf(thread.waitRef),
      })),
    };
  });
}

/**
 * A thread's title for a list: the first non-empty line of its recorded request (whatever ends it), without the leading
 * label in capitals and the parenthesis that briefs open with ("CORREÇÃO (core ravi, Opus…). Pedido do Luís…" becomes
 * "Correção · Pedido do Luís…"), cut to `max` characters. Nothing past that line ever enters it; a request with no
 * line at all gives the fallback.
 */
export function ownerHomeThreadTitle(raw: string | null | undefined, fallback: string, max = 60): string {
  // The first non-empty line, after trimming, whatever ends it; none at all gives the fallback (the session name).
  const line = firstLine(raw ?? "").replace(/\s+/g, " ");
  let title = line || fallback;
  // The label is words in capitals (no digits nor signs but `+ & / -`), always followed by its parenthesis.
  const match = title.match(/^([\p{Lu}][\p{Lu}\s+&/-]{2,59}?)\s*(\([^)]{0,120}\))[.:]?\s+(.+)$/u);
  if (match) {
    const tag = match[1].replace(/[\s+&/-]+$/u, "").toLocaleLowerCase("pt-BR");
    title = `${tag.charAt(0).toLocaleUpperCase("pt-BR")}${tag.slice(1)} · ${match[3]}`;
  }
  return cut(title, max);
}

function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let kept = "";
  for (const char of text) {
    if (kept.length + char.length > max - 1) break;
    kept += char;
  }
  return `${kept.trimEnd()}…`;
}

// ---------------------------------------------------------------------------
// The tab each person has open
// ---------------------------------------------------------------------------

const log = logger.child("ops:owner-home");

/** The tab each person of a channel account has open (keyed by the channel's user id): a small file in the state dir. */
export function ownerHomeTabsFile(accountId: string): string {
  const safe = accountId.replace(/[^A-Za-z0-9._-]/g, "_") || "default";
  return path.join(getRaviStateDir(), "owner-home", `${safe}.tabs.json`);
}

/** The open tab of this user; the first tab when none is stored or the file is unreadable. */
export function readOwnerHomeTab(
  accountId: string,
  userId: string,
  layout: OwnerHomeLayout = DEFAULT_OWNER_HOME_LAYOUT,
): OwnerHomeTabId {
  const fallback = layout.tabs[0]?.id ?? "overview";
  const file = ownerHomeTabsFile(accountId);
  if (!existsSync(file)) return fallback;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    const value =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)[userId]
        : undefined;
    return ownerHomeTabId(value, layout) ?? fallback;
  } catch (error) {
    log.warn("Owner Home tabs file unreadable; showing the first tab", {
      accountId,
      error: error instanceof Error ? error.message : String(error),
    });
    return fallback;
  }
}

/** Stores the open tab of this user; a tab the layout does not know is refused (false) and nothing is written. */
export function writeOwnerHomeTab(
  accountId: string,
  userId: string,
  tab: unknown,
  layout: OwnerHomeLayout = DEFAULT_OWNER_HOME_LAYOUT,
): boolean {
  const id = ownerHomeTabId(tab, layout);
  // The channel validates its own user ids; the store only refuses what could not be a plain key.
  if (!id || !/^[A-Za-z0-9._:-]{1,64}$/.test(userId) || userId === "__proto__") return false;
  const file = ownerHomeTabsFile(accountId);
  let current: Record<string, string> = {};
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value === "string" && ownerHomeTabId(value, layout)) current[key] = value;
        }
      }
    } catch {
      // no-cause: An unreadable tabs file is rewritten from scratch; the next read logs the warning.
      current = {};
    }
  }
  current[userId] = id;
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(current), { mode: 0o600 });
  renameSync(temp, file);
  return true;
}
