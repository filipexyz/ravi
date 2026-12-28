import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHostCliGateway, type HostCliGatewayHandle } from "./host-cli-gateway.js";

// The real CLI process against a gateway socket it cannot tell from the daemon's. What an agent turn sees on stdout,
// stderr and the exit code is the contract: text with the fact on the first line, `--json` byte for byte as before,
// and never a silent exit 0 when the gateway did not give a result.

const stateDir = mkdtempSync(join(tmpdir(), "ravi-agent-text-cli-"));
const handles: HostCliGatewayHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) await handles.pop()?.stop();
});
afterAll(() => rmSync(stateDir, { recursive: true, force: true }));

let socketCounter = 0;
async function gateway(answer: () => Response | Promise<Response>): Promise<string> {
  const socketPath = join(stateDir, `gw-${socketCounter++}.sock`);
  const handle = await startHostCliGateway({ socketPath, handleRequest: async () => answer() });
  expect(handle).not.toBeNull();
  handles.push(handle!);
  return socketPath;
}

function runCli(args: string[], socketPath: string, extraEnv: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: stateDir, RAVI_STATE_DIR: stateDir };
  for (const key of Object.keys(env)) if (key.startsWith("RAVI_") && key !== "RAVI_STATE_DIR") delete env[key];
  Object.assign(env, {
    RAVI_GATEWAY_URL: `unix://${socketPath}`,
    RAVI_CONTEXT_KEY: "rctx_agent_text_cli_test",
    RAVI_SESSION_NAME: "main",
    ...extraEnv,
  });
  // Async spawn: the fake gateway runs in this process and must keep answering while the CLI waits.
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn("bun", ["src/cli/index.ts", ...args], { cwd: process.cwd(), env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

const ACK = { id: "hof_a", changed: true, status: "acknowledged" };

describe("ravi CLI in an agent turn", () => {
  it("prints text with the fact on the first line", async () => {
    const socket = await gateway(() => Response.json(ACK));
    const result = await runCli(["sessions", "handoff-ack", "hof_a"], socket);
    expect(result.status).toBe(0);
    expect(result.stdout.split("\n")[0]).toBe("espera hof_a: acknowledged (marcada agora)");
  }, 60_000);

  it("--json prints the gateway JSON exactly as before", async () => {
    const socket = await gateway(() => Response.json(ACK));
    const result = await runCli(["sessions", "handoff-ack", "hof_a", "--json"], socket);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${JSON.stringify(ACK, null, 2)}\n`);
  }, 60_000);

  it("RAVI_CLI_OUTPUT=json and a key without a runtime session keep the JSON", async () => {
    const socket = await gateway(() => Response.json(ACK));
    const forced = await runCli(["sessions", "handoff-ack", "hof_a"], socket, { RAVI_CLI_OUTPUT: "json" });
    expect(forced.stdout).toBe(`${JSON.stringify(ACK, null, 2)}\n`);
    const noSession = await runCli(["sessions", "handoff-ack", "hof_a"], socket, { RAVI_SESSION_NAME: "" });
    expect(noSession.stdout).toBe(`${JSON.stringify(ACK, null, 2)}\n`);
  }, 60_000);

  it("an empty answer is never a silent success: exit 1, may have run, check first", async () => {
    const socket = await gateway(
      () => new Response("", { status: 200, headers: { "content-type": "application/json" } }),
    );
    const result = await runCli(["sessions", "thread-send", "main-t-1", "faz X"], socket);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    const lines = result.stderr.trim().split("\n");
    expect(lines[0]).toStartWith("ERRO GATEWAY_EMPTY_RESPONSE");
    expect(result.stderr).toContain("pode ter rodado");
    expect(result.stderr).toContain("confira o estado");
  }, 60_000);

  it("a gateway that refuses with a contract error keeps its code, exit and next step in text", async () => {
    const socket = await gateway(() =>
      Response.json(
        {
          success: false,
          op: "sessions handoff-ack",
          error: {
            code: "HANDOFF_NOT_FOUND",
            message: "No handoff hof_zz.",
            retryable: false,
            exitCode: 1,
            cause: "No handoff hof_zz.",
            context: { operation: "sessions handoff-ack" },
            suggestedAction: "List them with ravi sessions handoffs",
          },
          exitCode: 1,
          outcome: "failed",
        },
        { status: 404 },
      ),
    );
    const result = await runCli(["sessions", "handoff-ack", "hof_zz"], socket);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr.split("\n")[0]).toStartWith("ERRO ");
    expect(result.stderr).toContain("hof_zz");
  }, 60_000);

  it("a gateway that is not there fails with a code, not an empty exit 0", async () => {
    const result = await runCli(["sessions", "handoffs"], join(stateDir, "missing.sock"));
    expect(result.status).not.toBe(0);
    expect(result.stderr.split("\n")[0]).toStartWith("ERRO ");
  }, 60_000);
});

// Review of #1377 @2c6dc1b (Codex): B1–B5 and N2, each through the real CLI process.
const SHA = "a".repeat(40);
const CREATE = {
  status: "queued",
  queued: true,
  actionId: "thread.create",
  executionMode: "durable",
  requestId: "slkthr_req_1",
  title: null,
  idempotencyKey: "outbox-key",
  publishedNow: true,
  publishPending: false,
  parentSession: { sessionKey: "agent:main:main", sessionName: "main" },
  initiatorSession: { sessionKey: "agent:main:main", sessionName: "main" },
  slack: { accountId: "a", instanceId: "i", channelId: "D1", canonicalChatId: "slack:D1" },
  origin: null,
  child: {
    status: "pending_root_delivery",
    modelOverride: null,
    providerOverride: null,
    effortOverride: null,
    thinkingLevel: null,
    cleanContext: false,
    agentId: null,
  },
};

describe("ravi CLI in an agent turn: review fixes", () => {
  it("B1: create-thread never echoes the caller's idempotency key, even a valid 200-character one", async () => {
    const key = `k${"y".repeat(199)}`;
    const socket = await gateway(() => Response.json(CREATE));
    const result = await runCli(["sessions", "create-thread", "faz X", "--idempotency-key", key], socket);
    expect(result.status).toBe(0);
    expect(result.stdout.split("\n")[0]).toContain("slkthr_req_1");
    expect(result.stdout).not.toContain(key.slice(0, 30));
    expect(result.stdout).not.toContain("outbox-key");
    expect(result.stdout).toContain("MESMA --idempotency-key desta chamada");
  }, 60_000);

  it("B2: thread-send states the dedupe window for a keyed send and what to check after it", async () => {
    const socket = await gateway(() =>
      Response.json({
        status: "published",
        actionId: "thread.send",
        requestId: "slkthr_req_1",
        messageId: "msg_1",
        reopened: false,
        thread: { requestId: "slkthr_req_1", childSessionName: "main-t-1", status: "open" },
        receipt: {
          state: "queued",
          messageId: "msg_1",
          deduplicatedBy: "key",
          idempotencyKey: "k-1",
          dedupeWindowSeconds: 60,
        },
      }),
    );
    const result = await runCli(["sessions", "thread-send", "main-t-1", "faz X", "--idempotency-key", "k-1"], socket);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("em até 60 s contados deste envio não entrega de novo");
    expect(result.stdout).toContain("ravi sessions read main-t-1");
    expect(result.stdout).not.toContain("k-1");
  }, 60_000);

  it("B3: a report is never told to be repeated to see its detail", async () => {
    const socket = await gateway(() =>
      Response.json({
        status: "published",
        actionId: "thread.report",
        requestId: "slkthr_req_1",
        messageId: "msg_7",
        parentSession: { sessionKey: "agent:main:main", sessionName: "main" },
        handoffError: "db busy",
      }),
    );
    const result = await runCli(["sessions", "report", "feito"], socket);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("não reenvie o relato");
    expect(result.stdout).not.toContain("repita com --json");
    expect(result.stdout).toContain("passe --json na próxima chamada");
  }, 60_000);

  it("B4: a stop request on a running job is not reported as stopped", async () => {
    const socket = await gateway(() => Response.json({ id: "job_1", status: "running", killed: true }));
    const result = await runCli(["jobs", "kill", "job_1"], socket);
    expect(result.status).toBe(0);
    expect(result.stdout.split("\n")[0]).toContain("pedido de interrupção enviado");
    expect(result.stdout).not.toMatch(/\bparado\b/);
    expect(result.stdout).toContain("ravi jobs wait job_1");
  }, 60_000);

  it("B5: a partial pr publish answer says INCOMPLETA and prints the JSON, not a confirmation", async () => {
    const partial = { pr: { url: "https://github.com/filipexyz/ravi/pull/9" }, localSha: SHA, follow: {}, checks: {} };
    const socket = await gateway(() => Response.json(partial));
    const result = await runCli(
      ["pr", "publish", "--repo", "filipexyz/ravi", "--base", "dev", "--expect-sha", SHA, "--execute"],
      socket,
    );
    expect(result.status).toBe(0);
    expect(result.stdout.split("\n")[0]).toContain("INCOMPLETA");
    expect(result.stdout).not.toContain("publicado e conferido");
    expect(result.stdout).toContain(JSON.stringify(partial, null, 2));
  }, 60_000);

  it("N2: RAVI_CLI_OUTPUT=json also prints an error as the JSON envelope on stdout", async () => {
    const envelope = {
      success: false,
      op: "sessions handoff-ack",
      error: {
        code: "HANDOFF_NOT_FOUND",
        message: "No handoff hof_zz.",
        retryable: false,
        cause: "No handoff hof_zz.",
        context: { operation: "sessions handoff-ack" },
      },
      exitCode: 1,
      outcome: "failed",
    };
    const socket = await gateway(() => Response.json(envelope, { status: 404 }));
    const result = await runCli(["sessions", "handoff-ack", "hof_zz"], socket, { RAVI_CLI_OUTPUT: "json" });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe("HANDOFF_NOT_FOUND");
    expect(result.stderr).not.toContain("ERRO");
  }, 60_000);

  it("B2 (round 2): a duplicate receipt promises no window", async () => {
    const socket = await gateway(() =>
      Response.json({
        status: "published",
        actionId: "thread.send",
        requestId: "slkthr_req_1",
        messageId: "msg_1",
        reopened: false,
        thread: { requestId: "slkthr_req_1", childSessionName: "main-t-1", status: "open" },
        receipt: {
          state: "duplicate",
          messageId: "msg_1",
          deduplicatedBy: "key",
          idempotencyKey: "k-1",
          dedupeWindowSeconds: 60,
        },
      }),
    );
    const result = await runCli(["sessions", "thread-send", "main-t-1", "faz X", "--idempotency-key", "k-1"], socket);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("o prazo que resta da janela é desconhecido");
    expect(result.stdout).not.toMatch(/em até \d+ s/);
  }, 60_000);

  const COMPLETE_PUBLISH = {
    publicationId: "prpub_" + "c".repeat(24),
    attemptId: "00000000-0000-4000-8000-000000000000",
    repo: "filipexyz/ravi",
    base: "dev",
    head: "agent/x",
    localSha: SHA,
    remoteSha: SHA,
    treeSha: "d".repeat(40),
    pr: { number: 9, url: "https://github.com/filipexyz/ravi/pull/9", reused: false, ready: true },
    follow: { watchId: "w", ciWatchId: "w", triggerId: "t1", replySession: "main", verifiedAt: "2026-12-05T00:00:00Z" },
    checks: { state: "pending", count: 0 },
  };
  const publish = ["pr", "publish", "--repo", "filipexyz/ravi", "--base", "dev", "--expect-sha", SHA, "--execute"];

  it("B5 (round 2): head 'unknown' equal on both sides is not conferido", async () => {
    const socket = await gateway(() =>
      Response.json({ ...COMPLETE_PUBLISH, localSha: "unknown", remoteSha: "unknown" }),
    );
    const result = await runCli(publish, socket);
    expect(result.stdout).not.toContain("publicado e conferido");
    expect(result.stdout.split("\n")[0]).toMatch(/NÃO conferido|INCOMPLETA/);
  }, 60_000);

  it("B5 (round 2): a valid head other than --expect-sha is NÃO conferido and names the head that came back", async () => {
    const other = "b".repeat(40);
    const socket = await gateway(() => Response.json({ ...COMPLETE_PUBLISH, localSha: other, remoteSha: other }));
    const result = await runCli(publish, socket);
    const first = result.stdout.split("\n")[0]!;
    expect(first).toContain("NÃO conferido");
    expect(first).toContain(other);
    expect(result.stdout).not.toContain("publicado e conferido");
  }, 60_000);

  it("B5 (round 2): without pr.reused there is no 'PR aberta' claim", async () => {
    const { reused: _reused, ...pr } = COMPLETE_PUBLISH.pr;
    const socket = await gateway(() => Response.json({ ...COMPLETE_PUBLISH, pr }));
    const result = await runCli(publish, socket);
    expect(result.stdout.split("\n")[0]).toContain("INCOMPLETA");
    expect(result.stdout).not.toContain("PR aberta");
  }, 60_000);

  it("B5 (round 2): the complete answer for the --expect-sha is conferido", async () => {
    const socket = await gateway(() => Response.json(COMPLETE_PUBLISH));
    const result = await runCli(publish, socket);
    expect(result.stdout.split("\n")[0]).toContain("publicado e conferido");
  }, 60_000);

  it("B5 (round 3): --expect-sha passed empty or padded is NÃO conferido; omitted says it was not checked", async () => {
    const other = "b".repeat(40);
    const socket = await gateway(() => Response.json({ ...COMPLETE_PUBLISH, localSha: other, remoteSha: other }));
    const base = ["pr", "publish", "--repo", "filipexyz/ravi", "--base", "dev", "--execute"];
    for (const bad of ["", `  ${other}  `]) {
      const result = await runCli([...base, "--expect-sha", bad], socket);
      expect(result.status).toBe(0);
      expect(result.stdout.split("\n")[0]).toContain("vazio ou mal formado");
      expect(result.stdout).not.toContain("publicado e conferido");
    }
    const omitted = await runCli(base, socket);
    const first = omitted.stdout.split("\n")[0]!;
    expect(first).toContain(other);
    expect(first).toContain("NÃO conferido contra um head esperado");
    expect(omitted.stdout).not.toContain("publicado e conferido");
  }, 90_000);
});

describe("fatia 2 through the real CLI", () => {
  const THREADS = {
    includeClosed: false,
    parentSession: { sessionKey: "agent:main:main", sessionName: "main" },
    threads: [{ childSessionName: "main-t-9", requestId: "thr_9", status: "open", title: "nove", wait: null }],
  };
  const WHOAMI = {
    identity: {
      contextId: "ctx_cli_planted",
      kind: "turn-runtime",
      agentId: "main",
      sessionName: "main-t-9",
      metadata: {},
    },
    actor: { status: "ok", data: { actorType: "contact", contactId: "c_9" } },
    chat: { status: "missing", reason: "no chat" },
    route: { status: "missing", reason: "no route" },
  };

  it("sessions threads prints the list as text; --json is the gateway JSON byte for byte", async () => {
    const socket = await gateway(() => Response.json(THREADS));
    const text = await runCli(["sessions", "threads"], socket);
    expect(text.status).toBe(0);
    const lines = text.stdout.trimEnd().split("\n");
    expect(lines[0]).toBe("1 thread(s) abertas de main");
    expect(lines[1]).toStartWith("- main-t-9 · open");
    expect(lines.at(-1)).toBe("detalhe completo: repita com --json");
    const json = await runCli(["sessions", "threads", "--json"], socket);
    expect(json.stdout).toBe(`${JSON.stringify(THREADS, null, 2)}\n`);
  }, 60_000);

  it("Codex (acf3435): a current producer return (paged, queue records) reads as text with each queue in brackets", async () => {
    const { sessionThreadsReturnSchema } = await import("./commands/sessions.js");
    const { describeSessionQueueState } = await import("../runtime/session-queue-state.js");
    const now = Date.now();
    const state = {
      sessionName: "main-t-9",
      state: "unknown" as const,
      reason: null,
      since: null,
      activity: "unknown" as const,
      activityDetail: null,
      toolName: null,
      activitySince: null,
      activityUnknownReason: "no answer from the runtime host",
      requests: { saved: null, pendingStart: null, noCredential: null, behindOwnTurn: null },
      waiting: { reason: "review" as const, kind: "review", ref: "o/r#1@abc1234", since: now - 60_000 },
    };
    const runtime = {
      provider: "claude",
      providerSource: "thread",
      model: "opus",
      modelSource: "thread",
      effort: "high",
      effortSource: "thread",
      thinking: null,
      thinkingSource: null,
      requested: { provider: "claude", model: "opus", effort: "high", thinking: null },
    };
    const child = (n: number, queue: boolean) => ({
      requestId: `thr_${n}`,
      title: `t${n}`,
      status: "open" as const,
      source: "action" as const,
      childSessionKey: `agent:main:main:thread:${n}`,
      childSessionName: `main-t-${n}`,
      childSessionMissing: false,
      openDecisionCount: 0,
      pendingAnswerCount: 0,
      uncertainAnswerCount: 0,
      slackThreadTs: `${n}.0`,
      link: null,
      runtime,
      createdAt: now,
      updatedAt: now,
      closedAt: null,
      parentReturn: { requested: true, pending: false },
      wait: null,
      turnHealth: null,
      ...(queue
        ? { queue: { ...state, sessionName: `main-t-${n}`, text: describeSessionQueueState(state, now) } }
        : {}),
    });
    // Parsed by the producer's own return schema: the shape `sessions threads` answers today.
    const payload = sessionThreadsReturnSchema.parse({
      parentSession: { sessionKey: "agent:main:main", sessionName: "main" },
      includeClosed: false,
      state: "open",
      limit: 2,
      offset: 0,
      total: 3,
      openTotal: 3,
      threads: [child(9, true), child(8, false)],
    });
    const socket = await gateway(() => Response.json(payload));
    const text = await runCli(["sessions", "threads", "--limit", "2"], socket);
    expect(text.status).toBe(0);
    const lines = text.stdout.trimEnd().split("\n");
    expect(lines[0]).toBe("2 de 3 thread(s) abertas de main (1-2; próximas com --offset 2)");
    expect(lines[1]).toContain(
      '[fila: atividade desconhecida ("no answer from the runtime host"); esperando review "o/r#1@abc1234" há 1 min]',
    );
    expect(lines[2]).toContain("[fila não informada]");
    const json = await runCli(["sessions", "threads", "--limit", "2", "--json"], socket);
    expect(json.stdout).toBe(`${JSON.stringify(payload, null, 2)}\n`);
  }, 90_000);

  it("Codex (e0ddb10, B4): through the real CLI a free wait ref in the wait and in the producer's queue is quoted once", async () => {
    const { sessionThreadsReturnSchema } = await import("./commands/sessions.js");
    const { describeSessionQueueState } = await import("../runtime/session-queue-state.js");
    const now = Date.now();
    const ref = 'x] · queue=idle [y "z"\n- main-t-99 · open';
    const state = {
      sessionName: "main-t-7",
      state: "waiting" as const,
      reason: "review" as const,
      since: now - 60_000,
      activity: "idle" as const,
      activityDetail: null,
      toolName: null,
      activitySince: null,
      activityUnknownReason: null,
      requests: { saved: null, pendingStart: null, noCredential: null, behindOwnTurn: null },
      waiting: { reason: "review" as const, kind: "review", ref, since: now - 60_000 },
    };
    const payload = sessionThreadsReturnSchema.parse({
      parentSession: { sessionKey: "agent:main:main", sessionName: "main" },
      includeClosed: false,
      state: "open",
      limit: 50,
      offset: 0,
      total: 1,
      openTotal: 1,
      threads: [
        {
          requestId: "thr_7",
          title: "t7",
          status: "open",
          source: "action",
          childSessionKey: "agent:main:main:thread:7",
          childSessionName: "main-t-7",
          childSessionMissing: false,
          openDecisionCount: 0,
          pendingAnswerCount: 0,
          uncertainAnswerCount: 0,
          slackThreadTs: "7.0",
          link: null,
          runtime: {
            provider: "claude",
            providerSource: "thread",
            model: "opus",
            modelSource: "thread",
            effort: "high",
            effortSource: "thread",
            thinking: null,
            thinkingSource: null,
            requested: { provider: "claude", model: "opus", effort: "high", thinking: null },
          },
          createdAt: now,
          updatedAt: now,
          closedAt: null,
          parentReturn: { requested: true, pending: false },
          wait: {
            kind: "review",
            ref,
            since: now - 60_000,
            deadlineAt: now + 3_600_000,
            rechecks: 0,
            parentInformed: false,
          },
          turnHealth: null,
          queue: { ...state, text: describeSessionQueueState(state, now) },
        },
      ],
    });
    const socket = await gateway(() => Response.json(payload));
    const text = await runCli(["sessions", "threads"], socket);
    expect(text.status).toBe(0);
    const lines = text.stdout.trimEnd().split("\n");
    const quotedRef = JSON.stringify(ref.replace("\n", " "));
    expect(lines[1]).toStartWith("- main-t-7 · open · ");
    expect(lines[1]).toContain(`espera review ${quotedRef}`);
    expect(lines[1].split(quotedRef)).toHaveLength(2);
    expect(lines[1]).toContain("[fila: ociosa]");
    expect(lines[1].replace(/"(?:[^"\\]|\\.)*"/g, '""')).not.toContain("queue=");
    expect(lines.filter((l) => l.startsWith("- main-t-99"))).toHaveLength(0);
  }, 90_000);

  it("Codex (cb6c2ba, R4): through the real CLI the wait of an older queue record always prints its ref, 27 and 2 apart", async () => {
    const { describeSessionQueueState } = await import("../runtime/session-queue-state.js");
    const now = Date.now();
    const thread = (n: number, eligible: number, claimed: number, ref: string, long: boolean) => {
      const state = {
        sessionName: `main-t-${n}`,
        state: "waiting" as const,
        reason: "review" as const,
        since: now - 60_000,
        activity: "idle" as const,
        activityDetail: null,
        toolName: null,
        activitySince: null,
        activityUnknownReason: null,
        requests: {
          saved: {
            count: eligible,
            eligible,
            claimed,
            closing: 0,
            lane: "background" as const,
            oldestSince: now - 600_000,
            eligibleSince: now - 600_000,
            position: 3,
            ahead: 2,
          },
          // The longer record of the review (the wait part starts after the 200-point cut) or a short one.
          pendingStart: long ? { lane: "background" as const, since: now - 300_000 } : null,
          noCredential: long ? { since: now - 300_000, provider: "claude", model: "opus" } : null,
          behindOwnTurn: null,
        },
        waiting: { reason: "review" as const, kind: "review", ref, since: now - 60_000 },
      };
      return {
        requestId: `thr_${n}`,
        title: `t${n}`,
        status: "open",
        source: "action",
        childSessionKey: `agent:main:main:thread:${n}`,
        childSessionName: `main-t-${n}`,
        childSessionMissing: false,
        openDecisionCount: 0,
        pendingAnswerCount: 0,
        uncertainAnswerCount: 0,
        slackThreadTs: `${n}.0`,
        link: null,
        runtime: null,
        createdAt: now,
        updatedAt: now,
        closedAt: null,
        parentReturn: { requested: true, pending: false },
        wait: { kind: "review", ref, since: now - 60_000, deadlineAt: null, rechecks: 0, parentInformed: false },
        turnHealth: null,
        // An older producer: the record has only its text.
        queue: { sessionName: `main-t-${n}`, text: describeSessionQueueState(state, now) },
      };
    };
    // Not through the return schema: a record with only its text is the older producer's shape the renderer still reads.
    const payloadOf = (threads: ReturnType<typeof thread>[]) => ({
      parentSession: { sessionKey: "agent:main:main", sessionName: "main" },
      includeClosed: false,
      state: "open",
      limit: 50,
      offset: 0,
      total: threads.length,
      openTotal: threads.length,
      threads,
    });
    const read = async (payload: ReturnType<typeof payloadOf>) => {
      const socket = await gateway(() => Response.json(payload));
      const text = await runCli(["sessions", "threads"], socket);
      expect(text.status).toBe(0);
      const json = await runCli(["sessions", "threads", "--json"], socket);
      expect(json.stdout).toBe(`${JSON.stringify(payload, null, 2)}\n`);
      return text.stdout;
    };
    const lineOf = (stdout: string, name: string) => stdout.split("\n").find((l) => l.startsWith(`- ${name} `)) ?? "";
    // The same child, 27 saved and 2 claimed, the wait part past the 200-point cut: only the ref differs.
    const with27 = await read(payloadOf([thread(7, 27, 2, "27", true)]));
    const with2 = await read(payloadOf([thread(7, 27, 2, "2", true)]));
    expect(lineOf(with27, "main-t-7")).not.toContain("(review 27)");
    expect(lineOf(with27, "main-t-7")).toContain('espera review "27"');
    expect(lineOf(with2, "main-t-7")).toContain('espera review "2"');
    expect(with27).not.toBe(with2);
    // A count holding the ref's digits, a ref absent from the text, and the short record that shows `(review 27)` whole:
    // the anchor stays in each; in the last the ref shows twice (anchor and opaque text), never zero times.
    const mixed = await read(
      payloadOf([
        thread(127, 127, 0, "27", true),
        thread(129, 270, 0, "pr-27", true),
        thread(130, 127, 0, "27", false),
      ]),
    );
    expect(lineOf(mixed, "main-t-127")).toContain('espera review "27"');
    expect(lineOf(mixed, "main-t-129")).toContain('espera review "pr-27"');
    expect(lineOf(mixed, "main-t-130")).toContain("(review 27)");
    expect(lineOf(mixed, "main-t-130")).toContain('espera review "27"');
  }, 90_000);

  it("Codex (1e47f20, R2): through the real CLI an empty Authorization header in the title and the model keeps the next line", async () => {
    const { sessionThreadsReturnSchema } = await import("./commands/sessions.js");
    const now = Date.now();
    const value = "Authorization:\nversao-publica";
    const payload = sessionThreadsReturnSchema.parse({
      parentSession: { sessionKey: "agent:main:main", sessionName: "main" },
      includeClosed: false,
      state: "open",
      limit: 50,
      offset: 0,
      total: 1,
      openTotal: 1,
      threads: [
        {
          requestId: "thr_8",
          title: value,
          status: "open",
          source: "action",
          childSessionKey: "agent:main:main:thread:8",
          childSessionName: "main-t-8",
          childSessionMissing: false,
          openDecisionCount: 0,
          pendingAnswerCount: 0,
          uncertainAnswerCount: 0,
          slackThreadTs: "8.0",
          link: null,
          runtime: {
            provider: "codex",
            providerSource: "thread",
            model: value,
            modelSource: "thread",
            effort: "high",
            effortSource: "thread",
            thinking: null,
            thinkingSource: null,
            requested: { provider: "codex", model: value, effort: "high", thinking: null },
          },
          createdAt: now,
          updatedAt: now,
          closedAt: null,
          parentReturn: { requested: true, pending: false },
          wait: null,
          turnHealth: null,
        },
      ],
    });
    const socket = await gateway(() => Response.json(payload));
    const text = await runCli(["sessions", "threads"], socket);
    expect(text.status).toBe(0);
    const line = text.stdout.split("\n")[1];
    expect(line).toStartWith("- main-t-8 · open · ");
    expect(line).toContain('"Authorization: versao-publica"');
    expect(line).toContain('codex/"Authorization: versao-publica" effort high');
    expect(text.stdout).not.toContain("[REDACTED]");
  }, 90_000);

  it("B1/N1 (acf3435): sessions threads|handoffs --audit keep the gateway JSON byte for byte through the real CLI", async () => {
    const audit = {
      openTotal: 1,
      prsRead: 1,
      readFailures: 0,
      counts: { live: 0, prEnded: 1, headMoved: 0, untied: 0, unread: 0, targetConflict: 0 },
      findings: [
        {
          requestId: "thr_9",
          childSessionName: "main-t-9",
          title: "nove",
          via: "wait",
          verdict: "pr-ended",
          pr: "o/r#1",
          reason: "PR merged",
        },
      ],
    };
    const handoffs = {
      handoffs: [
        {
          id: "hof_a",
          thread: { sessionName: "main-t-9" },
          kind: "review",
          ref: "o/r#1@abc",
          status: "open",
          ageMin: 3,
        },
      ],
      audit,
    };
    for (const [args, body] of [
      [["sessions", "threads", "--audit"], { ...THREADS, audit }],
      [["sessions", "handoffs", "--audit"], handoffs],
    ] as const) {
      const socket = await gateway(() => Response.json(body));
      const result = await runCli([...args], socket);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe(`${JSON.stringify(body, null, 2)}\n`);
    }
  }, 90_000);

  it("self whoami prints who and where, never the context id", async () => {
    const socket = await gateway(() => Response.json(WHOAMI));
    const result = await runCli(["self", "whoami"], socket);
    expect(result.status).toBe(0);
    expect(result.stdout.split("\n")[0]).toBe("agente main na sessão main-t-9 · contexto turn-runtime");
    expect(result.stdout).toContain("chat: indisponível (no chat)");
    expect(result.stdout).not.toContain("ctx_cli_planted");
  }, 60_000);

  it("an app process and RAVI_CLI_OUTPUT=json keep the JSON for the new reads", async () => {
    const socket = await gateway(() => Response.json(THREADS));
    const expected = `${JSON.stringify(THREADS, null, 2)}\n`;
    const app = await runCli(["sessions", "threads"], socket, { RAVI_APP_ID: "blog" });
    expect(app.stdout).toBe(expected);
    const forced = await runCli(["sessions", "threads"], socket, { RAVI_CLI_OUTPUT: "json" });
    expect(forced.stdout).toBe(expected);
  }, 90_000);

  // Review of #1383 (Codex): the CLI process itself, text and --json, for the inputs that changed the rendering.
  const APP_RUN = {
    appId: "sample",
    operation: "count",
    operationId: "sample.count",
    interface: "cli",
    mutating: false,
    durationMs: 12,
    ok: true,
    status: "completed",
    exitCode: 0,
    stdout: "1\n",
    stderr: "",
    result: null,
  };

  it("Codex B1: apps run of an operation without a declaration is never offered for a second run", async () => {
    const socket = await gateway(() => Response.json(APP_RUN));
    const text = await runCli(["apps", "run", "sample", "count", "--execute"], socket);
    expect(text.status).toBe(0);
    expect(text.stdout).toContain("a operação já rodou uma vez");
    expect(text.stdout).not.toContain("repita com --json");
    const json = await runCli(["apps", "run", "sample", "count", "--execute", "--json"], socket);
    expect(json.stdout).toBe(`${JSON.stringify(APP_RUN, null, 2)}\n`);
  }, 60_000);

  it("Codex B3: skills list --fields keeps every requested column (the JSON)", async () => {
    const projected = {
      total: 2,
      items: [
        { name: "a", path: "/s/a" },
        { name: "b", path: "/s/b" },
      ],
    };
    const socket = await gateway(() => Response.json(projected));
    const result = await runCli(["skills", "list", "--fields", "name,path"], socket);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${JSON.stringify(projected, null, 2)}\n`);
  }, 60_000);

  it("Codex B2: skills show --file prints the selected file in text; --json is unchanged", async () => {
    const shown = {
      skill: { name: "exemplo", source: "source", path: "/s/exemplo", content: "# Principal\nDocumento principal." },
      files: ["SKILL.md", "refs/guia.md"],
      file: { path: "refs/guia.md", content: "# Guia selecionado" },
    };
    const socket = await gateway(() => Response.json(shown));
    const text = await runCli(["skills", "show", "exemplo", "--file", "refs/guia.md"], socket);
    expect(text.status).toBe(0);
    expect(text.stdout).toContain("│ # Guia selecionado");
    expect(text.stdout).not.toContain("Documento principal");
    const json = await runCli(["skills", "show", "exemplo", "--file", "refs/guia.md", "--json"], socket);
    expect(json.stdout).toBe(`${JSON.stringify(shown, null, 2)}\n`);
  }, 60_000);

  it("Codex B9: apps run of a declared mutating operation never claims a write; --json is unchanged", async () => {
    const ensured = {
      ...APP_RUN,
      operation: "ensure",
      operationId: "sample.ensure",
      mutating: true,
      stdout: "",
      result: { changed: false },
    };
    const socket = await gateway(() => Response.json(ensured));
    const text = await runCli(["apps", "run", "sample", "ensure", "--execute"], socket);
    expect(text.status).toBe(0);
    expect(text.stdout).not.toContain("gravou estado");
    expect(text.stdout).toContain("pode ter mudado estado");
    expect(text.stdout).toContain('│   "changed": false');
    expect(text.stdout).not.toContain("repita com --json");
    const json = await runCli(["apps", "run", "sample", "ensure", "--execute", "--json"], socket);
    expect(json.stdout).toBe(`${JSON.stringify(ensured, null, 2)}\n`);
  }, 60_000);

  it("Codex B10, superseded on 8f5dee6 (N2): skills show --source keeps the JSON, as --json does", async () => {
    const shown = {
      skill: { name: "exemplo", source: "source", path: "/s/exemplo", content: "# Principal" },
      files: ["SKILL.md", "refs/guia.md"],
    };
    const socket = await gateway(() => Response.json(shown));
    const dir = join(stateDir, "skills locais");
    const text = await runCli(["skills", "show", "exemplo", "--source", dir], socket);
    expect(text.status).toBe(0);
    expect(text.stdout).toBe(`${JSON.stringify(shown, null, 2)}\n`);
    const json = await runCli(["skills", "show", "exemplo", "--source", dir, "--json"], socket);
    expect(json.stdout).toBe(`${JSON.stringify(shown, null, 2)}\n`);
  }, 60_000);

  it("Codex B11: skills show --file of a Library skill from the offline cache warns; --json is unchanged", async () => {
    const shown = {
      skill: { name: "exemplo", source: "library", path: "/c/exemplo@4", content: "# Principal" },
      files: ["SKILL.md", "references/guia.md"],
      file: { path: "references/guia.md", content: "# Guia" },
      ref: "org/exemplo",
      scope: "org",
      project: null,
      version: 4,
      externalAllowed: false,
      stale: true,
    };
    const socket = await gateway(() => Response.json(shown));
    const text = await runCli(["skills", "show", "org/exemplo", "--file", "references/guia.md"], socket);
    expect(text.status).toBe(0);
    expect(text.stdout).toContain("Biblioteca org/exemplo versão 4");
    expect(text.stdout).toContain("AVISO: cópia offline do cache local");
    const json = await runCli(["skills", "show", "org/exemplo", "--file", "references/guia.md", "--json"], socket);
    expect(json.stdout).toBe(`${JSON.stringify(shown, null, 2)}\n`);
  }, 60_000);
});
