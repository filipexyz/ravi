/**
 * What the core keeps between turns for the prompt hooks (spec apps/hooks, "Cache e custo de token"), in memory only:
 *
 * - the answer cache the app asked for (`cache.scope`, `cache.ttlSec`): the same app, manifest, scope and person get the
 *   cached blocks without a call to the app until the time runs out. The scope says who may reuse an answer; when the
 *   turn cannot say who that is (no chat, no actor), nothing is cached rather than guessed;
 * - the ledger of what the live runtime already read: a block equal to the one delivered last turn, in the same live
 *   runtime and with no compaction since, goes as one line instead of the whole text.
 *
 * Both fall on an app update (the key carries the manifest hash), on `hooks on/off` (an epoch per app in this process and
 * the binding's switch-on time, read from the database, for the on/off made from another process) and on a daemon
 * restart. A turn never waits for any of this and never fails because of it.
 */
import { createHash } from "node:crypto";
import type { RaviAppManifestRecord } from "../types.js";
import type { AppPromptHookBlock, AppPromptHookCache, AppPromptHookCacheScope, AppPromptHookRequest } from "./types.js";

/** The most cached answers kept at once; the oldest goes first. */
export const APP_HOOK_CACHE_MAX_ENTRIES = 512;
/** The most sessions whose delivered blocks are remembered; the oldest goes first. */
export const APP_HOOK_LEDGER_MAX_SESSIONS = 512;

/** What a collapsed block is replaced by, so the model knows the earlier text still stands. */
export const APP_HOOK_UNCHANGED_NOTE = "(igual ao turno anterior)";

const epochs = new Map<string, number>();

/** Bumped when an app's hook is switched on or off: every cached answer and remembered block of that app stops counting. */
export function appHookEpoch(appId: string): number {
  return epochs.get(appId) ?? 0;
}

export function invalidateAppHookCache(appId: string): void {
  epochs.set(appId, appHookEpoch(appId) + 1);
  for (const key of [...answers.keys()]) {
    if (answers.get(key)?.appId === appId) answers.delete(key);
  }
  for (const key of [...declarations.keys()]) {
    if (key.startsWith(`${appId}\u0000`)) declarations.delete(key);
  }
}

/**
 * The app says what to cache in its own answer, so the core only knows the scope after the first call. It remembers the
 * last declaration per app and looks the answer up by it, under the manifest as it is now: after an update the
 * lookup misses (the key carries the manifest fingerprint) and the app is asked again. A later answer with another
 * scope replaces the declaration, and an answer with none removes it.
 */
const declarations = new Map<string, AppPromptHookCache>();

/** One declaration per app and agent: what an app says to one agent never decides the lookup of another. */
const declarationKey = (appId: string, agentId: string): string => `${appId}\u0000${agentId}`;

export function rememberCacheDeclaration(appId: string, agentId: string, cache: AppPromptHookCache | undefined): void {
  if (cache) declarations.set(declarationKey(appId, agentId), cache);
  else declarations.delete(declarationKey(appId, agentId));
}

export function cacheDeclarationOf(appId: string, agentId: string): AppPromptHookCache | undefined {
  return declarations.get(declarationKey(appId, agentId));
}

/** What identifies the app as it is now: an update changes the manifest, so the answers of the old one never serve. */
export function appManifestFingerprint(app: RaviAppManifestRecord): string {
  return createHash("sha256")
    .update(JSON.stringify([app.version ?? null, app.manifest ?? null]), "utf8")
    .digest("hex")
    .slice(0, 16);
}

/**
 * Who may reuse a cached answer for this scope, or null when the turn cannot say. `turn` is never cached. The
 * operator flag is part of the key: an app may answer an operator and a contact differently.
 */
export function cacheScopeValue(
  scope: AppPromptHookCacheScope,
  request: AppPromptHookRequest,
  sessionName: string,
): string | null {
  switch (scope) {
    case "turn":
      return null;
    case "session":
      return sessionName ? `session:${sessionName}` : null;
    case "chat": {
      const chat = request.chat?.canonicalId ?? request.chat?.id ?? null;
      return chat ? `chat:${chat}` : null;
    }
    case "actor": {
      const actor = request.actor.contactId ?? request.actor.agentId ?? null;
      return actor ? `actor:${request.actor.type}:${actor}` : null;
    }
    case "agent":
      return `agent:${request.agent.id}`;
  }
}

/**
 * The key of a cached answer. Two things in it do not depend on this process's memory:
 * - the agent: the request carries the agent's id, so an app may answer each agent differently; whatever the scope,
 *   an answer built for one agent never serves another;
 * - the binding stamp (when the hook was switched on, from the database): a `hooks off` and `hooks on` made from a
 *   terminal runs in another process than the daemon that holds this cache, so the memory epoch alone would not see
 *   it. A new stamp is a new key.
 */
export function answerCacheKey(input: {
  appId: string;
  agentId: string;
  bindingStamp: string;
  fingerprint: string;
  scope: AppPromptHookCacheScope;
  scopeValue: string;
  operator: boolean;
}): string {
  return [
    input.appId,
    input.agentId,
    input.bindingStamp,
    input.fingerprint,
    appHookEpoch(input.appId),
    "prompt",
    input.scope,
    input.scopeValue,
    input.operator ? "operator" : "person",
  ].join("\u0000");
}

interface CachedAnswer {
  readonly appId: string;
  readonly blocks: readonly AppPromptHookBlock[];
  readonly expiresAt: number;
}

const answers = new Map<string, CachedAnswer>();

export function readCachedAnswer(key: string, now: number): readonly AppPromptHookBlock[] | undefined {
  const entry = answers.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    answers.delete(key);
    return undefined;
  }
  return entry.blocks;
}

export function storeCachedAnswer(
  key: string,
  appId: string,
  blocks: readonly AppPromptHookBlock[],
  ttlSec: number,
  now: number,
): void {
  answers.delete(key);
  answers.set(key, { appId, blocks, expiresAt: now + ttlSec * 1000 });
  while (answers.size > APP_HOOK_CACHE_MAX_ENTRIES) {
    const oldest = answers.keys().next().value;
    if (oldest === undefined) break;
    answers.delete(oldest);
  }
}

/** The live runtime a turn is about to reach: who it is and how many compactions it has been through. */
export interface AppHookContinuity {
  readonly runKey: string;
  readonly compactionEpoch: number;
}

interface LedgerEntry {
  readonly runKey: string;
  readonly compactionEpoch: number;
  /** `<app>/<block>` -> sha256 and the app epoch it was delivered under. */
  readonly blocks: ReadonlyMap<string, { sha256: string; epoch: number; stamp: string }>;
}

const ledger = new Map<string, LedgerEntry>();

export interface LedgerBlock {
  readonly key: string;
  readonly appId: string;
  readonly sha256: string;
  /** When the hook was switched on (from the database): a hook switched off and on again starts from nothing. */
  readonly stamp: string;
}

/**
 * Which of this turn's blocks the live runtime already read, and what to remember for the next turn. With no live
 * runtime (it starts, resumes cold, or was replaced) nothing is collapsed and nothing is remembered: the first turn
 * that reaches a live runtime sends the blocks whole, and only the next one may collapse them. A compaction changes
 * the epoch, so the turn after it sends everything whole again.
 */
export function collapseDeliveredBlocks(
  sessionName: string,
  continuity: AppHookContinuity | null,
  blocks: readonly LedgerBlock[],
): Set<string> {
  const collapsed = new Set<string>();
  if (!continuity) {
    ledger.delete(sessionName);
    return collapsed;
  }
  const previous = ledger.get(sessionName);
  const sameRuntime =
    previous !== undefined &&
    previous.runKey === continuity.runKey &&
    previous.compactionEpoch === continuity.compactionEpoch;
  const next = new Map<string, { sha256: string; epoch: number; stamp: string }>();
  for (const block of blocks) {
    const epoch = appHookEpoch(block.appId);
    const seen = sameRuntime ? previous.blocks.get(block.key) : undefined;
    if (seen && seen.sha256 === block.sha256 && seen.epoch === epoch && seen.stamp === block.stamp) {
      collapsed.add(block.key);
    }
    next.set(block.key, { sha256: block.sha256, epoch, stamp: block.stamp });
  }
  ledger.delete(sessionName);
  ledger.set(sessionName, { runKey: continuity.runKey, compactionEpoch: continuity.compactionEpoch, blocks: next });
  while (ledger.size > APP_HOOK_LEDGER_MAX_SESSIONS) {
    const oldest = ledger.keys().next().value;
    if (oldest === undefined) break;
    ledger.delete(oldest);
  }
  return collapsed;
}

/** Forgets everything; for the tests. */
export function resetAppHookCaches(): void {
  answers.clear();
  ledger.clear();
  epochs.clear();
  declarations.clear();
}
