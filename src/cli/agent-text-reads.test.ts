import { describe, expect, it } from "bun:test";
import { hasAgentTextRenderer, renderAgentSuccessText } from "./agent-text.js";
import { isReadResult, READ_RENDERERS } from "./agent-text-reads.js";

// Fatia 2: the reads agents call most after the thread and job commands (turn audit of 04–05/12). Fixtures follow
// the shapes captured from the live gateway on 05/12, with every id and value made up. Planted values that the text
// must never carry (context ids, credential ids, runtime session params, payloads, bundle paths) are checked absent.

const NOW = Date.now();
const READ_FOOTER = "detalhe completo: repita com --json";

function render(op: string, payload: unknown, input: Record<string, unknown> = {}): string {
  const text = renderAgentSuccessText(op, JSON.stringify(payload), input);
  expect(text).not.toBeNull();
  return text!;
}

const threads = {
  includeClosed: false,
  parentSession: { sessionKey: "agent:main:main", sessionName: "main" },
  threads: [
    {
      childSessionKey: "agent:main:main:thread:1.1",
      childSessionMissing: false,
      childSessionName: "main-t-11",
      closedAt: null,
      createdAt: NOW - 30 * 60_000,
      link: "https://example.slack.com/archives/D1/p11",
      openDecisionCount: 1,
      parentReturn: { requested: true, pending: true },
      pendingAnswerCount: 0,
      requestId: "thr_req_11",
      runtime: { provider: "claude", model: "sonnet", effort: "medium", thinking: null, requested: {} },
      slackThreadTs: "1.1",
      source: { channel: "slack" },
      status: "open",
      title: "LIMPEZA DE DISCO",
      turnHealth: { turnId: "turn_x", state: "running", reason: null, since: NOW - 4 * 60_000 },
      uncertainAnswerCount: 0,
      updatedAt: NOW - 2 * 60_000,
      wait: { kind: "review", ref: "a".repeat(40), since: NOW - 10 * 60_000, parentInformed: true },
    },
    {
      childSessionKey: "agent:main:main:thread:2.2",
      childSessionMissing: true,
      childSessionName: "main-t-22",
      closedAt: null,
      createdAt: NOW,
      requestId: "thr_req_22",
      runtime: null,
      status: "open",
      title: "segunda",
      turnHealth: null,
      updatedAt: NOW,
      wait: null,
    },
  ],
};

const read = {
  count: 2,
  totalMessages: 29,
  transcript: { available: true, source: "chat-db", sessionName: "main" },
  session: {
    name: "main",
    sessionKey: "agent:main:main",
    runtimeSessionParams: { runtimeCredential: { id: "cred_PLANTED_ID", fingerprint: "fp_PLANTED" } },
    providerSessionId: "prov_PLANTED",
  },
  messages: [
    {
      id: 1,
      role: "user",
      source: { channel: "slack" },
      time: "2026-12-05T11:40:12.000Z",
      text: "primeira linha\nsegunda linha",
    },
    {
      id: 2,
      role: "assistant",
      source: null,
      time: "2026-12-05T11:41:00.000Z",
      text: "resposta \u001b[31mvermelha\u001b[0m",
    },
  ],
};

const t0 = Date.UTC(2026, 11, 5, 11, 0, 0);
const trace = {
  explanation: {
    status: "attention",
    counters: {},
    findings: [
      {
        severity: "warning",
        code: "tool-start-without-end",
        title: "Tool start has no matching end",
        detail: "Bash",
        timestamp: t0 + 2000,
        turnId: "turn_1",
        hint: "Check for interrupted tool execution.",
      },
    ],
  },
  trace: {
    session: "main-t-1",
    sessionKey: "agent:main:main:thread:1",
    sessionName: "main-t-1",
    systemPrompt: null,
    filters: { limit: 5 },
    blobsBySha256: { abc: { content: "BLOB_PLANTED" } },
    events: [
      {
        eventType: "tool.end",
        status: "complete",
        timestamp: t0 + 3000,
        preview: "Bash",
        durationMs: 120,
        error: null,
        payloadJson: "PAYLOAD_PLANTED",
      },
      {
        eventType: "tool.start",
        status: "running",
        timestamp: t0 + 1000,
        preview: "Bash",
        error: null,
        payloadJson: "{}",
      },
    ],
    turns: [
      {
        turnId: "turn_1",
        status: "failed",
        startedAt: t0 + 500,
        completedAt: t0 + 65_500,
        provider: "claude",
        model: "opus",
        effort: "high",
        inputTokens: 10,
        outputTokens: 20,
        outputState: "incomplete",
        abortReason: null,
        error: "boom",
        providerSessionIdBefore: "prov_PLANTED",
      },
    ],
  },
};

const whoami = {
  generatedAt: NOW,
  identity: {
    contextId: "ctx_PLANTED",
    kind: "turn-runtime",
    agentId: "main",
    sessionKey: "agent:main:main:thread:1",
    sessionName: "main-t-1",
    expiresAt: Date.UTC(2026, 11, 5, 12, 30),
    metadata: { runtimeProvider: "claude", runtimeModel: "opus", runtimeEffort: "high", actorDisplayName: "Luís" },
  },
  actor: { status: "ok", data: { actorType: "contact", contactId: "c_1", agentId: null } },
  chat: {
    status: "ok",
    data: { chat: { id: "chat_1", channel: "slack", chatType: "thread", instanceId: "ravi-slack" } },
  },
  route: { status: "missing", reason: "no route is explicitly bound to this session", data: { boundRoute: null } },
  session: { status: "ok", data: { runtimeSessionParams: { runtimeCredential: { id: "cred_PLANTED_ID" } } } },
  nextReads: ["ravi self context --json"],
};

const daemonStatus = {
  processName: "ravi",
  pm2Available: true,
  ravi: {
    name: "ravi",
    status: "online",
    pid: 21803,
    memoryMb: 1367.6,
    cpu: 12.6,
    online: true,
    bundlePath: "/PLANTED/bundle/index.js",
    runningVersion: "3.261205.15",
    diskVersion: "3.261205.16",
    startedAt: Date.UTC(2026, 11, 5, 11, 34),
    stale: false,
    codeStale: true,
    envStale: false,
    warnings: ["restart pending"],
    matchesCli: true,
  },
  runtime: {
    alignment: "aligned",
    cli: { version: "3.261205.15", bundlePath: "/PLANTED/cli" },
    channels: { name: "ravi-channels", status: "online", pid: 24127, runningVersion: "3.261205.15", warnings: [] },
    daemon: {},
  },
  infrastructure: { omniNats: { status: "not_managed_by_pm2", pid: null } },
  processes: [
    { name: "ravi-nats", status: "online" },
    { name: "ravi", status: "online" },
  ],
  warnings: [],
};

const daemonLogs = {
  action: "logs",
  process: "ravi",
  follow: false,
  tail: "3",
  pm2Status: 0,
  records: [
    { stream: "stdout", line: "\u001b[2m08:41:55\u001b[0m INFO boot" },
    { stream: "stderr", line: "falha X" },
  ],
};

const appsRun = {
  appId: "blog",
  operation: "list",
  operationId: "blog.list",
  interface: "cli",
  mutating: false,
  durationMs: 518,
  callerContextId: "ctx_PLANTED_CALLER",
  childContextId: "ctx_PLANTED_CHILD",
  ok: true,
  status: "completed",
  command: "bun /PLANTED/cli.ts list",
  exitCode: 0,
  stdout: "post 1\npost 2\n",
  stderr: "",
  result: { posts: 2 },
};

const skillShow = {
  skill: {
    name: "slack",
    pluginName: "ravi-system",
    description: "Opera o Slack",
    source: "plugin",
    path: "/x",
    skillFilePath: "/skills/slack/SKILL.md",
    content: "# Slack\n\nUse `ravi slack`.",
  },
};

const skillsList = {
  total: 2,
  pagination: { hasMore: false, nextCommand: null },
  source: "catalog",
  items: [
    { name: "agenda", pluginName: "ravi-system", description: "Assistente de reuniões.\n- detalhe" },
    { name: "solo", description: "" },
  ],
};

const cronJob = {
  id: "82ecf930",
  name: "relatorio-manha",
  enabled: true,
  deleteAfterRun: true,
  schedule: { type: "at", at: 1 },
  scheduleDescription: "once at 12/5/2026, 8:30:00 AM",
  executionType: "agent",
  message: "Relatório da madrugada.\nSegunda linha.",
  agentId: "main",
  effectiveAgentId: "main",
  replySession: "agent:main:main",
  ownerPrincipal: "operator",
  runsAsOperator: true,
  ownershipError: null,
  lastRunAt: Date.UTC(2026, 11, 5, 11, 30),
  lastStatus: "error",
  lastError: "Agent turn interrupted",
};

const cronList = {
  total: 2,
  pagination: { hasMore: false },
  filters: { scope: "agent", agentId: "main" },
  items: [cronJob, { ...cronJob, id: "b1", name: "off", enabled: false, lastStatus: null, lastRunAt: null }],
};

const inventory = {
  code: null,
  data: {
    owners: { withOwnerTag: 1, inertOwnerTag: 0 },
    agents: { total: 407, byProfile: [{ profile: "full-access", count: 137 }], withContactSandbox: 0 },
    chatGrants: {
      total: 4,
      byProfileAndScope: [{ profile: "permission-admin", scope: "chat", count: 3 }],
      orphaned: 1,
      onBlockedOrOptedOut: 0,
    },
    contacts: { byStatus: [{ status: "allowed", count: 29 }] },
  },
};

const NEVER = [
  "cred_PLANTED_ID",
  "fp_PLANTED",
  "prov_PLANTED",
  "ctx_PLANTED",
  "PAYLOAD_PLANTED",
  "BLOB_PLANTED",
  "/PLANTED/",
];

type Case = { op: string; payload: unknown; first: string[]; anywhere: string[] };
const CASES: Case[] = [
  {
    op: "sessions threads",
    payload: threads,
    first: ["2 thread(s) abertas de main"],
    anywhere: [
      "- main-t-11 · open",
      '"LIMPEZA DE DISCO"',
      "claude/sonnet effort medium",
      "turno running há 4 min",
      `espera review ${"a".repeat(40)} há 10 min (pai avisado)`,
      "1 decisão(ões) aberta(s)",
      "retorno ao pai pendente",
      "pedido thr_req_11",
      "SESSÃO DA THREAD NÃO ENCONTRADA",
      "ravi sessions read <thread>",
    ],
  },
  {
    op: "sessions read",
    payload: read,
    first: ["2 de 29 mensagem(ns) da sessão main"],
    anywhere: ["--- user · 2026-12-05T11:40:12.000Z · id 1", "primeira linha\nsegunda linha", "resposta vermelha"],
  },
  {
    op: "sessions trace",
    payload: trace,
    first: ["trace de main-t-1: 2 evento(s), 1 turno(s) (limite 5) · 2026-12-05, horários UTC"],
    anywhere: [
      "11:00:00Z turno turn_1 failed · claude/opus effort high · tokens 10 entrada / 20 saída · saída incomplete · 65 s · erro: boom",
      "11:00:01Z tool.start · running · Bash",
      "11:00:03Z tool.end · complete · Bash · 120 ms",
      "diagnóstico: attention · 1 achado(s)",
      "- warning tool-start-without-end: Tool start has no matching end (Bash) às 11:00:02Z turno turn_1",
      "dica: Check for interrupted tool execution.",
    ],
  },
  {
    op: "self whoami",
    payload: whoami,
    first: ["agente main na sessão main-t-1 · contexto turn-runtime"],
    anywhere: [
      "runtime: claude/opus effort high",
      'quem pediu este turno: contact contato c_1 "Luís"',
      "chat: slack · thread · chat_1 · instância ravi-slack",
      "rota: nenhuma (no route is explicitly bound to this session)",
      "este contexto vale até 2026-12-05 12:30Z",
    ],
  },
  {
    op: "daemon status",
    payload: daemonStatus,
    first: ["daemon ravi: online · versão 3.261205.15 (no disco 3.261205.16) · pid 21803"],
    anywhere: [
      "DESATUALIZADO: código velho (reinicie)",
      "canais ravi-channels: online · versão 3.261205.15",
      "alinhamento daemon/canais/CLI: aligned",
      "omniNats: not_managed_by_pm2",
      "PM2: ravi-nats online · ravi online",
      "AVISO: restart pending",
    ],
  },
  {
    op: "daemon logs",
    payload: daemonLogs,
    first: ["log do processo ravi: 2 linha(s) (últimas 3 por arquivo)"],
    anywhere: ["08:41:55 INFO boot", "[stderr] falha X"],
  },
  {
    op: "apps run",
    payload: appsRun,
    first: ["app blog list: completed exit 0 em 518 ms"],
    anywhere: ["saída do app:\npost 1\npost 2"],
  },
  {
    op: "skills show",
    payload: skillShow,
    first: ["skill ravi-system:slack · fonte plugin · /skills/slack/SKILL.md"],
    anywhere: ["# Slack\n\nUse `ravi slack`."],
  },
  {
    op: "skills list",
    payload: skillsList,
    first: ["2 de 2 skill(s) · fonte catalog"],
    anywhere: ["- ravi-system:agenda — Assistente de reuniões.", "- solo\n", "ravi skills show <nome>"],
  },
  {
    op: "cron list",
    payload: cronList,
    first: ["2 de 2 cron(s) do agente main"],
    anywhere: [
      '- 82ecf930 · "relatorio-manha" · ativo · once at 12/5/2026, 8:30:00 AM · agent · última: error em 2026-12-05 11:30Z (Agent turn interrupted)',
      '- b1 · "off" · desligado',
    ],
  },
  {
    op: "cron show",
    payload: { job: cronJob },
    first: ['cron 82ecf930 "relatorio-manha" · ativo · once at 12/5/2026, 8:30:00 AM · apaga depois de rodar'],
    anywhere: [
      "roda como: operador · agente main · agent · responde em agent:main:main",
      "última: error em 2026-12-05 11:30Z (Agent turn interrupted)",
      "mensagem:\nRelatório da madrugada.\nSegunda linha.",
    ],
  },
  {
    op: "permissions inventory",
    payload: inventory,
    first: ["inventário de permissões: 407 agente(s), 4 grant(s) de chat, 1 dono(s) com tag"],
    anywhere: [
      "agentes por perfil: full-access 137",
      "grants de chat: permission-admin/chat 3",
      "AVISO: 1 grant(s) de chat órfão(s)",
      "contatos por status: allowed 29",
    ],
  },
];

describe("fatia 2: the reads agents call most", () => {
  it("covers every measured read and nothing else", () => {
    expect(Object.keys(READ_RENDERERS).sort()).toEqual(CASES.map((testCase) => testCase.op).sort());
  });

  for (const testCase of CASES) {
    it(`${testCase.op}: the fact on the first line, no fact lost, no planted secret`, () => {
      expect(hasAgentTextRenderer(testCase.op)).toBe(true);
      const text = render(testCase.op, testCase.payload);
      const [first] = text.split("\n");
      for (const fact of testCase.first) expect(first).toContain(fact);
      for (const fact of testCase.anywhere) expect(text).toContain(fact);
      for (const secret of NEVER) expect(text).not.toContain(secret);
      expect(text).not.toContain("\u001b");
      expect(text.trimEnd().split("\n").at(-1)).toBe(READ_FOOTER);
    });

    it(`${testCase.op}: a payload without the expected shape keeps the JSON`, () => {
      expect(renderAgentSuccessText(testCase.op, JSON.stringify({ unexpected: true }))).toBeNull();
      expect(renderAgentSuccessText(testCase.op, "not json")).toBeNull();
    });
  }

  it("sessions trace sorts events and turns by time", () => {
    const lines = render("sessions trace", trace).split("\n");
    const turn = lines.findIndex((line) => line.includes("turno turn_1"));
    const start = lines.findIndex((line) => line.includes("tool.start"));
    const end = lines.findIndex((line) => line.includes("tool.end"));
    expect(turn).toBeGreaterThan(0);
    expect(turn).toBeLessThan(start);
    expect(start).toBeLessThan(end);
  });

  it("an empty list says so on the first line", () => {
    expect(render("sessions threads", { ...threads, threads: [] }).split("\n")[0]).toBe(
      "nenhuma thread abertas de main",
    );
    expect(render("cron list", { ...cronList, items: [], total: 0 }).split("\n")[0]).toBe(
      "nenhum cron do agente main (total 0)",
    );
    expect(render("sessions trace", { trace: { ...trace.trace, events: [], turns: [] } })).toContain(
      "nenhuma linha no trace para esse filtro",
    );
  });

  it("apps run: a mutating operation is a write (never told to repeat it for the detail)", () => {
    const text = render("apps run", { ...appsRun, mutating: true });
    expect(text).toContain("· muda estado");
    expect(text).not.toContain("repita com --json");
    expect(text).toContain("não o repita só para ver detalhes");
    // Undeclared is not a read either.
    const { mutating: _mutating, ...undeclared } = appsRun;
    expect(render("apps run", undeclared)).not.toContain("repita com --json");
    expect(isReadResult("apps run", undeclared)).toBe(false);
  });

  it("apps run: a failed operation says so first and shows the app's stderr", () => {
    const text = render("apps run", {
      ...appsRun,
      ok: false,
      status: "failed",
      exitCode: 2,
      stdout: "",
      stderr: "BOOM: sem login\n",
    });
    expect(text.split("\n")[0]).toBe("app blog list: FALHOU · failed exit 2 em 518 ms");
    expect(text).toContain("stderr do app:\nBOOM: sem login");
  });

  it("apps run: a JSON-only result is printed as JSON when the app wrote nothing", () => {
    const text = render("apps run", { ...appsRun, stdout: "", result: { posts: 2 } });
    expect(text).toContain('resultado do app:\n{\n  "posts": 2\n}');
  });

  it("daemon logs: --clear and --path answers keep the JSON", () => {
    expect(renderAgentSuccessText("daemon logs", JSON.stringify({ action: "clear", records: [] }))).toBeNull();
    expect(renderAgentSuccessText("daemon logs", JSON.stringify({ action: "path", path: "/x" }))).toBeNull();
  });

  it("permissions inventory with the code inventory keeps the JSON", () => {
    expect(
      renderAgentSuccessText("permissions inventory", JSON.stringify({ ...inventory, code: { files: [] } })),
    ).toBeNull();
  });

  it("a message, a log line or a skill keeps its own lines but loses control sequences", () => {
    const text = render("sessions read", {
      ...read,
      messages: [{ id: 3, role: "user", time: "t", text: "a\u0007b\r\nc\u001b]0;title\u0007" }],
    });
    expect(text).toContain("ab\nc");
    expect(text).not.toContain("\u0007");
    expect(text).not.toContain("\r");
  });

  it("a long value never breaks the first line", () => {
    const text = render("sessions threads", {
      ...threads,
      parentSession: { sessionName: `main\nINJETADO ${"x".repeat(400)}` },
    });
    const [first] = text.split("\n");
    expect(first).toContain("main INJETADO");
    expect(first.length).toBeLessThan(200);
  });
});

describe("fatia 2: what stays out", () => {
  it("skills list shows only the first line of a description", () => {
    const text = renderAgentSuccessText("skills list", JSON.stringify(skillsList))!;
    expect(text).not.toContain("reuniões. - detalhe");
  });

  it("cron show of a job that does not run as the operator names its owner", () => {
    const text = renderAgentSuccessText(
      "cron show",
      JSON.stringify({ job: { ...cronJob, runsAsOperator: false, ownerPrincipal: "contact:c_7" } }),
    )!;
    expect(text).toContain("roda como: contact:c_7");
    expect(text).not.toContain("roda como: operador");
  });
});
