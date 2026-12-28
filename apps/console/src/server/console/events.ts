// In-process module events (see `.ravi/specs/console/modules`). A module emits
// an event without knowing who consumes it; the composition root of the
// distribution lists the consumers. An event with no consumer is dropped, so
// the open distribution runs without the cloud modules that listen.
//
// Consumers run in order and are awaited, inside the emitter's flow: a
// consumer that throws fails the emitter, as the inline code it replaces did.

import type { AgentInboxDbExecutor, AgentInboxItem } from "@/server/console/agent-inbox";
import { INSTALLED_CONSUMERS } from "@/server/console/modules/installed.generated";
import type { UsageEventRecordInput } from "@/server/console/usage-records";
import type { db } from "@/server/db";

/** Where usage records are written: the root database, or the emitter's transaction. */
export type UsageExecutor = Pick<typeof db, "insert">;

/** Where a module moves its site-scoped rows: the transaction of the site move that emitted the event. */
export type SiteMoveExecutor = Pick<typeof db, "update">;

/** Where a module moves its project-scoped rows: the transaction of the project move that emitted the event. */
export type ProjectMoveExecutor = Pick<typeof db, "update">;

export type ConsoleEvents = {
  /** An organization was created by sign-in sync. */
  "organization.created": { organizationId: string; source: string };
  /**
   * Usage was measured (see `recordUsage`). `executor` is the emitter's
   * transaction, when it has one, so the records commit or roll back with it.
   */
  "usage.recorded": { records: UsageEventRecordInput[]; executor?: UsageExecutor };
  /**
   * An admin moved a Page site to another organization and project. Each module that keeps rows scoped to the
   * site moves them to `owner` through `executor`, the move's own transaction, so they commit or roll back
   * with it.
   */
  "page.site.moved": { siteId: string; owner: { organizationId: string; projectId: string }; executor: SiteMoveExecutor };
  /**
   * An admin moved a project to another organization. The core moved the rows of the tables it knows; each module
   * that keeps rows scoped to the project (`project_id` and `organization_id`) moves them from `sourceOrganizationId`
   * to `targetOrganizationId` through `executor`, the move's own transaction, so they commit or roll back with it,
   * and adds the number of rows it moved, per table, to `rowCounts`: the move reports them in its audit event and in
   * its response.
   */
  "project.moved": {
    projectId: string;
    sourceOrganizationId: string;
    targetOrganizationId: string;
    executor: ProjectMoveExecutor;
    rowCounts: Record<string, number>;
  };
  /**
   * A new item was recorded in the agent inbox (a repeat of an item that is already there emits nothing). It is emitted
   * from inside the transaction that wrote the item and its outbox row, and `executor` is that transaction: a module that
   * reacts, like the event triggers of the cloud agents, writes through it and commits or rolls back with the item.
   * The inbox emits it inside the transaction of whoever records the item (any module that calls `recordAgentInboxItem`,
   * cloud-agents included: what it records comes back to its own consumer, which drops it as a self event), so a consumer
   * must not throw: its failure would undo the item of whoever recorded it.
   */
  "inbox.item.recorded": { item: AgentInboxItem; executor: AgentInboxDbExecutor };
};

export type ConsoleEventName = keyof ConsoleEvents;

export type ConsoleEventConsumer<E extends ConsoleEventName> = (event: ConsoleEvents[E]) => Promise<void>;

export type ConsoleEventConsumers = { readonly [E in ConsoleEventName]?: ReadonlyArray<ConsoleEventConsumer<E>> };

let override: ConsoleEventConsumers | null = null;

/** Tests only: replaces the installed consumers until reset with `null`. */
export function setConsoleEventConsumersForTests(consumers: ConsoleEventConsumers | null): void {
  override = consumers;
}

export async function emitConsoleEvent<E extends ConsoleEventName>(name: E, event: ConsoleEvents[E]): Promise<void> {
  const consumers = (override ?? INSTALLED_CONSUMERS)[name] as ReadonlyArray<ConsoleEventConsumer<E>> | undefined;
  for (const consumer of consumers ?? []) await consumer(event);
}
