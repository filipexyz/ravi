// Internal capability supplied by the host. Never deserialize a transport or a grant from task input.
import { createHash, randomUUID } from "node:crypto";
import { getDb } from "../router/router-db.js";
import { resolveRequesterContext } from "../runtime/delegated-requester.js";
import { isDelegatedRequesterFresh } from "../runtime/thread-requester.js";
import type { TaskRecord } from "./types.js";

export interface PublicVersionDiff {
  base: string;
  head: string;
  line: number;
  before: string;
  after: string;
}

export interface VmEnvelope {
  key: string;
  digest: string;
  input: PublicVersionDiff;
}

export interface VmReceipt {
  key: string;
  digest: string;
  runId: string;
  outcome: "changed" | "unchanged" | "failed";
}

export interface VmDispatch {
  executor: "vm";
  input: PublicVersionDiff;
  /** Local policy. Check the verified requester, permitted public digest, destination,
   * current pause state and zero marginal cost. Return null on any unknown. */
  authorize: (
    task: TaskRecord,
    digest: string,
  ) => {
    requester: string;
    authority: string;
    destination: string;
  } | null;
  transport: {
    submit(envelope: VmEnvelope): Promise<VmReceipt>;
    observe(key: string): Promise<VmReceipt | null>;
  };
}

function journal() {
  const db = getDb();
  db.exec(`CREATE TABLE IF NOT EXISTS task_vm_attempts (
    task_id TEXT PRIMARY KEY, attempt_key TEXT UNIQUE NOT NULL, binding TEXT NOT NULL,
    digest TEXT NOT NULL, receipt TEXT
  )`);
  return db;
}

function attempt(taskId: string) {
  return journal().query("SELECT * FROM task_vm_attempts WHERE task_id = ?").get(taskId) as {
    attempt_key: string;
    binding: string;
    digest: string;
    receipt: string | null;
  } | null;
}

/** Another executor (VM or cloud) owns the task. Local start paths may skip it. */
export class TaskDelegatedError extends Error {
  override readonly name = "TaskDelegatedError";
}

export function assertNoVmAttempt(taskId: string) {
  const db = getDb();
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_vm_attempts'").get()) return;
  if (db.query("SELECT 1 FROM task_vm_attempts WHERE task_id=?").get(taskId))
    throw new TaskDelegatedError("Task already delegated to VM. Reconcile that attempt before local or cloud work.");
}

// Reconstruct the wire object. In particular, never spread task fields or arbitrary nested input.
function versionDiff(input: PublicVersionDiff): PublicVersionDiff {
  const { base, head, line, before, after } = input;
  if (
    ![base, head].every((v) => typeof v === "string" && /^[a-f0-9]{40}$/.test(v)) ||
    !Number.isSafeInteger(line) ||
    line < 1 ||
    line > 1000000 ||
    ![before, after].every((v) => typeof v === "string" && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(v))
  ) {
    throw new Error("Invalid public version diff");
  }
  return { base, head, line, before, after };
}

function hash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** One immutable attempt per pilot task. A lost submit response permits observation only. */
export async function dispatchVmAttempt(
  dispatch: VmDispatch,
  readReadyTask: () => TaskRecord,
  finish: (receipt: VmReceipt) => void,
) {
  const input = Object.freeze(versionDiff(dispatch.input));
  const digest = hash(input);
  const db = journal();
  const bindingFor = (task: TaskRecord) => {
    const row = db.query("SELECT requester_context_id FROM tasks WHERE id=?").get(task.id) as {
      requester_context_id: string | null;
    };
    const requester = row.requester_context_id ? resolveRequesterContext(row.requester_context_id) : null;
    if (!requester || !isDelegatedRequesterFresh(requester)) throw new Error("Missing or revoked VM requester");
    const grant = dispatch.authorize(task, digest);
    if (!grant?.authority?.trim() || grant.requester !== requester.contactId || !grant.destination?.trim()) {
      throw new Error("VM delegation requires current authorization");
    }
    // Bind the work and its scope, not bookkeeping: a comment or progress touch
    // changes updatedAt and must not strand an uncertain attempt.
    const work = {
      id: task.id,
      title: task.title,
      instructions: task.instructions,
      profileId: task.profileId ?? null,
      worktree: task.worktree ?? null,
    };
    return hash([work, requester.originContextId, grant.requester, grant.authority, grant.destination, digest]);
  };
  const { taskId, key, binding, first } = db
    .transaction(() => {
      const task = readReadyTask();
      const binding = bindingFor(task);
      const current = attempt(task.id);
      if (current && current.binding !== binding) throw new Error("VM attempt binding changed");
      const key = current?.attempt_key ?? randomUUID();
      if (!current)
        db.query("INSERT INTO task_vm_attempts(task_id,attempt_key,binding,digest) VALUES(?,?,?,?)").run(
          task.id,
          key,
          binding,
          digest,
        );
      return { taskId: task.id, key, binding, first: !current };
    })
    .immediate();
  const reply = first ? await dispatch.transport.submit({ key, digest, input }) : await dispatch.transport.observe(key);
  if (!reply) throw new Error("VM start uncertain. Observe the same attempt.");
  const { runId, outcome } = reply;
  if (
    reply.key !== key ||
    reply.digest !== digest ||
    typeof runId !== "string" ||
    !/^[a-zA-Z0-9_-]{1,96}$/.test(runId) ||
    (outcome !== "failed" && outcome !== (input.before === input.after ? "unchanged" : "changed"))
  ) {
    throw new Error("Invalid VM receipt");
  }
  const receipt = { key, digest, runId, outcome };
  return db
    .transaction(() => {
      if (bindingFor(readReadyTask()) !== binding) throw new Error("VM attempt binding changed");
      // readReadyTask refuses a terminal task, and the receipt commits with the
      // terminal transition, so the attempt still has no receipt here.
      const recorded = db
        .query("UPDATE task_vm_attempts SET receipt=? WHERE task_id=? AND attempt_key=? AND receipt IS NULL")
        .run(JSON.stringify(receipt), taskId, key);
      if (recorded.changes !== 1) throw new Error("VM receipt was not recorded for this attempt");
      finish(receipt);
      return receipt;
    })
    .immediate();
}
