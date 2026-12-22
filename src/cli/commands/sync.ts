import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import "reflect-metadata";
import { z } from "zod";
import { Arg, Command, CommandAccess, Group, Option } from "../decorators.js";
import { contractDryRun, contractFail } from "../agent-contract.js";
import { readCloudCredentials } from "../../cloud-auth/storage.js";
import {
  createConsoleSyncBridge,
  getSyncStatusSummaryReadOnly,
  inspectSyncRecordReadOnly,
  retryOutbox,
} from "../../sync/index.js";
import { getSyncRuntimeConfig } from "../../sync/config.js";
import { enqueueTraceExportBatch, pushTraceExportBatch } from "../../session-trace/cloud-trace-export.js";
import type { ConsoleSyncPullResult, ConsoleSyncPushResult } from "../../sync/console-bridge.js";
import { jsonArraySchema, jsonValueSchema } from "../return-schemas.js";
import { declareCommandReturns } from "./operational-return-schemas.js";

function printJson(payload: unknown): void {
  console.log(JSON.stringify(payload, null, 2));
}

@Group({
  name: "sync",
  description: "Local-first sync outbox, inbox, and Console bridge",
  scope: "open",
})
export class SyncCommands {
  @Command({ name: "status", description: "Show local sync status" })
  @CommandAccess({ kind: "read", resource: "sync", action: "status", risk: "low" })
  status(@Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean) {
    const payload = buildStatusPayload();
    if (asJson) {
      printJson(payload);
      return payload;
    }
    console.log(`Sync: ${payload.linked ? "linked" : "unlinked"}`);
    console.log(`Runner: ${payload.runner.enabled ? "enabled" : `disabled (set ${payload.runner.env}=1)`}`);
    console.log(
      `Outbox pending: ${payload.outbox.pending} | failed: ${payload.outbox.failed} | dead: ${payload.outbox.dead}`,
    );
    console.log(
      `Inbox pending: ${payload.inbox.pending} | failed: ${payload.inbox.failed} | dead: ${payload.inbox.dead}`,
    );
    if (payload.lastError) console.log(`Last error: ${payload.lastError}`);
    return payload;
  }

  @Command({ name: "push", description: "Upload a bounded outbox batch to Console" })
  @CommandAccess({ kind: "mutate", resource: "sync", action: "push", risk: "high", requiresConfirmation: true })
  async push(
    @Option({ flags: "--domain <domain>", description: "Filter one sync domain" }) domain?: string,
    @Option({ flags: "--project <project>", description: "Alias for --project-ref" }) project?: string,
    @Option({ flags: "--project-ref <projectRef>", description: "Console project ref" }) projectRef?: string,
    @Option({ flags: "--project-id <projectId>", description: "Console project id" }) projectId?: string,
    @Option({ flags: "--scope <scope>", description: "Sync scope (organization)" }) scope?: string,
    @Option({ flags: "--limit <n>", description: "Max events in batch" }) limitRaw?: string,
    @Option({ flags: "--max-bytes <n>", description: "Max payload bytes in batch" }) maxBytesRaw?: string,
    @Option({
      flags: "--traces",
      description: "Also enqueue and upload runtime trace export batches",
    })
    includeTraces?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({
      flags: "--execute",
      description: "Actually upload the batch; default is a dry-run that only shows the plan (exit 3)",
    })
    execute?: boolean,
  ) {
    if (execute !== true) {
      // Write brake (Manual v2 7.8): push uploads a bulk local-event batch to
      // Console (and --traces also ENQUEUES trace batches locally), so dry-run
      // by default and exit 3 before the bridge is even created. The plan uses
      // the cheap local status summary to show what would be uploaded.
      const summary = getSyncStatusSummaryReadOnly();
      contractDryRun(
        "sync push",
        {
          domain: clean(domain) ?? null,
          project: clean(project) ?? clean(projectRef) ?? clean(projectId) ?? null,
          scope: parseScope(scope) ?? null,
          limit: parseIntOption(limitRaw) ?? null,
          maxBytes: parseIntOption(maxBytesRaw) ?? null,
          includeTraces: includeTraces === true,
          outboxPending: summary.outbox.pending,
          outboxFailed: summary.outbox.failed,
        },
        { asJson },
      );
    }
    const bridge = createConsoleSyncBridge();
    let trace: Awaited<ReturnType<typeof pushTraceExportBatch>> | null = null;
    if (includeTraces === true && readCloudCredentials()) {
      enqueueTraceExportBatch();
      trace = await pushTraceExportBatch({
        bridge,
        limit: parseIntOption(limitRaw),
        maxBytes: parseIntOption(maxBytesRaw),
      });
    }
    const result = await bridge.push({
      domain: clean(domain),
      project: clean(project),
      projectRef: clean(projectRef),
      projectId: clean(projectId),
      scope: parseScope(scope),
      limit: parseIntOption(limitRaw),
      maxBytes: parseIntOption(maxBytesRaw),
    });
    const payload = trace ? { ...result, trace } : result;
    if (asJson) printJson(payload);
    else {
      printPushResult(result);
      if (trace) printTraceResult(trace);
    }
    return payload;
  }

  @Command({ name: "pull", description: "Download a bounded remote event batch from Console" })
  @CommandAccess({ kind: "mutate", resource: "sync", action: "pull", risk: "high", requiresConfirmation: true })
  async pull(
    @Option({ flags: "--domain <domain>", description: "Filter one sync domain" }) domain?: string,
    @Option({ flags: "--project <project>", description: "Alias for --project-ref" }) project?: string,
    @Option({ flags: "--project-ref <projectRef>", description: "Console project ref" }) projectRef?: string,
    @Option({ flags: "--project-id <projectId>", description: "Console project id" }) projectId?: string,
    @Option({ flags: "--scope <scope>", description: "Sync scope (organization)" }) scope?: string,
    @Option({ flags: "--limit <n>", description: "Max events in batch" }) limitRaw?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({
      flags: "--execute",
      description: "Actually download and apply the batch; default is a dry-run that only shows the plan (exit 3)",
    })
    execute?: boolean,
  ) {
    if (execute !== true) {
      // Write brake (Manual v2 7.8): pull downloads a bulk remote batch and
      // APPLIES it to the local inbox/state, so dry-run by default and exit 3
      // before the bridge is even created.
      const summary = getSyncStatusSummaryReadOnly();
      contractDryRun(
        "sync pull",
        {
          domain: clean(domain) ?? null,
          project: clean(project) ?? clean(projectRef) ?? clean(projectId) ?? null,
          scope: parseScope(scope) ?? null,
          limit: parseIntOption(limitRaw) ?? null,
          inboxPending: summary.inbox.pending,
          inboxFailed: summary.inbox.failed,
        },
        { asJson },
      );
    }
    const bridge = createConsoleSyncBridge();
    const result = await bridge.pull({
      domain: clean(domain),
      project: clean(project),
      projectRef: clean(projectRef),
      projectId: clean(projectId),
      scope: parseScope(scope),
      limit: parseIntOption(limitRaw),
    });
    if (asJson) printJson(result);
    else printPullResult(result);
    return result;
  }

  // Manual v2: `retry` is intentionally UNBRAKED — it only moves failed/dead
  // rows back to `pending` in the local outbox (reversible bookkeeping); the
  // actual upload still goes through the braked `sync push`.
  @Command({ name: "retry", description: "Move failed sync outbox rows back to pending" })
  @CommandAccess({ kind: "mutate", resource: "sync", action: "retry", risk: "medium" })
  retry(
    @Option({ flags: "--id <id>", description: "Retry one outbox id" }) id?: string,
    @Option({ flags: "--dead", description: "Also retry dead rows" }) includeDead?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const retried = retryOutbox({
      ids: clean(id) ? [clean(id)!] : undefined,
      includeDead: includeDead === true,
    });
    const payload = { success: true, retried };
    if (asJson) printJson(payload);
    else console.log(`Retried ${retried} sync outbox row(s).`);
    return payload;
  }

  @Command({ name: "inspect", description: "Inspect a sync outbox/inbox row by id" })
  @CommandAccess({ kind: "read", resource: "sync", action: "inspect", risk: "low" })
  inspect(
    @Arg("id", { description: "sync_outbox or sync_inbox id" }) id: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const result = inspectSyncRecordReadOnly(id);
    if (!result) {
      // Manual v2 not-found envelope (exit 1). Sync row ids are opaque ULIDs,
      // so similarity suggestions would be noise — point at the status surface
      // instead.
      contractFail("sync inspect", "SYNC_RECORD_NOT_FOUND", `Sync row not found: ${id}`, {
        ...{
          asJson,
          details: {
            suggestedAction:
              "Check the id: sync outbox/inbox ids come from sync push/pull output; see counts with: ravi sync status --json",
          },
        },
        diagnostic: errorDiagnostic(`Sync row not found: ${id}`, { operation: "sync inspect" }),
      });
    }
    const payload = { found: true, ...result };
    if (asJson) {
      printJson(payload);
      return payload;
    }
    console.log(`${result.kind}: ${result.record.id}`);
    console.log(`  domain: ${result.record.domain}`);
    console.log(`  type: ${result.record.eventType}`);
    console.log(`  status: ${result.record.status}`);
    return payload;
  }
}

const syncStatusCountSchema = z.object({
  pending: z.number(),
  leased: z.number().optional(),
  sent: z.number().optional(),
  acked: z.number().optional(),
  applied: z.number().optional(),
  skipped: z.number().optional(),
  failed: z.number(),
  dead: z.number(),
});

const syncCursorSchema = z.object({
  domain: z.string(),
  cursorKey: z.string(),
  cursorValue: z.string().nullable(),
  updatedAt: z.number(),
  meta: jsonValueSchema.nullable(),
});

const syncOutboxRecordSchema = z.object({
  id: z.string(),
  eventId: z.string(),
  originInstallationId: z.string().nullable(),
  domain: z.string(),
  eventType: z.string(),
  entityType: z.string(),
  entityId: z.string(),
  entityRevision: z.number().nullable(),
  idempotencyKey: z.string(),
  payload: jsonValueSchema,
  evidenceRefs: jsonArraySchema,
  schemaVersion: z.number(),
  status: z.enum(["pending", "leased", "sent", "acked", "failed", "dead"]),
  attemptCount: z.number(),
  nextAttemptAt: z.number(),
  leaseId: z.string().nullable(),
  leasedUntil: z.number().nullable(),
  lastErrorCode: z.string().nullable(),
  occurredAt: z.number(),
  sentAt: z.number().nullable(),
  ackedAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const syncInboxRecordSchema = z.object({
  id: z.string(),
  remoteSequence: z.string().nullable(),
  remoteEventId: z.string(),
  domain: z.string(),
  eventType: z.string(),
  entityType: z.string(),
  entityId: z.string(),
  payload: jsonValueSchema,
  status: z.enum(["pending", "applied", "skipped", "failed", "dead"]),
  attemptCount: z.number(),
  lastErrorCode: z.string().nullable(),
  receivedAt: z.number(),
  appliedAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const syncPushResultSchema = z.object({
  linked: z.boolean(),
  status: z.enum(["unlinked", "noop", "uploaded", "failed"]),
  attempted: z.number(),
  sent: z.number(),
  acked: z.number(),
  failed: z.number(),
  errorCode: z.string().optional(),
});

const tracePushResultSchema = z.object({
  linked: z.boolean(),
  status: z.enum(["unlinked", "noop", "uploaded", "failed"]),
  attempted: z.number(),
  acked: z.number(),
  failed: z.number(),
  errorCode: z.string().optional(),
});

const syncPullResultSchema = z.object({
  linked: z.boolean(),
  status: z.enum(["unlinked", "noop", "downloaded", "failed"]),
  downloaded: z.number(),
  enqueued: z.number(),
  applied: z.number(),
  skipped: z.number(),
  failed: z.number(),
  cursor: z.string().nullable(),
  errorCode: z.string().optional(),
});

declareCommandReturns(SyncCommands, {
  status: z.object({
    linked: z.boolean(),
    consoleUrl: z.string().nullable(),
    installationId: z.string().nullable(),
    runner: z.object({
      enabled: z.boolean(),
      env: z.string(),
      pullDomains: z.array(z.string()),
    }),
    outbox: syncStatusCountSchema,
    inbox: syncStatusCountSchema,
    cursors: z.array(syncCursorSchema),
    lastUpload: z.string().nullable(),
    lastDownload: z.string().nullable(),
    lastError: z.string().nullable(),
  }),
  push: syncPushResultSchema.extend({ trace: tracePushResultSchema.optional() }),
  pull: syncPullResultSchema,
  retry: z.object({ success: z.literal(true), retried: z.number() }),
  inspect: z.union([
    z.object({ found: z.literal(false), id: z.string() }),
    z.object({ found: z.literal(true), kind: z.literal("outbox"), record: syncOutboxRecordSchema }),
    z.object({ found: z.literal(true), kind: z.literal("inbox"), record: syncInboxRecordSchema }),
  ]),
});

function buildStatusPayload() {
  const credentials = readCloudCredentials();
  const summary = getSyncStatusSummaryReadOnly();
  const config = getSyncRuntimeConfig();
  const lastUpload = summary.cursors.find((cursor) => cursor.domain === "sync" && cursor.cursorKey === "last_upload");
  const lastDownload = summary.cursors.filter((cursor) => cursor.domain === "sync_remote").at(-1);
  return {
    linked: !!credentials,
    consoleUrl: credentials?.consoleUrl ?? null,
    installationId: credentials?.installationId ?? null,
    runner: {
      enabled: config.runnerEnabled,
      env: config.runnerEnabledEnv,
      pullDomains: config.pullDomains,
    },
    outbox: summary.outbox,
    inbox: summary.inbox,
    cursors: summary.cursors,
    lastUpload: lastUpload?.cursorValue ?? null,
    lastDownload: lastDownload?.cursorValue ?? null,
    lastError: summary.lastError,
  };
}

export function printPushResult(result: ConsoleSyncPushResult): void {
  if (!result.linked) {
    console.log("Sync push skipped: not linked. Run `ravi login` to enable Console sync.");
    return;
  }
  console.log(
    `Sync push: ${result.status} | attempted ${result.attempted} | sent ${result.sent} | acked ${result.acked}`,
  );
  if (result.errorCode) console.log(`Error: ${result.errorCode}`);
  if (result.nextStep) console.log(`Next: ${result.nextStep}.`);
}

export function printTraceResult(trace: Awaited<ReturnType<typeof pushTraceExportBatch>>): void {
  if (!trace.linked) return;
  console.log(
    `Trace export: ${trace.status} | attempted ${trace.attempted} | acked ${trace.acked} | failed ${trace.failed}`,
  );
  if (trace.errorCode) console.log(`Error: ${trace.errorCode}`);
  if (trace.nextStep) console.log(`Next: ${trace.nextStep}.`);
}

export function printPullResult(result: ConsoleSyncPullResult): void {
  if (!result.linked) {
    console.log("Sync pull skipped: not linked. Run `ravi login` to enable Console sync.");
    return;
  }
  console.log(`Sync pull: ${result.status} | downloaded ${result.downloaded} | applied ${result.applied}`);
  if (result.errorCode) console.log(`Error: ${result.errorCode}`);
  if (result.nextStep) console.log(`Next: ${result.nextStep}.`);
}

function clean(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text || undefined;
}

function parseIntOption(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function parseScope(value: string | undefined): "organization" | undefined {
  const text = clean(value);
  if (!text) return undefined;
  return text === "organization" ? "organization" : undefined;
}
