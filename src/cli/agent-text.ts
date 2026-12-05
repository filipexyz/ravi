/**
 * Agent-turn text output for the commands agents call most.
 *
 * Inside an agent turn the CLI is a thin client of the daemon's gateway, and it printed the gateway's JSON as is:
 * the parent session and the child session in the same block, the receipt and the state nested below them. Agents
 * paid tokens for it and misread it (05/12: a `grep sessionName` matched the parent's name and the receipt was
 * judged missing while it was in the output). In an agent turn, without `--json`, these commands print a few lines
 * of text instead: the fact on the first line, then what makes a repeat safe and the next step.
 *
 * Contract:
 * - `--json` is untouched and stays the only contract for scripts, crons, apps and the SDK. Nothing here changes the
 *   gateway, the registry, the SDK or the OpenAPI: the text is rendered by the client from the same JSON.
 * - Only an agent turn gets text (a runtime context key plus a runtime session, not an app and not a spawned
 *   automation). The operator's terminal keeps its output. `RAVI_CLI_OUTPUT=json` keeps JSON inside a turn too.
 * - The text holds no field that was not in the JSON the caller already received (and the JSON is what the gateway
 *   redacted for this caller): a renderer only picks and words fields. When a payload does not have the shape a
 *   renderer expects, the CLI prints the JSON instead of guessing.
 * - Errors keep their contract (code, cause, next step, retryable, mayHaveRun, requestId) and are worded the same way.
 */

import { stripVTControlCharacters } from "node:util";
import type { ContractErrorEnvelope } from "./agent-contract.js";

/**
 * The env a daemon-spawned automation carries (`RAVI_AUTOMATION_PRINCIPAL_ENV` in `src/runtime/turn-origin.ts`; a test
 * pins the two together). Kept as a literal: this module is loaded by every CLI error path, and tests that mock
 * `turn-origin` partially would fail to load it.
 */
const AUTOMATION_PRINCIPAL_ENV = "RAVI_AUTOMATION_PRINCIPAL";

/** Set to `json` to keep the JSON output inside an agent turn (a script that parses it without `--json`). */
export const CLI_OUTPUT_ENV = "RAVI_CLI_OUTPUT";

/** Where the full detail lives; printed under every text answer. */
const FULL_DETAIL = "detalhe completo: repita com --json";

/** True when this CLI process runs a command for an agent turn (not the operator's terminal, an app or a cron). */
export function isAgentTurnTextOutput(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env[CLI_OUTPUT_ENV]?.trim().toLowerCase() === "json") return false;
  if (!env.RAVI_CONTEXT_KEY?.trim()) return false;
  if (!env.RAVI_SESSION_NAME?.trim() && !env.RAVI_SESSION_KEY?.trim()) return false;
  if (env.RAVI_APP_ID?.trim()) return false;
  if (env[AUTOMATION_PRINCIPAL_ENV]?.trim()) return false;
  return true;
}

type Rec = Record<string, unknown>;
type Renderer = (payload: Rec, input: Rec) => string[] | null;

function isRec(value: unknown): value is Rec {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** One line, no control characters, bounded. A value never breaks the "fact on the first line" shape. */
function one(value: unknown, max = 240): string {
  const raw = typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
  const flat = stripVTControlCharacters(raw)
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** A present string field, already flattened to one bounded line (ids, names, urls, shas). */
function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? one(value, 400) : null;
}

function sessionLabel(ref: unknown): string | null {
  if (!isRec(ref)) return null;
  return str(ref.sessionName) ?? str(ref.sessionKey);
}

function runtimeLabel(child: Rec): string | null {
  const parts = [
    str(child.providerOverride),
    str(child.modelOverride),
    str(child.effortOverride) ? `effort ${child.effortOverride}` : null,
    str(child.thinkingLevel) ? `thinking ${child.thinkingLevel}` : null,
    str(child.agentId) ? `agente ${child.agentId}` : null,
    child.cleanContext === true ? "contexto limpo" : null,
  ].filter((part): part is string => !!part);
  return parts.length > 0 ? parts.map((part) => one(part, 80)).join(" · ") : null;
}

const renderCreateThread: Renderer = (p, input) => {
  const requestId = str(p.requestId);
  if (!requestId || !isRec(p.child)) return null;
  const replayed = p.replayed === true;
  const title = str(p.title) ? ` "${one(p.title, 120)}"` : "";
  const lines = [
    replayed
      ? `thread já pedida${title}: ${requestId} · recibo: duplicate (nada novo foi criado)`
      : `thread pedida${title}: ${requestId} · recibo: queued`,
  ];
  // The payload's own key names the outbox job: printed as --idempotency-key it would create a second thread.
  const callerKey = str(input.idempotencyKey);
  if (!replayed) {
    lines.push(
      callerKey
        ? `repetir com --idempotency-key ${one(callerKey, 120)} é seguro: devolve este pedido`
        : "sem --idempotency-key: repetir a mesma mensagem só devolve este pedido por 2 min e enquanto ele está vivo; para repetir depois, passe --idempotency-key",
    );
  }
  const runtime = runtimeLabel(p.child);
  if (runtime) lines.push(`runtime da thread: ${runtime}`);
  if (p.publishPending === true) lines.push("o card do Slack ainda está sendo publicado; tenta sozinho");
  lines.push(
    `acompanhe: ravi sessions threads (procure ${requestId}) · instrua: ravi sessions thread-send ${requestId} "<instrução>"`,
  );
  return lines;
};

const renderThreadSend: Renderer = (p) => {
  const messageId = str(p.messageId);
  if (!messageId || !isRec(p.thread)) return null;
  const thread = p.thread;
  const target = str(thread.childSessionName) ?? str(thread.requestId) ?? str(p.requestId) ?? "thread";
  const receipt = isRec(p.receipt) ? p.receipt : null;
  const state = receipt && str(receipt.state) ? receipt.state : "published";
  const first = [`instrução na fila da thread ${one(target, 120)} · recibo: ${state} · mensagem ${messageId}`];
  if (str(thread.status)) first.push(`thread ${thread.status}`);
  const lines = [first.join(" · ")];
  if (p.reopened === true) lines.push("a thread estava fechada e foi reaberta por esta mensagem");
  else if (p.continued === true) lines.push("a thread parada foi retomada por esta mensagem (--continue)");
  if (receipt) {
    const key = str(receipt.idempotencyKey);
    const window = typeof receipt.dedupeWindowSeconds === "number" ? receipt.dedupeWindowSeconds : null;
    lines.push(
      key
        ? `repetir com --idempotency-key ${one(key, 120)} é seguro: não entrega de novo`
        : `repetir o mesmo texto${window ? ` em até ${window} s` : ""} é seguro: não entrega de novo`,
    );
    if (receipt.confirmedAfterTimeout === true)
      lines.push("a primeira publicação demorou; a fila confirmou que a instrução entrou uma vez só");
  }
  const decisions = Array.isArray(p.openDecisionWaits) ? p.openDecisionWaits.filter(isRec) : [];
  if (decisions.length > 0)
    lines.push(
      `decisões abertas que esta mensagem NÃO fecha: ${decisions
        .map((wait) => one(wait.decisionId, 80))
        .join(", ")} · feche com ravi decisions answer <id>`,
    );
  if (isRec(p.delivery) && str(p.delivery.barrier))
    lines.push(`entrega: ${one(p.delivery.barrier, 40)} (${one(p.delivery.barrierSource, 20)})`);
  if (str(thread.link)) lines.push(`link: ${one(thread.link, 300)}`);
  return lines;
};

function ageLabel(minutes: unknown): string {
  return typeof minutes === "number" && Number.isFinite(minutes) ? `há ${Math.round(minutes)} min` : "";
}

const renderHandoffs: Renderer = (p) => {
  if (!Array.isArray(p.handoffs)) return null;
  const handoffs = p.handoffs.filter(isRec);
  if (handoffs.length !== p.handoffs.length) return null;
  if (handoffs.length === 0) return ["nenhuma espera aberta"];
  const lines = [`${handoffs.length} espera(s) de thread pelo pai`];
  for (const handoff of handoffs) {
    const parts = [
      one(handoff.id, 80),
      `thread ${one(sessionLabel(handoff.thread) ?? "?", 120)}`,
      `${one(handoff.kind, 40)}${str(handoff.ref) ? ` ${one(handoff.ref, 160)}` : ""}`,
      one(handoff.status, 20),
      ageLabel(handoff.ageMin),
      `pai ${one(sessionLabel(handoff.parentSession) ?? "?", 120)}`,
    ];
    if (str(handoff.ackReason)) parts.push(`tratada: ${one(handoff.ackReason, 160)}`);
    if (typeof handoff.ownerEscalatedAt === "number") parts.push("dono já avisado");
    else if (typeof handoff.parentNudgedAt === "number") parts.push("pai já lembrado");
    lines.push(`- ${parts.filter(Boolean).join(" · ")}`);
    if (str(handoff.note)) lines.push(`  nota: ${one(handoff.note, 200)}`);
  }
  lines.push('marque como tratada: ravi sessions handoff-ack <id> --reason "<o que fez>"');
  return lines;
};

const renderHandoffAck: Renderer = (p) => {
  const id = str(p.id);
  const status = str(p.status);
  if (!id || !status || typeof p.changed !== "boolean") return null;
  return [p.changed ? `espera ${id}: ${status} (marcada agora)` : `espera ${id}: já estava ${status}, nada mudou`];
};

const renderReport: Renderer = (p) => {
  const messageId = str(p.messageId);
  const parent = sessionLabel(p.parentSession);
  if (!messageId || !parent) return null;
  if (str(p.runId))
    return [`relato entregue ao pai ${one(parent, 120)} · run ${one(p.runId, 80)} · mensagem ${messageId}`];
  const lines = [`relato entregue ao pai ${one(parent, 120)} · mensagem ${messageId}`];
  if (str(p.handoffError))
    lines.push(`AVISO: a espera NÃO foi gravada (${one(p.handoffError, 200)}); o relato já saiu: não reenvie o relato`);
  if (isRec(p.handoff)) {
    const handoff = p.handoff;
    lines.push(
      `espera ${one(handoff.status, 20)}: ${one(handoff.id, 80)} · ${one(handoff.kind, 40)}${str(handoff.ref) ? ` ${one(handoff.ref, 160)}` : ""}`,
    );
    if (str(handoff.decisionId))
      lines.push(
        `decisão registrada: ${one(handoff.decisionId, 80)} · responde com ravi decisions answer ${one(handoff.decisionId, 80)}`,
      );
  } else if (!str(p.handoffError)) {
    lines.push("sem espera: se o turno acabar sem nada pendente, a thread fecha sozinha em ~2 min");
  }
  if (str(p.decisionError)) lines.push(`AVISO: a decisão não foi registrada: ${one(p.decisionError, 200)}`);
  if (isRec(p.reviewDispatch)) {
    const review = p.reviewDispatch;
    if (review.status === "skipped") lines.push(`revisão NÃO despachada: ${one(review.reason, 240)}`);
    else if (review.status === "dispatched") {
      const gate = isRec(review.gate) ? review.gate : {};
      lines.push(
        `revisão despachada${review.replayed === true ? " (já existia)" : ""}: ${one(review.requestId, 80)} · ${one(review.provider, 40)}/${one(review.model, 60)} · portão ${one(gate.name, 60)}${typeof gate.checkRunId === "number" ? ` check-run ${gate.checkRunId}` : ""}${review.publishPending === true ? " · card do Slack pendente (tenta sozinho)" : ""}`,
      );
      if (Array.isArray(review.lenses))
        for (const lens of review.lenses.filter(isRec))
          lines.push(
            `- lente ${one(lens.lens, 20)}: ${one(lens.requestId, 80)} · ${one(lens.provider, 40)}/${one(lens.model, 60)}${lens.replayed === true ? " (já existia)" : ""}`,
          );
      if (Array.isArray(review.riskReasons) && review.riskReasons.length > 0)
        lines.push(`risco alto por: ${review.riskReasons.map((reason) => one(reason, 120)).join("; ")}`);
      if (str(review.runtimeNote)) lines.push(`nota do revisor: ${one(review.runtimeNote, 240)}`);
    }
  }
  return lines;
};

const renderCloseThread: Renderer = (p) => {
  const child = sessionLabel(p.childSession);
  const parent = sessionLabel(p.parentSession);
  if (!child || !parent || !isRec(p.parentReturn) || typeof p.changed !== "boolean") return null;
  const ret = p.parentReturn;
  const returned =
    ret.requested !== true
      ? "sem retorno ao pai"
      : ret.delivered === true
        ? `retorno entregue ao pai ${one(parent, 120)}`
        : ret.pending === true
          ? `retorno ao pai ${one(parent, 120)} pendente (o runtime reenvia)`
          : `retorno ao pai ${one(parent, 120)} NÃO entregue`;
  const lines = [`thread ${one(child, 120)} ${p.changed ? "fechada" : "já estava fechada, nada mudou"} · ${returned}`];
  if (p.changed === false && ret.requested === true)
    lines.push("numa thread já fechada um --return novo não é entregue de novo");
  if (str(p.runId)) lines.push(`run ${one(p.runId, 80)}`);
  else if (str(p.requestId)) lines.push(`pedido ${one(p.requestId, 80)}`);
  return lines;
};

const renderPrPublish: Renderer = (p) => {
  if (!isRec(p.pr) || !isRec(p.follow) || !isRec(p.checks)) return null;
  const url = str(p.pr.url);
  const localSha = str(p.localSha);
  if (!url || !localSha) return null;
  return [
    `PR ${p.pr.reused === true ? "atualizada" : "aberta"}: ${one(url, 300)} · head ${localSha} publicado e conferido · pronta para revisão`,
    `CI: ${one(p.checks.state, 20)} (${typeof p.checks.count === "number" ? p.checks.count : "?"} checks) · follow do CI verificado em ${one(p.follow.replySession, 120)} (trigger ${one(p.follow.triggerId, 80)})`,
    `${one(p.repo, 120)}: ${one(p.head, 120)} → ${one(p.base, 120)} · publicação ${one(p.publicationId, 80)}`,
  ];
};

function jobLine(job: Rec): string {
  const exit =
    typeof job.exitCode === "number" ? ` exit ${job.exitCode}` : str(job.signal) ? ` sinal ${one(job.signal, 20)}` : "";
  return [
    one(job.id, 80),
    `${one(job.status, 20)}${exit}`,
    str(job.sessionName) ? one(job.sessionName, 120) : null,
    one(job.command, 100),
    `log ${one(job.logPath, 300)}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

function isJob(value: unknown): value is Rec {
  return isRec(value) && !!str(value.id) && !!str(value.status) && typeof value.logPath === "string";
}

const renderJobsList: Renderer = (p) => {
  if (!Array.isArray(p.items) || !p.items.every(isJob)) return null;
  const total = typeof p.total === "number" ? p.total : p.items.length;
  if (p.items.length === 0) return [`nenhum job (total ${total})`];
  const lines = [`${p.items.length} de ${total} job(s)`, ...p.items.map((job) => `- ${jobLine(job as Rec)}`)];
  if (isRec(p.pagination) && p.pagination.hasMore === true && str(p.pagination.nextCommand))
    lines.push(`mais: ${one(p.pagination.nextCommand, 300)}`);
  return lines;
};

const renderJobsShow: Renderer = (p) => {
  if (!isJob(p.job)) return null;
  const job = p.job;
  const lines = [`job ${jobLine(job)}`];
  if (str(job.cwd)) lines.push(`cwd ${one(job.cwd, 300)}`);
  return lines;
};

const renderJobsTail: Renderer = (p) => {
  if (!str(p.id) || !str(p.status) || typeof p.tail !== "string") return null;
  // The log tail is the command's own output: printed as is under the fact line, not flattened.
  const lines = [`job ${one(p.id, 80)} ${one(p.status, 20)} · log ${one(p.logPath, 300)}`];
  if (p.tail.length > 0) lines.push(p.tail.replace(/\n+$/, ""));
  else lines.push("(log vazio)");
  return lines;
};

const renderJobsWait: Renderer = (p) => {
  if (!str(p.id) || !str(p.status)) return null;
  const exit =
    typeof p.exitCode === "number" ? ` exit ${p.exitCode}` : str(p.signal) ? ` sinal ${one(p.signal, 20)}` : "";
  return [`job ${one(p.id, 80)}: ${one(p.status, 20)}${exit} · log ${one(p.logPath, 300)}`];
};

const renderJobsKill: Renderer = (p) => {
  if (!str(p.id) || !str(p.status) || typeof p.killed !== "boolean") return null;
  return [`job ${one(p.id, 80)}: ${p.killed ? "parado" : "nada a parar"} (${one(p.status, 20)})`];
};

/** Fatia 1: the commands agents call most. Keyed by `<group path> <command>` as in `commandOperation`. */
const RENDERERS: Record<string, Renderer> = {
  "sessions create-thread": renderCreateThread,
  "sessions thread-send": renderThreadSend,
  "sessions handoffs": renderHandoffs,
  "sessions handoff-ack": renderHandoffAck,
  "sessions report": renderReport,
  "sessions close-thread": renderCloseThread,
  "pr publish": renderPrPublish,
  "jobs list": renderJobsList,
  "jobs show": renderJobsShow,
  "jobs tail": renderJobsTail,
  "jobs wait": renderJobsWait,
  "jobs kill": renderJobsKill,
};

export function hasAgentTextRenderer(op: string): boolean {
  return Object.hasOwn(RENDERERS, op);
}

/**
 * The text an agent turn prints for a successful command, or null to print the JSON as before (no renderer for
 * this command, a body that is not JSON, or a payload without the shape the renderer needs).
 */
export function renderAgentSuccessText(op: string, body: string, input: Rec = {}): string | null {
  const renderer = RENDERERS[op];
  if (!renderer) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    // no-cause: A body that is not JSON is printed as is by the caller; the text is only a projection of JSON.
    return null;
  }
  if (!isRec(payload)) return null;
  let lines: string[] | null;
  try {
    lines = renderer(payload, input);
  } catch {
    // no-cause: A payload the renderer cannot read falls back to the JSON, which carries every field.
    return null;
  }
  if (!lines || lines.length === 0 || !lines[0]?.trim()) return null;
  return `${[...lines, FULL_DETAIL].join("\n")}\n`;
}

/**
 * An error in an agent turn: the code and message first, then whether the command may have run and what to do
 * before repeating it. Only fields of the envelope, which is already redacted for this caller.
 */
export function renderAgentErrorText(
  envelope: ContractErrorEnvelope,
  context: Record<string, string | number | boolean> = {},
): string {
  const error = envelope.error as ContractErrorEnvelope["error"] & Rec;
  const lines: string[] = [];
  if (error.dryRun === true) {
    lines.push(`PRÉVIA, nada foi executado: ${one(error.message, 400)}`);
    if (isRec(error.plan) || Array.isArray(error.plan)) lines.push(`plano: ${one(JSON.stringify(error.plan), 4000)}`);
  } else {
    lines.push(`ERRO ${one(error.code, 80)}: ${one(error.message, 400)}`);
    if (error.mayHaveRun === true)
      lines.push(
        "pode ter rodado: antes de repetir um comando que muda estado, confira o estado (show, list, read); um comando de leitura pode repetir",
      );
    else if (error.mayHaveRun === false || error.transient === true)
      lines.push(error.retryable === true ? "não rodou; pode repetir" : "não rodou");
    else if (error.retryable === true) lines.push("pode repetir");
  }
  if (typeof error.cause === "string" && error.cause !== error.message) lines.push(`causa: ${one(error.cause, 400)}`);
  for (const [field, value] of Object.entries(context)) lines.push(`${one(field, 60)}: ${one(value, 240)}`);
  if (str(error.suggestedAction)) lines.push(`próximo passo: ${one(error.suggestedAction, 400)}`);
  const issues = Array.isArray(error.issues) ? error.issues.filter(isRec) : [];
  for (const issue of issues) {
    const message = str(issue.message);
    const path = Array.isArray(issue.path) ? issue.path.map(String).filter(Boolean).join(".") : "";
    const line = path && message ? `${path}: ${message}` : (message ?? path);
    if (line && line !== error.message && line !== error.suggestedAction) lines.push(`- ${one(line, 300)}`);
  }
  const requestId = str(error.requestId) ?? str(error.diagnosticRequestId);
  if (requestId) lines.push(`requestId: ${one(requestId, 120)}`);
  return lines.join("\n");
}
