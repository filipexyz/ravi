import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { seedDecisionOwner } from "../../test/decision-owner.js";
import { runWithContext } from "../context.js";
import { ContractError } from "../agent-contract.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { dbCreateTask, dbDispatchTask } from "../../tasks/task-db.js";
import { listDecisions, recordDecisionAnswerSource } from "../../decisions/store.js";
import type { DecisionAttribution } from "../../decisions/types.js";
import { getDb } from "../../router/router-db.js";

mock.module("../../nats.js", () => ({
  nats: { emit: async () => {} },
  ensureConnected: async () => {},
  getNats: () => {},
  isExplicitConnect: () => false,
}));
const { DecisionsCommands, decisionSchema } = await import("./decisions.js");
afterAll(() => mock.restore());
let state: string | null = null;
beforeEach(async () => {
  state = await createIsolatedRaviState("ravi-decision-cli-");
  seedDecisionOwner();
});
afterEach(async () => {
  await cleanupIsolatedRaviState(state);
  state = null;
});
const command = new DecisionsCommands();

async function shownText(id: string) {
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await command.show(id, false);
    return log.mock.calls.map((args) => args.join(" ")).join("\n");
  } finally {
    log.mockRestore();
  }
}

describe("decisions CLI contract", () => {
  it("normalizes keys, records actor provenance, returns a concrete shape and refuses a second answer", async () => {
    const { task } = dbCreateTask({ title: "fixture", instructions: "test" });
    await runWithContext({ suppressCliOutput: true }, async () => {
      const result = await command.ask(
        task.id,
        undefined,
        "Window",
        "Which window?",
        "human:contact-fixture",
        true,
        undefined,
        true,
      );
      expect(decisionSchema.parse(result.decision).origin).toEqual({
        type: "task",
        id: task.id,
        chatId: null,
        sessionKey: null,
      });
      expect(result.decision.key).toBe("window");
      const answered = await command.answer(
        result.decision.id,
        "After 18h",
        "Display label",
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      );
      expect(answered.decision.answeredBy).toBe("operator (for Display label)");
      expect(answered.deliveries).toEqual([]);
      await expect(
        command.answer(result.decision.id, "Replace", undefined, undefined, undefined, undefined, undefined, true),
      ).rejects.toMatchObject({
        code: "DECISION_NOT_OPEN",
        exitCode: 1,
      });
      const shown = await command.show(result.decision.id, true);
      expect(shown.history).toHaveLength(2);
      expect(shown.presentationSummary).toBeNull();
      const text = await shownText(result.decision.id);
      expect(text).toContain("After 18h");
      expect(text).not.toContain("Unverified author");
    });
  });
  it("rejects invalid selectors, keys, owners and empty answers before writing", async () => {
    const { task } = dbCreateTask({ title: "fixture", instructions: "test" });
    await runWithContext({ suppressCliOutput: true }, async () => {
      await expect(command.ask(task.id, undefined, "bad key", "Question")).rejects.toMatchObject({ exitCode: 2 });
      await expect(command.ask(task.id, undefined, "k", "Question", "robot:1")).rejects.toMatchObject({ exitCode: 2 });
      await expect(command.ask(task.id, "thread", "k", "Question")).rejects.toMatchObject({ exitCode: 2 });
      await expect(command.answer("missing", " ")).rejects.toMatchObject({ exitCode: 2 });
      expect(listDecisions()).toEqual([]);
    });
  });
  it("bounds list output and keeps filters in the next command", async () => {
    const { task } = dbCreateTask({ title: "fixture", instructions: "test" });
    await runWithContext({ suppressCliOutput: true }, async () => {
      await command.ask(task.id, undefined, "a", "A?");
      await command.ask(task.id, undefined, "b", "B?");
      const page = await command.list(task.id, undefined, false, undefined, undefined, true, "1", "0");
      expect(page.decisions).toHaveLength(1);
      expect(page.pagination).toMatchObject({ total: 2, hasMore: true, nextOffset: 1 });
      expect(page.pagination.nextCommand).toContain(task.id);
    });
  });
  it("binds self-answer to the current session regardless of --by", async () => {
    const { task } = dbCreateTask({ title: "fixture", instructions: "test" });
    dbDispatchTask(task.id, { agentId: "main", sessionName: "worker" });
    await runWithContext({ suppressCliOutput: true, sessionName: "worker" }, async () => {
      const result = await command.ask(task.id, undefined, "k", "Question");
      await expect(
        command.answer(result.decision.id, "Yes", "human:owner", undefined, undefined, undefined, undefined, true),
      ).rejects.toMatchObject({
        code: "DECISION_SELF_ANSWER",
      });
    });
  });
  it("refuses a thread ask without an owner when the installation has several owners and the asker is none, writing nothing", async () => {
    const { getOrCreateSession } = await import("../../router/index.js");
    const { dbUpsertChat } = await import("../../router/router-db.js");
    const { createContact } = await import("../../contacts.js");
    const { createSlackThreadLifecycle, markSlackThreadRootDelivered } = await import(
      "../../channels/slack/thread-lifecycle-store.js"
    );
    const { finalizeSlackThreadCreation } = await import("../../channels/slack/thread-lifecycle.js");
    // A second owner: with no caller among them (a terminal-less test run), Ravi cannot choose who answers.
    createContact({ phone: "5511900008802", name: "Owner 2", tags: ["permission-owner"], status: "allowed" });
    getOrCreateSession("parent", "main", state!, { name: "parent" });
    const root = dbUpsertChat({ channel: "slack", instanceId: "fixture", platformChatId: "C124", chatType: "channel" });
    createSlackThreadLifecycle({
      requestId: "ambiguous",
      parentSessionKey: "parent",
      parentSessionName: "parent",
      accountId: "fixture",
      instanceId: "fixture",
      platformChatId: "C124",
      rootCanonicalChatId: root.id,
      initialPrompt: "Fixture",
    });
    markSlackThreadRootDelivered({ requestId: "ambiguous", providerThreadId: "1713000000.000124" });
    const child = await finalizeSlackThreadCreation("ambiguous", {
      publishPrompt: async () => {},
      publishEvent: async () => {},
    });
    await runWithContext({ suppressCliOutput: true }, async () => {
      await expect(
        command.ask(
          undefined,
          child.childSessionName,
          "k",
          "Question",
          undefined,
          false,
          undefined,
          true,
          undefined,
          true,
        ),
      ).rejects.toMatchObject({ code: "DECISION_OWNER_AMBIGUOUS", exitCode: 2 });
      for (const table of ["decisions", "decision_history", "decision_deliveries"]) {
        expect(getDb().query(`SELECT * FROM ${table}`).all()).toEqual([]);
      }
    });
  });
  it("validates thread identity and authority before its execute brake; preview has no decision/history/outbox writes", async () => {
    const { getOrCreateSession } = await import("../../router/index.js");
    const { dbUpsertChat } = await import("../../router/router-db.js");
    const { createSlackThreadLifecycle, markSlackThreadRootDelivered } = await import(
      "../../channels/slack/thread-lifecycle-store.js"
    );
    const { finalizeSlackThreadCreation } = await import("../../channels/slack/thread-lifecycle.js");
    getOrCreateSession("parent", "main", state!, { name: "parent" });
    const root = dbUpsertChat({ channel: "slack", instanceId: "fixture", platformChatId: "C123", chatType: "channel" });
    createSlackThreadLifecycle({
      requestId: "fixture",
      parentSessionKey: "parent",
      parentSessionName: "parent",
      accountId: "fixture",
      instanceId: "fixture",
      platformChatId: "C123",
      rootCanonicalChatId: root.id,
      initialPrompt: "Fixture",
    });
    markSlackThreadRootDelivered({ requestId: "fixture", providerThreadId: "1713000000.000123" });
    const child = await finalizeSlackThreadCreation("fixture", {
      publishPrompt: async () => {},
      publishEvent: async () => {},
    });
    await runWithContext({ suppressCliOutput: true }, async () => {
      await expect(command.ask(undefined, "missing", "k", "Question")).rejects.toMatchObject({
        code: "DECISION_NOT_FOUND",
        exitCode: 1,
      });
      let error: unknown;
      try {
        await command.ask(undefined, child.childSessionName, "k", "Question", undefined, false, undefined, true);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(ContractError);
      expect((error as ContractError).exitCode).toBe(3);
      for (const table of ["decisions", "decision_history", "decision_deliveries"]) {
        expect(getDb().query(`SELECT * FROM ${table}`).all()).toEqual([]);
      }
      const asked = await command.ask(
        undefined,
        child.childSessionName,
        "private",
        "Question",
        "human:contact-fixture",
        false,
        undefined,
        true,
        undefined,
        true,
      );
      const { runThreadMutation } = await import("../../threads/schema-fence.js");
      for (const failure of ["failed", "unknown"]) {
        runThreadMutation(
          getDb(),
          "UPDATE decision_presentations SET state=?,recipient='hidden-recipient',message_id='hidden-receipt' WHERE decision_id=?",
          failure,
          asked.decision.id,
        );
        const shown = await command.show(asked.decision.id, true);
        expect(shown.presentationSummary?.counts[failure as "failed" | "unknown"]).toBe(2);
        expect(shown.presentationSummary?.guidance).toContain("Do not repost");
        expect(JSON.stringify(shown)).not.toContain("hidden-");
      }
      const { retireDecisionForWait, answerDecisionRecord, supersedeDecisionRecord } = await import(
        "../../decisions/store.js"
      );
      const askPrivate = (key: string, question: string) =>
        command.ask(
          undefined,
          child.childSessionName,
          key,
          question,
          "human:contact-fixture",
          false,
          undefined,
          true,
          undefined,
          true,
        );
      const routes: Array<[DecisionAttribution | undefined, string]> = [
        [{ kind: "owner_card", model: null }, "Verified owner on card"],
        [{ kind: "operator", model: null }, "Local operator"],
        [{ kind: "ravi", model: "test[1m]" }, "Ravi (test[1m])"],
        [{ kind: "ravi_recorded", sourceExtent: "whole", model: null }, "Owner message recorded by Ravi"],
        [{ kind: "ravi_recorded", sourceExtent: "excerpt", model: null }, "Owner message excerpt recorded by Ravi"],
        [undefined, "Unverified author"],
      ];
      for (const [index, [actor, label]] of routes.entries()) {
        const { decision } = await askPrivate("route-" + index, "Which route?");
        const recorded = answerDecisionRecord(decision.id, "Today", undefined, undefined, null, actor);
        if (actor?.kind === "owner_card" || actor?.kind === "ravi_recorded") {
          recordDecisionAnswerSource(
            recorded,
            { contactId: "contact-fixture", messageId: "fixture-" + index, excerpt: "Today" },
            "fixture",
          );
        }
        expect(await shownText(decision.id)).toContain(
          label + " · " + new Date(recorded.answeredAt!).toISOString() + "\nToday",
        );
      }
      for (const [mode, label] of [
        ["closed", "Closed"],
        ["acknowledged", "Acknowledged"],
        ["replaced", "Superseded"],
      ] as const) {
        const { decision } = await askPrivate("retire-" + mode, "Still waiting?");
        const now = Date.now();
        expect(retireDecisionForWait(decision.id, "private reason", now, mode)).toBe(true);
        const text = await shownText(decision.id);
        expect(text).toContain(label + " without an answer · " + new Date(now).toISOString());
        expect(text).not.toContain("private reason");
      }
      const id = asked.decision.id;
      expect(retireDecisionForWait(id, "withdrawn")).toBe(true);
      const retired = await command.show(id, true);
      expect(retired.presentationSummary).toMatchObject({ revision: 1, counts: { unknown: 2 } });
      expect(retired.presentationSummary?.guidance).toContain("Do not repost");
      for (const key of ["withdrawn", "answered"]) {
        const first = await askPrivate(key, "First?");
        const second = await askPrivate(key, "Second?");
        const current = second.decision.id;
        expect(current).toBe(first.decision.id);
        expect(second.decision.revision).toBe(2);
        runThreadMutation(
          getDb(),
          "UPDATE decision_presentations SET state='failed' WHERE decision_id=? AND revision=2",
          current,
        );
        if (key === "withdrawn") {
          expect(retireDecisionForWait(current, "withdrawn")).toBe(true);
        } else {
          answerDecisionRecord(current, "Yes");
          expect((await command.show(current, true)).presentationSummary).toMatchObject({
            revision: 2,
            counts: { failed: 2 },
          });
          const replacement = await askPrivate("replacement", "Instead?");
          answerDecisionRecord(replacement.decision.id, "No");
          supersedeDecisionRecord(current, replacement.decision.id, "fixture");
        }
        expect((await command.show(current, true)).presentationSummary).toMatchObject({
          revision: 2,
          counts: { failed: 2 },
        });
      }
    });
  });

  it("a structured choice: the question is generated, usage errors come first, and show/list carry the choice", async () => {
    const { getOrCreateSession } = await import("../../router/index.js");
    const { dbUpsertChat } = await import("../../router/router-db.js");
    const { createSlackThreadLifecycle, markSlackThreadRootDelivered } = await import(
      "../../channels/slack/thread-lifecycle-store.js"
    );
    const { finalizeSlackThreadCreation } = await import("../../channels/slack/thread-lifecycle.js");
    getOrCreateSession("parent", "main", state!, { name: "parent" });
    const root = dbUpsertChat({ channel: "slack", instanceId: "fixture", platformChatId: "C124", chatType: "channel" });
    createSlackThreadLifecycle({
      requestId: "choice",
      parentSessionKey: "parent",
      parentSessionName: "parent",
      accountId: "fixture",
      instanceId: "fixture",
      platformChatId: "C124",
      rootCanonicalChatId: root.id,
      initialPrompt: "Fixture",
    });
    markSlackThreadRootDelivered({ requestId: "choice", providerThreadId: "1713000000.000124" });
    const child = await finalizeSlackThreadCreation("choice", {
      publishPrompt: async () => {},
      publishEvent: async () => {},
    });
    const choiceJson = JSON.stringify({
      question: "Qual modelo?",
      options: [
        { id: "sonnet", label: "Sonnet", risk: "none" },
        { id: "opus", label: "Opus", fullText: "Opus com effort alto", risk: "irreversible" },
      ],
      recommendation: { text: "Sonnet", optionId: "sonnet" },
    });
    const { task } = dbCreateTask({ title: "fixture", instructions: "test" });
    await runWithContext({ suppressCliOutput: true }, async () => {
      await expect(
        command.ask(
          undefined,
          child.childSessionName,
          "k",
          "Texto",
          undefined,
          false,
          undefined,
          true,
          choiceJson,
          true,
        ),
      ).rejects.toMatchObject({ code: "USAGE_ERROR", exitCode: 2 });
      await expect(
        command.ask(undefined, child.childSessionName, "k", undefined, undefined, false, undefined, true, "{", true),
      ).rejects.toMatchObject({ code: "DECISION_CHOICE_INVALID", exitCode: 2 });
      await expect(
        command.ask(task.id, undefined, "k", undefined, undefined, false, undefined, true, choiceJson),
      ).rejects.toMatchObject({ code: "DECISION_INVALID_ASK" });
      expect(listDecisions()).toEqual([]);
    });
    const { runWithContext: run } = await import("../context.js");
    const asked = await run({ suppressCliOutput: true }, () =>
      command.ask(
        undefined,
        child.childSessionName,
        "k",
        undefined,
        undefined,
        false,
        undefined,
        true,
        choiceJson,
        true,
      ),
    );
    const decision = decisionSchema.parse(asked.decision);
    expect(decision.ask).toBe(
      "Qual modelo?\nOpções:\n- Sonnet\n- Opus com effort alto (irreversível)\nRecomendação: Sonnet",
    );
    expect(decision.choice?.options.map((option) => [option.id, option.risk])).toEqual([
      ["sonnet", "none"],
      ["opus", "irreversible"],
    ]);
    expect(decision.choice?.recommendation).toEqual({ text: "Sonnet", optionId: "sonnet" });
    expect(decision.answerChoiceId).toBeNull();
    await runWithContext({ suppressCliOutput: true }, async () => {
      const shown = await command.show(decision.id, true);
      expect(decisionSchema.parse(shown.decision).choice).toEqual(decision.choice);
      await expect(
        command.answer(decision.id, "texto", undefined, undefined, undefined, undefined, undefined, true, "sonnet"),
      ).rejects.toMatchObject({ code: "USAGE_ERROR", exitCode: 2 });
      await expect(
        command.answer(
          decision.id,
          "texto",
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          true,
          undefined,
          true,
        ),
      ).rejects.toMatchObject({ code: "USAGE_ERROR", exitCode: 2 });
      // --chosen goes with the revision it was read at.
      await expect(
        command.answer(decision.id, undefined, undefined, undefined, undefined, undefined, undefined, true, "sonnet"),
      ).rejects.toMatchObject({ code: "USAGE_ERROR", exitCode: 2 });
    });
    // The question is asked again with the same ids and another effect: an answer chosen at revision 1 is stale.
    const changed = JSON.parse(choiceJson);
    changed.options[1].fullText = "Opus com effort alto e apagar o cache";
    const reasked = await run({ suppressCliOutput: true }, () =>
      command.ask(
        undefined,
        child.childSessionName,
        "k",
        undefined,
        undefined,
        false,
        undefined,
        true,
        JSON.stringify(changed),
        true,
      ),
    );
    expect(reasked.decision.id).toBe(decision.id);
    expect(reasked.decision.revision).toBe(decision.revision + 1);
    await runWithContext({ suppressCliOutput: true }, async () => {
      await expect(
        command.answer(
          decision.id,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          true,
          "opus",
          true,
          String(decision.revision),
          true,
        ),
      ).rejects.toMatchObject({ code: "DECISION_STALE_CARD" });
    });
    const { getDecision } = await import("../../decisions/store.js");
    expect(getDecision(decision.id)?.status).toBe("open");
    expect(
      getDb().query("SELECT * FROM decision_deliveries WHERE decision_id=? AND kind='answer'").all(decision.id),
    ).toEqual([]);
  });
});
