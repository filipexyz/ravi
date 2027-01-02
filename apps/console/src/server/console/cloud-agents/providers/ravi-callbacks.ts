// The callback side of the Ravi provider: what a session's sandbox calls with
// its bearer session token (`RAVI_SESSION_TOKEN`), under
// `/api/cloud-agents/ravi-provider/sessions/<id>/...`:
//
//   POST events    { events: RaviSandboxEvent[] (<= 100), usage? } -> { accepted }
//   GET  inbox     ?ack=<itemId,...>&spec=1                        -> { session, items, spec? }
//   POST outputs   raw bytes (<= 20 MB), header x-ravi-output-name   -> { output }
//
// Events land in `cloud_agent_provider_events`, sealed, and the run's sync
// reads them through `listEvents`. Only the hash of a token is stored; a
// deleted or unknown session never authenticates.

import { createHash, randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { z } from "zod";

import { cliApiError } from "@/server/cli/errors";
import { db, schema } from "@/server/db";
import type { JsonRecord } from "@/server/db/schema";

import { type CloudSecretCodec, cloudSecretCodec } from "../crypto";
import {
  appendSessionEvents,
  callbackTokenHash,
  eventTextLimit,
  openInboxItem,
  RAVI_OUTPUT_MAX_BYTES,
  type RaviOutputStore,
  type RaviStoredInboxItem,
  raviOutputKey,
  raviOutputStoreFromEnv,
  readOutputs,
  readSessionCredentials,
  readSessionSpec,
  readUsage,
  sessionWhere,
} from "./ravi";

export const RAVI_EVENTS_MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_EVENTS = 100;
const MAX_OUTPUTS = 100;
const MAX_ACK = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type RaviCallbackDeps = { codec: CloudSecretCodec; now: () => Date; outputStore: RaviOutputStore | null };

export function raviCallbackDepsFromEnv(env: NodeJS.ProcessEnv = process.env): RaviCallbackDeps {
  return { codec: cloudSecretCodec(env), now: () => new Date(), outputStore: raviOutputStoreFromEnv(env) };
}

const text = z.string().max(1024 * 1024).transform(eventTextLimit);
const stopReasonSchema = z.union([
  z.object({ type: z.literal("end_turn") }).strict(),
  z.object({ type: z.literal("requires_action"), eventIds: z.array(z.string().max(200)).max(100) }).strict(),
  z.object({ type: z.literal("budget_reached") }).strict(),
  z.object({ type: z.literal("retries_exhausted") }).strict(),
  z.object({ type: z.literal("refusal") }).strict(),
  z.object({ type: z.literal("other"), raw: z.string().max(200) }).strict(),
]);
const sandboxEventSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("message"), role: z.enum(["agent", "user"]), text }).strict(),
  z
    .object({
      kind: z.literal("tool_use"),
      tool: z.string().min(1).max(200),
      server: z.string().min(1).max(200).nullable(),
      input: z.unknown(),
      permission: z.enum(["allow", "ask", "deny"]).nullable(),
    })
    .strict(),
  z.object({ kind: z.literal("tool_result"), toolUseId: z.string().min(1).max(200), isError: z.boolean(), text }).strict(),
  z
    .object({
      kind: z.literal("status"),
      status: z.enum(["rescheduling", "running", "idle", "terminated"]),
      stopReason: stopReasonSchema.nullable(),
    })
    .strict(),
  z.object({ kind: z.literal("error"), errorType: z.string().min(1).max(200), message: z.string().max(4000), retrying: z.boolean() }).strict(),
  z.object({ kind: z.literal("custom_tool_use"), tool: z.string().min(1).max(200), input: z.unknown() }).strict(),
  z.object({ kind: z.literal("other"), type: z.string().min(1).max(200) }).strict(),
]);
const count = z.number().finite().min(0);
const eventsBodySchema = z
  .object({
    events: z
      .array(
        z.object({
          // `rvc_` ids are the Console's own events in the same stream.
          id: z.string().min(1).max(200).refine((value) => !value.startsWith("rvc_"), "Event ids starting with rvc_ are reserved."),
          at: z.string().datetime({ offset: true }).optional(),
          event: sandboxEventSchema,
        }),
      )
      .max(MAX_EVENTS),
    usage: z
      .object({
        inputTokens: count.optional(),
        outputTokens: count.optional(),
        cacheReadTokens: count.optional(),
        cacheWriteTokens: count.optional(),
        listCostCents: count.nullable().optional(),
        activeSeconds: count.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type RaviSandboxEventsBody = z.input<typeof eventsBodySchema>;

/** The session a callback names, when its bearer token is that session's. */
export async function authenticateRaviSession(sessionRowId: string, authorization: string | null) {
  const token = /^Bearer\s+(\S{20,400})$/i.exec(authorization?.trim() ?? "")?.[1];
  if (!token || !UUID.test(sessionRowId)) throw unauthorized();
  const [row] = await db
    .select()
    .from(schema.cloudAgentProviderSessions)
    .where(sessionWhere(null, sessionRowId))
    .limit(1);
  if (!row || row.callbackTokenHash !== callbackTokenHash(token)) throw unauthorized();
  return row;
}

/** `POST events`: appends the sandbox's normalized events and its usage so far. */
export async function ingestRaviSessionEvents(sessionRowId: string, authorization: string | null, body: unknown, deps: RaviCallbackDeps) {
  const session = await authenticateRaviSession(sessionRowId, authorization);
  const parsed = eventsBodySchema.safeParse(body);
  if (!parsed.success) {
    throw cliApiError(400, "PAYLOAD_INVALID", "Send { events: [{ id, at?, event }] (at most 100), usage? }.", {
      issues: parsed.error.issues.slice(0, 10).map((issue) => ({ path: issue.path.join("."), message: issue.message })),
    });
  }
  const now = deps.now();
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(schema.cloudAgentProviderSessions).where(sessionWhere(null, session.id)).for("update").limit(1);
    if (!row) throw unauthorized();
    if (row.status === "terminated") throw cliApiError(409, "cloud_run_not_active", "This session has ended.");
    const accepted = await appendSessionEvents(
      tx,
      deps.codec,
      row,
      parsed.data.events.map((entry) => ({ id: entry.id, at: entry.at ? new Date(entry.at) : now, event: entry.event })),
    );
    const usage = parsed.data.usage ? mergeUsage(row.usageJson, parsed.data.usage) : row.usageJson;
    await tx
      .update(schema.cloudAgentProviderSessions)
      .set({ usageJson: usage, lastSeenAt: now, updatedAt: now })
      .where(eq(schema.cloudAgentProviderSessions.id, row.id));
    return { accepted };
  });
}

/**
 * `GET inbox`: drops the items the sandbox acknowledges, returns the rest
 * (oldest first) and, with `spec=1`, what the session runs: the agent, the
 * environment, skills, repositories and the vaults' MCP credentials.
 */
export async function pullRaviSessionInbox(
  sessionRowId: string,
  authorization: string | null,
  query: { ack: readonly string[]; spec: boolean },
  deps: RaviCallbackDeps,
) {
  const session = await authenticateRaviSession(sessionRowId, authorization);
  if (query.ack.length > MAX_ACK) throw cliApiError(400, "PAYLOAD_INVALID", `Acknowledge at most ${MAX_ACK} items per pull.`);
  const now = deps.now();
  const acked = new Set(query.ack);
  const row = await db.transaction(async (tx) => {
    const [locked] = await tx.select().from(schema.cloudAgentProviderSessions).where(sessionWhere(null, session.id)).for("update").limit(1);
    if (!locked) throw unauthorized();
    const remaining = ((locked.inboxJson ?? []) as unknown as RaviStoredInboxItem[]).filter((item) => !acked.has(item.id));
    const [saved] = await tx
      .update(schema.cloudAgentProviderSessions)
      .set({ inboxJson: remaining as unknown as JsonRecord[], lastSeenAt: now, updatedAt: now })
      .where(eq(schema.cloudAgentProviderSessions.id, locked.id))
      .returning();
    return saved ?? locked;
  });
  const items = ((row.inboxJson ?? []) as unknown as RaviStoredInboxItem[]).map((item) => openInboxItem(deps.codec, row, item));
  const result: Record<string, unknown> = { session: { id: row.id, status: row.status }, items };
  if (query.spec && row.status !== "terminated") {
    const spec = readSessionSpec(deps.codec, row);
    result.spec = { ...spec, credentials: await readSessionCredentials(deps.codec, row, spec.vaultIds) };
  }
  return result;
}

/** `POST outputs`: one output file, stored in R2 under `cloud-outputs/`. */
export async function uploadRaviSessionOutput(
  sessionRowId: string,
  authorization: string | null,
  file: { name: string | null; contentType: string | null; bytes: Uint8Array },
  deps: RaviCallbackDeps,
) {
  const session = await authenticateRaviSession(sessionRowId, authorization);
  if (file.bytes.byteLength > RAVI_OUTPUT_MAX_BYTES) throw cliApiError(413, "PAYLOAD_INVALID", "An output file is at most 20 MB.");
  const name = outputName(file.name);
  if (!name) throw cliApiError(400, "PAYLOAD_INVALID", "Name the file in the x-ravi-output-name header.");
  if (readOutputs(session).length >= MAX_OUTPUTS) throw cliApiError(409, "CONFLICT", `A session keeps at most ${MAX_OUTPUTS} outputs.`);
  if (!deps.outputStore) throw cliApiError(503, "SERVER_UNAVAILABLE", "Output storage is not configured.");
  const id = `rvo_${randomUUID().replaceAll("-", "")}`;
  const key = raviOutputKey(session.organizationId, session.id, id);
  const sha256 = createHash("sha256").update(file.bytes).digest("hex");
  const mimeType = file.contentType?.split(";")[0]?.trim().slice(0, 200) || null;
  const body = file.bytes.buffer.slice(file.bytes.byteOffset, file.bytes.byteOffset + file.bytes.byteLength) as ArrayBuffer;
  await deps.outputStore.putObject({ key, body, contentType: mimeType ?? "application/octet-stream", sha256, sizeBytes: file.bytes.byteLength });
  const output = { id, name, size: file.bytes.byteLength, mimeType, key, sha256, at: deps.now().toISOString() };
  await db.transaction(async (tx) => {
    const [row] = await tx.select().from(schema.cloudAgentProviderSessions).where(sessionWhere(null, session.id)).for("update").limit(1);
    if (!row) throw unauthorized();
    await tx
      .update(schema.cloudAgentProviderSessions)
      .set({ outputsJson: [...(row.outputsJson ?? []), output as unknown as JsonRecord], lastSeenAt: deps.now(), updatedAt: deps.now() })
      .where(eq(schema.cloudAgentProviderSessions.id, row.id));
  });
  return { output: { id, name, size: output.size } };
}

function mergeUsage(current: JsonRecord, reported: NonNullable<z.infer<typeof eventsBodySchema>["usage"]>): JsonRecord {
  const previous = readUsage(current);
  // Usage only grows: a replayed or reordered report never lowers what was counted.
  const grow = (key: Exclude<keyof typeof previous, "listCostCents">) => Math.max(previous[key], Math.round(reported[key] ?? 0));
  return {
    ...current,
    inputTokens: grow("inputTokens"),
    outputTokens: grow("outputTokens"),
    cacheReadTokens: grow("cacheReadTokens"),
    cacheWriteTokens: grow("cacheWriteTokens"),
    activeSeconds: grow("activeSeconds"),
    listCostCents:
      reported.listCostCents === undefined || reported.listCostCents === null
        ? previous.listCostCents
        : Math.max(previous.listCostCents ?? 0, reported.listCostCents),
  };
}

function outputName(raw: string | null) {
  if (!raw) return null;
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // keep the raw header
  }
  const base = decoded.split(/[\\/]/).pop() ?? "";
  const clean = base.replace(/[\u0000-\u001f\u007f"]/g, "").trim().slice(0, 200);
  return clean && clean !== "." && clean !== ".." ? clean : null;
}

function unauthorized() {
  return cliApiError(401, "AUTH_REQUIRED", "Unknown session or invalid session token.");
}
