// The usage ledger (module `usage`): one row of `usage_events` per usage
// record. The ledger is open: page chat and meetings read it to apply their
// cost ceilings, so the open distribution keeps them.

import type { ConsoleEventConsumer } from "@/server/console/events";
import { db, schema } from "@/server/db";

/**
 * Consumer of `usage.recorded`: writes the records, in the emitter's
 * transaction when it passes one. A record whose idempotency key is already
 * in the ledger is skipped.
 */
export const writeUsageRecords: ConsoleEventConsumer<"usage.recorded"> = async ({ records, executor }) => {
  if (records.length === 0) return;
  await (executor ?? db).insert(schema.usageEvents).values(records).onConflictDoNothing();
};
