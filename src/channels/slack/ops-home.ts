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

/** `private_metadata` prefix of the owner's operations Home. */
export const SLACK_OPS_HOME_METADATA_PREFIX = "ravi.home.ops.v1:";
/** Action id of the refresh button. */
export const SLACK_OPS_HOME_REFRESH_ACTION_ID = "ravi_home_refresh";
/** Threads listed on the Home; the rest is counted. */
export const SLACK_OPS_HOME_MAX_THREADS = 15;
/** Thread records read per Home; at this many the count is shown as a floor ("500+"). */
export const SLACK_OPS_HOME_THREAD_READ_LIMIT = 500;

const SECTION_TEXT_MAX = 2900;
const TITLE_MAX = 90;

export interface SlackOpsHomeThread {
  title: string;
  /** `running`, `waiting`, `attention`, `idle`, `interrupted`. */
  state: string;
  /** What it waits for (ci, review, merge, decision, ...), when waiting. */
  waitKind?: string | null;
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
}

export function buildSlackOpsHomeView(input: SlackOpsHomeInput): SlackHomeView {
  const { snapshot } = input;
  const timeZone = input.timeZone ?? "America/Sao_Paulo";
  const blocks: Record<string, unknown>[] = [];

  blocks.push({
    type: "header",
    block_id: "ravi_ops_title",
    text: { type: "plain_text", text: cut(`${input.agentName ?? "Ravi"} · painel`, 150), emoji: true },
  });
  blocks.push({
    type: "context",
    block_id: "ravi_ops_taken_at",
    elements: [
      {
        type: "mrkdwn",
        text: `Atualizado às ${clock(snapshot.takenAt, timeZone)}. Só você vê este painel; abrir a aba ou tocar em *Atualizar* mede de novo (leituras com menos de 5 s são reaproveitadas).`,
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

  // Alerts first: what needs attention now.
  blocks.push(section("ravi_ops_alerts", alertsText(snapshot)));
  blocks.push({ type: "divider", block_id: "ravi_ops_divider_machine" });
  blocks.push(section("ravi_ops_machine", machineText(snapshot)));
  blocks.push({ type: "divider", block_id: "ravi_ops_divider_queue" });
  blocks.push(section("ravi_ops_queue", queueText(snapshot)));
  blocks.push({ type: "divider", block_id: "ravi_ops_divider_threads" });
  blocks.push(
    section(
      "ravi_ops_threads",
      threadsText(input.threads, input.threadsError ?? null, snapshot.takenAt, input.threadsTruncated === true),
    ),
  );
  blocks.push({ type: "divider", block_id: "ravi_ops_divider_credentials" });
  blocks.push(section("ravi_ops_credentials", credentialsText(snapshot, timeZone)));

  const bounded = blocks.slice(0, SLACK_HOME_VIEW_MAX_BLOCKS);
  // The owner's panel is always published (the clock line changes on every reading); the fingerprint only tells it
  // apart from the default Home in `private_metadata`.
  const fingerprint = createHash("sha256").update(JSON.stringify(bounded)).digest("hex").slice(0, 16);
  return { type: "home", private_metadata: `${SLACK_OPS_HOME_METADATA_PREFIX}${fingerprint}`, blocks: bounded };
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

const STATE_LABEL: Record<string, string> = {
  running: "rodando",
  waiting: "esperando",
  attention: "precisa de atenção",
  interrupted: "interrompida",
  idle: "parada",
};

function threadsText(
  threads: SlackOpsHomeThread[] | null,
  error: string | null,
  now: number,
  truncated = false,
): string {
  if (!threads) return `*Threads abertas*\n_Não li as threads agora${error ? `: ${escape(cut(error, 200))}` : ""}._`;
  if (threads.length === 0) return "*Threads abertas*\nNenhuma thread aberta.";
  const order = ["attention", "interrupted", "running", "waiting", "idle"];
  const sorted = [...threads].sort((a, b) => rank(order, a.state) - rank(order, b.state) || a.since - b.since);
  const counts = new Map<string, number>();
  for (const thread of threads) counts.set(thread.state, (counts.get(thread.state) ?? 0) + 1);
  const summary = order
    .filter((state) => counts.get(state))
    .map((state) => `${counts.get(state)} ${STATE_LABEL[state] ?? state}`)
    .join(" · ");
  const total = truncated ? `${threads.length}+` : String(threads.length);
  const lines = [`*Threads abertas* (${total}: ${summary})`];
  for (const thread of sorted.slice(0, SLACK_OPS_HOME_MAX_THREADS)) {
    const label = STATE_LABEL[thread.state] ?? thread.state;
    const wait = thread.state === "waiting" && thread.waitKind ? ` (${escape(thread.waitKind)})` : "";
    const title = escape(cut(thread.title.replace(/\s+/g, " ").trim() || "(sem título)", TITLE_MAX));
    const titleText = thread.link && /^slack:\/\//.test(thread.link) ? `<${thread.link}|${title}>` : title;
    lines.push(`• ${titleText}: ${label}${wait} há ${formatAge(now - thread.since)}`);
  }
  if (threads.length > SLACK_OPS_HOME_MAX_THREADS) {
    lines.push(
      `_e mais ${threads.length - SLACK_OPS_HOME_MAX_THREADS}${truncated ? "+" : ""}; a lista toda em \`ravi sessions threads\`_`,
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

function rank(order: string[], state: string): number {
  const index = order.indexOf(state);
  return index === -1 ? order.length : index;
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
      const waiting = Boolean(thread.wait) && thread.turnHealth?.state !== "running";
      return {
        // Never `thread.title`: it is the first line of the thread's initial prompt, and the panel carries no prompt.
        title: thread.childSessionName ?? thread.requestId,
        state: waiting ? "waiting" : (thread.turnHealth?.state ?? "idle"),
        waitKind: waiting
          ? [thread.wait?.kind, thread.wait?.ref].filter((part): part is string => Boolean(part)).join(" ") || null
          : null,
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
