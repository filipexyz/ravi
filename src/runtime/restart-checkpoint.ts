import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { acquireSchemaFileLock, SchemaLockBusyError } from "../db/schema-lock.js";

/** Use a stable sidecar, never the replaceable intent inode. All critical
 * sections are synchronous and end before PM2, transport or database I/O. */
export function withRestartReasonLock<T>(file: string, operation: () => T, timeoutMs?: number): T {
  const lock = acquireSchemaFileLock(file + ".lock", timeoutMs);
  try {
    return operation();
  } finally {
    lock.release();
  }
}

/** A busy writer must not block the event loop or silently cancel recovery.
 * Retry acquisition only. Once consumption starts it must never run twice. */
export async function consumeRestartIntent<T>(file: string, consume: () => T): Promise<T> {
  const deadline = performance.now() + 15000;
  for (;;) {
    let acquired = false;
    try {
      return withRestartReasonLock(
        file,
        () => {
          acquired = true;
          return consume();
        },
        0,
      );
    } catch (error) {
      if (acquired || !(error instanceof SchemaLockBusyError) || performance.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

type RestartReasonFile = {
  reason?: string;
  sessionName?: string;
  restartEpoch?: string;
  createdAt?: number;
};

export function newRestartEpoch(createdAt = Date.now()): string {
  return `restart_${createdAt}_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
}

function readRestartReason(file: string): RestartReasonFile | null {
  let raw: string;
  try {
    raw = readFileSync(file, "utf-8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!raw) return null;
  try {
    return JSON.parse(raw) as RestartReasonFile;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { reason: raw };
  }
}

export function writeRestartIntent(
  file: string,
  reason: string,
  sessionName?: string,
  preserveExistingSession = false,
) {
  return withRestartReasonLock(file, () => {
    const existing = preserveExistingSession ? readRestartReason(file) : null;
    const existingSession = existing?.sessionName;
    const targetSession = sessionName ?? existingSession;
    const createdAt = existing?.createdAt ?? Date.now();
    const restartEpoch = existing?.restartEpoch ?? newRestartEpoch(createdAt);
    const payload = {
      reason,
      restartEpoch,
      createdAt,
      ...(targetSession ? { sessionName: targetSession } : {}),
    };
    writeFileSync(file, JSON.stringify(payload));
    return payload;
  });
}
