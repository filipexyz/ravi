// Tasks of the Console MCP endpoint (MCP 2026-07-28, extension `io.modelcontextprotocol/tasks`). A confirmed call of an
// operation that opts in (`OperationDefinition.mcpTask`) answers with a task the client polls instead of its result, when
// the request declared the extension, the bridge is a person's and the caller's token names an OAuth client. The Console owns
// the tasks (`mcp_tasks`); the Worker only relays `tasks/get`, `tasks/update` and `tasks/cancel` and renders the answers.
//
// - `cloud_run` (`ravi.cloud_agents.runs.start`): the call runs at once; the task follows the run its output names, read on
//   each poll through `ravi.cloud_agents.runs.get` with `runOperation`, as the person on surface `mcp`. Nothing of the cloud
//   agents code is imported here: the open distribution has no such operation and never creates such a task.
// - `background`: the row is written `working` under a lease, then the call runs after the answer (`after()` from
//   next/server) and the row holds its outcome for one hour.
//
// A task id is `mct_` plus 32 random bytes; only its SHA-256 is stored. Every lookup binds organization, bridge, OAuth client
// and person, and an unknown, foreign or expired id is the same `404 task_not_found`. A task that reached a terminal status
// keeps it. See `.ravi/specs/console/mcp-bridges/SPEC.md` (Tasks).

import { createHash, randomBytes } from "node:crypto";

import { and, eq, gt, isNotNull, isNull, lt, lte, or } from "drizzle-orm";
import { after } from "next/server";

import { ConsoleApiError } from "@/server/console/api-error";
import { runOperation, type OperationActor, type OperationMcpTaskKind, type OperationRunResult } from "@/server/console/operations";
import { db, schema } from "@/server/db";

/** `ravi.cloud_agents.runs.get`, named here so the mcp module imports no cloud agents code. */
export const CLOUD_RUNS_GET_OPERATION_ID = "ravi.cloud_agents.runs.get";

export const TASK_ID_PREFIX = "mct_";
const TASK_ID_PATTERN = /^mct_[A-Za-z0-9_-]{43}$/;

/** Poll intervals suggested to clients. */
export const CLOUD_RUN_POLL_INTERVAL_MS = 10_000;
export const BACKGROUND_POLL_INTERVAL_MS = 3_000;
/** A cloud run task lives 24 hours from its creation (a run's hard end). */
export const CLOUD_RUN_TASK_TTL_MS = 24 * 60 * 60_000;
/** A background task's lease: past it, a `working` row reads `failed` `interrupted` (the tools/call route's maxDuration). */
export const BACKGROUND_LEASE_MS = 300_000;
/** A finished background task (and a cancelled or interrupted one) is served for one hour, then never again. */
export const TASK_RETENTION_MS = 60 * 60_000;
/** Largest stored background outcome (JSON); a larger one fails the task. */
export const TASK_RESULT_MAX_BYTES = 256 * 1024;

export const WAITING_FOR_PERSON_MESSAGE = "Waiting for a person in the Ravi Console";
export const CLOUD_RUN_DETACHED_MESSAGE =
  "Cancelled here only: the cloud run keeps going. Stop it with ravi_cloud__agents_runs_stop if it should end.";

export type McpTaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

/**
 * What a finished call produced, in the neutral form the Worker renders (as it renders a `tools/call` answer): an operation's
 * output (`isError` true for a cloud run that failed or ran out of budget), or a registry error the Worker shows as an
 * `isError` tool result.
 */
export type ConsoleMcpTaskOutcome =
  | { type: "output"; output: unknown; isError: boolean }
  | { type: "tool_error"; status: number; error: string; reason?: string; fieldErrors?: Record<string, string> };

/** A protocol error of a `failed` task (2026-07-28: `failed` is for JSON-RPC errors only). */
export type ConsoleMcpTaskError = { code: number; message: string };

/** A task as the Console answers it to the Worker: the `DetailedTask` fields, with the outcome still to render. */
export type ConsoleMcpTaskView = {
  taskId: string;
  status: McpTaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number;
  pollIntervalMs: number;
  /** `completed` only. */
  outcome?: ConsoleMcpTaskOutcome;
  /** `failed` only. */
  error?: ConsoleMcpTaskError;
};

/** Who a task belongs to. Every lookup compares all four. */
export type McpTaskBinding = {
  organizationId: string;
  bridgeId: string;
  oauthClientId: string;
  userId: string;
};

export type McpTaskRow = typeof schema.mcpTasks.$inferSelect;
type McpTaskInsert = typeof schema.mcpTasks.$inferInsert;
type McpTaskPatch = Partial<
  Pick<McpTaskRow, "status" | "statusMessage" | "resultJson" | "errorJson" | "cancelRequestedAt" | "lastUpdatedAt" | "expiresAt" | "ttlMs">
>;

/**
 * What else an update of a `working` row requires, in the same statement: `uncommitted`, that its work has not claimed its
 * commit (`commit_started_at` is null: a cancel); `leaseExpiredBy`, that its lease ran out by then (an interrupted task).
 */
export type McpTaskUpdateCondition = { uncommitted?: boolean; leaseExpiredBy?: Date };

/** The `mcp_tasks` table as this module uses it; replaceable in tests. */
export type McpTaskStore = {
  insert(row: McpTaskInsert): Promise<McpTaskRow>;
  /** The row of this id hash and binding, unless it expired (`expires_at <= now`). */
  findBound(binding: McpTaskBinding, taskIdHash: string, now: Date): Promise<McpTaskRow | null>;
  findById(id: string): Promise<McpTaskRow | null>;
  /**
   * Applies `patch` only while the row is still `working` (and meets `condition`); null when it does not (a terminal status
   * never changes).
   */
  updateWorking(id: string, patch: McpTaskPatch, condition?: McpTaskUpdateCondition): Promise<McpTaskRow | null>;
  /**
   * The work's claim of its irreversible step, in one statement: sets `commit_started_at = now` and a new lease, only while
   * the row is `working`, not cancelled, not claimed and within its lease. Null when it is not: the work then commits nothing.
   * A claimed row is never cancelled, and its lease is the new one.
   */
  claimCommit(id: string, now: Date, leaseExpiresAt: Date): Promise<McpTaskRow | null>;
  /** Clears the stored outcome of the organization's expired rows (the daily Worker purge deletes them). */
  clearExpiredResults(organizationId: string, now: Date): Promise<void>;
};

export type ConsoleMcpTaskDeps = {
  taskStore?: McpTaskStore;
  runOperation?: (input: Parameters<typeof runOperation>[0]) => Promise<OperationRunResult>;
  now?: () => number;
  /** A new task id; defaults to `mct_` plus 32 random bytes in base64url. */
  newTaskId?: () => string;
  /** Runs a background task after the answer; defaults to `after()` (detached outside a request scope). */
  scheduleBackground?: (work: () => Promise<void>) => void;
};

/**
 * The kind of task a confirmed call becomes, or null when it answers as it would without tasks: only a modern request that
 * declared the extension, from a person's bridge (the caller checks that), with an OAuth client to bind the task to, for an
 * operation that opts in.
 */
export function taskKindFor(input: {
  tasksDeclared: boolean;
  oauthClientId: string | null;
  mcpTask: OperationMcpTaskKind | undefined;
}): OperationMcpTaskKind | null {
  if (!input.tasksDeclared || !input.oauthClientId || !input.mcpTask) return null;
  return input.mcpTask;
}

export function newTaskId(): string {
  return `${TASK_ID_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export function taskIdHash(taskId: string): string {
  return createHash("sha256").update(taskId).digest("hex");
}

/**
 * Run status (`cloud_agent_runs.status`) to task status. A status this table does not know (a newer cloud agents module)
 * reads as `working`: it is never terminal, so a later poll can still finish the task, and the task's TTL bounds it.
 */
export function cloudRunTaskStatus(runStatus: string): { status: "working" | "completed" | "cancelled"; statusMessage?: string; isError?: boolean } {
  switch (runStatus) {
    case "starting":
    case "running":
      return { status: "working" };
    case "waiting_approval":
    case "waiting_input":
      return { status: "working", statusMessage: WAITING_FOR_PERSON_MESSAGE };
    case "completed":
      return { status: "completed", isError: false };
    case "failed":
    case "budget_exceeded":
      return { status: "completed", isError: true };
    case "stopped":
      return { status: "cancelled", statusMessage: "The cloud run was stopped." };
    default:
      return { status: "working" };
  }
}

/**
 * Writes the task of a cloud run started by a confirmed call, before the answer goes out. Null when the output names no run
 * (the caller then answers with the output, as without tasks).
 */
export async function createCloudRunTask(
  input: { binding: McpTaskBinding; operationId: string; inputHash: string; output: unknown },
  deps: ConsoleMcpTaskDeps = {},
): Promise<ConsoleMcpTaskView | null> {
  const run = runOf(input.output);
  if (!run) return null;
  const store = deps.taskStore ?? defaultTaskStore;
  const now = new Date((deps.now ?? Date.now)());
  const mapped = cloudRunTaskStatus(run.status);
  // A run that already ended is answered with its output, as without tasks: a task is for something still going.
  if (mapped.status !== "working") return null;
  await store.clearExpiredResults(input.binding.organizationId, now);
  const taskId = (deps.newTaskId ?? newTaskId)();
  const row = await store.insert({
    taskIdHash: taskIdHash(taskId),
    organizationId: input.binding.organizationId,
    bridgeId: input.binding.bridgeId,
    oauthClientId: input.binding.oauthClientId,
    subjectUserId: input.binding.userId,
    operationId: input.operationId,
    inputHash: input.inputHash,
    kind: "cloud_run",
    refId: run.id,
    status: "working",
    statusMessage: mapped.statusMessage ?? null,
    pollIntervalMs: CLOUD_RUN_POLL_INTERVAL_MS,
    ttlMs: CLOUD_RUN_TASK_TTL_MS,
    createdAt: now,
    lastUpdatedAt: now,
    expiresAt: new Date(now.getTime() + CLOUD_RUN_TASK_TTL_MS),
  });
  return viewOf(taskId, row);
}

/**
 * Writes a `working` background task with a lease, then runs `work` after the answer. `work` gets two guards. `beforeDispatch`
 * (`runOperation`'s) reads the row and throws once the task is no longer `working`, so a cancel that came first runs nothing.
 * `beforeCommit`, called right before the work's irreversible step (a staged publish's site and finalize), claims the row in
 * one statement and throws when it cannot: from then on a cancel or a poll past the old lease leaves the row alone, and the
 * task ends with what the step did. The outcome is stored only while the row is still `working`: a cancel or an expired lease
 * that came first is never overwritten. The work never throws out of the scheduler.
 */
export async function startBackgroundTask(
  input: {
    binding: McpTaskBinding;
    operationId: string;
    inputHash: string;
    work: (guards: BackgroundTaskGuards) => Promise<OperationRunResult>;
  },
  deps: ConsoleMcpTaskDeps = {},
): Promise<ConsoleMcpTaskView> {
  const store = deps.taskStore ?? defaultTaskStore;
  const clock = deps.now ?? Date.now;
  const now = new Date(clock());
  await store.clearExpiredResults(input.binding.organizationId, now);
  const taskId = (deps.newTaskId ?? newTaskId)();
  const expiresAt = new Date(now.getTime() + BACKGROUND_LEASE_MS + TASK_RETENTION_MS);
  const row = await store.insert({
    taskIdHash: taskIdHash(taskId),
    organizationId: input.binding.organizationId,
    bridgeId: input.binding.bridgeId,
    oauthClientId: input.binding.oauthClientId,
    subjectUserId: input.binding.userId,
    operationId: input.operationId,
    inputHash: input.inputHash,
    kind: "background",
    status: "working",
    leaseExpiresAt: new Date(now.getTime() + BACKGROUND_LEASE_MS),
    pollIntervalMs: BACKGROUND_POLL_INTERVAL_MS,
    ttlMs: expiresAt.getTime() - now.getTime(),
    createdAt: now,
    lastUpdatedAt: now,
    expiresAt,
  });
  const rowId = row.id;
  const guards: BackgroundTaskGuards = {
    async beforeDispatch() {
      const current = await store.findById(rowId);
      if (!current || current.status !== "working") throw new TaskNoLongerWorking();
    },
    async beforeCommit() {
      const at = clock();
      // A fresh lease: the step that follows may run until the request's own limit, and a poll must not call it interrupted.
      const claimed = await store.claimCommit(rowId, new Date(at), new Date(at + BACKGROUND_LEASE_MS));
      if (!claimed) throw new TaskNoLongerWorking();
    },
  };
  const settle = async (patch: { status: "completed" | "failed"; resultJson?: ConsoleMcpTaskOutcome; errorJson?: ConsoleMcpTaskError }) => {
    const at = new Date(clock());
    const finishedExpiry = new Date(at.getTime() + TASK_RETENTION_MS);
    await store.updateWorking(rowId, {
      status: patch.status,
      resultJson: (patch.resultJson as Record<string, unknown> | undefined) ?? null,
      errorJson: patch.errorJson ?? null,
      lastUpdatedAt: at,
      expiresAt: finishedExpiry,
      ttlMs: finishedExpiry.getTime() - row.createdAt.getTime(),
    });
  };
  const runInBackground = async () => {
    try {
      let outcome: ConsoleMcpTaskOutcome;
      try {
        const result = await input.work(guards);
        outcome = { type: "output", output: result.output ?? null, isError: false };
      } catch (error) {
        if (error instanceof TaskNoLongerWorking) return;
        if (!(error instanceof ConsoleApiError)) {
          await settle({ status: "failed", errorJson: { code: -32603, message: "internal_error" } });
          return;
        }
        outcome = toolErrorOutcome(error);
      }
      if (Buffer.byteLength(JSON.stringify(outcome)) > TASK_RESULT_MAX_BYTES) {
        await settle({ status: "failed", errorJson: { code: -32603, message: "result_too_large" } });
        return;
      }
      await settle({ status: "completed", resultJson: outcome });
    } catch (error) {
      // The lease turns the task into `failed` `interrupted`. Only the error's name: its text can quote the row.
      console.error("mcp background task could not be recorded", { operationId: input.operationId, error: error instanceof Error ? error.name : "unknown" });
    }
  };
  (deps.scheduleBackground ?? scheduleAfterResponse)(runInBackground);
  return viewOf(taskId, row);
}

/**
 * `tasks/get`: the task of this binding, as it is now. A cloud run is read again through `ravi.cloud_agents.runs.get` as the
 * person (unless the task is already cancelled or failed), and its new status is stored; a background task past its lease
 * becomes `failed` `interrupted`.
 */
export async function readConsoleMcpTask(
  binding: McpTaskBinding,
  actor: OperationActor,
  taskId: string,
  deps: ConsoleMcpTaskDeps = {},
): Promise<ConsoleMcpTaskView> {
  const store = deps.taskStore ?? defaultTaskStore;
  const now = new Date((deps.now ?? Date.now)());
  const row = await findTask(store, binding, taskId, now);
  if (row.kind === "cloud_run") return readCloudRunTask(store, row, actor, taskId, now, deps);
  return readBackgroundTask(store, row, taskId, now);
}

/** `tasks/update`: no task asks for input today, so it is acknowledged after the lookup and changes nothing. */
export async function updateConsoleMcpTask(binding: McpTaskBinding, taskId: string, deps: ConsoleMcpTaskDeps = {}): Promise<void> {
  const store = deps.taskStore ?? defaultTaskStore;
  await findTask(store, binding, taskId, new Date((deps.now ?? Date.now)()));
}

/**
 * `tasks/cancel`: a `working` task becomes `cancelled`, and `tasks/get` answers `cancelled` from then on; a finished task
 * stays as it is. A background task's work checks the row before it dispatches and runs nothing once it is cancelled; once
 * the work claimed its commit (a publish under way) the cancel is acknowledged and changes nothing, so the task ends with
 * what was published instead of `cancelled` (the extension's cancel is cooperative). A cloud run keeps going (detach, not
 * stop): its task says how to stop it.
 */
export async function cancelConsoleMcpTask(binding: McpTaskBinding, taskId: string, deps: ConsoleMcpTaskDeps = {}): Promise<void> {
  const store = deps.taskStore ?? defaultTaskStore;
  const now = new Date((deps.now ?? Date.now)());
  const row = await findTask(store, binding, taskId, now);
  if (row.status !== "working") return;
  const patch: McpTaskPatch = {
    status: "cancelled",
    cancelRequestedAt: now,
    lastUpdatedAt: now,
    statusMessage: row.kind === "cloud_run" ? CLOUD_RUN_DETACHED_MESSAGE : "Cancelled before it finished.",
  };
  if (row.kind === "background") {
    const expiresAt = new Date(now.getTime() + TASK_RETENTION_MS);
    patch.expiresAt = expiresAt;
    patch.ttlMs = expiresAt.getTime() - row.createdAt.getTime();
  }
  await store.updateWorking(row.id, patch, { uncommitted: true });
}

async function findTask(store: McpTaskStore, binding: McpTaskBinding, taskId: string, now: Date): Promise<McpTaskRow> {
  if (!TASK_ID_PATTERN.test(taskId)) throw taskNotFound();
  const row = await store.findBound(binding, taskIdHash(taskId), now);
  if (!row) throw taskNotFound();
  return row;
}

/** Unknown, foreign and expired ids alike: the Worker answers `-32602`. */
export function taskNotFound() {
  return new ConsoleApiError(404, { error: "task_not_found" });
}

async function readCloudRunTask(
  store: McpTaskStore,
  row: McpTaskRow,
  actor: OperationActor,
  taskId: string,
  now: Date,
  deps: ConsoleMcpTaskDeps,
): Promise<ConsoleMcpTaskView> {
  if (row.status === "cancelled" || row.status === "failed" || !row.refId) return viewOf(taskId, row);
  const run = deps.runOperation ?? ((args) => runOperation(args));
  let output: unknown;
  try {
    output = (await run({ id: CLOUD_RUNS_GET_OPERATION_ID, actor, input: { runId: row.refId } })).output;
  } catch (error) {
    // The run is gone for this person (no access, not found): the task fails for good. Anything else (a rate limit, the
    // provider away) is this poll's error only, and the task stays as it was.
    if (row.status === "working" && error instanceof ConsoleApiError && (error.status === 403 || error.status === 404)) {
      const failed = await store.updateWorking(row.id, {
        status: "failed",
        errorJson: { code: -32603, message: error.payload.error.slice(0, 200) },
        lastUpdatedAt: now,
      });
      return viewOf(taskId, failed ?? (await store.findById(row.id)) ?? row);
    }
    throw error;
  }
  const current = runOf(output);
  if (!current) throw new ConsoleApiError(503, { error: "operation_unavailable" });
  const mapped = cloudRunTaskStatus(current.status);
  let stored = row;
  if (row.status === "working" && (mapped.status !== row.status || (mapped.statusMessage ?? null) !== row.statusMessage)) {
    const updated = await store.updateWorking(row.id, { status: mapped.status, statusMessage: mapped.statusMessage ?? null, lastUpdatedAt: now });
    // Null: the row left `working` meanwhile (a cancel); answer what it holds now.
    stored = updated ?? (await store.findById(row.id)) ?? row;
    if (stored.status === "cancelled" || stored.status === "failed") return viewOf(taskId, stored);
  }
  const view = viewOf(taskId, stored);
  if (view.status === "completed") view.outcome = { type: "output", output, isError: mapped.isError ?? false };
  return view;
}

async function readBackgroundTask(store: McpTaskStore, row: McpTaskRow, taskId: string, now: Date): Promise<ConsoleMcpTaskView> {
  if (row.status === "working" && row.leaseExpiresAt && row.leaseExpiresAt.getTime() <= now.getTime()) {
    const expiresAt = new Date(now.getTime() + TASK_RETENTION_MS);
    // Checked again in the statement: a commit claimed since the read renewed the lease, and the task is not interrupted.
    const failed = await store.updateWorking(
      row.id,
      {
        status: "failed",
        errorJson: { code: -32603, message: "interrupted" },
        lastUpdatedAt: now,
        expiresAt,
        ttlMs: expiresAt.getTime() - row.createdAt.getTime(),
      },
      { leaseExpiredBy: now },
    );
    return viewOf(taskId, failed ?? (await store.findById(row.id)) ?? row);
  }
  return viewOf(taskId, row);
}

/** The row as the Worker renders it. A stored outcome or error that does not read back is a protocol error, never served raw. */
function viewOf(taskId: string, row: McpTaskRow): ConsoleMcpTaskView {
  const view: ConsoleMcpTaskView = {
    taskId,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    lastUpdatedAt: row.lastUpdatedAt.toISOString(),
    ttlMs: row.ttlMs,
    pollIntervalMs: row.pollIntervalMs,
  };
  if (row.statusMessage) view.statusMessage = row.statusMessage;
  if (row.status === "completed" && row.kind === "background") {
    const outcome = storedOutcome(row.resultJson);
    if (outcome) view.outcome = outcome;
    else {
      view.status = "failed";
      view.error = { code: -32603, message: "result_unavailable" };
    }
  }
  if (row.status === "failed") view.error = storedError(row.errorJson);
  return view;
}

function storedOutcome(value: unknown): ConsoleMcpTaskOutcome | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const outcome = value as Record<string, unknown>;
  if (outcome.type === "output" && typeof outcome.isError === "boolean") {
    return { type: "output", output: outcome.output ?? null, isError: outcome.isError };
  }
  if (outcome.type === "tool_error" && typeof outcome.error === "string" && typeof outcome.status === "number") {
    return value as ConsoleMcpTaskOutcome;
  }
  return null;
}

function storedError(value: unknown): ConsoleMcpTaskError {
  const error = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  return {
    code: typeof error.code === "number" && Number.isInteger(error.code) ? error.code : -32603,
    message: typeof error.message === "string" ? error.message : "internal_error",
  };
}

function toolErrorOutcome(error: ConsoleApiError): ConsoleMcpTaskOutcome {
  return {
    type: "tool_error",
    status: error.status,
    error: error.payload.error,
    ...(typeof error.payload.reason === "string" ? { reason: error.payload.reason } : {}),
    ...(error.payload.fieldErrors ? { fieldErrors: error.payload.fieldErrors } : {}),
  };
}

/** `{run: {id, status}}`, the output of `ravi.cloud_agents.runs.start` and `.get`; null for anything else. */
function runOf(output: unknown): { id: string; status: string } | null {
  if (!output || typeof output !== "object") return null;
  const run = (output as { run?: unknown }).run;
  if (!run || typeof run !== "object") return null;
  const { id, status } = run as { id?: unknown; status?: unknown };
  return typeof id === "string" && id.length > 0 && typeof status === "string" ? { id, status } : null;
}

/** The guards a background task's work calls: before it dispatches, and right before its irreversible step. */
export type BackgroundTaskGuards = { beforeDispatch: () => Promise<void>; beforeCommit: () => Promise<void> };

class TaskNoLongerWorking extends Error {
  constructor() {
    super("task_no_longer_working");
  }
}

/** `after()` inside a request (the tools/call route); outside a request scope it throws, and the work runs detached. */
function scheduleAfterResponse(work: () => Promise<void>) {
  try {
    after(work);
  } catch {
    void work();
  }
}

/** `mcp_tasks` in the Console database: the store every task function uses unless a test passes its own. */
export const defaultTaskStore: McpTaskStore = {
  async insert(row) {
    const [inserted] = await db.insert(schema.mcpTasks).values(row).returning();
    if (!inserted) throw new Error("mcp task insert returned no row");
    return inserted;
  },
  async findBound(binding, hash, now) {
    const [row] = await db
      .select()
      .from(schema.mcpTasks)
      .where(
        and(
          eq(schema.mcpTasks.taskIdHash, hash),
          eq(schema.mcpTasks.organizationId, binding.organizationId),
          eq(schema.mcpTasks.bridgeId, binding.bridgeId),
          eq(schema.mcpTasks.oauthClientId, binding.oauthClientId),
          eq(schema.mcpTasks.subjectUserId, binding.userId),
          gt(schema.mcpTasks.expiresAt, now),
        ),
      )
      .limit(1);
    return row ?? null;
  },
  async findById(id) {
    const [row] = await db.select().from(schema.mcpTasks).where(eq(schema.mcpTasks.id, id)).limit(1);
    return row ?? null;
  },
  async updateWorking(id, patch, condition = {}) {
    const [row] = await db
      .update(schema.mcpTasks)
      .set(patch)
      .where(
        and(
          eq(schema.mcpTasks.id, id),
          eq(schema.mcpTasks.status, "working"),
          condition.uncommitted ? isNull(schema.mcpTasks.commitStartedAt) : undefined,
          condition.leaseExpiredBy ? lte(schema.mcpTasks.leaseExpiresAt, condition.leaseExpiredBy) : undefined,
        ),
      )
      .returning();
    return row ?? null;
  },
  async claimCommit(id, now, leaseExpiresAt) {
    const [row] = await db
      .update(schema.mcpTasks)
      .set({ commitStartedAt: now, leaseExpiresAt })
      .where(
        and(
          eq(schema.mcpTasks.id, id),
          eq(schema.mcpTasks.status, "working"),
          isNull(schema.mcpTasks.commitStartedAt),
          isNull(schema.mcpTasks.cancelRequestedAt),
          or(isNull(schema.mcpTasks.leaseExpiresAt), gt(schema.mcpTasks.leaseExpiresAt, now)),
        ),
      )
      .returning();
    return row ?? null;
  },
  async clearExpiredResults(organizationId, now) {
    await db
      .update(schema.mcpTasks)
      .set({ resultJson: null, errorJson: null })
      .where(
        and(
          eq(schema.mcpTasks.organizationId, organizationId),
          lt(schema.mcpTasks.expiresAt, now),
          or(isNotNull(schema.mcpTasks.resultJson), isNotNull(schema.mcpTasks.errorJson)),
        ),
      );
  },
};
