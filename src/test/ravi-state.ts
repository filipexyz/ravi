import { mkdirSync, mkdtempSync, rmdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { close as closeChatDb } from "../db.js";
import { closeContacts } from "../contacts.js";
import { closeSessionAdapterStore } from "../adapters/adapter-db.js";
import { closeDevinDb } from "../devin/store.js";
import { closeVoiceDb } from "../voice/store.js";
import { closeKnowledgeDb } from "../knowledge/store/db.js";
import { closeRouterDb } from "../router/router-db.js";
import { closeSessionStore } from "../router/sessions.js";
import { closeSessionGoalStore } from "../runtime/session-goals.js";
import { RAVI_RUNTIME_CONTEXT_ENV_KEYS } from "./review-context.js";

const RAVI_STATE_LOCK_DIR = join(tmpdir(), "ravi-test-state.lock");
const RAVI_STATE_LOCK_RETRY_MS = 10;
const RAVI_STATE_LOCK_STALE_MS = 60_000;
const RAVI_STATE_LOCK_TIMEOUT_MS = 120_000;
const pendingStateDirs = new Set<string>();
let pendingStateCleanupRegistered = false;
let activeState: { dir: string; owner: string } | undefined;
let previousAuditSuppression: string | undefined;
let previousStateDir: string | undefined;

export { RAVI_RUNTIME_CONTEXT_ENV_KEYS };

/**
 * Clears the variables a running turn exports to its children (the actor, the chat, the context key...) and returns the
 * function that puts them back. A test that derives what a turn is issued must not read the turn that is running it.
 */
export function clearInheritedRuntimeContextEnv(): () => void {
  const saved = new Map<string, string>();
  for (const key of RAVI_RUNTIME_CONTEXT_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) saved.set(key, value);
    delete process.env[key];
  }
  return () => {
    for (const key of RAVI_RUNTIME_CONTEXT_ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

async function acquireRaviStateLock(): Promise<string> {
  const deadline = Date.now() + RAVI_STATE_LOCK_TIMEOUT_MS;

  while (true) {
    try {
      mkdirSync(RAVI_STATE_LOCK_DIR);
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code !== "EEXIST") {
        throw error;
      }

      try {
        const stats = statSync(RAVI_STATE_LOCK_DIR);
        if (Date.now() - stats.mtimeMs > RAVI_STATE_LOCK_STALE_MS) {
          rmSync(RAVI_STATE_LOCK_DIR, { recursive: true, force: true });
          continue;
        }
      } catch {
        // The lock may have been released between stat attempts.
      }

      if (Date.now() >= deadline) {
        throw new Error("Timed out waiting for isolated Ravi state lock");
      }

      await new Promise((resolve) => setTimeout(resolve, RAVI_STATE_LOCK_RETRY_MS));
      continue;
    }
    try {
      return mkdtempSync(join(RAVI_STATE_LOCK_DIR, "owner-"));
    } catch (error) {
      removeEmptyLockDirectory();
      throw error;
    }
  }
}

function removeEmptyLockDirectory(): void {
  try {
    rmdirSync(RAVI_STATE_LOCK_DIR);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTEMPTY") throw error;
  }
}

function releaseRaviStateLock(owner: string): void {
  // A stale lock may have been replaced while the fixture was running.
  try {
    rmdirSync(owner);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  removeEmptyLockDirectory();
}

function flushPendingStateDirs(): void {
  for (const dir of pendingStateDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort: on Windows bun:sqlite can keep WAL-mode db files locked
      // beyond close() (oven-sh/bun#25964); the OS temp dir absorbs leftovers.
    }
  }
  pendingStateDirs.clear();
}

function ensurePendingStateCleanup(): void {
  if (pendingStateCleanupRegistered) {
    return;
  }

  pendingStateCleanupRegistered = true;
  process.once("exit", flushPendingStateDirs);
}

function closeStateDatabases(): void {
  closeChatDb();
  closeContacts();
  closeDevinDb();
  closeVoiceDb();
  closeKnowledgeDb();
  closeSessionAdapterStore();
  closeSessionStore();
  closeSessionGoalStore();
  closeRouterDb();
}

export async function createIsolatedRaviState(prefix = "ravi-test-"): Promise<string> {
  // A failed acquisition owns nothing. Only unwind after mkdir succeeded.
  const owner = await acquireRaviStateLock();
  previousStateDir = process.env.RAVI_STATE_DIR;
  previousAuditSuppression = process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
  try {
    closeStateDatabases();
    const stateDir = mkdtempSync(join(tmpdir(), prefix));
    pendingStateDirs.add(stateDir);
    ensurePendingStateCleanup();
    process.env.RAVI_STATE_DIR = stateDir;
    process.env.RAVI_SUPPRESS_AUDIT_EVENTS = "1";
    activeState = { dir: stateDir, owner };
    return stateDir;
  } catch (error) {
    restoreStateEnvironment();
    releaseRaviStateLock(owner);
    throw error;
  }
}

export function withoutRaviRuntimeContextEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const cleanEnv: NodeJS.ProcessEnv = { ...env };
  for (const key of RAVI_RUNTIME_CONTEXT_ENV_KEYS) {
    delete cleanEnv[key];
  }
  return cleanEnv;
}

const RAVI_STATE_RM_ATTEMPTS = 20;
const RAVI_STATE_RM_RETRY_MS = 25;

// Test helpers always run under the bun runtime, but Biome lints with
// browser/Node globals only — declare the one Bun API we use.
declare const Bun: { gc(force?: boolean): void };

/**
 * Windows keeps memory-mapped SQLite WAL/SHM handles alive until the closed
 * database wrappers are garbage collected, so `rmSync` right after close fails
 * with EBUSY. Force a collection and retry briefly; if the dir is still locked
 * it stays queued in `pendingStateDirs` for the process-exit sweep instead of
 * failing the test in `afterEach`.
 */
async function removeStateDir(stateDir: string): Promise<boolean> {
  for (let attempt = 0; attempt < RAVI_STATE_RM_ATTEMPTS; attempt++) {
    try {
      Bun.gc(true);
      rmSync(stateDir, { recursive: true, force: true });
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EBUSY" && code !== "EPERM" && code !== "ENOTEMPTY") {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, RAVI_STATE_RM_RETRY_MS));
    }
  }
  return false;
}

function restoreStateEnvironment(): void {
  // A suite/launcher may already have a sandbox. Unsetting this variable would
  // send the next DB consumer to ~/.ravi, including its automatic migrations.
  if (previousStateDir === undefined) {
    delete process.env.RAVI_STATE_DIR;
  } else {
    process.env.RAVI_STATE_DIR = previousStateDir;
  }
  previousStateDir = undefined;
  if (previousAuditSuppression === undefined) {
    delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
  } else {
    process.env.RAVI_SUPPRESS_AUDIT_EVENTS = previousAuditSuppression;
  }
  previousAuditSuppression = undefined;
}

export async function cleanupIsolatedRaviState(stateDir?: string | null): Promise<void> {
  if (!stateDir || stateDir !== activeState?.dir) return;
  const { owner } = activeState;
  activeState = undefined;
  try {
    closeStateDatabases();
  } finally {
    restoreStateEnvironment();
    try {
      if (await removeStateDir(stateDir)) pendingStateDirs.delete(stateDir);
    } finally {
      releaseRaviStateLock(owner);
    }
  }
}
