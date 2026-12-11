import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyInboundPublishFailure,
  inboundPromptLossLogFields,
  recordInboundPromptLoss,
} from "./inbound-prompt-publish.js";
import { SessionPromptPublishTimeoutError } from "./session-stream.js";

function typedTimeout(phase: "connect" | "infrastructure" | "budget" | "publish") {
  return new SessionPromptPublishTimeoutError({
    phase,
    attempts: phase === "publish" ? 1 : 0,
    messageId: undefined,
    waitedMs: 1_000,
    cause: new Error("TIMEOUT"),
  });
}

describe("classifyInboundPublishFailure", () => {
  it("is not_queued only with typed proof that the publish stopped before writing", () => {
    for (const phase of ["connect", "infrastructure", "budget"] as const) {
      expect(classifyInboundPublishFailure(typedTimeout(phase))).toEqual({
        outcome: "not_queued",
        code: "PROMPT_PUBLISH_TIMEOUT",
        phase,
      });
    }
  });

  it("a publish timeout may have reached the stream: unconfirmed", () => {
    expect(classifyInboundPublishFailure(typedTimeout("publish"))).toEqual({
      outcome: "unconfirmed",
      code: "PROMPT_PUBLISH_TIMEOUT",
      phase: "publish",
    });
  });

  it("a raw timeout from the infrastructure revalidation after a first publish is unconfirmed", () => {
    // publishSessionPrompt revalidates after a publish that failed and rethrows the revalidation's raw error: the
    // first publish may have written, so nothing here is proof that the prompt was not queued.
    const raw = Object.assign(new Error("TIMEOUT"), { code: "TIMEOUT" });
    expect(classifyInboundPublishFailure(raw)).toEqual({ outcome: "unconfirmed", code: "TIMEOUT", phase: null });
  });

  it("any other error is unconfirmed, and only a well-formed code is kept", () => {
    expect(classifyInboundPublishFailure(new Error("CONNECTION_CLOSED"))).toEqual({
      outcome: "unconfirmed",
      code: null,
      phase: null,
    });
    expect(classifyInboundPublishFailure(Object.assign(new Error("x"), { code: "bad code with spaces\n" }))).toEqual({
      outcome: "unconfirmed",
      code: null,
      phase: null,
    });
    expect(classifyInboundPublishFailure("not an error")).toEqual({ outcome: "unconfirmed", code: null, phase: null });
    expect(classifyInboundPublishFailure(undefined)).toEqual({ outcome: "unconfirmed", code: null, phase: null });
  });
});

describe("inboundPromptLossLogFields", () => {
  it("projects only the typed fields and the ids, bounded", () => {
    expect(
      inboundPromptLossLogFields({
        record: { outcome: "not_queued", code: "PROMPT_PUBLISH_TIMEOUT", phase: "connect" },
        sessionName: "health",
        instanceId: "instance-1",
        eventId: "evt-1",
      }),
    ).toEqual({
      outcome: "not_queued",
      code: "PROMPT_PUBLISH_TIMEOUT",
      phase: "connect",
      sessionName: "health",
      instanceId: "instance-1",
      eventId: "evt-1",
    });
    const unconfirmed = inboundPromptLossLogFields({
      record: { outcome: "unconfirmed", code: null, phase: null },
      sessionName: "s",
      instanceId: "i",
      eventId: "e".repeat(500),
    });
    expect(unconfirmed).toEqual({
      outcome: "unconfirmed",
      sessionName: "s",
      instanceId: "i",
      eventId: "e".repeat(200),
    });
  });

  it("the daemon log line keeps outcome, code, phase and event id", () => {
    // The daemon's log is the terminal line PM2 writes; the real logger, in a separate process with its own HOME.
    const home = mkdtempSync(join(tmpdir(), "ravi-inbound-loss-log-"));
    try {
      const loggerPath = join(import.meta.dir, "..", "utils", "logger.ts");
      const helperPath = join(import.meta.dir, "inbound-prompt-publish.ts");
      const script = `
        const { logger } = await import(${JSON.stringify(loggerPath)});
        const { inboundPromptLossLogFields } = await import(${JSON.stringify(helperPath)});
        logger.child("omni:consumer").warn("Inbound prompt was not queued", inboundPromptLossLogFields({
          record: { outcome: "not_queued", code: "PROMPT_PUBLISH_TIMEOUT", phase: "infrastructure" },
          sessionName: "health",
          instanceId: "instance-1",
          eventId: "evt-lost-1",
        }));
      `;
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined && !key.startsWith("RAVI_")) env[key] = value;
      }
      env.HOME = home;
      env.NO_COLOR = "1";
      const result = spawnSync(process.execPath, ["-e", script], { env, encoding: "utf8" });
      expect(result.status).toBe(0);
      const line = String(result.stderr).replace(/\u001b\[[0-9;]*m/g, "");
      expect(line).toContain("Inbound prompt was not queued");
      for (const field of [
        "outcome=not_queued",
        "code=PROMPT_PUBLISH_TIMEOUT",
        "phase=infrastructure",
        "sessionName=health",
        "instanceId=instance-1",
        "eventId=evt-lost-1",
      ]) {
        expect(line).toContain(field);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("recordInboundPromptLoss", () => {
  const input = {
    record: { outcome: "unconfirmed" as const, code: "PROMPT_PUBLISH_TIMEOUT", phase: "publish" },
    sessionName: "health",
    instanceId: "instance-1",
    eventId: "evt-9",
    payload: { prompt: "[WhatsApp] oi", source: { channel: "whatsapp-baileys" } },
  };

  it("writes the warn line with the projection and the trace row with the typed fields", () => {
    const warns: Array<[string, unknown]> = [];
    const traces: unknown[] = [];
    recordInboundPromptLoss(
      {
        log: { warn: (message, data) => warns.push([message, data]), debug: () => {} },
        recordTrace: (row) => traces.push(row),
      },
      input,
    );
    expect(warns).toEqual([
      [
        "Inbound prompt was not queued",
        {
          outcome: "unconfirmed",
          code: "PROMPT_PUBLISH_TIMEOUT",
          phase: "publish",
          sessionName: "health",
          instanceId: "instance-1",
          eventId: "evt-9",
        },
      ],
    ]);
    expect(traces).toEqual([
      {
        sessionName: "health",
        payload: input.payload,
        outcome: "unconfirmed",
        code: "PROMPT_PUBLISH_TIMEOUT",
        phase: "publish",
      },
    ]);
  });

  it("a trace that cannot be recorded is logged at debug and does not throw", () => {
    const debugs: string[] = [];
    expect(() =>
      recordInboundPromptLoss(
        {
          log: { warn: () => {}, debug: (message) => debugs.push(message) },
          recordTrace: () => {
            throw new Error("SQLITE_BUSY");
          },
        },
        input,
      ),
    ).not.toThrow();
    expect(debugs).toEqual(["Failed to record prompt.publish_failed trace"]);
  });
});
