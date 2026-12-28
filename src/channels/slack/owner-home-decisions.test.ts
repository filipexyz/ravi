import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { askDecisionRecord, answerDecisionRecord } from "../../decisions/store.js";
import type { DecisionOrigin } from "../../decisions/types.js";
import { getDb } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { runThreadMutation } from "../../threads/schema-fence.js";
import { listSlackOwnerHomeDecisions, SLACK_OWNER_HOME_OPEN_READ_CAP } from "./owner-home-decisions.js";
import { createSlackThreadLifecycle } from "./thread-lifecycle-store.js";

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-owner-home-decisions-");
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

const OWNER = "contact-mine";
const mine = { ownerType: "human" as const, ownerId: OWNER };
const set = (sql: string, ...params: Array<string | number>) => runThreadMutation(getDb(), sql, ...params);
const task = (id: string): DecisionOrigin => ({ type: "task", id, chatId: null, sessionKey: null });
const LIMITS = { answered: 15, closed: 5 };

function thread(accountId: string, instanceId: string): DecisionOrigin {
  const record = createSlackThreadLifecycle({
    parentSessionKey: "agent:main:slack:dm:U1",
    parentSessionName: "main",
    accountId,
    instanceId,
    platformChatId: "D123",
    initialPrompt: "Pedido",
  });
  return {
    type: "thread",
    id: record.requestId,
    chatId: "slack:D123",
    sessionKey: `agent:main:slack:thread:${record.requestId}`,
  };
}

describe("the owner's decisions for one Slack app's Home", () => {
  it("reads only that person's decisions: open oldest first, the ones they answered themselves, the replaced newest first", () => {
    const older = askDecisionRecord(task("t1"), { key: "a", ask: "Older?", ...mine }).decision;
    const newer = askDecisionRecord(task("t2"), { key: "b", ask: "Newer?", ...mine }).decision;
    set("UPDATE decisions SET asked_at=1 WHERE id=?", older.id);
    set("UPDATE decisions SET asked_at=2 WHERE id=?", newer.id);
    askDecisionRecord(task("t3"), { key: "c", ask: "Someone else's?", ownerType: "human", ownerId: "contact-other" });
    // An agent's question under the same id, answered with a source and replaced: never the person's.
    const agentAnswered = askDecisionRecord(task("t4"), {
      key: "d",
      ask: "An agent's answered?",
      ownerType: "agent",
      ownerId: OWNER,
    }).decision;
    answerDecisionRecord(agentAnswered.id, "x", "actor");
    set("UPDATE decisions SET source_message_id='m-agent' WHERE id=?", agentAnswered.id);
    const agentReplaced = askDecisionRecord(task("t4b"), { key: "d2", ask: "x", ownerType: "agent", ownerId: OWNER });
    set("UPDATE decisions SET status='superseded', updated_at=99 WHERE id=?", agentReplaced.decision.id);
    const first = askDecisionRecord(task("t5"), { key: "e", ask: "Answered first?", ...mine }).decision;
    answerDecisionRecord(first.id, "One", "actor");
    const second = askDecisionRecord(task("t6"), { key: "f", ask: "Answered second?", ...mine }).decision;
    answerDecisionRecord(second.id, "Two", "actor");
    // A session recorded this one without the owner's message: it is not the owner's own answer.
    const byParent = askDecisionRecord(task("t7"), { key: "g", ask: "Answered by the parent?", ...mine }).decision;
    answerDecisionRecord(byParent.id, "Three", "parent");
    set("UPDATE decisions SET answered_at=10, source_message_id='m1' WHERE id=?", first.id);
    set("UPDATE decisions SET answered_at=20, source_message_id='slack:view:V1' WHERE id=?", second.id);
    set("UPDATE decisions SET answered_at=30 WHERE id=?", byParent.id);
    for (const [index, at] of [3, 7, 1, 6, 2, 5, 4].entries()) {
      const replaced = askDecisionRecord(task(`s${index}`), { key: `s${index}`, ask: `Replaced ${at}?`, ...mine });
      set("UPDATE decisions SET status='superseded', updated_at=? WHERE id=?", at, replaced.decision.id);
    }
    const scope = { accountId: "slack-main", instanceIds: ["slack-main"] };

    const owned = listSlackOwnerHomeDecisions(OWNER, scope, { answered: 1, closed: 5 });
    expect(owned.open.map((decision) => decision.ask)).toEqual(["Older?", "Newer?"]);
    expect(owned.openTotal).toBe(2);
    expect(owned.openElsewhere).toBe(0);
    expect(owned.openCapped).toBe(false);
    expect(owned.answered.map((decision) => decision.ask)).toEqual(["Answered second?"]);
    expect(listSlackOwnerHomeDecisions(OWNER, scope, LIMITS).answered.map((decision) => decision.ask)).toEqual([
      "Answered second?",
      "Answered first?",
    ]);
    expect(owned.closed.map((decision) => decision.ask)).toEqual([
      "Replaced 7?",
      "Replaced 6?",
      "Replaced 5?",
      "Replaced 4?",
      "Replaced 3?",
    ]);
    expect(listSlackOwnerHomeDecisions("contact-nobody", scope, LIMITS)).toEqual({
      open: [],
      openTotal: 0,
      openElsewhere: 0,
      openCapped: false,
      answered: [],
      closed: [],
    });
  });

  it("narrows to this workspace before the limits: another workspace's decisions never push this one's out of the lists or the counts", () => {
    // This app's thread was recorded under the instance's canonical id; the runner goes by its slug.
    const here = thread("slack-main", "0b4f6c1e-1d2a-4c3b-9e8f-7a6b5c4d3e2f");
    const away = thread("slack-main", "other-instance");
    const open = askDecisionRecord(here, { key: "open", ask: "A minha pendente?", ...mine }).decision;
    const answered = askDecisionRecord(here, { key: "answered", ask: "A minha respondida?", ...mine }).decision;
    const replaced = askDecisionRecord(here, { key: "replaced", ask: "A minha substituída?", ...mine }).decision;
    set("UPDATE decisions SET asked_at=5000 WHERE id=?", open.id);
    set(
      "UPDATE decisions SET status='answered', answer='sim', answered_at=1, source_message_id='m-here' WHERE id=?",
      answered.id,
    );
    set("UPDATE decisions SET status='superseded', updated_at=1 WHERE id=?", replaced.id);
    // More of the other workspace than any limit: older open ones, newer answers and replacements.
    for (let index = 0; index < 30; index++) {
      const other = askDecisionRecord(away, { key: `o${index}`, ask: `Outra ${index}?`, ...mine }).decision;
      if (index < 10) set("UPDATE decisions SET asked_at=? WHERE id=?", index, other.id);
      else if (index < 20)
        set(
          "UPDATE decisions SET status='answered', answer='x', answered_at=?, source_message_id='m' WHERE id=?",
          100 + index,
          other.id,
        );
      else set("UPDATE decisions SET status='superseded', updated_at=? WHERE id=?", 100 + index, other.id);
    }
    const limits = { answered: 3, closed: 3 };

    const rows = listSlackOwnerHomeDecisions(
      OWNER,
      { accountId: "slack-main", instanceIds: ["slack-main", "0b4f6c1e-1d2a-4c3b-9e8f-7a6b5c4d3e2f"] },
      limits,
    );
    expect(rows.open.map((decision) => decision.ask)).toEqual(["A minha pendente?"]);
    expect(rows.openTotal).toBe(1);
    expect(rows.openElsewhere).toBe(10);
    expect(rows.answered.map((decision) => decision.ask)).toEqual(["A minha respondida?"]);
    expect(rows.closed.map((decision) => decision.ask)).toEqual(["A minha substituída?"]);
    // Another account under the same instance name is elsewhere too; no instance name matches no thread.
    const otherAccount = listSlackOwnerHomeDecisions(
      OWNER,
      { accountId: "other-account", instanceIds: ["0b4f6c1e-1d2a-4c3b-9e8f-7a6b5c4d3e2f"] },
      limits,
    );
    expect(otherAccount.openTotal).toBe(0);
    expect(otherAccount.openElsewhere).toBe(11);
    expect(listSlackOwnerHomeDecisions(OWNER, { accountId: "slack-main", instanceIds: [] }, limits).openTotal).toBe(0);
  });

  it("takes the list and its counts from one read: the count is the list's own length, and a capped read says so", () => {
    const here = thread("slack-main", "slack-main");
    const away = thread("other-account", "other-instance");
    for (let index = 0; index < 3; index++)
      askDecisionRecord(here, { key: `h${index}`, ask: `Aqui ${index}?`, ...mine });
    // More of another workspace than the read reaches, all older: this workspace's still come first.
    for (let index = 0; index < SLACK_OWNER_HOME_OPEN_READ_CAP; index++) {
      const other = askDecisionRecord(away, { key: `a${index}`, ask: `Lá ${index}?`, ...mine }).decision;
      set("UPDATE decisions SET asked_at=? WHERE id=?", index, other.id);
    }
    const rows = listSlackOwnerHomeDecisions(OWNER, { accountId: "slack-main", instanceIds: ["slack-main"] }, LIMITS);
    expect(rows.open.map((decision) => decision.ask).sort()).toEqual(["Aqui 0?", "Aqui 1?", "Aqui 2?"]);
    expect(rows.openTotal).toBe(rows.open.length);
    expect(rows.openElsewhere).toBe(SLACK_OWNER_HOME_OPEN_READ_CAP - 3);
    expect(rows.openCapped).toBe(true);
  }, 120_000);
});
