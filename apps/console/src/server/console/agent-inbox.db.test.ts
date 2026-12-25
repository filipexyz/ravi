import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { eq, inArray } from "drizzle-orm";

import { type AgentInboxItem, recordAgentInboxItem } from "@/server/console/agent-inbox";
import { type ConsoleEventConsumer, setConsoleEventConsumersForTests } from "@/server/console/events";
import { db, schema } from "@/server/db";

// `inbox.item.recorded`: the inbox emits it from the transaction that writes a new item, whoever records the item. A
// module that reacts (the event triggers of the cloud agents) is installed by the composition root; without one the
// event is dropped and the item is stored all the same, which is the open distribution. Runs only with
// AGENT_INBOX_TEST_DATABASE_URL (and DATABASE_URL) set. Creates its own organization and deletes it afterwards.
const url = process.env.AGENT_INBOX_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const orgId = randomUUID();
// The organization the consumer of the last test writes to: the transaction that records the item never touches it.
const witnessOrgId = randomUUID();

function input(key: string): typeof schema.agentInboxItems.$inferInsert {
  return {
    organizationId: orgId,
    sourceType: "test",
    sourceId: key,
    eventType: "test.thing.happened",
    category: "test",
    title: `Item ${key}`,
    targetType: "user",
    targetId: randomUUID(),
    dedupeKey: `inbox-event:${suffix}:${key}`,
  };
}

async function stored(dedupeKey: string) {
  return db.select({ id: schema.agentInboxItems.id }).from(schema.agentInboxItems).where(eq(schema.agentInboxItems.dedupeKey, dedupeKey));
}

describeDb("agent inbox: inbox.item.recorded (DB)", () => {
  beforeAll(async () => {
    await db.insert(schema.organizations).values([
      { id: orgId, slug: `inbox-event-${suffix}`, name: "Inbox event" },
      { id: witnessOrgId, slug: `inbox-event-witness-${suffix}`, name: "Inbox event witness" },
    ]);
  });

  afterAll(async () => {
    setConsoleEventConsumersForTests(null);
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, [orgId, witnessOrgId]));
  });

  test("a new item is emitted once, with the item and the transaction that wrote it; a repeat of it is not", async () => {
    const seen: Array<{ item: AgentInboxItem; executor: unknown }> = [];
    setConsoleEventConsumersForTests({ "inbox.item.recorded": [async (event) => void seen.push(event)] });
    try {
      const first = await recordAgentInboxItem(input("once"));
      const repeat = await recordAgentInboxItem(input("once"));
      expect(repeat?.id).toBe(first?.id);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.item.id).toBe(first!.id);
      expect(seen[0]!.item.dedupeKey).toBe(`inbox-event:${suffix}:once`);
      // The transaction of the write, not the root connection: a consumer commits or rolls back with the item. (Compared as a boolean: a failing `expect(db)` makes bun print the whole client and hang.)
      expect(seen[0]!.executor === db).toBe(false);
    } finally {
      setConsoleEventConsumersForTests(null);
    }
  });

  test("with no consumer installed the item is still stored", async () => {
    setConsoleEventConsumersForTests({});
    try {
      const item = await recordAgentInboxItem(input("alone"));
      expect(item?.id).toBeString();
      expect(await stored(`inbox-event:${suffix}:alone`)).toEqual([{ id: item!.id }]);
    } finally {
      setConsoleEventConsumersForTests(null);
    }
  });

  test("a consumer that throws undoes the item, and what an earlier consumer wrote through the executor", async () => {
    // The consumers run in the transaction that records the item, so a failure undoes it for whoever recorded it: the
    // reason a consumer of this event must not throw. The first consumer records a second item through `executor`, in
    // another organization: a consumer that wrote outside the transaction would find the row free instead of waiting on
    // a lock until the test times out, so a wrong executor fails the last assertion.
    const writes: ConsoleEventConsumer<"inbox.item.recorded"> = async ({ executor }) => {
      await executor.insert(schema.agentInboxItems).values({ ...input("by-consumer"), organizationId: witnessOrgId }).onConflictDoNothing();
    };
    const fails: ConsoleEventConsumer<"inbox.item.recorded"> = async () => {
      throw new Error("second consumer failed");
    };
    setConsoleEventConsumersForTests({ "inbox.item.recorded": [writes, fails] });
    try {
      await expect(recordAgentInboxItem(input("undone"))).rejects.toThrow("second consumer failed");
    } finally {
      setConsoleEventConsumersForTests(null);
    }
    expect(await stored(`inbox-event:${suffix}:undone`)).toEqual([]);
    expect(await stored(`inbox-event:${suffix}:by-consumer`)).toEqual([]);
  });
});
