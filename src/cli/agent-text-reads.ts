import { ROOT_ISSUES, describeRootIssue } from "../threads/root-outcome.js";
/**
 * Fatia 2 of the agent-turn text: the reads agents call most after the thread and job commands (turn audit of
 * 04–05/12: sessions threads, sessions read, apps run, sessions trace, self whoami, skills, daemon status and logs,
 * permissions inventory, cron). Same contract as `agent-text.ts`: only fields of the JSON the caller already received,
 * the fact on the first line, JSON as before when the shape is not the expected one, `--json` untouched.
 *
 * What a renderer never prints from a structured field, even when the JSON carries it: context ids and keys,
 * credential ids or fingerprints, runtime session parameters (except the skill catalog `--visibility` asked for),
 * bundle paths and cwd of other processes. Those stay behind `--json`. Free text (a message, a log line, a trace
 * preview, an error) is printed as written, with context keys, context ids, bearer tokens and API tokens redacted;
 * a one-line value someone else wrote (a display name, a title, a cron name, a preview) is printed between JSON
 * quotes, so it cannot close them.
 *
 * A call that projects columns (`--fields`) or asks for raw bytes (`skills show --raw`) keeps the JSON or the bytes:
 * the text never drops a column the caller asked for (review of #1383, B2/B3).
 *
 * Content written by someone else (a message, a log line, a skill, an app's stdout and stderr, a cron message) goes
 * through `quoted()`: multi-line as written, every line opening with the quote mark, so it can never pass for a line of
 * the frame (a header, a label, the footer).
 */

import {
  quoted,
  count,
  free,
  q,
  isRec,
  one,
  type Rec,
  type Renderer,
  str,
  tok,
  utcDateTime,
  utcTime,
} from "./agent-text-format.js";

function minutesSince(ms: unknown, now: number): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
  const minutes = Math.round((now - ms) / 60_000);
  return minutes >= 0 ? `há ${minutes} min` : null;
}

/**
 * A non-blank string as the producer wrote it, line breaks included: `tok()`/`q()` redact it while its lines are still
 * lines and only then flatten it. `str()` flattens first, so an empty `Authorization:` header would take the next,
 * public line as its value (Codex review of 1e47f20, R2).
 */
function raw(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function runtimeOf(runtime: unknown): string | null {
  if (!isRec(runtime)) return null;
  // Each value redacted on its own, as written, and only then joined into the label; bare only while it is a token
  // (B4 sweep, e0ddb10; Codex review of 1e47f20, R2).
  const model = [raw(runtime.provider), raw(runtime.model)]
    .filter((value): value is string => value !== null)
    .map((value) => tok(value, 80))
    .join("/");
  const parts = [
    model,
    str(runtime.effort) ? `effort ${tok(runtime.effort, 20)}` : "",
    str(runtime.thinking) ? `thinking ${tok(runtime.thinking, 20)}` : "",
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" ") : null;
}

// ---------------------------------------------------------------------------------------------------- sessions threads

/**
 * `sessions threads|handoffs --audit` answers with an `audit` report no renderer words yet: the call keeps the JSON
 * instead of a listing that silently drops it.
 */
export function asksAudit(payload: Rec, input: Rec): boolean {
  return payload.audit !== undefined || (input.audit !== undefined && input.audit !== null && input.audit !== false);
}

/** Without `total` in the payload (older gateway), the listing stops at this many threads. */
const THREADS_LIST_CAP = 50;

const renderThreads: Renderer = (p, input) => {
  // `--audit` adds a report this text does not word: the JSON carries it whole (security review of acf3435, B1).
  if (asksAudit(p, input)) return null;
  if (!Array.isArray(p.threads) || !p.threads.every(isRec)) return null;
  const threads = p.threads as Rec[];
  if (!threads.every((thread) => (str(thread.childSessionName) || str(thread.requestId)) && str(thread.status)))
    return null;
  const parent = isRec(p.parentSession) ? (raw(p.parentSession.sessionName) ?? raw(p.parentSession.sessionKey)) : null;
  const of = parent ? ` de ${tok(parent, 120)}` : "";
  const scope =
    p.state === "closed"
      ? "fechadas"
      : p.state === "all" || p.includeClosed === true
        ? "incluindo fechadas"
        : "abertas";
  // The paged listing returns `total` (the state asked) and `openTotal` from one read: the header says which slice this
  // is and how to read the next, never a page presented as the whole (SPEC "A truncated listing says so").
  const total = typeof p.total === "number" && Number.isInteger(p.total) && p.total >= 0 ? p.total : null;
  const offset = typeof p.offset === "number" && Number.isInteger(p.offset) && p.offset >= 0 ? p.offset : 0;
  const openTotal =
    p.state !== "open" && typeof p.openTotal === "number" && Number.isInteger(p.openTotal) && p.openTotal >= 0
      ? `, ${p.openTotal} aberta(s)`
      : "";
  if (total !== null) {
    if (threads.length === 0)
      return [
        `nenhuma thread ${emptyScope(scope)}${of} nesta página (offset ${offset}; ${total} no total${openTotal})`,
      ];
    const last = offset + threads.length;
    const next = last < total ? `; próximas com --offset ${last}` : "";
    const slice = offset > 0 || last < total ? ` (${offset + 1}-${last}${next})` : "";
    return [`${threads.length} de ${total} thread(s) ${scope}${of}${openTotal}${slice}`, ...threadLines(threads)];
  }
  if (threads.length === 0) return [`nenhuma thread ${emptyScope(scope)}${of}`];
  // Older gateway without `total`: the listing stops at the newest THREADS_LIST_CAP, so at the cap the count is the
  // page, not the total (CodeRabbit and correctness review of 8f5dee6, N1).
  const capped = threads.length >= THREADS_LIST_CAP;
  return [
    `${threads.length} thread(s) ${scope}${of}${capped ? ` (as ${threads.length} mais recentes: a listagem para em ${THREADS_LIST_CAP}, pode haver mais)` : ""}`,
    ...threadLines(threads),
  ];
};

/** "nenhuma thread" takes the singular (Codex review of acf3435, N). */
function emptyScope(scope: string): string {
  return scope === "abertas" ? "aberta" : scope === "fechadas" ? "fechada" : scope;
}

/**
 * The queue record of a thread's child, from its fields: enums and integers bare, every free value (a tool name, the
 * host's reason, a wait kind and ref) through `tok()`/`q()`. The wait the line already shows (`espera ...`) is not
 * repeated. A record without the structured fields (an older producer) keeps its text, quoted once.
 */
const QUEUE_TEXT_MAX = 200;

function isQueueActivity(value: unknown): value is "running" | "idle" | "unknown" {
  return value === "running" || value === "idle" || value === "unknown";
}

/** The text of a queue record that has no structured fields (an older producer), printed whole and quoted once. */
function legacyQueueText(queue: unknown): string | null {
  return isRec(queue) && !isQueueActivity(queue.activity) ? raw(queue.text) : null;
}

function queueOf(queue: unknown, waitShown: boolean, now: number): string | null {
  if (!isRec(queue)) return null;
  const activity = queue.activity;
  if (!isQueueActivity(activity)) {
    const text = legacyQueueText(queue);
    return text ? `[fila ${q(text, QUEUE_TEXT_MAX)}]` : null;
  }
  const parts: string[] = [];
  if (activity === "running") {
    const detail =
      queue.activityDetail === "tool" && str(queue.toolName)
        ? `ferramenta ${tok(queue.toolName, 60)}`
        : tok(queue.activityDetail ?? "turn", 20);
    const since = minutesSince(queue.activitySince, now);
    parts.push(`rodando (${detail})${since ? ` ${since}` : ""}`);
  } else if (activity === "unknown") {
    parts.push(`atividade desconhecida (${q(queue.activityUnknownReason ?? "sem resposta do host do runtime", 120)})`);
  } else parts.push("ociosa");
  const requests = isRec(queue.requests) ? queue.requests : {};
  if (isRec(requests.pendingStart)) {
    const since = minutesSince(requests.pendingStart.since, now);
    parts.push(`partida esperando vaga${since ? ` ${since}` : ""} (no_slot)`);
  }
  if (isRec(requests.saved)) {
    const saved = requests.saved;
    const eligible = count(saved.eligible);
    if (eligible) {
      const since = minutesSince(saved.eligibleSince, now);
      const position = count(saved.position);
      const ahead = count(saved.ahead);
      const lane = saved.lane === "interactive" || saved.lane === "background" ? saved.lane : "background";
      parts.push(
        `${eligible} pedido(s) salvo(s) esperando${since ? ` ${since}` : ""} (no_slot)${position !== null ? `, #${position} dos ${lane} na próxima passada${ahead !== null ? ` (${ahead} à frente)` : ""}` : ""}`,
      );
    }
    const claimed = count(saved.claimed);
    if (claimed) parts.push(`${claimed} retomando ou com desfecho incerto`);
    const closing = count(saved.closing);
    if (closing) parts.push(`${closing} expirado(s) ou superado(s), fechando na próxima passada`);
  }
  if (isRec(requests.noCredential)) {
    const since = minutesSince(requests.noCredential.since, now);
    parts.push(`retida por credencial${since ? ` ${since}` : ""} (no_credential)`);
  }
  if (isRec(requests.behindOwnTurn)) {
    const behind = count(requests.behindOwnTurn.count);
    const since = minutesSince(requests.behindOwnTurn.since, now);
    if (behind)
      parts.push(`${behind} mensagem(ns) atrás do próprio turno${since ? ` ${since}` : ""} (behind_own_turn)`);
  }
  if (!waitShown && isRec(queue.waiting)) {
    const waiting = queue.waiting;
    const since = minutesSince(waiting.since, now);
    const kind = str(waiting.kind) && waiting.kind !== waiting.reason ? `: ${tok(waiting.kind, 30)}` : "";
    parts.push(
      `esperando ${tok(waiting.reason, 30)}${kind}${str(waiting.ref) ? ` ${q(waiting.ref, 80)}` : ""}${since ? ` ${since}` : ""}`,
    );
  }
  return `[fila: ${parts.join("; ")}]`;
}

/**
 * What a wait shows when its thread's latest turn failed (src/threads/wait-blocked.ts). Only the queue record decides
 * how strongly it speaks: with nothing running, queued or retained the wait cannot move by itself (BLOQUEADA); with a
 * request still waiting for the runtime (a credential hold, a slot, a message behind the turn) the failed turn may
 * still be resumed, so the operator is told to look first and not to resend; with no queue record only the fact is
 * stated. A retried instruction can run twice if the operator resends over a retained request.
 */
function failedTurnWaitNote(thread: Rec): string {
  const health = thread.turnHealth;
  if (!isRec(health) || health.state !== "attention" || health.reason !== "failed") return "";
  const queue = thread.queue;
  if (!isRec(queue) || !isQueueActivity(queue.activity))
    return " · o último turno da thread falhou (fila não informada)";
  // A thread name as one shell word: bare when safe, otherwise in single quotes (nothing expands inside them).
  const target = shellWord(thread.childSessionName) ?? "<thread>";
  const trace = `confira com ravi sessions trace ${target} --explain antes de reenviar`;
  if (queue.activity === "unknown")
    return ` · o último turno da thread falhou e a atividade da fila é desconhecida (não deu para ver se há algo rodando ou retido): ${trace}`;
  const requests = isRec(queue.requests) ? queue.requests : {};
  // A saved request counts only while it can still run (eligible or claimed): one that is only going to be closed is
  // not work (the same rule the reminder uses, 22/12 review of #1525).
  const savedWork = isRec(requests.saved)
    ? (count(requests.saved.eligible) ?? 0) + (count(requests.saved.claimed) ?? 0)
    : 0;
  const pending =
    queue.activity !== "idle" ||
    savedWork > 0 ||
    ["pendingStart", "noCredential", "behindOwnTurn"].some((name) => isRec(requests[name]));
  return pending
    ? ` · o último turno da thread falhou, mas há turno rodando ou trabalho na fila ou retido (veja [fila]): ${trace}`
    : ' · BLOQUEADA: o último turno da thread falhou e nada está rodando, na fila nem retido; "pai avisado" fala da espera, não da thread';
}

function threadLines(threads: Rec[]): string[] {
  const now = Date.now();
  const lines: string[] = [];
  for (const thread of threads) {
    const name = tok(raw(thread.childSessionName) ?? raw(thread.requestId)!, 120);
    const parts = [name, tok(thread.status, 20)];
    const issue = ROOT_ISSUES.find((value) => value === thread.rootIssue);
    if (issue) parts.push(describeRootIssue(issue));
    if (str(thread.title)) parts.push(q(thread.title, 100));
    const runtime = runtimeOf(thread.runtime);
    if (runtime) parts.push(runtime);
    if (thread.childSessionMissing === true) parts.push("SESSÃO DA THREAD NÃO ENCONTRADA");
    if (isRec(thread.turnHealth) && str(thread.turnHealth.state)) {
      const health = thread.turnHealth;
      const since = minutesSince(health.since, now);
      parts.push(
        `turno ${tok(health.state, 20)}${str(health.reason) ? ` (${tok(health.reason, 80)})` : ""}${since ? ` ${since}` : ""}`,
      );
    }
    const waitShown = isRec(thread.wait) && Boolean(str(thread.wait.kind));
    // The wait always prints its ref. An older queue record (text only) is opaque: it may hold the ref too, so the ref can
    // show twice on that line, never zero times. No test of whether one text contains the other (Codex reviews of
    // 1e47f20 R1, f89f26b R3 and cb6c2ba R4: a substring, a token and a count each passed for the ref).
    if (isRec(thread.wait) && str(thread.wait.kind)) {
      const wait = thread.wait;
      const since = minutesSince(wait.since, now);
      parts.push(
        `espera ${tok(wait.kind, 30)}${str(wait.ref) ? ` ${q(wait.ref, 80)}` : ""}${since ? ` ${since}` : ""}${utcDateTime(wait.deadlineAt) ? ` · prazo ${utcDateTime(wait.deadlineAt)}` : ""}${wait.parentInformed === true ? " (pai avisado)" : ""}${failedTurnWaitNote(thread)}`,
      );
    }
    const decisions = count(thread.openDecisionCount);
    if (decisions) parts.push(`${decisions} decisão(ões) aberta(s)`);
    const answers = count(thread.pendingAnswerCount);
    if (answers) parts.push(`${answers} resposta(s) pendente(s)`);
    // An answer whose delivery is uncertain may or may not have reached the thread: say so before anyone resends.
    const uncertain = count(thread.uncertainAnswerCount);
    if (uncertain)
      parts.push(
        `${uncertain} resposta(s) com entrega INCERTA (inspecione ravi sessions trace ${name} antes de reenviar; decisions retry recusa enquanto incerta)`,
      );
    // The child's queue record (SPEC runtime/session-queue: "text in brackets"), rebuilt from its validated fields: the
    // producer's text embeds the wait ref someone else wrote, unquoted, so it is never printed beside the state fields
    // (Codex review of e0ddb10, B4). An open thread the producer gave no record for says so, never idle (acf3435).
    const queue = queueOf(thread.queue, waitShown, now);
    if (queue) parts.push(queue);
    else if (thread.status === "open" && thread.childSessionMissing !== true) parts.push("[fila não informada]");
    if (isRec(thread.parentReturn) && thread.parentReturn.pending === true) parts.push("retorno ao pai pendente");
    const updated = minutesSince(thread.updatedAt, now);
    if (updated) parts.push(`atualizada ${updated}`);
    if (str(thread.closedAt) || typeof thread.closedAt === "number")
      parts.push(`fechada ${utcDateTime(thread.closedAt) ?? tok(thread.closedAt, 40)}`);
    if (str(thread.requestId) && str(thread.childSessionName)) parts.push(`pedido ${tok(thread.requestId, 80)}`);
    lines.push(`- ${parts.join(" · ")}`);
  }
  lines.push('leia: ravi sessions read <thread> --count 5 · instrua: ravi sessions thread-send <thread> "<instrução>"');
  return lines;
}

// ------------------------------------------------------------------------------------------------------ sessions read

const renderRead: Renderer = (p, input) => {
  // `--workspace` answers a workspace object (messages, timeline, history source): it keeps the JSON even when the
  // history is empty (CodeRabbit on 8f5dee6).
  if (input.workspace === true) return null;
  if (!Array.isArray(p.messages) || !p.messages.every(isRec)) return null;
  const messages = p.messages as Rec[];
  if (!messages.every((message) => str(message.role) && typeof message.text === "string")) return null;
  const session = isRec(p.session) ? (str(p.session.name) ?? str(p.session.sessionKey)) : null;
  const total = count(p.totalMessages);
  // Without a history of its own, the read falls back to the same chat and agent, or to message metadata: the first
  // line says whose messages these are (correctness review of 4da0a75, N3).
  const source = isRec(p.transcript) ? p.transcript.source : null;
  const whose = !session
    ? ""
    : source === "chat-db-chat-id"
      ? ` do mesmo chat e agente (a sessão ${one(session, 120)} não tem histórico próprio)`
      : source === "message-metadata"
        ? ` dos metadados de mensagem (a sessão ${one(session, 120)} não tem histórico próprio)`
        : ` da sessão ${one(session, 120)}`;
  const lines = [
    `${messages.length}${total !== null ? ` de ${total}` : ""} mensagem(ns)${whose}${messages.length > 0 ? " (da mais antiga para a mais nova)" : ""}`,
  ];
  // `--visibility` asked for the skill catalog of the session: only that part of the runtime parameters is printed.
  const params = isRec(p.session) && isRec(p.session.runtimeSessionParams) ? p.session.runtimeSessionParams : null;
  const visibility = params && isRec(params.skillVisibility) ? params.skillVisibility : null;
  if (visibility) {
    const skills = Array.isArray(visibility.skills) ? visibility.skills.filter(isRec) : [];
    lines.push(
      skills.length > 0
        ? `skills desta sessão (--visibility): ${skills.map((skill) => `${one(skill.id ?? skill.name ?? "?", 80)}${str(skill.state) ? ` (${one(skill.state, 20)})` : ""}`).join(", ")}`
        : "skills desta sessão (--visibility): nenhuma no catálogo",
    );
  }
  if (isRec(p.transcript) && p.transcript.available === false)
    lines.push(`histórico indisponível${str(p.transcript.reason) ? `: ${free(p.transcript.reason, 200)}` : ""}`);
  for (const message of messages) {
    const when = str(message.time) ?? str(message.createdAt);
    // A session can hold several attached chats: the header names the chat each message came from (review N2).
    const source = isRec(message.source) ? message.source : null;
    const origin = source
      ? [str(source.channel), str(source.chatId)]
          .filter(Boolean)
          .map((part) => one(part, 80))
          .join(" ")
      : "";
    const header = [
      one(message.role, 20),
      origin ? `de ${origin}` : null,
      when ? one(when, 40) : null,
      message.id !== undefined ? `id ${one(message.id, 40)}` : null,
      // `sessions read --message-id` and the trace filter take the id of the source message, not the local row id.
      source && str(source.sourceMessageId) ? `mensagem de origem ${one(source.sourceMessageId, 120)}` : null,
    ]
      .filter(Boolean)
      .join(" · ");
    lines.push(`--- ${header}`);
    // The message is the content asked for: kept multi-line, every line marked as quoted content, so a message that
    // carries a header line of its own cannot pass for another message (review of #1383, B1).
    lines.push(quoted(message.text as string, "(vazia)"));
  }
  if (messages.length > 0) lines.push("---");
  return lines;
};

// ----------------------------------------------------------------------------------------------------- sessions trace

function traceEventLine(event: Rec): string {
  const parts = [`${utcTime(event.timestamp) ?? "?"} ${one(event.eventType, 60)}`];
  if (str(event.status)) parts.push(one(event.status, 20));
  // The keys that tie an event to its turn, run and message, so a failure can be followed without a new query.
  const keys = [
    str(event.turnId) ? `turno ${one(event.turnId, 60)}` : null,
    str(event.runId) ? `run ${one(event.runId, 60)}` : null,
    str(event.messageId) ? `mensagem ${one(event.messageId, 80)}` : null,
  ].filter(Boolean);
  if (keys.length > 0) parts.push(keys.join(" "));
  if (str(event.preview)) parts.push(q(event.preview, 160));
  if (typeof event.durationMs === "number") parts.push(`${Math.round(event.durationMs)} ms`);
  if (str(event.error)) parts.push(`erro: ${free(event.error, 240)}`);
  return parts.join(" · ");
}

function traceTurnLine(turn: Rec): string {
  const parts = [`${utcTime(turn.startedAt) ?? "?"} turno ${one(turn.turnId, 60)} ${one(turn.status, 20)}`];
  const runtime = runtimeOf(turn);
  if (runtime) parts.push(runtime);
  if (typeof turn.inputTokens === "number" || typeof turn.outputTokens === "number")
    parts.push(`tokens ${turn.inputTokens ?? "?"} entrada / ${turn.outputTokens ?? "?"} saída`);
  if (str(turn.outputState)) parts.push(`saída ${one(turn.outputState, 20)}`);
  if (typeof turn.completedAt === "number" && typeof turn.startedAt === "number")
    parts.push(`${Math.round((turn.completedAt - turn.startedAt) / 1000)} s`);
  if (str(turn.abortReason)) parts.push(`abortado: ${free(turn.abortReason, 160)}`);
  if (str(turn.error)) parts.push(`erro: ${free(turn.error, 240)}`);
  return parts.join(" · ");
}

const renderTrace: Renderer = (p, input) => {
  // `--raw`, `--show-system-prompt`, `--show-user-prompt` and `--include-stream` asked for what the text leaves out:
  // the call keeps the JSON (correctness review of #1383).
  if (["raw", "showSystemPrompt", "showUserPrompt", "includeStream"].some((flag) => input[flag] === true)) return null;
  const trace = p.trace;
  if (!isRec(trace) || !Array.isArray(trace.events) || !Array.isArray(trace.turns)) return null;
  const events = trace.events.filter(isRec);
  const turns = trace.turns.filter(isRec);
  if (events.length !== trace.events.length || turns.length !== trace.turns.length) return null;
  if (!events.every((event) => str(event.eventType) && typeof event.timestamp === "number")) return null;
  if (!turns.every((turn) => str(turn.turnId) && typeof turn.startedAt === "number")) return null;
  const session = str(trace.sessionName) ?? str(trace.sessionKey) ?? str(trace.session) ?? "?";
  const items = [
    ...events.map((event) => ({ at: event.timestamp as number, line: traceEventLine(event) })),
    ...turns.map((turn) => ({ at: turn.startedAt as number, line: traceTurnLine(turn) })),
  ].sort((a, b) => a.at - b.at);
  const filters = isRec(trace.filters) ? trace.filters : {};
  const day = items.length > 0 ? new Date(items[0]!.at).toISOString().slice(0, 10) : null;
  const lines = [
    `trace de ${one(session, 120)}: ${events.length} evento(s), ${turns.length} turno(s)${typeof filters.limit === "number" ? ` (limite ${filters.limit})` : ""}${day ? ` · ${day}, horários UTC` : ""}`,
  ];
  if (items.length === 0) lines.push("nenhuma linha no trace para esse filtro");
  // A new UTC day gets its own line, so a time after midnight is never read as the day of the header (review B7).
  let current = day;
  for (const item of items) {
    const itemDay = new Date(item.at).toISOString().slice(0, 10);
    if (itemDay !== current) lines.push(`dia ${itemDay} (UTC)`);
    current = itemDay;
    lines.push(item.line);
  }
  if (isRec(p.explanation)) {
    const explanation = p.explanation;
    const findings = Array.isArray(explanation.findings) ? explanation.findings.filter(isRec) : [];
    lines.push(`diagnóstico: ${one(explanation.status, 30)} · ${findings.length} achado(s)`);
    for (const finding of findings) {
      const at = utcTime(finding.timestamp);
      lines.push(
        `- ${one(finding.severity, 20)} ${one(finding.code, 60)}: ${free(finding.title, 160)}${str(finding.detail) ? ` (${free(finding.detail, 160)})` : ""}${at ? ` às ${at}` : ""}${str(finding.turnId) ? ` turno ${one(finding.turnId, 60)}` : ""}`,
      );
      if (str(finding.hint)) lines.push(`  dica: ${free(finding.hint, 240)}`);
    }
  }
  lines.push(isRec(p.explanation) ? TRACE_MORE : `${TRACE_MORE}; o diagnóstico, com --explain`);
  return lines;
};

// `--json` alone does not load prompts nor blobs: each comes with its own flag (correctness review of 4da0a75, N2).
const TRACE_MORE =
  "prompts com --show-system-prompt ou --show-user-prompt; payloads e blobs brutos com --raw; stream com --include-stream";

// --------------------------------------------------------------------------------------------------------- self whoami

function sectionStatus(section: unknown): { ok: boolean; data: Rec | null; reason: string | null } {
  if (!isRec(section)) return { ok: false, data: null, reason: null };
  return {
    ok: section.status === "ok",
    data: isRec(section.data) ? section.data : null,
    reason: str(section.reason) ?? str(section.status),
  };
}

const renderWhoami: Renderer = (p) => {
  const identity = p.identity;
  if (!isRec(identity) || !str(identity.kind)) return null;
  const meta = isRec(identity.metadata) ? identity.metadata : {};
  const lines = [
    `agente ${one(identity.agentId ?? "?", 80)} na sessão ${one(str(identity.sessionName) ?? str(identity.sessionKey) ?? "?", 120)} · contexto ${one(identity.kind, 40)}`,
  ];
  const runtime = runtimeOf({ provider: meta.runtimeProvider, model: meta.runtimeModel, effort: meta.runtimeEffort });
  if (runtime) lines.push(`runtime: ${runtime}`);
  const actor = sectionStatus(p.actor);
  if (actor.ok && actor.data) {
    const who = [
      one(actor.data.actorType, 20),
      str(actor.data.contactId) ? `contato ${one(actor.data.contactId, 60)}` : null,
      str(actor.data.agentId) ? `agente ${one(actor.data.agentId, 60)}` : null,
      str(meta.actorDisplayName) ? q(meta.actorDisplayName, 80) : null,
    ].filter(Boolean);
    lines.push(`quem pediu este turno: ${who.join(" ")}`);
  } else lines.push(`quem pediu este turno: indisponível${actor.reason ? ` (${free(actor.reason, 160)})` : ""}`);
  const chat = sectionStatus(p.chat);
  const chatData = chat.data && isRec(chat.data.chat) ? chat.data.chat : null;
  if (chat.ok && chatData)
    lines.push(
      `chat: ${[one(chatData.channel, 20), one(chatData.chatType, 20), one(chatData.id, 80), str(chatData.instanceId) ? `instância ${one(chatData.instanceId, 60)}` : null].filter(Boolean).join(" · ")}`,
    );
  else if (chat.data && isRec(chat.data.sourceFallback)) {
    // Partial: no canonical chat record, but the turn knows where it came from (review B8).
    const source = chat.data.sourceFallback;
    const known = [
      str(source.channel) ? one(source.channel, 20) : null,
      str(source.accountId) ? `conta ${one(source.accountId, 60)}` : null,
      str(source.chatId) ? `chat ${one(source.chatId, 120)}` : null,
      str(source.threadId) ? `thread ${one(source.threadId, 80)}` : null,
    ].filter(Boolean);
    lines.push(`chat: parcial, sem registro canônico; origem do turno: ${known.length > 0 ? known.join(" · ") : "?"}`);
  } else lines.push(`chat: indisponível${chat.reason ? ` (${free(chat.reason, 160)})` : ""}`);
  const route = sectionStatus(p.route);
  const routeData = route.data && isRec(route.data.boundRoute) ? route.data.boundRoute : null;
  if (route.ok && routeData)
    lines.push(
      `rota: ${one(routeData.pattern ?? routeData.id ?? routeData.routeId ?? "?", 120)}${str(routeData.pattern) && routeData.id !== undefined ? ` (id ${one(routeData.id, 40)})` : ""}`,
    );
  else lines.push(`rota: nenhuma${route.reason ? ` (${free(route.reason, 160)})` : ""}`);
  const expires = utcDateTime(identity.expiresAt);
  if (expires) lines.push(`este contexto vale até ${expires}`);
  if (Array.isArray(p.nextReads) && p.nextReads.length > 0)
    lines.push(
      `mais: ${p.nextReads
        .filter((read) => typeof read === "string")
        .map((read) => one(read, 80))
        .join(" · ")}`,
    );
  return lines;
};

// ------------------------------------------------------------------------------------------------------- daemon status

function processLine(label: string, proc: Rec, pm2Read: boolean): string {
  // Without PM2 the status is a default, not a reading (correctness review of 4da0a75, N5).
  const status = pm2Read
    ? one(proc.status ?? (proc.online === true ? "online" : "?"), 30)
    : "estado não lido (PM2 indisponível)";
  const parts = [`${label}: ${status}`];
  const version = str(proc.runningVersion);
  if (version)
    parts.push(
      `versão ${version}${str(proc.diskVersion) && proc.diskVersion !== version ? ` (no disco ${one(proc.diskVersion, 40)})` : ""}`,
    );
  if (typeof proc.pid === "number") parts.push(`pid ${proc.pid}`);
  if (typeof proc.memoryMb === "number") parts.push(`${Math.round(proc.memoryMb)} MB`);
  if (typeof proc.cpu === "number") parts.push(`CPU ${proc.cpu}%`);
  const startedAt = utcDateTime(proc.startedAt);
  if (startedAt) parts.push(`desde ${startedAt}`);
  const stale = [
    proc.stale === true ? "processo velho" : null,
    proc.codeStale === true ? "código velho" : null,
    proc.envStale === true ? "ambiente velho" : null,
  ].filter(Boolean);
  if (stale.length > 0) parts.push(`DESATUALIZADO: ${stale.join(", ")} (reinicie)`);
  if (proc.matchesCli === false) parts.push("versão diferente da deste CLI");
  return parts.join(" · ");
}

const renderDaemonStatus: Renderer = (p) => {
  if (!isRec(p.ravi) || !str(p.ravi.status)) return null;
  const runtime = isRec(p.runtime) ? p.runtime : {};
  const pm2Read = p.pm2Available !== false;
  const lines = [processLine("daemon ravi", p.ravi, pm2Read)];
  if (isRec(runtime.channels)) lines.push(processLine("canais ravi-channels", runtime.channels, pm2Read));
  // Without PM2 the alignment and the infrastructure states are defaults of an empty process list, not readings.
  if (pm2Read && str(runtime.alignment)) lines.push(`alinhamento daemon/canais/CLI: ${one(runtime.alignment, 40)}`);
  if (isRec(runtime.cli) && str(runtime.cli.version)) lines.push(`CLI: versão ${one(runtime.cli.version, 40)}`);
  if (pm2Read && isRec(p.infrastructure))
    for (const [name, infra] of Object.entries(p.infrastructure))
      if (isRec(infra))
        lines.push(
          `${one(name, 40)}: ${one(infra.status, 40)}${typeof infra.pid === "number" ? ` · pid ${infra.pid}` : ""}`,
        );
  if (Array.isArray(p.processes) && p.processes.length > 0)
    lines.push(
      `PM2: ${p.processes
        .filter(isRec)
        .map((proc) => `${one(proc.name, 40)} ${one(proc.status, 20)}`)
        .join(" · ")}`,
    );
  const warnings = [
    ...(Array.isArray(p.warnings) ? p.warnings : []),
    ...(Array.isArray(p.ravi.warnings) ? p.ravi.warnings : []),
    ...(isRec(runtime.channels) && Array.isArray(runtime.channels.warnings) ? runtime.channels.warnings : []),
  ];
  // The top-level list already gathers the warnings of both processes: print each distinct warning once, in order.
  const seen = new Set<string>();
  for (const warning of warnings) {
    const text = free(isRec(warning) ? (warning.message ?? JSON.stringify(warning)) : warning, 300);
    if (seen.has(text)) continue;
    seen.add(text);
    lines.push(`AVISO: ${text}`);
  }
  if (p.pm2Available === false) lines.push("PM2 indisponível: estado dos processos não lido");
  return lines;
};

// --------------------------------------------------------------------------------------------------------- daemon logs

const renderDaemonLogs: Renderer = (p) => {
  // Only the read: `--clear` and `--path` answer with other shapes and keep the JSON.
  if (p.action !== "logs" || !Array.isArray(p.records) || !p.records.every(isRec)) return null;
  const records = p.records as Rec[];
  if (!records.every((record) => typeof record.line === "string")) return null;
  const lines = [
    `log do processo ${one(p.process ?? "ravi", 40)}: ${records.length} linha(s)${str(p.tail) || typeof p.tail === "number" ? ` (últimas ${one(p.tail, 10)} por arquivo)` : ""}`,
  ];
  if (typeof p.pm2Status === "number" && p.pm2Status !== 0) lines.push(`AVISO: o PM2 saiu com ${p.pm2Status}`);
  for (const record of records) {
    lines.push(quoted(record.stream === "stderr" ? `[stderr] ${record.line as string}` : (record.line as string), ""));
  }
  return lines;
};

// ----------------------------------------------------------------------------------------------------------- apps run

const renderAppsRun: Renderer = (p) => {
  // A failed operation never reaches this renderer: the router answers it without stdout and the app error contract
  // turns it into an error envelope (review N2). Anything but a completed answer with both streams keeps the JSON.
  if (!str(p.appId) || !str(p.operation) || p.status !== "completed" || p.ok !== true) return null;
  if (typeof p.stdout !== "string" || typeof p.stderr !== "string") return null;
  const exit = typeof p.exitCode === "number" ? ` exit ${p.exitCode}` : "";
  const lines = [
    `app ${one(p.appId, 60)} ${one(p.operation, 60)}: ${one(p.status, 30)}${exit}${typeof p.durationMs === "number" ? ` em ${Math.round(p.durationMs)} ms` : ""}${p.mutating === true ? " · declarada como operação que muda estado" : ""}`,
  ];
  // The app's own output, quoted. A result the app gave only as JSON (empty stdout) is printed as quoted JSON.
  // The operation already ran once. What it changed is only what the app reports below: the manifest declaration
  // proves no write (review of #1383, B9), and an omitted `mutating` reads as false (B1). The text never invites a
  // second run and never states that something was or was not written.
  lines.push(
    p.mutating === true
      ? "a operação já rodou uma vez e pode ter mudado estado: o que ela mudou é o que o app reporta abaixo; confira o efeito com a leitura do próprio app, não a rode de novo"
      : "a operação já rodou uma vez: o que ela fez é o que o app reporta abaixo; confira o efeito antes de qualquer nova chamada, não a repita para ver detalhes",
  );
  if (p.stdout.length > 0) lines.push("saída do app:", quoted(p.stdout));
  else if (p.result !== undefined && p.result !== null)
    lines.push("resultado do app:", quoted(JSON.stringify(p.result, null, 2)));
  else lines.push("(o app não escreveu nada na saída)");
  if (p.stderr.trim().length > 0) lines.push("stderr do app:", quoted(p.stderr));
  return lines;
};

// ------------------------------------------------------------------------------------------------------------- skills

/** A shell word: kept bare when it is safe, otherwise between single quotes; null when it does not fit one line. */
function shellWord(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value))
    return null;
  return /^[A-Za-z0-9._/:@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

/** The `skills show` call for this catalog skill, or null when the name does not fit one shell word. */
function skillShowCall(skillName: string, input: Rec): string | null {
  const ref = shellWord(typeof input.name === "string" ? input.name : skillName);
  return ref ? `ravi skills show ${ref}` : null;
}

/**
 * A URL with user info (`scheme://user:pass@host`) printed without it. The scheme starts where no scheme character
 * precedes it, so a long run of `a.` is tried once and not at every dot (quadratic; security review of 45e8a3f, N3), and
 * the user info runs to the LAST `@` before the path, as URL parsers and git read it, so `u:p@ss@host` hides all of
 * `u:p@ss` (N4).
 */
function withoutUrlCredentials(value: string): string {
  return value.replace(/(?<![A-Za-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^\s/]*@/gi, "$1[REDACTED]@");
}

const SKILL_NAME_MAX = 200;

const renderSkillShow: Renderer = (p, input) => {
  // `--raw` asked for the bytes of one file (often redirected to a file): no frame around them.
  if (input.raw === true) return null;
  // A skill selected by `--source`, `--installed` or `--project` keeps the JSON: the loaded-skill detection resolves the
  // `# <name>` line against the catalog, so a same-named catalog skill would take its place in the evidence, and a
  // `--source` URL may carry credentials (correctness review and CodeRabbit on 8f5dee6, N2).
  if (
    (input.source !== undefined && input.source !== null) ||
    input.installed === true ||
    (input.project !== undefined && input.project !== null)
  )
    return null;
  const skill = p.skill;
  if (!isRec(skill) || !str(skill.name) || typeof skill.content !== "string") return null;
  // `--file` (and `--raw` with it) asked for one file of the skill: that file is the answer, not the SKILL.md (review B1).
  const file = p.file === undefined ? null : p.file;
  if (file !== null && (!isRec(file) || !str(file.path) || typeof file.content !== "string")) return null;
  // The `# <name>` line is the identity the loaded-skill detection reads: never cut it; a name too long for one line
  // keeps the JSON (correctness review of 4da0a75, N6).
  if (Array.from(one(skill.name, Number.POSITIVE_INFINITY)).length > SKILL_NAME_MAX) return null;
  const name = one(skill.name, Number.POSITIVE_INFINITY);
  const label = str(skill.pluginName) ? `${one(skill.pluginName, 60)}:${name}` : name;
  const call = skillShowCall(skill.name as string, input);
  const auxiliary = file !== null && file.path !== "SKILL.md";
  // `# <name>` and `Path:` keep the shape the loaded-skill detection reads from the output of a turn
  // (`parseSkillFromShowOutput` in src/runtime/skill-visibility.ts); quoted content can never match either line.
  const lines = [`# ${name}`];
  // A Library skill names its ref and version (review of #1383, B11).
  const library = str(p.ref)
    ? ` · Biblioteca ${one(p.ref, 120)}${typeof p.version === "number" ? ` versão ${p.version}` : ""}`
    : "";
  lines.push(
    auxiliary
      ? `arquivo ${one(file.path, 300)} da skill ${label}${library} (o SKILL.md não está abaixo${call ? `; abra com ${call}` : ""})`
      : `${file ? "SKILL.md da " : ""}skill ${label}${library}${str(skill.source) ? ` · fonte ${one(withoutUrlCredentials(skill.source as string), 40)}` : ""}${str(skill.skillFilePath) ? ` · ${one(skill.skillFilePath, 300)}` : ""}`,
  );
  // A Library answer from the local cache may not be the published version: same warning as the JSON's `stale`
  // (review of #1383, B11), with or without `--file`.
  if (p.stale === true)
    lines.push(
      "AVISO: cópia offline do cache local; a Biblioteca não respondeu, pode não ser a versão publicada agora",
    );
  if (str(skill.path)) lines.push(`Path: ${one(skill.path, 300)}`);
  lines.push(quoted(file ? (file.content as string) : skill.content));
  const files = Array.isArray(p.files) ? p.files.filter((entry): entry is string => typeof entry === "string") : [];
  if (files.length > 1)
    lines.push(
      `arquivos desta skill: ${files.map((entry) => one(entry, 120)).join(", ")}${call ? ` · abra um: ${call} --file <caminho>` : ""}`,
    );
  return lines;
};

const renderSkillsList: Renderer = (p) => {
  if (!Array.isArray(p.items) || !p.items.every((item) => isRec(item) && !!str(item.name))) return null;
  const items = p.items as Rec[];
  const total = count(p.total) ?? items.length;
  if (items.length === 0) return [`nenhuma skill (total ${total})`];
  const lines = [
    `${items.length} de ${total} skill(s)${str(p.source) ? ` · fonte ${one(withoutUrlCredentials(p.source as string), 40)}` : ""}`,
  ];
  for (const item of items) {
    const name = str(item.pluginName) ? `${one(item.pluginName, 60)}:${one(item.name, 80)}` : one(item.name, 80);
    // The first line of the description says what the skill is for; the rest is in `skills show`.
    const description = typeof item.description === "string" ? free(item.description.split("\n")[0], 160) : "";
    lines.push(`- ${name}${description ? ` — ${description}` : ""}`);
  }
  if (isRec(p.pagination) && p.pagination.hasMore === true && str(p.pagination.nextCommand)) {
    const next = p.pagination.nextCommand as string;
    // A next command that repeats a credential of the `--source` URL is not printed (CodeRabbit on 8f5dee6).
    lines.push(
      withoutUrlCredentials(next) === next
        ? `mais: ${one(next, 300)}`
        : "mais: há mais itens; repita a chamada com o próximo --offset (o comando não é mostrado: a fonte leva credencial)",
    );
  }
  lines.push("leia uma: ravi skills show <nome>");
  return lines;
};

// --------------------------------------------------------------------------------------------------------------- cron

function cronScheduleLabel(job: Rec): string {
  if (str(job.scheduleDescription)) return one(job.scheduleDescription, 120);
  return isRec(job.schedule) ? one(JSON.stringify(job.schedule), 120) : "?";
}

function cronLastRun(job: Rec): string | null {
  if (!str(job.lastStatus)) return null;
  const at = utcDateTime(job.lastRunAt);
  return `última: ${one(job.lastStatus, 20)}${at ? ` em ${at}` : ""}${str(job.lastError) ? ` (${free(job.lastError, 200)})` : ""}`;
}

/** What keeps a job from running or delivering, or null when nothing does (review of #1383, B4). */
function cronProblem(job: Rec): string | null {
  const problems: string[] = [];
  if (str(job.ownershipError)) problems.push(`dono: ${one(job.ownershipError, 160)}`);
  const target = isRec(job.targetResolution) ? job.targetResolution : null;
  if (target && str(target.state) && target.state !== "ok" && target.state !== "derived_key")
    problems.push(`destino: ${one(target.state, 40)}${str(target.detail) ? ` (${one(target.detail, 160)})` : ""}`);
  return problems.length > 0 ? problems.join("; ") : null;
}

/** The reply session does not resolve, so delivery falls back to the derived key: it works, `doctor` warns (review N2). */
function cronDerivedKey(job: Rec): boolean {
  return isRec(job.targetResolution) && job.targetResolution.state === "derived_key";
}

function cronNextRun(job: Rec): string | null {
  if (job.enabled !== true) return null;
  const at = utcDateTime(job.nextRunAt);
  return at ? `próxima ${at}` : null;
}

function isCronJob(value: unknown): value is Rec {
  return isRec(value) && !!str(value.id) && typeof value.enabled === "boolean";
}

const renderCronList: Renderer = (p) => {
  if (!Array.isArray(p.items) || !p.items.every(isCronJob)) return null;
  const items = p.items as Rec[];
  const total = count(p.total) ?? items.length;
  const filters = isRec(p.filters) ? p.filters : {};
  // A tag filter or a scoped listing is not the whole set: the first line says so (correctness review of 4da0a75, N8).
  const scope = [
    str(filters.agentId) ? ` do agente ${one(filters.agentId, 60)}` : "",
    str(filters.tag) ? ` · tag ${q(filters.tag, 60)}` : "",
    filters.visibility === "scoped" ? " · visibilidade parcial: pode omitir crons que você não vê" : "",
  ].join("");
  if (items.length === 0) return [`nenhum cron${scope} (total ${total})`];
  const lines = [`${items.length} de ${total} cron(s)${scope}`];
  for (const job of items) {
    const parts = [
      one(job.id, 40),
      str(job.name) ? q(job.name, 80) : null,
      job.enabled ? "ativo" : "desligado",
      cronProblem(job) ? `NÃO RODA OU NÃO ENTREGA: ${cronProblem(job)}` : null,
      cronScheduleLabel(job),
      str(job.executionType) ? one(job.executionType, 20) : null,
      cronNextRun(job),
      cronLastRun(job),
    ].filter(Boolean);
    lines.push(`- ${parts.join(" · ")}`);
  }
  if (isRec(p.pagination) && p.pagination.hasMore === true && str(p.pagination.nextCommand)) {
    const next = p.pagination.nextCommand as string;
    // A next command that repeats a credential of the `--source` URL is not printed (CodeRabbit on 8f5dee6).
    lines.push(
      withoutUrlCredentials(next) === next
        ? `mais: ${one(next, 300)}`
        : "mais: há mais itens; repita a chamada com o próximo --offset (o comando não é mostrado: a fonte leva credencial)",
    );
  }
  lines.push("detalhe de um: ravi cron show <id>");
  return lines;
};

const renderCronShow: Renderer = (p) => {
  const job = p.job;
  if (!isCronJob(job)) return null;
  const lines = [
    `cron ${one(job.id, 40)}${str(job.name) ? ` ${q(job.name, 80)}` : ""} · ${job.enabled ? "ativo" : "desligado"} · ${cronScheduleLabel(job)}${job.deleteAfterRun === true ? " · apaga depois de rodar" : ""}`,
  ];
  const runsAs =
    job.runsAsOperator === true
      ? "operador"
      : str(job.ownerPrincipal)
        ? one(job.ownerPrincipal, 80)
        : "dono não definido";
  const problem = cronProblem(job);
  const shell = job.executionType === "shell";
  lines.push(
    `roda como: ${runsAs} · ${shell ? `shell (dono ${one(job.ownerAgentId ?? job.agentId ?? "?", 60)})` : `agente ${one(job.effectiveAgentId ?? job.agentId ?? "?", 60)}`}${!problem && !shell && str(job.replySession) ? ` · responde em ${one(job.replySession, 120)}${cronDerivedKey(job) ? " (sessão não resolve; entrega por chave derivada)" : ""}` : ""}`,
  );
  if (problem) lines.push(`NÃO RODA OU NÃO ENTREGA: ${problem}`);
  if (shell)
    lines.push(
      `${cronDerivedKey(job) && !problem ? "aviso de erro por chave derivada (a sessão não resolve) · " : ""}comando, ação de erro${str(job.shellTimeoutDescription) ? ` e timeout (${one(job.shellTimeoutDescription, 40)})` : " e timeout"}: ravi cron show ${one(job.id, 40)} --json`,
    );
  const next = cronNextRun(job);
  if (next) lines.push(next);
  const last = cronLastRun(job);
  lines.push(last ?? "ainda não rodou");
  if (typeof job.message === "string" && job.message.length > 0) lines.push("mensagem:", quoted(job.message));
  return lines;
};

// ------------------------------------------------------------------------------------------------ permissions inventory

function countsOf(list: unknown, keys: string[]): string | null {
  if (!Array.isArray(list)) return null;
  const rows = list.filter(isRec).filter((row) => typeof row.count === "number");
  if (rows.length === 0) return null;
  return rows.map((row) => `${keys.map((key) => one(row[key], 60)).join("/")} ${row.count}`).join(", ");
}

const renderPermissionsInventory: Renderer = (p) => {
  // The code inventory (`--code`) is a different, long answer: it keeps the JSON.
  if (p.code !== null && p.code !== undefined) return null;
  const data = p.data;
  if (!isRec(data) || !isRec(data.agents) || !isRec(data.chatGrants) || !isRec(data.contacts) || !isRec(data.owners))
    return null;
  const { agents, chatGrants, contacts, owners } = data;
  // Without the three totals the first line would be blank numbers: keep the JSON (review N3).
  if (count(agents.total) === null || count(chatGrants.total) === null || count(owners.withOwnerTag) === null)
    return null;
  const lines = [
    `inventário de permissões: ${one(agents.total, 10)} agente(s), ${one(chatGrants.total, 10)} grant(s) de chat, ${one(owners.withOwnerTag, 10)} dono(s) com tag`,
  ];
  const byProfile = countsOf(agents.byProfile, ["profile"]);
  if (byProfile) lines.push(`agentes por perfil: ${byProfile}`);
  if (typeof agents.withContactSandbox === "number")
    lines.push(`agentes com sandbox de contato: ${agents.withContactSandbox}`);
  const grants = countsOf(chatGrants.byProfileAndScope, ["profile", "scope"]);
  if (grants) lines.push(`grants de chat: ${grants}`);
  if (typeof chatGrants.orphaned === "number" && chatGrants.orphaned > 0)
    lines.push(`AVISO: ${chatGrants.orphaned} grant(s) de chat órfão(s)`);
  if (typeof chatGrants.onBlockedOrOptedOut === "number" && chatGrants.onBlockedOrOptedOut > 0)
    lines.push(`AVISO: ${chatGrants.onBlockedOrOptedOut} grant(s) em contato bloqueado ou que saiu`);
  if (typeof owners.inertOwnerTag === "number" && owners.inertOwnerTag > 0)
    lines.push(`AVISO: ${owners.inertOwnerTag} tag(s) de dono sem efeito (contato não aprovado)`);
  const contactStatus = countsOf(contacts.byStatus, ["status"]);
  if (contactStatus) lines.push(`contatos por status: ${contactStatus}`);
  return lines;
};

/** Fatia 2 renderers, keyed by `<group path> <command>` as in `commandOperation`. All of them are reads. */
export const READ_RENDERERS: Record<string, Renderer> = {
  "sessions threads": renderThreads,
  "sessions read": renderRead,
  "sessions trace": renderTrace,
  "self whoami": renderWhoami,
  "daemon status": renderDaemonStatus,
  "daemon logs": renderDaemonLogs,
  "apps run": renderAppsRun,
  "skills show": renderSkillShow,
  "skills list": renderSkillsList,
  "cron list": renderCronList,
  "cron show": renderCronShow,
  "permissions inventory": renderPermissionsInventory,
};

/**
 * Whether the answer is a read (repeat with --json to see the detail) or a write (do not repeat it for that). Every
 * fatia 2 command is a read except `apps run`, which may have written whatever it declares (review of #1383, B1).
 */
export function isReadResult(op: string, _payload: Rec): boolean {
  // `mutating: false` is also what an omitted declaration reads as, so `apps run` is never offered as a repeatable read.
  if (op === "apps run") return false;
  return Object.hasOwn(READ_RENDERERS, op);
}
