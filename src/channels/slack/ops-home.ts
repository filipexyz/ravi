/**
 * Owner operations Home (spec channels/slack/block-kit, "App Home do dono").
 *
 * The App Home is visible to anyone in the workspace who opens the tab, so the operations panel is published only to
 * the installation owner (a Slack user whose platform identity is the owner contact of the installation). Everyone
 * else keeps the default Home. The panel renders a channel-neutral `OpsHealthSnapshot` plus the owner's open threads;
 * it is rebuilt every time the owner opens the tab or taps "Atualizar", so it is never a blank, loading screen: a
 * section that could not be measured says so.
 */

import { displayRuntimeCredentialLabel } from "../../runtime/credential-label.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getRaviStateDir } from "../../utils/paths.js";
import { logger } from "../../utils/logger.js";
import { credentialIsUsable, formatAge, formatBytes, type OpsHealthSnapshot } from "../../ops/health-snapshot.js";
import { SLACK_HOME_VIEW_MAX_BLOCKS, type SlackHomeView } from "./app-home.js";
import type { SlackSocketEnvelope } from "./types.js";
import { isBridgeSessionRef } from "../../bridge/isolation.js";
import {
  DEFAULT_OWNER_HOME_LAYOUT,
  ownerHomeTabId,
  ownerHomeThreadGroups,
  ownerHomeThreadTitle,
  type OwnerHomeDecisions,
  type OwnerHomeLayout,
  type OwnerHomeTabId,
  type OwnerHomeThreadRef,
} from "../../ops/owner-home.js";

/** `private_metadata` prefix of the owner's operations Home. */
export const SLACK_OPS_HOME_METADATA_PREFIX = "ravi.home.ops.v1:";
/** Action id of the refresh button. */
export const SLACK_OPS_HOME_REFRESH_ACTION_ID = "ravi_home_refresh";
/** Prefix of the action id of each tab button (`ravi_home_tab_<tab>`); the value is the tab id. */
export const SLACK_OPS_HOME_TAB_ACTION_PREFIX = "ravi_home_tab_";
/**
 * Prefix of the action id of each decision button on the Home (`ravi_home_decision_<n>`); the value is
 * `<decision id>:<revision>` or `<decision id>:<revision>:<option id>`. A click only opens the decision's own answer
 * form (the same one its thread card opens), never records an answer by itself.
 */
export const SLACK_OPS_HOME_DECISION_ACTION_PREFIX = "ravi_home_decision_";
/** Thread records read per Home; at this many the count is shown as a floor ("500+"). */
export const SLACK_OPS_HOME_THREAD_READ_LIMIT = 500;

const SECTION_TEXT_MAX = 2900;
/** Elements one Block Kit `actions` block holds. */
const SLACK_ACTIONS_MAX_ELEMENTS = 25;

export interface SlackOpsHomeThread {
  title: string;
  /** `running`, `waiting`, `attention`, `idle`, `interrupted`. */
  state: string;
  /** What it waits for (ci, review, merge, decision, ...), when waiting. */
  waitKind?: string | null;
  /** What the wait names (a PR, a SHA), when waiting. */
  waitRef?: string | null;
  /** Open decisions of the thread. */
  openDecisions?: number;
  /** Since when it is in this state. */
  since: number;
  link?: string | null;
}

export interface SlackOpsHomeInput {
  snapshot: OpsHealthSnapshot;
  threads: SlackOpsHomeThread[] | null;
  threadsError?: string | null;
  /** The read hit its limit: there may be more threads than counted. */
  threadsTruncated?: boolean;
  agentName?: string;
  /** IANA zone used to print the clock; defaults to America/Sao_Paulo. */
  timeZone?: string;
  /** The tab shown; the layout's first tab when absent. */
  tab?: OwnerHomeTabId;
  /** The owner's decisions; null when they could not be read (the tab says so, never "none"). */
  decisions?: OwnerHomeDecisions | null;
  /** Why the decisions could not be read, when they could not. */
  decisionsError?: string | null;
  layout?: OwnerHomeLayout;
}

export function buildSlackOpsHomeView(input: SlackOpsHomeInput): SlackHomeView {
  const { snapshot } = input;
  const timeZone = input.timeZone ?? "America/Sao_Paulo";
  const layout = input.layout ?? DEFAULT_OWNER_HOME_LAYOUT;
  const tab = ownerHomeTabId(input.tab, layout) ?? layout.tabs[0]?.id ?? "overview";
  const decisions = input.decisions === undefined ? null : input.decisions;
  const blocks: Record<string, unknown>[] = [];

  blocks.push({
    type: "header",
    block_id: "ravi_ops_title",
    text: { type: "plain_text", text: cut(`${input.agentName ?? "Ravi"} · painel`, 150), emoji: true },
  });
  blocks.push(navBlock(layout, tab, decisions, input.threads, input.threadsTruncated === true));
  blocks.push({
    type: "context",
    block_id: "ravi_ops_taken_at",
    elements: [
      {
        type: "mrkdwn",
        text: `Atualizado às ${clock(snapshot.takenAt, timeZone)} · só você vê este painel`,
      },
    ],
  });
  blocks.push({
    type: "actions",
    block_id: "ravi_ops_actions",
    elements: [
      {
        type: "button",
        action_id: SLACK_OPS_HOME_REFRESH_ACTION_ID,
        text: { type: "plain_text", text: "Atualizar", emoji: true },
        value: "refresh",
      },
    ],
  });
  blocks.push({ type: "divider", block_id: "ravi_ops_divider_nav" });

  if (tab === "decisions") blocks.push(...decisionsBlocks(decisions, input.decisionsError ?? null, snapshot.takenAt));
  else if (tab === "threads")
    blocks.push(
      ...threadsBlocks(
        input.threads,
        input.threadsError ?? null,
        snapshot.takenAt,
        input.threadsTruncated === true,
        layout,
      ),
    );
  else if (tab === "machine") {
    blocks.push(section("ravi_ops_machine", machineText(snapshot)));
    blocks.push({ type: "divider", block_id: "ravi_ops_divider_queue" });
    blocks.push(section("ravi_ops_queue", queueText(snapshot)));
  } else if (tab === "credentials") blocks.push(section("ravi_ops_credentials", credentialsText(snapshot, timeZone)));
  else blocks.push(...overviewBlocks(input, decisions, layout));

  const bounded = blocks.slice(0, SLACK_HOME_VIEW_MAX_BLOCKS);
  // The owner's panel is always published (the clock line changes on every reading); the fingerprint only tells it
  // apart from the default Home in `private_metadata`.
  const fingerprint = createHash("sha256").update(JSON.stringify(bounded)).digest("hex").slice(0, 16);
  return { type: "home", private_metadata: `${SLACK_OPS_HOME_METADATA_PREFIX}${fingerprint}`, blocks: bounded };
}

function navBlock(
  layout: OwnerHomeLayout,
  active: OwnerHomeTabId,
  decisions: OwnerHomeDecisions | null,
  threads: SlackOpsHomeThread[] | null,
  threadsTruncated: boolean,
): Record<string, unknown> {
  const count = (id: OwnerHomeTabId): string => {
    if (id === "decisions" && decisions) return ` (${pendingCount(decisions)})`;
    // A read that hit its page limit is a floor, never an exact count.
    if (id === "threads" && threads) return ` (${threads.length}${threadsTruncated ? "+" : ""})`;
    return "";
  };
  return {
    type: "actions",
    block_id: "ravi_ops_nav",
    elements: layout.tabs.map((entry) => ({
      type: "button",
      action_id: `${SLACK_OPS_HOME_TAB_ACTION_PREFIX}${entry.id}`,
      text: { type: "plain_text", text: cut(`${entry.label}${count(entry.id)}`, 75), emoji: true },
      value: entry.id,
      ...(entry.id === active ? { style: "primary" } : {}),
    })),
  };
}

function overviewBlocks(
  input: SlackOpsHomeInput,
  decisions: OwnerHomeDecisions | null,
  layout: OwnerHomeLayout,
): Record<string, unknown>[] {
  const { snapshot } = input;
  const machine = snapshot.machine;
  const attention = input.threads
    ? (ownerHomeThreadGroups(input.threads, layout).find((group) => group.id === "attention")?.total ?? 0)
    : null;
  const credentials = snapshot.credentials;
  const usable = credentials ? credentials.filter((credential) => credentialIsUsable(credential.status)).length : null;
  const field = (text: string) => ({ type: "mrkdwn", text: cut(text, 1900) });
  const blocks: Record<string, unknown>[] = [section("ravi_ops_alerts", alertsText(snapshot))];
  blocks.push({
    type: "section",
    block_id: "ravi_ops_overview",
    fields: [
      field(
        decisions
          ? `*Decisões esperando você*\n${decisions.pendingTotal === 0 ? "✅ nenhuma" : `🟡 ${pendingCount(decisions)}`}`
          : "*Decisões esperando você*\n_indisponível agora_",
      ),
      field(
        attention === null
          ? "*Threads que precisam de atenção*\n_indisponível agora_"
          : `*Threads que precisam de atenção*\n${attention === 0 ? "✅ nenhuma" : `🔴 ${attention}`}`,
      ),
      field(
        machine
          ? `*Disco e carga*\n${machine.diskFreeBytes === null ? "disco não medido" : `${formatBytes(machine.diskFreeBytes)} livres`} · carga ${machine.load1.toFixed(1)}`
          : "*Disco e carga*\n_indisponível agora_",
      ),
      field(
        credentials && usable !== null
          ? `*Credenciais*\n${usable === credentials.length ? "✅" : "🟡"} ${usable} de ${credentials.length} disponíveis`
          : "*Credenciais*\n_indisponível agora_",
      ),
    ],
  });
  blocks.push({
    type: "actions",
    block_id: "ravi_ops_overview_go",
    elements: [
      {
        type: "button",
        action_id: `${SLACK_OPS_HOME_TAB_ACTION_PREFIX}decisions`,
        text: { type: "plain_text", text: "Ver decisões", emoji: true },
        value: "decisions",
      },
      {
        type: "button",
        action_id: `${SLACK_OPS_HOME_TAB_ACTION_PREFIX}threads`,
        text: { type: "plain_text", text: "Ver threads", emoji: true },
        value: "threads",
      },
    ],
  });
  return blocks;
}

function threadRefText(thread: OwnerHomeThreadRef | null): string {
  if (!thread) return "_thread desconhecida_";
  const title = escape(cut(agentText(thread.title), 60));
  return thread.link && /^slack:\/\//.test(thread.link) ? `<${thread.link}|${title}>` : title;
}

function decisionsBlocks(
  decisions: OwnerHomeDecisions | null,
  error: string | null,
  now: number,
): Record<string, unknown>[] {
  if (!decisions) {
    return [
      section(
        "ravi_ops_decisions",
        `*Decisões*\n_Não li as decisões agora${error ? `: ${escape(cut(error, 200))}` : ""}._`,
      ),
    ];
  }
  const blocks: Record<string, unknown>[] = [];
  blocks.push({
    type: "header",
    block_id: "ravi_ops_decisions_pending_title",
    text: { type: "plain_text", text: `🟡 Precisa de você (${pendingCount(decisions)})`, emoji: true },
  });
  if (decisions.pending.length === 0) {
    blocks.push(section("ravi_ops_decisions_pending_empty", "Nada esperando você agora. 🎉"));
  }
  decisions.pending.forEach((decision, index) => {
    // The question is agent text: plain text, so no mention, link or markup in it is ever rendered.
    blocks.push(plainSection(`ravi_ops_decision_${index}`, cut(agentText(decision.question), 280)));
    const where = decision.origin.type === "task" ? "_pergunta de uma tarefa_" : threadRefText(decision.thread);
    blocks.push(
      context(`ravi_ops_decision_${index}_where`, `${where} · esperando há ${shortAge(now - decision.waitingSince)}`),
    );
    if (decision.origin.type === "task") {
      // A task has no card: its decision is answered where tasks are, never from a button here.
      blocks.push(
        context(
          `ravi_ops_decision_${index}_elsewhere`,
          `_Responda pela tarefa: \`ravi decisions answer ${escape(decision.id)}\`._`,
        ),
      );
      return;
    }
    if (decision.thread?.answerHere !== true) {
      blocks.push(
        context(`ravi_ops_decision_${index}_elsewhere`, "_Responda no cartão da thread onde ela foi feita._"),
      );
      return;
    }
    const value = `${decision.id}:${decision.revision}`;
    // One button per option (a question has at most six) and "Outra resposta…"; an actions block holds 25.
    const options = decision.options.length <= SLACK_ACTIONS_MAX_ELEMENTS - 1 ? decision.options : [];
    const elements: Record<string, unknown>[] = options.map((option, optionIndex) => ({
      type: "button",
      action_id: `${SLACK_OPS_HOME_DECISION_ACTION_PREFIX}${optionIndex}`,
      text: { type: "plain_text", text: cut(`${option.recommended ? "⭐ " : ""}${option.label}`, 75), emoji: true },
      value: `${value}:${option.id}`,
      ...(option.recommended ? { style: "primary" } : {}),
    }));
    elements.push({
      type: "button",
      action_id: `${SLACK_OPS_HOME_DECISION_ACTION_PREFIX}form`,
      text: { type: "plain_text", text: options.length ? "Outra resposta…" : "Responder…", emoji: true },
      value,
    });
    blocks.push({ type: "actions", block_id: `ravi_ops_decision_${index}_actions`, elements });
  });
  if (decisions.pendingElsewhere > 0) {
    blocks.push(
      context(
        "ravi_ops_decisions_elsewhere",
        `_Mais ${decisions.pendingElsewhere}${decisions.pendingCapped ? "+" : ""} esperando você em outro workspace do Slack: responda por lá._`,
      ),
    );
  }
  if (decisions.pendingTotal > decisions.pending.length) {
    blocks.push(
      context(
        "ravi_ops_decisions_more",
        `_e mais ${decisions.pendingTotal - decisions.pending.length}${decisions.pendingCapped ? "+" : ""}; responda as primeiras ou abra no cartão da thread._`,
      ),
    );
  }
  blocks.push({ type: "divider", block_id: "ravi_ops_divider_answered" });
  blocks.push({
    type: "header",
    block_id: "ravi_ops_decisions_answered_title",
    text: {
      type: "plain_text",
      text: decisions.answered.length
        ? `✅ Decididas por você (últimas ${decisions.answered.length})`
        : "✅ Decididas por você",
      emoji: true,
    },
  });
  if (decisions.answered.length === 0) blocks.push(section("ravi_ops_decisions_answered", "_Nenhuma ainda._"));
  decisions.answered.forEach((decision, index) => {
    blocks.push(
      plainSection(
        `ravi_ops_answered_${index}`,
        `${cut(agentText(decision.question), 140)}\n→ ${cut(agentText(decision.answer) || "(sem texto)", 140)}`,
      ),
    );
    blocks.push(
      context(
        `ravi_ops_answered_${index}_where`,
        `há ${shortAge(now - decision.answeredAt)} · ${threadRefText(decision.thread)}`,
      ),
    );
  });
  if (decisions.closed.length) {
    blocks.push(
      context(
        "ravi_ops_decisions_closed",
        `Substituídas ou retiradas: ${decisions.closed
          .map(
            (decision) => `${escape(cut(agentText(decision.question), 50))} (há ${shortAge(now - decision.closedAt)})`,
          )
          .join(" · ")}`,
      ),
    );
  }
  return blocks;
}

function threadsBlocks(
  threads: SlackOpsHomeThread[] | null,
  error: string | null,
  now: number,
  truncated: boolean,
  layout: OwnerHomeLayout,
): Record<string, unknown>[] {
  if (!threads)
    return [
      section(
        "ravi_ops_threads",
        `*Threads abertas*\n_Não li as threads agora${error ? `: ${escape(cut(error, 200))}` : ""}._`,
      ),
    ];
  const truncatedNote = context(
    "ravi_ops_threads_truncated",
    "_Há mais threads do que as lidas agora; a lista toda em `ravi sessions threads`._",
  );
  if (threads.length === 0)
    return [
      section("ravi_ops_threads", "*Threads abertas*\nNenhuma thread aberta."),
      ...(truncated ? [truncatedNote] : []),
    ];
  const icon: Record<string, string> = {
    attention: "🔴",
    decision: "🟡",
    review: "🔵",
    running: "🟢",
    waiting: "⚪",
    idle: "⚫",
  };
  const blocks: Record<string, unknown>[] = [];
  for (const group of ownerHomeThreadGroups(threads, layout)) {
    blocks.push({
      type: "header",
      block_id: `ravi_ops_threads_${group.id}_title`,
      text: { type: "plain_text", text: `${icon[group.id] ?? ""} ${group.label} (${group.total})`.trim(), emoji: true },
    });
    const lines = group.rows.map((row) => {
      const title = escape(cut(agentText(row.title), 60));
      const titleText = row.link && /^slack:\/\//.test(row.link) ? `<${row.link}|${title}>` : title;
      return `• ${titleText} · há ${shortAge(now - row.since)}${row.pr ? ` · PR ${escape(row.pr)}` : ""}`;
    });
    if (group.total > group.rows.length) lines.push(`_e mais ${group.total - group.rows.length}_`);
    // Whole lines per section: a section never cuts a line (or a link) in the middle.
    linesInSections(lines).forEach((text, part) => {
      blocks.push(section(part === 0 ? `ravi_ops_threads_${group.id}` : `ravi_ops_threads_${group.id}_${part}`, text));
    });
  }
  if (truncated) blocks.push(truncatedNote);
  return blocks;
}

/** Joins lines into texts of at most `SECTION_TEXT_MAX` characters, never splitting a line. */
function linesInSections(lines: readonly string[]): string[] {
  const texts: string[] = [];
  let current = "";
  for (const line of lines) {
    const bounded = cut(line, SECTION_TEXT_MAX);
    if (current && current.length + 1 + bounded.length > SECTION_TEXT_MAX) {
      texts.push(current);
      current = bounded;
    } else current = current ? `${current}\n${bounded}` : bounded;
  }
  if (current) texts.push(current);
  return texts;
}

/** The count of open decisions as the read saw it: "N", or "N+" when the read stopped at its cap. */
function pendingCount(decisions: OwnerHomeDecisions): string {
  return `${decisions.pendingTotal}${decisions.pendingCapped ? "+" : ""}`;
}

function plainSection(blockId: string, text: string): Record<string, unknown> {
  return {
    type: "section",
    block_id: blockId,
    text: { type: "plain_text", text: cut(text, SECTION_TEXT_MAX), emoji: true },
  };
}

/**
 * Text an agent wrote (a title, a question, an answer), made safe to print: control characters and line breaks become
 * spaces (one row never turns into several), and runs of spaces collapse. In mrkdwn it still goes through `escape`, which
 * turns `<@U…>`, `<!channel>` and `<url|text>` into literal text.
 */
function agentText(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function context(blockId: string, text: string): Record<string, unknown> {
  return { type: "context", block_id: blockId, elements: [{ type: "mrkdwn", text: cut(text, SECTION_TEXT_MAX) }] };
}

/** "5 min", "3 h", "4 d". */
function shortAge(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.floor(hours / 24)} d`;
}

function alertsText(snapshot: OpsHealthSnapshot): string {
  const lines = ["*Atenção*"];
  if (snapshot.alerts.length === 0 && snapshot.errors.length === 0) {
    lines.push("Nada fora do normal agora.");
  }
  for (const alert of snapshot.alerts) lines.push(`• ${escape(alert)}`);
  for (const error of snapshot.errors) {
    lines.push(`• Não consegui medir *${sectionName(error.section)}*: ${escape(cut(error.message, 200))}`);
  }
  return lines.join("\n");
}

function machineText(snapshot: OpsHealthSnapshot): string {
  const machine = snapshot.machine;
  if (!machine) return "*Máquina*\n_Não medida agora (ver Atenção)._";
  const memUsed = machine.memTotalBytes - machine.memFreeBytes;
  const disk =
    machine.diskFreeBytes === null
      ? "não medido (diretório de estado indisponível)"
      : `${formatBytes(machine.diskFreeBytes)} livres${
          machine.diskTotalBytes ? ` de ${formatBytes(machine.diskTotalBytes)}` : ""
        }`;
  return [
    "*Máquina*",
    `• Carga: ${machine.load1.toFixed(1)} / ${machine.load5.toFixed(1)} / ${machine.load15.toFixed(1)} (1/5/15 min) em ${machine.cores} núcleos`,
    `• Memória: ${formatBytes(memUsed)} em uso de ${formatBytes(machine.memTotalBytes)} (${formatBytes(machine.memFreeBytes)} livres)`,
    `• Disco: ${disk}`,
    `• Ligada há ${formatAge(machine.uptimeSeconds * 1000)}`,
  ].join("\n");
}

function queueText(snapshot: OpsHealthSnapshot): string {
  const queue = snapshot.queue;
  if (!queue) return "*Fila de vagas*\n_Não medida agora (ver Atenção)._";
  const lines = ["*Fila de vagas*"];
  if (queue.total === 0) {
    lines.push("Ninguém esperando vaga de runtime agora.");
  } else {
    lines.push(
      `${queue.total} ${queue.total === 1 ? "sessão esperando" : "sessões esperando"} vaga (retomam sozinhas a cada 60 s):`,
    );
    for (const item of queue.waiting) {
      lines.push(`• \`${escape(cut(item.sessionName, 60))}\` há ${formatAge(snapshot.takenAt - item.savedAt)}`);
    }
    if (queue.total > queue.waiting.length) lines.push(`_e mais ${queue.total - queue.waiting.length}_`);
  }
  if (queue.lastCapacity) {
    lines.push(
      `_Na última recusa: ${queue.lastCapacity.active} de ${queue.lastCapacity.max} vagas em uso (${queue.lastCapacity.backgroundLimit} de fundo), há ${formatAge(snapshot.takenAt - queue.lastCapacity.at)}._`,
    );
  }
  return lines.join("\n");
}

function credentialsText(snapshot: OpsHealthSnapshot, timeZone: string): string {
  const credentials = snapshot.credentials;
  if (!credentials) return "*Credenciais*\n_Não medidas agora (ver Atenção)._";
  if (credentials.length === 0) return "*Credenciais*\nNenhuma credencial habilitada.";
  const byProvider = new Map<string, typeof credentials>();
  for (const credential of credentials) {
    byProvider.set(credential.provider, [...(byProvider.get(credential.provider) ?? []), credential]);
  }
  const lines = ["*Credenciais*"];
  for (const [provider, list] of [...byProvider].sort(([a], [b]) => a.localeCompare(b))) {
    const usable = list.filter((credential) => credentialIsUsable(credential.status)).length;
    const returning = list
      .filter((credential) => !credentialIsUsable(credential.status) && credential.returnsAt)
      .sort((a, b) => (a.returnsAt ?? 0) - (b.returnsAt ?? 0))
      .map(
        (credential) =>
          `${escape(displayRuntimeCredentialLabel(credential.label))} volta ${dayClock(credential.returnsAt ?? 0, timeZone)}`,
      );
    lines.push(
      `• ${escape(provider)}: ${usable} de ${list.length} disponíveis${returning.length ? `; ${returning.join(", ")}` : ""}`,
    );
  }
  return lines.join("\n");
}

function section(blockId: string, text: string): Record<string, unknown> {
  return { type: "section", block_id: blockId, text: { type: "mrkdwn", text: cut(text, SECTION_TEXT_MAX) } };
}

function sectionName(section: string): string {
  return section === "machine" ? "a máquina" : section === "queue" ? "a fila" : "as credenciais";
}

function clock(at: number, timeZone: string): string {
  return new Intl.DateTimeFormat("pt-BR", { timeZone, hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(
    at,
  );
}

function dayClock(at: number, timeZone: string): string {
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone,
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(at);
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

function escape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** A Home envelope's clicked action, its user and team, or null: only `block_actions` on a Home view count. */
function homeAction(
  envelope: SlackSocketEnvelope,
  matches: (actionId: string) => boolean,
): { action: Record<string, unknown>; payload: Record<string, unknown>; userId: string; teamId?: string } | null {
  if (envelope.type !== "interactive") return null;
  const payload = record(envelope.payload);
  if (payload?.type !== "block_actions") return null;
  if (record(payload.view)?.type !== "home") return null;
  const actions = Array.isArray(payload.actions) ? payload.actions : [];
  const action = actions.map(record).find((entry) => typeof entry?.action_id === "string" && matches(entry.action_id));
  if (!action) return null;
  const userId = record(payload.user)?.id;
  if (typeof userId !== "string" || !/^[UW][A-Z0-9]{2,31}$/.test(userId)) return null;
  const teamId = record(payload.team)?.id ?? record(payload.user)?.team_id;
  return { action, payload, userId, ...(typeof teamId === "string" && teamId ? { teamId } : {}) };
}

/**
 * A tab button on the owner's Home: who clicked and which tab, or null for any other envelope (an unknown tab too).
 * Whether that person is the owner is decided by the runner before the tab is saved.
 */
export function slackOpsHomeTabFromEnvelope(
  envelope: SlackSocketEnvelope,
): { userId: string; teamId?: string; tab: OwnerHomeTabId | null } | null {
  const found = homeAction(envelope, (id) => id.startsWith(SLACK_OPS_HOME_TAB_ACTION_PREFIX));
  if (!found) return null;
  // A tab button the layout does not know, or whose value is not its own, still belongs to the Home: `tab` is null
  // (nothing is saved) and the click is never handed to an agent.
  const known = ownerHomeTabId(found.action.value);
  const tab = known && found.action.action_id === `${SLACK_OPS_HOME_TAB_ACTION_PREFIX}${known}` ? known : null;
  return { userId: found.userId, ...(found.teamId ? { teamId: found.teamId } : {}), tab };
}

/** A decision button on the owner's Home: the decision, its revision and the option it names, or null. */
export function slackOpsHomeDecisionFromEnvelope(envelope: SlackSocketEnvelope): {
  userId: string;
  teamId?: string;
  triggerId: string;
  decisionId: string;
  revision: number;
  optionId: string | null;
} | null {
  const found = homeAction(envelope, (id) => id.startsWith(SLACK_OPS_HOME_DECISION_ACTION_PREFIX));
  if (!found) return null;
  const value = typeof found.action.value === "string" ? found.action.value : "";
  const match = /^(dec_[A-Za-z0-9_-]{1,64}):([1-9][0-9]{0,8})(?::([a-z0-9][a-z0-9_-]{0,31}))?$/.exec(value);
  const triggerId = typeof found.payload.trigger_id === "string" ? found.payload.trigger_id.trim() : "";
  if (!match || !triggerId) return null;
  return {
    userId: found.userId,
    ...(found.teamId ? { teamId: found.teamId } : {}),
    triggerId,
    decisionId: match[1]!,
    revision: Number(match[2]),
    optionId: match[3] ?? null,
  };
}

/** True for a click on a decision button of the Home: the runner opens the form within Slack's three seconds. */
export function isSlackOpsHomeDecisionEnvelope(envelope: SlackSocketEnvelope): boolean {
  return homeAction(envelope, (id) => id.startsWith(SLACK_OPS_HOME_DECISION_ACTION_PREFIX)) !== null;
}

/**
 * The owner's tap on "Atualizar" in the operations Home, or null for any other envelope. The user id is the one Slack
 * signed into the interaction; whether that user is the owner is decided again when the Home is rebuilt.
 */
export function slackOpsHomeRefreshFromEnvelope(
  envelope: SlackSocketEnvelope,
): { userId: string; teamId?: string } | null {
  if (envelope.type !== "interactive") return null;
  const payload = record(envelope.payload);
  if (payload?.type !== "block_actions") return null;
  if (record(payload.view)?.type !== "home") return null;
  const actions = Array.isArray(payload.actions) ? payload.actions : [];
  if (!actions.some((action) => record(action)?.action_id === SLACK_OPS_HOME_REFRESH_ACTION_ID)) return null;
  const userId = record(payload.user)?.id;
  if (typeof userId !== "string" || !userId.trim()) return null;
  const teamId = record(payload.team)?.id ?? record(payload.user)?.team_id;
  return { userId: userId.trim(), ...(typeof teamId === "string" && teamId ? { teamId } : {}) };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** The part of a thread summary the panel reads. */
export interface OpsHomeThreadSummary {
  title: string | null;
  requestId: string;
  childSessionKey: string | null;
  childSessionName: string | null;
  updatedAt: number;
  link: string | null;
  turnHealth: { state: string; since: number } | null;
  wait?: { kind: string; ref: string | null; since: number } | null;
  openDecisionCount?: number;
}

/**
 * The panel's thread rows, named by the thread session (or the request id), never by the prompt: a waiting thread
 * shows what it waits for (with its PR or ref), any other its turn state.
 * The reserved human bridge namespace (`console-<uuid>`) never appears in a generic listing, not even to the owner
 * (spec bridge/human-bridge), so those threads are left out.
 */
export function opsHomeThreadsFromSummaries(summaries: readonly OpsHomeThreadSummary[]): SlackOpsHomeThread[] {
  return summaries
    .filter((thread) => !isBridgeSessionRef(thread.childSessionKey) && !isBridgeSessionRef(thread.childSessionName))
    .map((thread) => {
      const health = thread.turnHealth?.state;
      // A failed or interrupted turn is shown as such even when the thread also waits: attention comes first.
      const waiting =
        Boolean(thread.wait) && health !== "running" && health !== "attention" && health !== "interrupted";
      return {
        // Only the owner sees the panel: the first line of the thread's request, without the brief's leading label,
        // cut to 60 characters, is what tells threads apart (the session name is the fallback).
        title: ownerHomeThreadTitle(thread.title, thread.childSessionName ?? thread.requestId),
        state: waiting ? "waiting" : (thread.turnHealth?.state ?? "idle"),
        waitKind: waiting ? (thread.wait?.kind ?? null) : null,
        waitRef: waiting ? (thread.wait?.ref ?? null) : null,
        openDecisions: thread.openDecisionCount ?? 0,
        since: waiting ? (thread.wait?.since ?? thread.updatedAt) : (thread.turnHealth?.since ?? thread.updatedAt),
        link: thread.link,
      };
    });
}

/**
 * Who holds the operations panel now, per Slack account, so the refresh can take it back from someone who is no
 * longer the owner (revocation survives a restart). A small file in the state dir, written atomically; it holds Slack
 * user ids only.
 */
export function opsHomeRecipientsFile(accountId: string): string {
  const safe = accountId.replace(/[^A-Za-z0-9._-]/g, "_") || "default";
  return path.join(getRaviStateDir(), "slack-ops-home", `${safe}.json`);
}

const log = logger.child("channels:slack:ops-home");

/**
 * Who holds the panel. An unreadable file counts as nobody (with a warning) so one bad file never stops every tick;
 * the next publish rewrites it.
 */
export function readOpsHomeRecipients(accountId: string): string[] {
  const file = opsHomeRecipientsFile(accountId);
  if (!existsSync(file)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    log.warn("Slack owner Home recipients file unreadable; treated as empty until the next publish rewrites it", {
      accountId,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
  return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : [];
}

function writeOpsHomeRecipients(accountId: string, userIds: string[]): void {
  const file = opsHomeRecipientsFile(accountId);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify([...new Set(userIds)].sort()), { mode: 0o600 });
  renameSync(temp, file);
}

export function addOpsHomeRecipient(accountId: string, userId: string): void {
  const current = readOpsHomeRecipients(accountId);
  if (!current.includes(userId)) writeOpsHomeRecipients(accountId, [...current, userId]);
}

export function removeOpsHomeRecipient(accountId: string, userId: string): void {
  const current = readOpsHomeRecipients(accountId);
  if (current.includes(userId))
    writeOpsHomeRecipients(
      accountId,
      current.filter((value) => value !== userId),
    );
}
