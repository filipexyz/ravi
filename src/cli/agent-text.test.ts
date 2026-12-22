import { describe, expect, it } from "bun:test";
import { ContractError } from "./agent-contract.js";
import { errorDiagnostic } from "../utils/error-diagnostic.js";
import {
  CLI_OUTPUT_ENV,
  hasAgentTextRenderer,
  isAgentTurnTextOutput,
  renderAgentErrorText,
  renderAgentSuccessText,
} from "./agent-text.js";
import {
  sessionCloseThreadReturnSchema,
  sessionCreateThreadReturnSchema,
  sessionHandoffAckReturnSchema,
  sessionHandoffsReturnSchema,
  sessionReportReturnSchema,
  sessionThreadSendReturnSchema,
} from "./commands/sessions.js";
import { resultSchema as prPublishResultSchema } from "../pr/contracts.js";
import { RAVI_AUTOMATION_PRINCIPAL_ENV } from "../runtime/turn-origin.js";
import { SLACK_THREAD_REPLAY_WINDOW_MS } from "../channels/slack/thread-request-identity.js";
import {
  gatewayTransportFailureError,
  GatewayResponseTimeoutError,
  emptyRemoteSuccessError,
} from "./remote-gateway.js";

// 05/12: in an agent turn these commands printed the gateway JSON (parent and child sessions, receipt and state
// nested), the main filtered it with `grep sessionName`, matched the parent and judged a present receipt missing.
// The text puts the fact on the first line. Fixtures are parsed by the real return schemas, so a renderer cannot
// drift from what the gateway sends.

const AGENT_ENV = { RAVI_CONTEXT_KEY: "rctx_test", RAVI_SESSION_NAME: "main" } as NodeJS.ProcessEnv;

describe("who gets text", () => {
  it("an agent turn: context key plus runtime session", () => {
    expect(isAgentTurnTextOutput(AGENT_ENV)).toBe(true);
    expect(isAgentTurnTextOutput({ RAVI_CONTEXT_KEY: "rctx", RAVI_SESSION_KEY: "agent:main:main" })).toBe(true);
  });

  it("not the operator's terminal, an app, a shell cron or a key without a session", () => {
    expect(isAgentTurnTextOutput({})).toBe(false);
    expect(isAgentTurnTextOutput({ RAVI_SESSION_NAME: "main" })).toBe(false);
    expect(isAgentTurnTextOutput({ RAVI_CONTEXT_KEY: "rctx" })).toBe(false);
    expect(isAgentTurnTextOutput({ ...AGENT_ENV, RAVI_APP_ID: "blog" })).toBe(false);
    expect(isAgentTurnTextOutput({ ...AGENT_ENV, RAVI_AUTOMATION_PRINCIPAL: "automation:cron:c1" })).toBe(false);
  });

  it("the automation marker is the one the daemon sets on spawned automations", () => {
    expect(isAgentTurnTextOutput({ ...AGENT_ENV, [RAVI_AUTOMATION_PRINCIPAL_ENV]: "automation:trigger:t1" })).toBe(
      false,
    );
  });

  it("RAVI_CLI_OUTPUT=json keeps JSON inside a turn", () => {
    expect(isAgentTurnTextOutput({ ...AGENT_ENV, [CLI_OUTPUT_ENV]: "json" })).toBe(false);
    expect(isAgentTurnTextOutput({ ...AGENT_ENV, [CLI_OUTPUT_ENV]: "text" })).toBe(true);
  });
});

const createThread = sessionCreateThreadReturnSchema.parse({
  status: "queued",
  queued: true,
  actionId: "thread.create",
  executionMode: "durable",
  requestId: "slkthr_req_1",
  title: "Revisão #1369",
  idempotencyKey: "outbox-job-key-not-the-callers",
  publishedNow: true,
  publishPending: false,
  replayed: false,
  parentSession: { sessionKey: "agent:main:main", sessionName: "main" },
  initiatorSession: { sessionKey: "agent:main:main", sessionName: "main" },
  slack: { accountId: "a", instanceId: "i", channelId: "D1", canonicalChatId: "slack:D1" },
  origin: null,
  child: {
    status: "pending_root_delivery",
    modelOverride: "gpt-6.2-astra",
    providerOverride: "codex",
    effortOverride: "high",
    thinkingLevel: null,
    cleanContext: true,
    agentId: null,
  },
});

const threadSummary = {
  requestId: "slkthr_req_1",
  title: null,
  status: "open",
  source: "action",
  childSessionKey: "agent:main:main:thread:1",
  childSessionName: "main-t-1",
  childSessionMissing: false,
  openDecisionCount: 1,
  pendingAnswerCount: 0,
  uncertainAnswerCount: 0,
  slackThreadTs: "1.2",
  link: "https://x.slack.com/archives/D1/p12",
  runtime: {
    provider: "claude",
    providerSource: "thread",
    model: "opus",
    modelSource: "thread",
    effort: "high",
    effortSource: "thread",
    thinking: null,
    thinkingSource: null,
    requested: { provider: null, model: null, effort: null, thinking: null },
  },
  createdAt: 1,
  updatedAt: 2,
  closedAt: null,
  parentReturn: { requested: false, pending: false },
};

const threadSend = sessionThreadSendReturnSchema.parse({
  status: "published",
  actionId: "thread.send",
  requestId: "slkthr_req_1",
  messageId: "msg_42",
  reopened: false,
  thread: threadSummary,
  openDecisionWaits: [{ handoffId: "hof_1", decisionId: "dec_9" }],
  receipt: {
    state: "queued",
    messageId: "msg_42",
    deduplicatedBy: "key",
    idempotencyKey: "fix-1369",
    dedupeWindowSeconds: 60,
  },
});

const handoffs = sessionHandoffsReturnSchema.parse({
  handoffs: [
    {
      id: "hof_a",
      thread: { sessionKey: "agent:main:main:thread:1", sessionName: "main-t-1" },
      parentSession: { sessionKey: "agent:main:main", sessionName: "main" },
      kind: "review",
      ref: "abc123",
      note: "PR #1369 pronta\ncom QG verde",
      since: 1,
      ageMin: 17.4,
      parentNudgedAt: 2,
      ownerEscalatedAt: null,
      status: "open",
      acknowledgedAt: null,
      ackReason: null,
      decisionId: null,
    },
  ],
});

const report = sessionReportReturnSchema.parse({
  status: "published",
  actionId: "thread.report",
  requestId: "slkthr_req_1",
  messageId: "msg_7",
  parentSession: { sessionKey: "agent:main:main", sessionName: "main" },
  handoff: { id: "hof_b", kind: "review", ref: "f".repeat(40), status: "open" },
  reviewDispatch: {
    status: "dispatched",
    requestId: "slkthr_rev_1",
    replayed: false,
    provider: "codex",
    model: "gpt-6.2-astra",
    publishPending: false,
    gate: { name: "Quality Gate", checkRunId: 777, completedAt: "2026-12-05T01:00:00Z" },
  },
});

const closeThread = sessionCloseThreadReturnSchema.parse({
  status: "closed",
  actionId: "thread.close",
  closed: true,
  changed: true,
  requestId: "slkthr_req_1",
  closeSequence: 1,
  parentReturn: { requested: true, delivered: true, pending: false },
  parentSession: { sessionKey: "agent:main:main", sessionName: "main" },
  childSession: { sessionKey: "agent:main:main:thread:1", sessionName: "main-t-1" },
  slack: { channelId: "D1", threadTs: "1.2" },
});

const sha = "a".repeat(40);
const prPublish = prPublishResultSchema.parse({
  publicationId: "prpub_" + "b".repeat(24),
  attemptId: "00000000-0000-4000-8000-000000000000",
  repo: "filipexyz/ravi",
  base: "dev",
  head: "agent/cli-agent-text",
  localSha: sha,
  remoteSha: sha,
  treeSha: "c".repeat(40),
  pr: { number: 1372, url: "https://github.com/filipexyz/ravi/pull/1372", reused: false, ready: true },
  follow: {
    watchId: "w1",
    ciWatchId: "cw1",
    triggerId: "trg_1",
    replySession: "main-t-1",
    verifiedAt: "2026-12-05T01:00:00Z",
  },
  checks: { state: "pending", count: 0 },
});

const job = {
  id: "job_1",
  sessionName: "main",
  agentId: "main",
  command: "ravi pr publish --repo filipexyz/ravi --base dev --execute",
  cwd: "/tmp/wt",
  status: "succeeded",
  pid: 10,
  exitCode: 0,
  signal: null,
  logPath: "/Users/x/.ravi/jobs/runs/run_1/log",
  origin: "detached",
  startedAt: 1,
  finishedAt: 2,
};

/** The fact each command must put on its FIRST line, and facts that must appear somewhere. */
const CASES: Array<{
  op: string;
  payload: unknown;
  input?: Record<string, unknown>;
  first: string[];
  anywhere: string[];
}> = [
  {
    op: "sessions create-thread",
    payload: createThread,
    input: { idempotencyKey: "my-key" },
    first: ["slkthr_req_1", "recibo: queued"],
    anywhere: [
      "MESMA --idempotency-key desta chamada",
      "codex",
      "gpt-6.2-astra",
      "effort high",
      "contexto limpo",
      "thread-send slkthr_req_1",
    ],
  },
  {
    op: "sessions thread-send",
    payload: threadSend,
    first: ["main-t-1", "recibo: queued", "msg_42"],
    anywhere: [
      "em até 60 s contados deste envio não entrega de novo",
      "depois disso entrega de novo",
      "ravi sessions read main-t-1",
      "dec_9",
      "decisions answer",
      "https://x.slack.com/archives/D1/p12",
    ],
  },
  {
    op: "sessions handoffs",
    payload: handoffs,
    first: ["1 espera"],
    anywhere: ["hof_a", "main-t-1", "review abc123", "open", "há 17 min", "PR #1369 pronta com QG verde", "pai main"],
  },
  {
    op: "sessions handoff-ack",
    payload: sessionHandoffAckReturnSchema.parse({ id: "hof_a", changed: true, status: "acknowledged" }),
    first: ["hof_a", "acknowledged"],
    anywhere: [],
  },
  {
    op: "sessions report",
    payload: report,
    first: ["relato entregue", "main", "msg_7"],
    anywhere: ["hof_b", "f".repeat(40), "slkthr_rev_1", "codex/gpt-6.2-astra", "Quality Gate", "777"],
  },
  {
    op: "sessions close-thread",
    payload: closeThread,
    first: ["main-t-1", "fechada", "retorno entregue"],
    anywhere: ["slkthr_req_1"],
  },
  {
    op: "pr publish",
    payload: prPublish,
    first: ["https://github.com/filipexyz/ravi/pull/1372", sha],
    anywhere: ["pending", "main-t-1", "trg_1", "agent/cli-agent-text", "dev", "prpub_"],
  },
  {
    op: "jobs list",
    payload: {
      total: 1,
      pagination: { limit: 50, offset: 0, returned: 1, total: 1, hasMore: false, nextOffset: null, nextCommand: null },
      items: [job],
    },
    first: ["1 de 1"],
    anywhere: ["job_1", "succeeded exit 0", job.logPath],
  },
  { op: "jobs show", payload: { job }, first: ["job_1", "succeeded exit 0"], anywhere: [job.logPath, "/tmp/wt"] },
  {
    op: "jobs tail",
    payload: { id: "job_1", status: "running", logPath: job.logPath, tail: "linha 1\nlinha 2\n" },
    first: ["job_1", "running"],
    anywhere: ["linha 1\nlinha 2"],
  },
  {
    op: "jobs wait",
    payload: { id: "job_1", status: "failed", exitCode: 1, signal: null, logPath: job.logPath },
    first: ["job_1", "failed exit 1"],
    anywhere: [job.logPath],
  },
  {
    op: "jobs kill",
    payload: { id: "job_1", status: "running", killed: true },
    first: ["job_1", "pedido de interrupção enviado", "último status: running"],
    anywhere: ["ravi jobs wait job_1"],
  },
];

const READS = new Set(["sessions handoffs", "jobs list", "jobs show", "jobs tail", "jobs wait"]);

describe("agent text per command", () => {
  for (const testCase of CASES) {
    it(`${testCase.op}: the fact on the first line, no fact lost`, () => {
      expect(hasAgentTextRenderer(testCase.op)).toBe(true);
      const text = renderAgentSuccessText(testCase.op, JSON.stringify(testCase.payload), testCase.input ?? {});
      expect(text).not.toBeNull();
      const [first] = text!.split("\n");
      for (const fact of testCase.first) expect(first).toContain(fact);
      for (const fact of testCase.anywhere) expect(text).toContain(fact);
      expect(text!.trimEnd().split("\n").at(-1)).toContain("--json");
      // A write is never told to be repeated to read its detail (it would write again).
      expect(text!.includes("repita com --json")).toBe(READS.has(testCase.op));
    });
  }

  it("B12: a title with an 8-bit color sequence keeps its version number", () => {
    for (const title of ["versão \u009b31m2.4.1\u009b0m", "versão \u001b[31m2.4.1\u001b[0m"]) {
      const text = renderAgentSuccessText("sessions create-thread", JSON.stringify({ ...createThread, title }), {})!;
      expect(text.split("\n")[0]).toBe('thread pedida "versão 2.4.1": slkthr_req_1 · recibo: queued');
    }
  });

  it("prints no idempotency key, even a valid 200-character one the caller passed (B1)", () => {
    const key = `k${"x".repeat(199)}`;
    const create = renderAgentSuccessText("sessions create-thread", JSON.stringify(createThread), {
      idempotencyKey: key,
    })!;
    expect(create).not.toContain(key.slice(0, 40));
    const send = renderAgentSuccessText("sessions thread-send", JSON.stringify(threadSend), { idempotencyKey: key })!;
    expect(send).not.toContain("fix-1369");
    expect(send).not.toContain(key.slice(0, 40));
  });

  it("a thread-send from a daemon without a receipt makes no receipt or dedupe claim (B5)", () => {
    const { receipt: _receipt, ...old } = threadSend as Record<string, unknown>;
    const text = renderAgentSuccessText("sessions thread-send", JSON.stringify(old))!;
    expect(text).not.toContain("recibo:");
    expect(text).toContain("sem recibo de fila");
    expect(text).not.toContain("não entrega de novo");
  });

  it("pr publish: a stale PR description is said in the agent text, a current one adds nothing", () => {
    const stale = { ...prPublish, pr: { ...prPublish.pr, reused: true, bodyHead: "stale" as const } };
    const text = renderAgentSuccessText("pr publish", JSON.stringify(stale), { expectSha: sha })!;
    expect(text).toContain("o corpo da PR ainda cita um head anterior");
    for (const bodyHead of ["current", "unmarked", undefined] as const) {
      const other = renderAgentSuccessText(
        "pr publish",
        JSON.stringify({ ...prPublish, pr: { ...prPublish.pr, bodyHead } }),
        { expectSha: sha },
      )!;
      expect(other).not.toContain("o corpo da PR");
    }
  });

  it("a partial pr publish answer confirms nothing and keeps the JSON (B5)", () => {
    const partial = { pr: { url: "https://github.com/filipexyz/ravi/pull/9" }, localSha: sha, follow: {}, checks: {} };
    const text = renderAgentSuccessText("pr publish", JSON.stringify(partial))!;
    expect(text.split("\n")[0]).toContain("INCOMPLETA");
    expect(text).not.toContain("publicado e conferido");
    expect(text).not.toContain("verificado");
    expect(text).toContain("remoteSha igual ao localSha");
    expect(text).toContain(JSON.stringify(partial, null, 2));
    const mismatched = { ...prPublish, remoteSha: "d".repeat(40) };
    expect(renderAgentSuccessText("pr publish", JSON.stringify(mismatched))!).toContain("INCOMPLETA");
  });

  it("a partial create-thread answer is not a queued receipt (B5)", () => {
    expect(renderAgentSuccessText("sessions create-thread", JSON.stringify({ requestId: "r", child: {} }))).toBeNull();
    expect(
      renderAgentSuccessText("sessions create-thread", JSON.stringify({ ...createThread, status: "failed" })),
    ).toBeNull();
  });

  it("a stop request is not reported as a stopped job; a finished job is nothing to stop (B4)", () => {
    const sent = renderAgentSuccessText("jobs kill", JSON.stringify({ id: "job_1", status: "running", killed: true }))!;
    expect(sent).not.toMatch(/\bparado\b/);
    const done = renderAgentSuccessText(
      "jobs kill",
      JSON.stringify({ id: "job_1", status: "succeeded", killed: false }),
    )!;
    expect(done.split("\n")[0]).toContain("nada a parar");
  });

  it("never prints the payload's outbox key as the caller's --idempotency-key", () => {
    const text = renderAgentSuccessText("sessions create-thread", JSON.stringify(createThread), {})!;
    expect(text).not.toContain("outbox-job-key-not-the-callers");
    expect(text).toContain("sem --idempotency-key");
  });

  it("the parent's session name is not on the create-thread fact line (05/12 grep confusion)", () => {
    const first = renderAgentSuccessText("sessions create-thread", JSON.stringify(createThread))!.split("\n")[0]!;
    expect(first).not.toContain("main");
  });

  it("a report whose wait failed says not to send it again", () => {
    const { handoff: _handoff, reviewDispatch: _review, ...rest } = report as Record<string, unknown>;
    const text = renderAgentSuccessText("sessions report", JSON.stringify({ ...rest, handoffError: "db busy" }))!;
    expect(text).toContain("NÃO foi gravada");
    expect(text).toContain("não reenvie");
  });

  it("a skipped review says why", () => {
    const text = renderAgentSuccessText(
      "sessions report",
      JSON.stringify({
        ...report,
        reviewDispatch: { status: "skipped", reason: "no quality gate check-run on this SHA" },
      }),
    )!;
    expect(text).toContain("revisão NÃO despachada: no quality gate check-run on this SHA");
  });

  it("a value with line breaks stays on its line", () => {
    const text = renderAgentSuccessText(
      "sessions handoff-ack",
      JSON.stringify({ id: "hof\n_x", changed: false, status: "open" }),
    )!;
    expect(text.split("\n")[0]).toBe("espera hof _x: já estava open, nada mudou");
  });

  it("a payload without the expected shape falls back to the JSON (null), never to a guess", () => {
    expect(renderAgentSuccessText("sessions thread-send", JSON.stringify({ status: "published" }))).toBeNull();
    expect(renderAgentSuccessText("sessions handoffs", JSON.stringify({ handoffs: [1] }))).toBeNull();
    expect(renderAgentSuccessText("jobs list", JSON.stringify({ items: [{ id: "x" }] }))).toBeNull();
    expect(renderAgentSuccessText("sessions report", "not json")).toBeNull();
    expect(renderAgentSuccessText("sessions list", JSON.stringify({ sessions: [] }))).toBeNull();
  });
});

describe("every claim has its own evidence (review of #1377 @4237e61)", () => {
  const unset = (record: Record<string, unknown>, path: string): Record<string, unknown> => {
    const copy = structuredClone(record);
    const [head, tail] = path.split(".") as [string, string | undefined];
    if (tail) delete (copy[head] as Record<string, unknown>)[tail];
    else delete copy[head];
    return copy;
  };
  const complete = prPublish as unknown as Record<string, unknown>;
  const FIELDS: Array<[string, string]> = [
    ["pr.url", "pr.url"],
    ["pr.number", "pr.number"],
    ["pr.ready", "pr.ready"],
    ["pr.reused", "pr.reused"],
    ["localSha", "localSha"],
    ["remoteSha", "remoteSha igual ao localSha"],
    ["follow.triggerId", "follow.triggerId"],
    ["follow.replySession", "follow.replySession"],
    ["follow.verifiedAt", "follow.verifiedAt"],
    ["checks.state", "checks.state"],
  ];
  for (const [path, label] of FIELDS) {
    it(`pr publish without only ${path} is INCOMPLETA and names it`, () => {
      const text = renderAgentSuccessText("pr publish", JSON.stringify(unset(complete, path)))!;
      const first = text.split("\n")[0]!;
      expect(first).toContain("INCOMPLETA");
      expect(first.split("faltam: ")[1]?.split(", ")).toContain(label);
      expect(text).not.toContain("publicado e conferido");
    });
  }

  it("pr publish: a head that is not a 40-hex SHA is not a verified head, even when local equals remote", () => {
    const text = renderAgentSuccessText(
      "pr publish",
      JSON.stringify({ ...complete, localSha: "unknown", remoteSha: "unknown" }),
    )!;
    expect(text.split("\n")[0]).toContain("INCOMPLETA");
    expect(text).not.toContain("publicado e conferido");
  });

  it("pr publish: a valid head that is not the --expect-sha of the call is NÃO conferido and names both", () => {
    const other = "b".repeat(40);
    const text = renderAgentSuccessText(
      "pr publish",
      JSON.stringify({ ...complete, localSha: other, remoteSha: other }),
      {
        expectSha: sha,
      },
    )!;
    const first = text.split("\n")[0]!;
    expect(first).toContain("NÃO conferido");
    expect(first).toContain(other);
    expect(first).toContain(sha);
    expect(text).not.toContain("publicado e conferido");
    expect(renderAgentSuccessText("pr publish", JSON.stringify(complete), { expectSha: sha })).toContain(
      "publicado e conferido",
    );
  });

  it("thread-send: only a fresh queued receipt promises the window; a duplicate or an unknown method does not", () => {
    const duplicate = renderAgentSuccessText(
      "sessions thread-send",
      JSON.stringify({ ...threadSend, receipt: { ...threadSend.receipt, state: "duplicate" } }),
    )!;
    expect(duplicate.split("\n")[0]).toContain("recibo: duplicate");
    expect(duplicate).toContain("o prazo que resta da janela é desconhecido");
    expect(duplicate).not.toMatch(/em até \d+ s/);
    const afterTimeout = renderAgentSuccessText(
      "sessions thread-send",
      JSON.stringify({ ...threadSend, receipt: { ...threadSend.receipt, confirmedAfterTimeout: true } }),
    )!;
    expect(afterTimeout).not.toMatch(/em até \d+ s/);
    const { deduplicatedBy: _by, ...noMethod } = threadSend.receipt as Record<string, unknown>;
    const unknown = renderAgentSuccessText(
      "sessions thread-send",
      JSON.stringify({ ...threadSend, receipt: noMethod }),
    )!;
    expect(unknown).not.toMatch(/em até \d+ s/);
    expect(unknown).toContain("não diz como nem por quanto tempo");
  });

  it("pr publish: --expect-sha passed but empty, blank or padded verifies nothing; absent is not 'conferido'", () => {
    for (const bad of ["", "   ", ` ${sha} `, sha.slice(0, 39)]) {
      const text = renderAgentSuccessText("pr publish", JSON.stringify(complete), { expectSha: bad })!;
      const first = text.split("\n")[0]!;
      expect(first).toContain("NÃO conferido");
      expect(first).toContain("vazio ou mal formado");
      expect(text).not.toContain("publicado e conferido");
    }
    const absent = renderAgentSuccessText("pr publish", JSON.stringify(complete), {})!.split("\n")[0]!;
    expect(absent).toContain("NÃO conferido contra um head esperado");
    expect(absent).not.toContain("publicado e conferido");
  });

  it("pr publish of an existing PR says reused, not updated", () => {
    const text = renderAgentSuccessText(
      "pr publish",
      JSON.stringify({ ...complete, pr: { ...prPublish.pr, reused: true } }),
    )!;
    expect(text.split("\n")[0]).toContain("PR existente reutilizada");
  });

  it("thread-send says how it deduplicates: the same key or the same text", () => {
    const byKey = renderAgentSuccessText("sessions thread-send", JSON.stringify(threadSend))!;
    expect(byKey).toContain("com a MESMA --idempotency-key desta chamada, em até 60 s contados deste envio");
    const byContent = renderAgentSuccessText(
      "sessions thread-send",
      JSON.stringify({
        ...threadSend,
        receipt: { ...threadSend.receipt, deduplicatedBy: "content", idempotencyKey: null },
      }),
    )!;
    expect(byContent).toContain(
      "o comando idêntico (mesma thread, mesmo texto e mesmas flags, como --steer) em até 60 s",
    );
    expect(byContent).not.toContain("--idempotency-key desta chamada");
  });

  it("thread-send reports a reopened, a continued and a confirmed-after-timeout send", () => {
    expect(renderAgentSuccessText("sessions thread-send", JSON.stringify({ ...threadSend, reopened: true }))).toContain(
      "foi reaberta",
    );
    expect(
      renderAgentSuccessText("sessions thread-send", JSON.stringify({ ...threadSend, continued: true })),
    ).toContain("foi retomada");
    expect(
      renderAgentSuccessText(
        "sessions thread-send",
        JSON.stringify({ ...threadSend, receipt: { ...threadSend.receipt, confirmedAfterTimeout: true } }),
      ),
    ).toContain("entrou uma vez só");
  });

  it("create-thread: a replayed request is a duplicate with no repeat advice; a pending card is said", () => {
    const replayed = renderAgentSuccessText(
      "sessions create-thread",
      JSON.stringify({ ...createThread, replayed: true }),
    )!;
    expect(replayed.split("\n")[0]).toContain("recibo: duplicate");
    expect(replayed).not.toContain("repetir é seguro");
    expect(
      renderAgentSuccessText("sessions create-thread", JSON.stringify({ ...createThread, publishPending: true })),
    ).toContain("card do Slack ainda está sendo publicado");
  });

  it("create-thread derives the replay window from the constant the producer uses", () => {
    const text = renderAgentSuccessText("sessions create-thread", JSON.stringify(createThread), {})!;
    expect(text).toContain(`por ${SLACK_THREAD_REPLAY_WINDOW_MS / 60_000} min`);
  });

  it("close-thread on a thread already closed says a new --return is not delivered again", () => {
    const text = renderAgentSuccessText("sessions close-thread", JSON.stringify({ ...closeThread, changed: false }))!;
    expect(text.split("\n")[0]).toContain("já estava fechada");
    expect(text).toContain("um --return novo não é entregue de novo");
  });

  it("a session without a name is labelled by its key", () => {
    const text = renderAgentSuccessText(
      "sessions close-thread",
      JSON.stringify({ ...closeThread, childSession: { sessionKey: "agent:main:main:thread:9", sessionName: null } }),
    )!;
    expect(text.split("\n")[0]).toContain("agent:main:main:thread:9");
  });
});

describe("agent text for errors", () => {
  it("a gateway that does not answer: the code first, may have run, check before repeating", () => {
    const error = gatewayTransportFailureError("sessions thread-send", new GatewayResponseTimeoutError(30_000));
    const text = renderAgentErrorText(error.envelope());
    const lines = text.split("\n");
    expect(lines[0]).toStartWith("ERRO GATEWAY_TIMEOUT: The Ravi gateway did not answer within 30 s");
    expect(lines[1]).toContain("pode ter rodado");
    expect(lines[1]).toContain("confira o estado");
    expect(text).toContain("próximo passo:");
  });

  it("an empty answer is a failure that may have run, with its request id", () => {
    const error = emptyRemoteSuccessError("sessions create-thread", {
      status: 200,
      ok: true,
      body: "",
      contentType: "application/json",
      requestId: "req_abc",
    })!;
    expect(error.exitCode).not.toBe(0);
    const text = renderAgentErrorText(error.envelope());
    expect(text.split("\n")[0]).toStartWith("ERRO GATEWAY_EMPTY_RESPONSE");
    expect(text).toContain("pode ter rodado");
    expect(text).toContain("requestId: req_abc");
  });

  it("a transient failure that explicitly did not run names the failed request and says it can be repeated", () => {
    const error = new ContractError("sessions handoffs", "SERVER_UNAVAILABLE", "busy", 1, {
      ...errorDiagnostic("busy", { operation: "sessions handoffs" }),
      retryable: true,
      transient: true,
      mayHaveRun: false,
    });
    expect(renderAgentErrorText(error.envelope()).split("\n")[1]).toBe("o pedido que falhou não rodou; pode repetir");
  });

  it("a transient failure that does not say whether it ran is not read as 'did not run'", () => {
    const error = new ContractError("sessions handoffs", "SERVER_UNAVAILABLE", "busy", 1, {
      ...errorDiagnostic("busy", { operation: "sessions handoffs" }),
      retryable: true,
      transient: true,
    });
    const line = renderAgentErrorText(error.envelope()).split("\n")[1];
    expect(line).not.toContain("não rodou");
    expect(line).toContain("não se sabe se rodou");
  });

  it("a transient failure keeps the #1075 notice: report the code, not a permission or read-only rule", () => {
    const error = new ContractError("sessions handoffs", "SERVER_UNAVAILABLE", "busy", 1, {
      ...errorDiagnostic("busy", { operation: "sessions handoffs" }),
      retryable: true,
      transient: true,
    });
    const text = renderAgentErrorText(error.envelope());
    expect(text).toContain("reporte este código como está");
    expect(text).toContain("não permissão, modo somente leitura nem serviço indisponível");
  });

  it("a retryable failure that is not transient says it can be repeated", () => {
    const error = new ContractError("sessions handoffs", "RATE_LIMITED", "slow down", 1, {
      ...errorDiagnostic("slow down", { operation: "sessions handoffs" }),
      retryable: true,
    });
    const lines = renderAgentErrorText(error.envelope()).split("\n");
    expect(lines[1]).toBe("pode repetir");
    expect(lines.join("\n")).not.toContain("reporte este código");
  });

  it("a long dry-run plan says it was cut and where the whole one is", () => {
    const error = new ContractError("pr publish", "WRITE_REQUIRES_EXECUTE", "Dry-run: nothing was written.", 3, {
      ...errorDiagnostic("Dry-run: nothing was written.", { operation: "pr publish" }),
      dryRun: true,
      plan: { blob: "z".repeat(5000) },
    });
    expect(renderAgentErrorText(error.envelope())).toContain("plano (cortado em 4000 de");
  });

  it("a dry-run is a preview with its plan, not an error", () => {
    const error = new ContractError("pr publish", "WRITE_REQUIRES_EXECUTE", "Dry-run: nothing was written.", 3, {
      ...errorDiagnostic("Dry-run: nothing was written.", { operation: "pr publish" }),
      dryRun: true,
      plan: { action: "advance", objects: 3 },
      suggestedAction: "Re-run adding --execute",
    });
    const text = renderAgentErrorText(error.envelope());
    expect(text.split("\n")[0]).toStartWith("PRÉVIA, nada foi executado");
    expect(text).toContain('"action":"advance"');
    expect(text).toContain("próximo passo: Re-run adding --execute");
  });

  it("prints only the redacted envelope: a secret in the cause does not reach the text", () => {
    const token = ["ghp", "_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("");
    const error = new ContractError(
      "sessions report",
      "COMMAND_FAILED",
      "failed",
      1,
      errorDiagnostic(`upstream said Authorization: Bearer ${token}`, { operation: "sessions report" }),
    );
    const text = renderAgentErrorText(error.envelope());
    expect(text).not.toContain(token);
  });
});

describe("sessions queue agent text", () => {
  const payload = {
    readAt: 1,
    observedAt: 1,
    live: {
      known: true,
      error: null,
      pool: { active: 3, limit: 16, backgroundLimit: 12, interactiveReserved: 4, pendingStarts: 0 },
    },
    coverage: {
      live: { status: "ok", error: null },
      retained: { status: "ok", error: null },
      waits: { status: "unavailable", error: "db locked" },
    },
    retained: { open: 2, eligible: 1, claimed: 1, closing: 0, truncated: false },
    focus: { source: "current", sessionName: "dev-slack", text: "running (turn)" },
    sessions: [{ sessionName: "other", activity: "idle", text: "idle; 1 saved request waiting for 2m (no_slot)" }],
    hiddenSessions: 2,
  };

  it("renders lines, not the JSON, for an agent turn", () => {
    const text = renderAgentSuccessText("sessions queue", JSON.stringify(payload));
    expect(text).not.toBeNull();
    expect(text).not.toContain("{");
    expect(text).toContain("pool: 3/16 runtimes resident");
    expect(text).toContain("this session (dev-slack): running (turn)");
    expect(text).toContain("other: idle; 1 saved request waiting for 2m (no_slot)");
    expect(text).toContain("incomplete: thread waits unavailable");
    expect(text).toContain("(2 more not visible to this context)");
  });

  it("counts an explicit query's running focus once in the running total", () => {
    const text = renderAgentSuccessText(
      "sessions queue",
      JSON.stringify({
        ...payload,
        focus: { source: "explicit", sessionName: "busy", activity: "running", text: "running (turn)" },
        sessions: [],
      }),
    );
    expect(text).toContain("1 visible running");
    const both = renderAgentSuccessText(
      "sessions queue",
      JSON.stringify({
        ...payload,
        focus: { source: "current", sessionName: "busy", activity: "running", text: "running (turn)" },
        sessions: [{ sessionName: "busy", activity: "running", text: "running (turn)" }],
      }),
    );
    expect(both).toContain("1 visible running");
  });

  it("ends with the read footer, never the write one (correctness review of 8f5dee6, N4)", () => {
    const text = renderAgentSuccessText("sessions queue", JSON.stringify(payload))!;
    expect(text).toContain("repita com --json");
    expect(text).not.toContain("muda estado");
    expect(text).not.toContain("pode ter mudado estado");
  });

  it("says the live state is unknown, never that nothing runs", () => {
    const text = renderAgentSuccessText(
      "sessions queue",
      JSON.stringify({
        ...payload,
        live: { known: false, error: "runtime host did not answer within 3000 ms", pool: null },
        sessions: [],
        focus: null,
      }),
    );
    expect(text).toContain("live state unknown: runtime host did not answer within 3000 ms");
    expect(text).not.toMatch(/no visible session is running[^\n]*someone$/m);
    expect(text).toContain("in the sources that answered (unavailable: live runtime state, thread waits)");
  });
});
