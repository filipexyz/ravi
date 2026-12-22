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

import { SLACK_THREAD_REPLAY_WINDOW_MS } from "../channels/slack/thread-request-identity.js";
import type { ContractErrorEnvelope } from "./agent-contract.js";
import { isRec, one, type Rec, type Renderer, type RenderResult, sessionLabel, str } from "./agent-text-format.js";
import { READ_RENDERERS, asksAudit, isReadResult } from "./agent-text-reads.js";

/**
 * The env a daemon-spawned automation carries (`RAVI_AUTOMATION_PRINCIPAL_ENV` in `src/runtime/turn-origin.ts`; a test
 * pins the two together). Kept as a literal: this module is loaded by every CLI error path, and tests that mock
 * `turn-origin` partially would fail to load it.
 */
const AUTOMATION_PRINCIPAL_ENV = "RAVI_AUTOMATION_PRINCIPAL";

/** Set to `json` to keep the JSON output inside an agent turn (a script that parses it without `--json`). */
export const CLI_OUTPUT_ENV = "RAVI_CLI_OUTPUT";

/** Where the full detail lives. A read can be repeated to see it; a write must not be repeated for that. */
const FULL_DETAIL_READ = "detalhe completo: repita com --json";
const FULL_DETAIL_WRITE =
  "detalhe completo: passe --json na próxima chamada; este comando muda estado, não o repita só para ver detalhes";
/** `apps run`: the operation ran, and only the app's own report says what it changed (review of #1383, B9). */
const FULL_DETAIL_APP_RUN =
  "detalhe completo: passe --json na próxima chamada; a operação já rodou e pode ter mudado estado, não a repita só para ver detalhes";

/**
 * `RAVI_CLI_OUTPUT=json` in a process that holds a runtime context key: behave as if `--json` was passed, for the
 * result and for errors (the envelope on stdout). The operator's terminal (no context key) is not affected.
 */
export function isJsonForcedByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[CLI_OUTPUT_ENV]?.trim().toLowerCase() === "json" && !!env.RAVI_CONTEXT_KEY?.trim();
}

/** True when this CLI process runs a command for an agent turn (not the operator's terminal, an app or a cron). */
export function isAgentTurnTextOutput(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env[CLI_OUTPUT_ENV]?.trim().toLowerCase() === "json") return false;
  if (!env.RAVI_CONTEXT_KEY?.trim()) return false;
  if (!env.RAVI_SESSION_NAME?.trim() && !env.RAVI_SESSION_KEY?.trim()) return false;
  if (env.RAVI_APP_ID?.trim()) return false;
  if (env[AUTOMATION_PRINCIPAL_ENV]?.trim()) return false;
  return true;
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
  if (
    !requestId ||
    p.status !== "queued" ||
    p.queued !== true ||
    !isRec(p.child) ||
    !str(p.child.status) ||
    typeof p.publishPending !== "boolean"
  )
    return null;
  const replayed = p.replayed === true;
  const title = str(p.title) ? ` "${one(p.title, 120)}"` : "";
  const lines = [
    replayed
      ? `thread já pedida${title}: ${requestId} · recibo: duplicate (nada novo foi criado)`
      : `thread pedida${title}: ${requestId} · recibo: queued`,
  ];
  // Never print a key: the payload's own key names the outbox job, and the caller's key, shortened or retyped,
  // names another request. Either one passed back as --idempotency-key creates a second thread.
  const callerKey = typeof input.idempotencyKey === "string" && input.idempotencyKey.trim() !== "";
  if (!replayed) {
    lines.push(
      callerKey
        ? "repetir é seguro só com a MESMA --idempotency-key desta chamada, sem mudar nada: devolve este pedido"
        : `sem --idempotency-key: repetir a mesma mensagem só devolve este pedido por ${SLACK_THREAD_REPLAY_WINDOW_MS / 60_000} min e enquanto ele está vivo; depois disso confira com ravi sessions threads antes de repetir`,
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
  if (!messageId || p.status !== "published" || !isRec(p.thread)) return null;
  const thread = p.thread;
  const target = str(thread.childSessionName) ?? str(thread.requestId) ?? str(p.requestId) ?? "thread";
  const receipt =
    isRec(p.receipt) && (p.receipt.state === "queued" || p.receipt.state === "duplicate") ? p.receipt : null;
  const check = `ravi sessions read ${one(target, 120)} --count 3`;
  const first = receipt
    ? [`instrução na fila da thread ${one(target, 120)} · recibo: ${receipt.state} · mensagem ${messageId}`]
    : // A daemon without the receipt only says it published: no queue receipt and no dedupe promise.
      [`instrução publicada para a thread ${one(target, 120)} · mensagem ${messageId} · sem recibo de fila`];
  if (str(thread.status)) first.push(`thread ${thread.status}`);
  const lines = [first.join(" · ")];
  if (p.reopened === true) lines.push("a thread estava fechada e foi reaberta por esta mensagem");
  else if (p.continued === true) lines.push("a thread parada foi retomada por esta mensagem (--continue)");
  if (receipt) {
    // The stream's dedupe window starts at the FIRST accepted send and a duplicate does not renew it (review of
    // #1377: a send queued again 28 s after a duplicate receipt). Only a fresh `queued` receipt knows the window
    // starts now; a duplicate or a send confirmed after a timeout does not know what is left of it.
    const how =
      receipt.deduplicatedBy === "key"
        ? "o mesmo comando, na mesma thread e com a MESMA --idempotency-key desta chamada,"
        : receipt.deduplicatedBy === "content"
          ? "o comando idêntico (mesma thread, mesmo texto e mesmas flags, como --steer)"
          : null;
    const window = typeof receipt.dedupeWindowSeconds === "number" ? receipt.dedupeWindowSeconds : null;
    if (receipt.state === "duplicate")
      lines.push(
        `a instrução já tinha sido aceita antes; o prazo que resta da janela é desconhecido: não repita, confira com ${check}`,
      );
    else if (receipt.confirmedAfterTimeout === true)
      lines.push(
        `a primeira publicação demorou; a fila confirmou que a instrução entrou uma vez só, sem dizer quando: o prazo que resta é desconhecido, confira com ${check} antes de repetir`,
      );
    else
      lines.push(
        how && window
          ? `repetir ${how} em até ${window} s contados deste envio não entrega de novo; depois disso entrega de novo: confira com ${check} antes de repetir`
          : `antes de repetir, confira com ${check}: o recibo não diz como nem por quanto tempo a repetição é segura`,
      );
  } else {
    lines.push(`antes de repetir, confira com ${check}: sem recibo não há garantia contra entrega duplicada`);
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

const renderHandoffs: Renderer = (p, input) => {
  // `--audit` adds a report this text does not word: the JSON carries it whole (security review of acf3435, N1).
  if (asksAudit(p, input)) return null;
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
  if (!messageId || !parent || p.status !== "published") return null;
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
  if (
    !child ||
    !parent ||
    p.status !== "closed" ||
    !isRec(p.parentReturn) ||
    typeof p.parentReturn.requested !== "boolean" ||
    typeof p.parentReturn.delivered !== "boolean" ||
    typeof p.parentReturn.pending !== "boolean" ||
    typeof p.changed !== "boolean"
  )
    return null;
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

const SHA_PATTERN = /^[0-9a-f]{40}$/;

const renderPrPublish: Renderer = (p, input) => {
  const pr = isRec(p.pr) ? p.pr : {};
  const follow = isRec(p.follow) ? p.follow : {};
  const checks = isRec(p.checks) ? p.checks : {};
  const url = str(pr.url);
  // Compared raw, before any formatting, and held to the publication contract's SHA shape (src/pr/contracts.ts).
  const localSha = typeof p.localSha === "string" && SHA_PATTERN.test(p.localSha) ? p.localSha : null;
  // Equal to a valid localSha means valid too: one shape check covers both.
  const remoteSha = typeof p.remoteSha === "string" ? p.remoteSha : null;
  // Absent and invalid are different: a --expect-sha that was passed is held to the contract as typed (no trim),
  // and an empty or malformed one verifies nothing (the real service refuses it with USAGE_ERROR).
  const expectPassed = input.expectSha !== undefined && input.expectSha !== null;
  const expectSha = typeof input.expectSha === "string" && SHA_PATTERN.test(input.expectSha) ? input.expectSha : null;
  if (expectPassed && !expectSha)
    return {
      incomplete: [
        `pr publish: NÃO conferido: o --expect-sha desta chamada está vazio ou mal formado ("${one(input.expectSha, 80)}"); um SHA completo de 40 caracteres hexadecimais é obrigatório quando a opção é passada`,
        "nada abaixo foi conferido contra o head esperado: rode de novo com --expect-sha <sha completo> (git rev-parse HEAD na worktree)",
      ],
    };
  // The head this call asked for: a returned head that is not it was not verified by this call.
  if (expectSha && (localSha ?? one(p.localSha, 80)) !== expectSha)
    return {
      incomplete: [
        `pr publish: NÃO conferido: o head devolvido (${one(p.localSha, 80) || "nenhum"}) não é o --expect-sha pedido (${one(expectSha, 80)})`,
        `confira antes de seguir: gh pr view ${typeof pr.number === "number" ? pr.number : "<branch>"} --json headRefOid e git rev-parse HEAD na worktree`,
      ],
    };
  // Each claim needs its own evidence: the remote head equal to the local one, a ready PR, a verified follow.
  const missing = [
    url ? null : "pr.url",
    typeof pr.number === "number" && Number.isInteger(pr.number) && pr.number > 0 ? null : "pr.number",
    pr.ready === true ? null : "pr.ready",
    typeof pr.reused === "boolean" ? null : "pr.reused",
    localSha ? null : "localSha",
    localSha && remoteSha === localSha ? null : "remoteSha igual ao localSha",
    str(follow.triggerId) ? null : "follow.triggerId",
    str(follow.replySession) ? null : "follow.replySession",
    str(follow.verifiedAt) ? null : "follow.verifiedAt",
    str(checks.state) ? null : "checks.state",
  ].filter((field): field is string => !!field);
  if (missing.length > 0)
    return {
      incomplete: [
        `pr publish: resposta INCOMPLETA, não confirma publicação nem follow do CI; faltam: ${missing.join(", ")}`,
        `confira antes de seguir: gh pr view ${typeof pr.number === "number" ? pr.number : "<branch>"} --json headRefOid,isDraft e ravi pr publish com a mesma --expect-sha --dry-run --json`,
      ],
    };
  return [
    expectSha
      ? `PR ${pr.reused === true ? "existente reutilizada" : "aberta"}: ${one(url, 300)} · head ${localSha} publicado e conferido com o --expect-sha · pronta para revisão`
      : `PR ${pr.reused === true ? "existente reutilizada" : "aberta"}: ${one(url, 300)} · head ${localSha} publicado (remoto igual ao local), NÃO conferido contra um head esperado: a chamada não passou --expect-sha`,
    `CI: ${one(checks.state, 20)} (${typeof checks.count === "number" ? checks.count : "?"} checks) · follow do CI verificado em ${one(follow.replySession, 120)} (trigger ${one(follow.triggerId, 80)})`,
    ...(pr.bodyHead === "stale"
      ? ["o corpo da PR ainda cita um head anterior: o comando não edita PR existente, corrija à mão (gh api -X PATCH)"]
      : []),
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
  // `killed: true` means the stop request was sent to the process owner; `status` was read before it.
  return p.killed
    ? [
        `job ${one(p.id, 80)}: pedido de interrupção enviado, ainda não confirmado (último status: ${one(p.status, 20)})`,
        `confirme o fim com ravi jobs wait ${one(p.id, 80)} ou ravi jobs show ${one(p.id, 80)}`,
      ]
    : [`job ${one(p.id, 80)}: nada a parar, já terminou (${one(p.status, 20)})`];
};

/**
 * `sessions queue`: the same lines the local command prints, from the structured result, so an agent
 * turn through the gateway reads text and not the full JSON. Every state line carries the derived `text`.
 */
const renderSessionsQueue: Renderer = (p) => {
  if (!isRec(p.live) || !isRec(p.retained) || !Array.isArray(p.sessions)) return null;
  const lines: string[] = [];
  const pool = isRec(p.live.pool) ? p.live.pool : null;
  if (pool && typeof pool.active === "number" && typeof pool.limit === "number") {
    // Distinct sessions across the focus and the list: an explicit query returns its session only in focus.
    const runningNames = new Set<string>();
    for (const entry of [p.focus, ...(p.sessions as unknown[])]) {
      if (isRec(entry) && entry.activity === "running" && str(entry.sessionName))
        runningNames.add(str(entry.sessionName)!);
    }
    const running = runningNames.size;
    lines.push(
      `pool: ${pool.active}/${pool.limit} runtimes resident (idle warm ones included), ${running} visible running; background limit ${one(pool.backgroundLimit, 6)}, ${one(pool.interactiveReserved, 6)} reserved for people`,
    );
  } else {
    lines.push(
      `live state unknown: ${one(p.live.error ?? "no answer from the runtime host", 200)}; activity, credential holds and messages behind a turn are unknown`,
    );
  }
  const retained = p.retained;
  lines.push(
    `saved requests (no_slot): ${one(retained.eligible, 6)} eligible, ${one(retained.claimed, 6)} being resumed or uncertain, ${one(retained.closing, 6)} closing${retained.truncated === true ? "; listing truncated" : ""}`,
  );
  const coverage = isRec(p.coverage) ? p.coverage : null;
  const unavailable = [
    p.live.known === false || !pool ? "live runtime state" : null,
    coverage && isRec(coverage.retained) && coverage.retained.status !== "ok" ? "saved requests" : null,
    coverage && isRec(coverage.waits) && coverage.waits.status !== "ok" ? "thread waits" : null,
  ].filter((name): name is string => name !== null);
  if (isRec(p.focus) && str(p.focus.sessionName)) {
    const label = p.focus.source === "current" ? "this session" : "session";
    lines.push(`${label} (${str(p.focus.sessionName)}): ${one(p.focus.text, 400)}`);
  }
  const sessions = (p.sessions as unknown[]).filter(isRec);
  if (sessions.length === 0 && !(isRec(p.focus) && p.focus.source === "explicit")) {
    lines.push(
      `no visible session is running, has a request waiting or waits on someone${unavailable.length ? ` in the sources that answered (unavailable: ${unavailable.join(", ")})` : ""}`,
    );
  } else if (unavailable.length > 0) {
    lines.push(`incomplete: ${unavailable.join(", ")} unavailable`);
  }
  for (const entry of sessions) {
    if (!str(entry.sessionName)) continue;
    lines.push(`  ${str(entry.sessionName)}: ${one(entry.text, 400)}`);
  }
  if (typeof p.hiddenSessions === "number" && p.hiddenSessions > 0) {
    lines.push(`  (${p.hiddenSessions} more not visible to this context)`);
  }
  return lines;
};

/**
 * The commands agents call most, keyed by `<group path> <command>` as in `commandOperation`. Fatia 1: threads,
 * handoffs, publish, jobs and `sessions queue`; fatia 2 (`agent-text-reads.ts`): the reads measured next in the
 * turn audit.
 */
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
  "sessions queue": renderSessionsQueue,
  ...READ_RENDERERS,
};

/** Reads can be repeated with --json to see the detail; every other renderer is a write. */
const READ_OPS = new Set(["sessions handoffs", "sessions queue", "jobs list", "jobs show", "jobs tail", "jobs wait"]);

function isRead(op: string, payload: Rec): boolean {
  return READ_OPS.has(op) || isReadResult(op, payload);
}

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
  // A projection the caller chose (`--fields`) is printed as asked: no renderer drops one of its columns (review B3).
  if (input.fields !== undefined && input.fields !== null && input.fields !== false) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    // no-cause: A body that is not JSON is printed as is by the caller; the text is only a projection of JSON.
    return null;
  }
  if (!isRec(payload)) return null;
  let result: RenderResult;
  try {
    result = renderer(payload, input);
  } catch {
    // no-cause: A payload the renderer cannot read falls back to the JSON, which carries every field.
    return null;
  }
  if (result && !Array.isArray(result))
    return `${[...result.incomplete, JSON.stringify(payload, null, 2)].join("\n")}\n`;
  if (!result || result.length === 0 || !result[0]?.trim()) return null;
  const footer = op === "apps run" ? FULL_DETAIL_APP_RUN : isRead(op, payload) ? FULL_DETAIL_READ : FULL_DETAIL_WRITE;
  return `${[...result, footer].join("\n")}\n`;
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
    if (isRec(error.plan) || Array.isArray(error.plan)) {
      const plan = JSON.stringify(error.plan);
      lines.push(
        plan.length > 4000
          ? `plano (cortado em 4000 de ${plan.length} caracteres; o inteiro sai com --json): ${one(plan, 4000)}`
          : `plano: ${one(plan, 4000)}`,
      );
    }
  } else {
    lines.push(`ERRO ${one(error.code, 80)}: ${one(error.message, 400)}`);
    if (error.mayHaveRun === true)
      lines.push(
        "pode ter rodado: antes de repetir um comando que muda estado, confira o estado (show, list, read); um comando de leitura pode repetir",
      );
    else if (error.mayHaveRun === false)
      // Only the request that failed is said not to have run: steps before it (a host, an upload session) may have.
      lines.push(
        error.retryable === true ? "o pedido que falhou não rodou; pode repetir" : "o pedido que falhou não rodou",
      );
    else if (error.transient === true)
      // The field is absent: nothing is known, and "did not run" is not said.
      lines.push(
        error.retryable === true
          ? "não se sabe se rodou: confira o estado antes de repetir um comando que muda estado; um comando de leitura pode repetir"
          : "não se sabe se rodou: confira o estado antes de repetir um comando que muda estado",
      );
    else if (error.retryable === true) lines.push("pode repetir");
    // #1075: a transient failure must not be read as a rule about what the caller may do.
    if (error.transient === true)
      lines.push(
        "se continuar falhando, reporte este código como está; é uma falha temporária do Ravi, não permissão, modo somente leitura nem serviço indisponível",
      );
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
