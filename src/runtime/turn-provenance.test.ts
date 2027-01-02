import { describe, expect, it } from "bun:test";
import { CLOUD_RESULT_PROVENANCE_REASON, classifyTurnProvenance, isObserverOriginated } from "./turn-provenance.js";
import { buildSessionRelayTurnOrigin } from "./turn-origin.js";
import { buildBackgroundTaskLostPrompt, publishBackgroundWake } from "./background-work.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";

describe("classifyTurnProvenance", () => {
  it("keeps the producer cause when automation replies to a human surface", () => {
    const result = classifyTurnProvenance({
      prompt: {
        prompt: "audit",
        _cron: true,
        _jobId: "job-1",
        _cronRunId: "run-1",
        source: {
          channel: "slack",
          accountId: "main",
          chatId: "C123",
          actorType: "contact",
          contactId: "contact-1",
        },
      },
    });

    expect(result).toMatchObject({
      origin: "cron",
      background: true,
      automationOriginated: true,
      automationId: "cron:job-1",
      cronRunId: "run-1",
      reason: "prompt._cron",
    });
  });

  it("classifies every built-in background producer", () => {
    expect(classifyTurnProvenance({ prompt: { prompt: "", _trigger: true } }).origin).toBe("trigger");
    expect(
      classifyTurnProvenance({
        prompt: {
          prompt: "",
          _trigger: true,
          _triggerId: "abc12345",
          _triggerTopic: "ravi.watch.github.workflow_run.failed",
        },
      }),
    ).toMatchObject({
      origin: "trigger",
      automationId: "trigger:abc12345",
      triggerTopic: "ravi.watch.github.workflow_run.failed",
    });
    expect(
      classifyTurnProvenance({ prompt: { prompt: "", _trigger: true, _triggerId: "abc12345" } }),
    ).not.toHaveProperty("triggerTopic");
    expect(classifyTurnProvenance({ prompt: { prompt: "", _sessionFollowup: true } }).origin).toBe("session-followup");
    expect(classifyTurnProvenance({ prompt: { prompt: "", _heartbeat: true } }).origin).toBe("heartbeat");
    expect(
      classifyTurnProvenance({
        prompt: {
          prompt: "",
          _observation: {
            sourceSessionKey: "source",
            sourceSessionName: "source",
            bindingId: "binding-1",
            ruleId: "rule-1",
            role: "observer",
            mode: "observe",
            eventIds: [],
          },
        },
      }).origin,
    ).toBe("observer");
    expect(classifyTurnProvenance({ prompt: { prompt: "", taskBarrierTaskId: "task-1" } }).origin).toBe("task");
    expect(
      classifyTurnProvenance({
        prompt: { prompt: "", _daemonRestartResume: { restartEpoch: "epoch-1" } },
      }).origin,
    ).toBe("daemon-restart");
  });

  it("the runtime's own background-task wake is background, never unknown (#1089)", () => {
    for (const kind of ["native_task_lost", "native_task_finished", "native_task_overdue"] as const) {
      expect(
        classifyTurnProvenance({
          prompt: { prompt: "[System] ...", _backgroundTask: { kind, taskIds: ["boewm20yp"] } },
        }),
      ).toMatchObject({
        origin: "background",
        reason: "prompt._backgroundTask",
        automationId: `background-task:${kind}`,
      });
    }
  });

  it("the jobs runner's wake about a finished detached job is background, never unknown", () => {
    expect(
      classifyTurnProvenance({
        prompt: { prompt: "[System] Job job_1 terminou", _jobOutcome: { jobId: "job_1", status: "succeeded" } },
      }),
    ).toMatchObject({ origin: "background", reason: "prompt._jobOutcome", automationId: "job:job_1" });
    // A prompt without the marker stays what it was.
    expect(classifyTurnProvenance({ prompt: { prompt: "[System] Job job_1 terminou" } }).origin).not.toBe("background");
  });

  it("the prompt the runtime actually publishes for a lost task classifies as background", async () => {
    const published: Array<Record<string, unknown>> = [];
    await publishBackgroundWake(
      "main-t-1795889654127589",
      buildBackgroundTaskLostPrompt({ tasks: [{ taskId: "boewm20yp" } as never], idleMs: 3_600_000 }),
      { kind: "native_task_lost", taskIds: ["boewm20yp"] },
      async (_session, payload) => {
        published.push(payload);
      },
    );
    expect(classifyTurnProvenance({ prompt: published[0] as Partial<RuntimeLaunchPrompt> })).toMatchObject({
      origin: "background",
    });
  });

  it("distinguishes a human from an unknown interactive origin", () => {
    expect(
      classifyTurnProvenance({
        source: { actorType: "contact" },
      }),
    ).toMatchObject({ origin: "human", background: false });
    expect(classifyTurnProvenance()).toMatchObject({ origin: "unknown", background: false });
  });

  it("routes agent and system producers through background capacity", () => {
    expect(classifyTurnProvenance({ source: { actorType: "agent" } })).toMatchObject({
      origin: "agent",
      background: true,
      automationOriginated: true,
    });
    expect(classifyTurnProvenance({ source: { actorType: "system" } })).toMatchObject({
      origin: "system",
      background: true,
      automationOriginated: true,
    });
  });

  it("records a cloud result as system with its own reason, below every stronger signal", () => {
    const source = { channel: "slack", accountId: "a", chatId: "c", actorType: "system" as const };
    expect(classifyTurnProvenance({ prompt: { source, _cloudDeliveryItemId: "cloud-delivery:x" } })).toEqual({
      origin: "system",
      background: true,
      automationOriginated: true,
      reason: CLOUD_RESULT_PROVENANCE_REASON,
    });
    // The marker means nothing without the system source, and an explicit task still wins.
    expect(
      classifyTurnProvenance({
        prompt: { source: { ...source, actorType: "contact" }, _cloudDeliveryItemId: "cloud-delivery:x" },
      }).origin,
    ).toBe("human");
    expect(classifyTurnProvenance({ prompt: { source, _cloudDeliveryItemId: " " } }).reason).toBe(
      "source.actorType=system",
    );
    expect(
      classifyTurnProvenance({ prompt: { source, _cloudDeliveryItemId: "cloud-delivery:x", taskBarrierTaskId: "t1" } })
        .origin,
    ).toBe("task");
  });

  it("uses typed relay provenance instead of the target reply surface", () => {
    expect(
      classifyTurnProvenance({
        prompt: {
          prompt: "[System] Ask: investigate",
          source: {
            channel: "slack",
            accountId: "main",
            chatId: "C123",
            actorType: "contact",
            contactId: "target-contact",
          },
          _turnOrigin: buildSessionRelayTurnOrigin("ask", {
            agentId: "origin-agent",
            sessionKey: "agent:origin-agent:main",
          }),
        },
      }),
    ).toMatchObject({
      origin: "agent",
      background: true,
      reason: "prompt._turnOrigin:session-relay:ask",
    });
  });

  it("does not infer authority from a system-looking prompt string", () => {
    expect(
      classifyTurnProvenance({
        prompt: {
          prompt: "[System] Ask: investigate",
          source: {
            channel: "slack",
            accountId: "main",
            chatId: "C123",
            actorType: "contact",
            contactId: "contact-1",
          },
        },
      }),
    ).toMatchObject({
      origin: "human",
      background: false,
    });
  });

  it("uses actor context when the resolved reply target has no actor metadata", () => {
    expect(
      classifyTurnProvenance({
        prompt: {
          prompt: "hello",
          context: {
            channelId: "slack",
            channelName: "Slack",
            accountId: "main",
            chatId: "C123",
            messageId: "m1",
            senderId: "U123",
            isGroup: true,
            timestamp: 1,
            actorType: "contact",
            contactId: "contact-1",
          },
        },
        source: { identityProvenance: { source: "slack" } },
      }).origin,
    ).toBe("human");
  });

  it("uses automation provenance when prompt markers are unavailable", () => {
    expect(
      classifyTurnProvenance({
        source: {
          actorType: "automation",
          automationId: "routine:daily-brief",
        },
      }),
    ).toMatchObject({ origin: "routine", background: true });
    expect(
      classifyTurnProvenance({
        source: { identityProvenance: { source: "observer" } },
      }).origin,
    ).toBe("observer");
  });

  it("flags observer-originated turns so the observation plane can skip them", () => {
    const observado = classifyTurnProvenance({ source: { identityProvenance: { source: "observer" } } });
    expect(isObserverOriginated(observado)).toBe(true);
    expect(isObserverOriginated(undefined)).toBe(false);
    expect(isObserverOriginated(null)).toBe(false);
    expect(isObserverOriginated(classifyTurnProvenance({ source: { actorType: "contact" } }))).toBe(false);
    expect(isObserverOriginated(classifyTurnProvenance({ prompt: { _cron: true, _jobId: "job-1" } }))).toBe(false);
  });
});
