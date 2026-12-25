import { afterEach, describe, expect, test } from "bun:test";

import { setConsoleEventConsumersForTests, type UsageExecutor } from "@/server/console/events";
import { consoleEntitlementValue } from "@/server/console/feature-access";
import { INSTALLED_CONSUMERS } from "@/server/console/modules/installed.generated";
import { parsePageChatLimits, PAGE_CHAT_DEFAULT_LIMITS } from "@/server/console/pages/chat/limits";
import { pagePublishRepositoryForDb } from "@/server/console/pages/publish";
import { defaultEntitlementsService, setEntitlementsServiceForTests } from "@/server/console/entitlements";
import { buildPagesReleaseActivatedUsageEvent, recordUsage, type UsageEventRecordInput } from "@/server/console/usage-records";
import { writeUsageRecords } from "@/server/console/usage/ledger";
import { schema } from "@/server/db";

afterEach(() => {
  setConsoleEventConsumersForTests(null);
  setEntitlementsServiceForTests(null);
});

const ORG = "00000000-0000-4000-8000-000000000001";

function releaseActivated(): UsageEventRecordInput {
  return buildPagesReleaseActivatedUsageEvent({
    organizationId: ORG,
    siteId: "00000000-0000-4000-8000-000000000002",
    releaseId: "00000000-0000-4000-8000-000000000003",
    requestId: "req-1",
    releaseNumber: 4,
    routeCount: 2,
    visibility: "public",
  });
}

/** An executor that keeps what the ledger would write. */
function capturingExecutor() {
  const writes: Array<{ table: unknown; rows: UsageEventRecordInput[]; onConflictDoNothing: boolean }> = [];
  const executor = {
    insert(table: unknown) {
      return {
        values(rows: UsageEventRecordInput[]) {
          const write = { table, rows, onConflictDoNothing: false };
          writes.push(write);
          return {
            async onConflictDoNothing() {
              write.onConflictDoNothing = true;
            },
          };
        },
      };
    },
  };
  return { executor: executor as unknown as UsageExecutor, writes };
}

describe("usage.recorded", () => {
  test("publishing usage with no consumer drops the records and does not fail (criterion 3)", async () => {
    setConsoleEventConsumersForTests({});
    const { executor, writes } = capturingExecutor();
    const repository = pagePublishRepositoryForDb(executor as never);
    await expect(repository.createUsageEvent(releaseActivated())).resolves.toBeUndefined();
    expect(writes).toEqual([]);
  });

  test("publishing emits usage.recorded with the records and the publish transaction", async () => {
    const seen: Array<{ records: UsageEventRecordInput[]; executor?: UsageExecutor }> = [];
    setConsoleEventConsumersForTests({ "usage.recorded": [async (event) => void seen.push(event)] });
    const { executor } = capturingExecutor();
    const record = releaseActivated();
    await pagePublishRepositoryForDb(executor as never).createUsageEvent(record);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.records).toEqual([record]);
    expect(seen[0]!.executor).toBe(executor);
  });

  test("recording nothing emits nothing", async () => {
    let calls = 0;
    setConsoleEventConsumersForTests({ "usage.recorded": [async () => void calls++] });
    await recordUsage([]);
    expect(calls).toBe(0);
  });

  test("the ledger writes the records into usage_events, idempotently, in the emitter's executor", async () => {
    const { executor, writes } = capturingExecutor();
    const record = releaseActivated();
    await writeUsageRecords({ records: [record], executor });
    expect(writes).toHaveLength(1);
    expect(writes[0]!.table).toBe(schema.usageEvents);
    expect(writes[0]!.rows).toEqual([record]);
    expect(writes[0]!.onConflictDoNothing).toBe(true);
  });

  test("the committed (cloud) root installs the ledger as the consumer of usage.recorded", () => {
    expect(INSTALLED_CONSUMERS["usage.recorded"]).toEqual([writeUsageRecords]);
  });
});

describe("cost ceilings read their limits through core/entitlements", () => {
  test("without billing, page chat gets the default limits", async () => {
    setEntitlementsServiceForTests(defaultEntitlementsService(["console.pages.chat", "console.meetings"], ["console.pages.chat", "console.meetings"]));
    const value = await consoleEntitlementValue(ORG, "console.pages.chat");
    expect(value).toEqual({ enabled: true });
    expect(parsePageChatLimits(value)).toEqual(PAGE_CHAT_DEFAULT_LIMITS);
    expect(await consoleEntitlementValue(ORG, "console.unknown")).toBeNull();
  });

  test("with billing, the stored limits are what the ceilings get", async () => {
    setEntitlementsServiceForTests({
      async forOrganization() {
        throw new Error("not used");
      },
      async plansForOrganizations() {
        throw new Error("not used");
      },
      async valueFor(organizationId, key) {
        return organizationId === ORG && key === "console.pages.chat" ? { enabled: true, limits: { orgMaxConcurrentSessions: 1 } } : null;
      },
    });
    const limits = parsePageChatLimits(await consoleEntitlementValue(ORG, "console.pages.chat"));
    expect(limits.orgMaxConcurrentSessions).toBe(1);
    expect(limits.sessionMaxSeconds).toBe(PAGE_CHAT_DEFAULT_LIMITS.sessionMaxSeconds);
  });
});
