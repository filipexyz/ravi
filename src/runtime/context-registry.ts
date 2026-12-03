import { randomBytes } from "node:crypto";
import { bridgeContextLive } from "../bridge/authority.js";
import {
  dbCreateContext,
  dbGetContext,
  dbGetContextByKey,
  dbGetContextByKeyReadOnly,
  dbListContexts,
  dbTouchContext,
  dbUpdateContextMetadata,
  dbRevokeContextCascade,
  type ContextCapability,
  type ContextRecord,
  type ContextSource,
  type RevokeContextResult,
} from "../router/router-db.js";
import { canWithCapabilityContext, materializeSubjectCapabilities } from "../permissions/provider-runtime.js";
import { TURN_SCOPED_AUTHORITY_KIND } from "../permissions/delegation.js";
import { isRuntimeContextLive } from "./context-liveness.js";
import { isJobContinuationContext } from "./job-continuation-meta.js";
import {
  capabilityNotGrantedByParentError,
  delegatedAgentIdRequiredError,
  delegatedSessionActorRequiresSessionError,
  delegatedSessionActorUnavailableError,
  delegatedSessionBindingsMustBePairedError,
  identityDelegationRequiresAdminError,
} from "./context-errors.js";

export const RAVI_CONTEXT_KEY_ENV = "RAVI_CONTEXT_KEY";
/**
 * Legacy kind for the per-session authority slot that `turn-runtime` now owns.
 * Kept so rows written before the agent-identity cutover are still reclaimed;
 * see the live authority-root inventory in `ravi doctor`.
 */
export const LEGACY_AGENT_RUNTIME_CONTEXT_KIND = "agent-runtime";
export const DEFAULT_CONTEXT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_DERIVED_CONTEXT_TTL_MS = 60 * 60 * 1000;
export const DEFAULT_BOOTSTRAP_CONTEXT_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const ADMIN_BOOTSTRAP_KIND = "admin-bootstrap";
export const ADMIN_BOOTSTRAP_AGENT_ID = "bootstrap";

export interface CreateRuntimeContextInput {
  kind?: string;
  agentId?: string;
  sessionKey?: string;
  sessionName?: string;
  source?: ContextSource;
  capabilities?: ContextCapability[];
  metadata?: Record<string, unknown>;
  ttlMs?: number;
  expiresAt?: number;
  /** Override generated contextId. Used by the bootstrap CLI for --from-env imports. */
  contextId?: string;
  /** Override generated contextKey (rctx_*). Used by the bootstrap CLI for --from-env imports. */
  contextKey?: string;
}

export interface IssueRuntimeContextInput {
  parent: ContextRecord;
  cliName: string;
  kind?: string;
  capabilities?: ContextCapability[];
  metadata?: Record<string, unknown>;
  ttlMs?: number;
  inheritCapabilities?: boolean;
  /**
   * Explicit identity delegation for a service issuer. This is intentionally
   * admin-only: ordinary child contexts always inherit the parent identity.
   */
  identity?: {
    agentId: string;
    sessionKey?: string;
    sessionName?: string;
    /**
     * Project the verified human actor of the target session's live turn onto
     * the child. Only a runtime-issued `turn-runtime` context whose actor is a
     * resolved contact qualifies; otherwise issuance fails closed. The child
     * never outlives that turn.
     */
    projectSessionActor?: boolean;
  };
}

export function createRuntimeContext(input: CreateRuntimeContextInput): ContextRecord {
  const now = Date.now();
  return dbCreateContext({
    contextId: input.contextId ?? generateOpaqueToken("ctx"),
    contextKey: input.contextKey ?? generateOpaqueToken("rctx"),
    kind: input.kind ?? "runtime",
    agentId: input.agentId,
    sessionKey: input.sessionKey,
    sessionName: input.sessionName,
    source: input.source,
    capabilities: dedupeCapabilities(input.capabilities ?? []),
    metadata: input.metadata,
    createdAt: now,
    expiresAt: input.expiresAt ?? (input.ttlMs === 0 ? undefined : now + (input.ttlMs ?? DEFAULT_CONTEXT_TTL_MS)),
  });
}

/**
 * Authority kinds that occupy a single runtime session slot.
 *
 * Only one of these may be live per session: turn-scoped authority is issued per
 * turn and each turn supersedes the previous one. Anything still live for the
 * session is therefore stale by definition.
 */
function sessionSlotAuthorityKinds(): string[] {
  // Resolved per call instead of at module scope: this module already sits in an
  // import cycle with the permission runtime, so the constant is read lazily.
  return [TURN_SCOPED_AUTHORITY_KIND, LEGACY_AGENT_RUNTIME_CONTEXT_KIND];
}

/**
 * Revoke every live authority context bound to a runtime session.
 *
 * Used by every path that hands the session's authority slot back: turn abort,
 * provider-policy recovery, prompt-too-long reset, context-window recovery and
 * explicit session resets. Cascading cleanup also owns still-live derived
 * credentials whose turn root already completed; no history scan is needed.
 * Ordinary launch reclamation (`cascade: false`) preserves their independent TTLs.
 */
export function revokeAgentRuntimeContextsForSession(
  sessionKey: string,
  options: RevokeRuntimeContextOptions = {},
): RevokeContextResult[] {
  const now = Date.now();
  const slotKinds = sessionSlotAuthorityKinds();
  const contexts = dbListContexts({ sessionKey, includeInactive: false }).filter(
    (context) =>
      isContextLive(context, now) &&
      (slotKinds.includes(context.kind) ||
        (options.cascade !== false && typeof context.metadata?.parentContextId === "string")),
  );
  const liveContextIds = new Set(contexts.map((context) => context.contextId));
  const roots = contexts.filter((context) => {
    const parentContextId = context.metadata?.parentContextId;
    return typeof parentContextId !== "string" || !liveContextIds.has(parentContextId);
  });

  const targets = options.cascade === false ? contexts : roots;
  return targets.map((ctx) =>
    revokeRuntimeContext(ctx.contextId, {
      cascade: options.cascade,
      reason: options.reason ?? "session_context_reset",
      revokedAt: options.revokedAt,
    }),
  );
}

/**
 * Revoke every live authority snapshot issued for an agent.
 *
 * Runtime capabilities are immutable snapshots. Changing an agent's stored
 * permission profile without revoking those snapshots leaves the old
 * authority usable until expiry or the next turn rotation. Permission
 * mutations call this helper so reductions take effect immediately and
 * expansions only appear in a newly issued context.
 */
export function revokeLiveRuntimeContextsForAgent(
  agentId: string,
  options: RevokeRuntimeContextOptions = {},
): RevokeContextResult[] {
  const contexts = dbListContexts({ agentId, includeInactive: false }).filter(
    (context) => !context.metadata?.bridgeTurnId,
  );
  const liveContextIds = new Set(contexts.map((context) => context.contextId));
  const roots = contexts.filter((context) => {
    const parentContextId = context.metadata?.parentContextId;
    return typeof parentContextId !== "string" || !liveContextIds.has(parentContextId);
  });

  return roots.map((context) =>
    revokeRuntimeContext(context.contextId, {
      cascade: options.cascade,
      reason: options.reason ?? "agent_permissions_changed",
      revokedAt: options.revokedAt,
    }),
  );
}

/**
 * Revoke live authority snapshots whose user overlay used one contact grant.
 *
 * `grantRef` is the `<profile>@<scope>` entry recorded in `userOverlayGrants`.
 * Like agent permission reductions, a revoked grant must stop authorizing
 * immediately instead of lasting until the turn ends.
 */
export function revokeLiveRuntimeContextsForContactGrant(
  contactId: string,
  grantRef: string,
  options: RevokeRuntimeContextOptions = {},
): RevokeContextResult[] {
  const actorPrincipal = `contact:${contactId}`;
  const contexts = dbListContexts({ includeInactive: false }).filter((context) => {
    const grants = context.metadata?.userOverlayGrants;
    // The grants' owner is the actor of a chat turn, and `userOverlayContact` of a cron run, whose
    // actor is the job (`automation:cron:<id>`) while it runs under its owner's overlay.
    const owner =
      context.metadata?.actorPrincipal === actorPrincipal || context.metadata?.userOverlayContact === actorPrincipal;
    return owner && Array.isArray(grants) && grants.includes(grantRef);
  });
  const matchingIds = new Set(contexts.map((context) => context.contextId));
  const roots = contexts.filter((context) => {
    const parentContextId = context.metadata?.parentContextId;
    return typeof parentContextId !== "string" || !matchingIds.has(parentContextId);
  });

  return roots.map((context) =>
    revokeRuntimeContext(context.contextId, {
      cascade: options.cascade,
      reason: options.reason ?? "contact_grant_revoked",
      revokedAt: options.revokedAt,
    }),
  );
}

/** A definition is shared by every holder; narrowing it invalidates all of its snapshots. */
export function revokeLiveRuntimeContextsForPermissionProfile(profile: string): RevokeContextResult[] {
  // Turn rotation can leave issued children alive after their root is revoked.
  // Retain historical lineage while finding every still-live dependent.
  const all = dbListContexts({ includeInactive: true });
  const contexts = all.filter((context) => {
    const grants = context.metadata?.userOverlayGrants;
    return (
      (Array.isArray(grants) && grants.some((grant) => typeof grant === "string" && grant.startsWith(`${profile}@`))) ||
      context.capabilities.some(
        ({ source }) =>
          source?.match(/^contact-policy:contact:[^:]+:tag:(.+)$/)?.[1] === profile ||
          source?.match(/^contact-policy:contact:[^:]+:chat:[^:]+:profile:(.+)$/)?.[1] === profile,
      )
    );
  });
  const matchingIds = new Set(contexts.map((context) => context.contextId));
  const dependents = new Map<string, string[]>();
  for (const context of all) {
    const turnOrigin = context.metadata?.turnOrigin;
    const relayCaller =
      context.metadata?.relayNarrowing === true && turnOrigin && typeof turnOrigin === "object"
        ? (turnOrigin as Record<string, unknown>).callerContextId
        : undefined;
    for (const parent of [
      context.metadata?.parentContextId,
      readActorProjectionSourceContextId(context.metadata),
      relayCaller,
    ]) {
      if (typeof parent !== "string") continue;
      const children = dependents.get(parent) ?? [];
      children.push(context.contextId);
      dependents.set(parent, children);
    }
  }
  const queue = [...matchingIds];
  for (let index = 0; index < queue.length; index++) {
    for (const child of dependents.get(queue[index]!) ?? []) {
      if (matchingIds.has(child)) continue;
      matchingIds.add(child);
      queue.push(child);
    }
  }
  const now = Date.now();
  // Historical callers remain available for queued relays after ordinary turn
  // rotation. Mark this authority withdrawal separately so they cannot lend the
  // removed capabilities to a new relay after the profile update commits.
  for (const context of all) {
    if (!matchingIds.has(context.contextId)) continue;
    dbUpdateContextMetadata(context.contextId, { ...context.metadata, permissionProfileRevokedAt: now });
  }
  const live = all.filter((context) => matchingIds.has(context.contextId) && isContextLive(context, now));
  const liveIds = new Set(live.map((context) => context.contextId));
  return live
    .filter((context) => {
      const parent = context.metadata?.parentContextId;
      return typeof parent !== "string" || !liveIds.has(parent);
    })
    .map((context) => revokeRuntimeContext(context.contextId, { reason: "permission_profile_reduced" }));
}

export function snapshotAgentCapabilities(agentId: string): ContextCapability[] {
  return dedupeCapabilities(materializeSubjectCapabilities("agent", agentId));
}

export function resolveRuntimeContext(
  contextKey: string,
  options?: {
    touch?: boolean;
    readOnly?: boolean;
    /**
     * A turn context held for a running detached job (`jobs/continuation.ts`)
     * resolves only for callers that run it through the CLI command gate (the
     * gateway and the local CLI). Everyone else gets `null`, as if revoked.
     */
    allowJobContinuation?: boolean;
  },
): ContextRecord | null {
  const record = options?.readOnly ? dbGetContextByKeyReadOnly(contextKey) : dbGetContextByKey(contextKey);
  if (!record) return null;
  if (!bridgeContextLive(record.metadata)) return null;
  if (record.revokedAt && record.revokedAt <= Date.now()) return null;
  if (record.expiresAt && record.expiresAt <= Date.now()) return null;
  if (!options?.allowJobContinuation && isJobContinuationContext(record)) return null;

  if (!options?.readOnly && options?.touch !== false) {
    const lastUsedAt = Date.now();
    dbTouchContext(record.contextId, lastUsedAt);
    record.lastUsedAt = lastUsedAt;
  }

  return record;
}

/**
 * Same liveness rules as `resolveRuntimeContext`, for a record the caller
 * already holds by id. The registry keeps only key hashes, so a record read by
 * id can no longer be re-resolved through its key.
 */
export function resolveRuntimeContextById(contextId: string): ContextRecord | null {
  const record = dbGetContext(contextId);
  if (!record) return null;
  if (!bridgeContextLive(record.metadata)) return null;
  if (record.revokedAt && record.revokedAt <= Date.now()) return null;
  if (record.expiresAt && record.expiresAt <= Date.now()) return null;
  if (isJobContinuationContext(record)) return null;
  return record;
}

export function resolveRuntimeContextOrThrow(
  contextKey: string,
  options?: { touch?: boolean; readOnly?: boolean },
): ContextRecord {
  const record = options?.readOnly ? dbGetContextByKeyReadOnly(contextKey) : dbGetContextByKey(contextKey);
  if (!record) {
    throw new Error("Context not found");
  }
  if (!bridgeContextLive(record.metadata)) throw new Error("Bridge context revoked or expired");
  if (record.revokedAt && record.revokedAt <= Date.now()) {
    throw new Error("Context revoked");
  }
  if (record.expiresAt && record.expiresAt <= Date.now()) {
    throw new Error("Context expired");
  }
  if (isJobContinuationContext(record)) throw new Error("Context revoked");

  if (!options?.readOnly && options?.touch !== false) {
    const lastUsedAt = Date.now();
    dbTouchContext(record.contextId, lastUsedAt);
    record.lastUsedAt = lastUsedAt;
  }

  return record;
}

export function getRuntimeContextFromEnv(env: NodeJS.ProcessEnv = process.env): ContextRecord | undefined {
  const key = env[RAVI_CONTEXT_KEY_ENV];
  if (!key) return undefined;
  return resolveRuntimeContext(key) ?? undefined;
}

export function issueRuntimeContext(input: IssueRuntimeContextInput): ContextRecord {
  const now = Date.now();
  if (!isRuntimeContextLive(input.parent, now)) {
    throw new Error(`Parent context ${input.parent.contextId} is revoked or expired`);
  }
  if (input.parent.metadata?.bridgeTurnId && (input.identity || input.kind === "turn-runtime"))
    throw new Error("Bridge children cannot replace their session identity or become a root turn");
  const delegatedIdentity = input.identity ? resolveDelegatedIdentity(input.parent, input.identity) : undefined;
  const sessionActor =
    delegatedIdentity && input.identity?.projectSessionActor
      ? resolveDelegatedSessionActor(delegatedIdentity, now)
      : undefined;
  const identity = delegatedIdentity ?? {
    agentId: input.parent.agentId,
    sessionKey: input.parent.sessionKey,
    sessionName: input.parent.sessionName,
  };
  const requestedCapabilities = dedupeCapabilities([
    ...(input.inheritCapabilities ? input.parent.capabilities : []),
    ...(input.capabilities ?? []),
  ]);

  for (const capability of requestedCapabilities) {
    if (!canWithCapabilityContext(input.parent, capability.permission, capability.objectType, capability.objectId)) {
      throw capabilityNotGrantedByParentError(capability);
    }
  }
  const limits = inheritedTurnLimits(input.parent);

  return createRuntimeContext({
    kind: input.kind ?? "cli-runtime",
    agentId: identity.agentId,
    sessionKey: identity.sessionKey,
    sessionName: identity.sessionName,
    source: input.identity ? undefined : input.parent.source,
    capabilities: dedupeCapabilities([...requestedCapabilities, ...limits.capabilities]),
    metadata: buildDerivedContextMetadata(
      input.parent,
      input.cliName,
      input.metadata,
      input.inheritCapabilities,
      now,
      delegatedIdentity,
      sessionActor?.metadata,
    ),
    expiresAt: capExpiresAt(
      resolveChildExpiresAt(input.parent.expiresAt, input.ttlMs, now),
      sessionActor?.source.expiresAt,
    ),
  });
}

export interface RevokeRuntimeContextOptions {
  cascade?: boolean;
  reason?: string;
  revokedAt?: number;
}

export function revokeRuntimeContext(
  contextId: string,
  options: RevokeRuntimeContextOptions = {},
): RevokeContextResult {
  const result = dbRevokeContextCascade(contextId, {
    revokedAt: options.revokedAt,
    cascade: options.cascade,
    reason: options.reason,
  });
  // Independent of `cascade`: a projection borrows the source turn's actor, so
  // it can never outlive that turn, even when lineage descendants are kept.
  revokeDependentActorProjections(result, options);
  return result;
}

/**
 * Revoke what hangs off a context without revoking the context itself: its
 * actor projections always, its lineage descendants when `cascade`. Used when a
 * turn ends while a detached job it registered still runs: the turn context is
 * held for the job (`jobs/continuation.ts`), but nothing that borrowed the
 * turn's authority outlives the turn.
 */
export function revokeRuntimeContextDependents(
  contextId: string,
  options: RevokeRuntimeContextOptions = {},
): ContextRecord[] {
  const root = dbGetContext(contextId);
  if (!root) return [];
  const revoked: ContextRecord[] = [];
  if (options.cascade) {
    const children = dbListContexts({ includeInactive: false }).filter(
      (ctx) => ctx.metadata?.parentContextId === contextId && ctx.contextId !== contextId,
    );
    for (const child of children) {
      if (dbGetContext(child.contextId)?.revokedAt) continue;
      const nested = revokeRuntimeContext(child.contextId, { ...options, cascade: true });
      revoked.push(nested.context, ...nested.cascaded);
    }
  }
  const result: RevokeContextResult = { context: root, cascaded: [], revokedAt: options.revokedAt ?? Date.now() };
  revokeDependentActorProjections(result, options);
  revoked.push(...result.cascaded);
  return revoked;
}

/**
 * A child that projects a delegated session's actor depends on that session's
 * turn context as well as on its issuing parent: revoking the turn (or any of
 * its ancestors) must revoke the projection too, not leave it live until TTL.
 */
function revokeDependentActorProjections(result: RevokeContextResult, options: RevokeRuntimeContextOptions): void {
  const revokedIds = new Set([result.context.contextId, ...result.cascaded.map((ctx) => ctx.contextId)]);
  const dependents = dbListContexts({ includeInactive: false }).filter((ctx) => {
    const sourceContextId = readActorProjectionSourceContextId(ctx.metadata);
    return sourceContextId !== null && revokedIds.has(sourceContextId) && !revokedIds.has(ctx.contextId);
  });
  for (const dependent of dependents) {
    if (dbGetContext(dependent.contextId)?.revokedAt) continue;
    const nested = revokeRuntimeContext(dependent.contextId, {
      ...options,
      reason: options.reason ?? "actor_projection_source_revoked",
    });
    result.cascaded.push(nested.context, ...nested.cascaded);
  }
}

function readActorProjectionSourceContextId(metadata: Record<string, unknown> | undefined): string | null {
  const projection = metadata?.actorProjection;
  if (!projection || typeof projection !== "object" || Array.isArray(projection)) return null;
  const sourceContextId = (projection as Record<string, unknown>).sourceContextId;
  return typeof sourceContextId === "string" ? sourceContextId : null;
}

export interface ContextLineage {
  context: ContextRecord;
  ancestors: ContextRecord[];
  descendants: ContextRecord[];
}

/**
 * Resolve full ancestor chain (up to root) and descendant tree rooted at the
 * given context. Used by `ravi context lineage`.
 */
export function getContextLineage(contextId: string): ContextLineage | null {
  const target = dbGetContext(contextId);
  if (!target) return null;

  const ancestors: ContextRecord[] = [];
  const seen = new Set<string>([target.contextId]);
  let cursor: ContextRecord | null = target;
  while (cursor) {
    const parentId = typeof cursor.metadata?.parentContextId === "string" ? cursor.metadata.parentContextId : null;
    if (!parentId || seen.has(parentId)) break;
    const parent = dbGetContext(parentId);
    if (!parent) break;
    ancestors.push(parent);
    seen.add(parent.contextId);
    cursor = parent;
  }

  const all = dbListContexts({ includeInactive: true });
  const childrenByParent = new Map<string, ContextRecord[]>();
  for (const ctx of all) {
    const parentId = typeof ctx.metadata?.parentContextId === "string" ? ctx.metadata.parentContextId : null;
    if (!parentId) continue;
    const list = childrenByParent.get(parentId) ?? [];
    list.push(ctx);
    childrenByParent.set(parentId, list);
  }

  const descendants: ContextRecord[] = [];
  const visited = new Set<string>([target.contextId]);
  const queue: string[] = [target.contextId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const child of childrenByParent.get(current) ?? []) {
      if (visited.has(child.contextId)) continue;
      visited.add(child.contextId);
      descendants.push(child);
      queue.push(child.contextId);
    }
  }

  return { context: target, ancestors, descendants };
}

/**
 * Lookup the live admin (`admin:system:*`) contexts. Used by the daemon to
 * decide whether the bootstrap CLI must be run before any non-`open` request
 * is accepted.
 */
export function listLiveAdminContexts(): ContextRecord[] {
  const now = Date.now();
  return dbListContexts({ kind: ADMIN_BOOTSTRAP_KIND, includeInactive: false }).filter((ctx) => {
    if (ctx.revokedAt && ctx.revokedAt <= now) return false;
    if (ctx.expiresAt && ctx.expiresAt <= now) return false;
    return ctx.capabilities.some(
      (cap) => cap.permission === "admin" && cap.objectType === "system" && cap.objectId === "*",
    );
  });
}

function dedupeCapabilities(capabilities: ContextCapability[]): ContextCapability[] {
  const seen = new Set<string>();
  const result: ContextCapability[] = [];
  for (const capability of capabilities) {
    const key = `${capability.permission}:${capability.objectType}:${capability.objectId}:${capability.source ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(capability);
  }
  return result;
}

function isContextLive(ctx: ContextRecord, now = Date.now()): boolean {
  if (ctx.revokedAt && ctx.revokedAt <= now) return false;
  if (ctx.expiresAt && ctx.expiresAt <= now) return false;
  return true;
}

function buildDerivedContextMetadata(
  parent: ContextRecord,
  cliName: string,
  metadata: Record<string, unknown> | undefined,
  inheritCapabilities: boolean | undefined,
  now: number,
  delegatedIdentity?: {
    agentId: string;
    sessionKey?: string;
    sessionName?: string;
  },
  sessionActorMetadata?: Record<string, unknown>,
): Record<string, unknown> {
  const derived: Record<string, unknown> = {
    parentContextId: parent.contextId,
    parentContextKind: parent.kind,
    issuedFor: cliName,
    issuedAt: now,
    issuanceMode: inheritCapabilities ? "inherit" : "explicit",
  };

  if (delegatedIdentity) {
    derived.identityDelegation = {
      agentId: delegatedIdentity.agentId,
      sessionKey: delegatedIdentity.sessionKey ?? null,
      sessionName: delegatedIdentity.sessionName ?? null,
    };
  }

  const approvalSource = parent.metadata?.approvalSource;
  if (approvalSource !== undefined) {
    derived.approvalSource = approvalSource;
  }

  if (metadata) {
    for (const [key, value] of Object.entries(metadata)) {
      derived[key] = value;
    }
  }

  // The borrowed approval origin and its marker are host-owned, like the lineage
  // below: a CLI child cannot replace where its approvals are asked, nor hide
  // that it borrowed it.
  delete derived.approvalSource;
  if (approvalSource !== undefined) derived.approvalSource = approvalSource;
  // Host-set at the channel entry only (`isDirectHumanTurn`): a child context never carries it, whatever the caller passed.
  delete derived.directHumanTurn;
  delete derived.approvalSourceOnly;
  // Lineage is host-owned. A CLI child must not erase its ancestry and pose
  // as a runtime-issued human turn when it dispatches a relay or bootstrap.
  if (parent.metadata?.approvalSourceOnly === true) derived.approvalSourceOnly = true;
  derived.parentContextId = parent.contextId;
  derived.parentContextKind = parent.kind;
  derived.issuedFor = cliName;
  derived.issuedAt = now;
  derived.issuanceMode = inheritCapabilities ? "inherit" : "explicit";

  // Applied last so caller-supplied metadata can never forge the projected actor.
  if (sessionActorMetadata) {
    for (const key of PROJECTED_SESSION_ACTOR_KEYS) {
      delete derived[key];
    }
    delete derived.actorProjection;
    Object.assign(derived, sessionActorMetadata);
  }

  // The marks that hold a turn below its agent are host-owned like the lineage:
  // a child carries the parent's, and caller-supplied metadata cannot forge or drop them.
  for (const key of TURN_LIMIT_METADATA_KEYS) delete derived[key];
  if (derived.actorAuthorizationMode === "user-overlay") delete derived.actorAuthorizationMode;
  Object.assign(derived, inheritedTurnLimits(parent).metadata);

  // A child cannot discard or replace the parent's live bridge lease.
  for (const key of Object.keys(derived)) if (key.startsWith("bridge")) delete derived[key];
  if (parent.metadata?.bridgeTurnId) {
    for (const [key, value] of Object.entries(parent.metadata))
      if (key.startsWith("bridge") || key.startsWith("console")) derived[key] = value;
    derived.authorityResolver = "console-bridge-v2";
  }
  return derived;
}

const TURN_LIMIT_METADATA_KEYS = [
  "actorBreakGlassWithheld",
  "relayNarrowing",
  "relayCallerUnrestricted",
  "userOverlayChat",
] as const;

/**
 * The marks that hold a turn below its agent, as a child context must carry
 * them: the parent's `deny_*` capabilities (break-glass withheld) and the
 * metadata the automation, cron and Bash guards read (`actorBreakGlassWithheld`,
 * the relay marks, the contact chat overlay). Those guards read the caller's own
 * context, not its lineage, so a child issued without them (an app hook's key,
 * an app operation, `context issue`) would write automation as the whole agent
 * from a turn held below it (review of #1260, B1; the class of #953 and #962).
 */
export function inheritedTurnLimits(parent: Pick<ContextRecord, "capabilities" | "metadata">): {
  capabilities: ContextCapability[];
  metadata: Record<string, unknown>;
} {
  const capabilities = (parent.capabilities ?? []).filter((capability) => capability.permission.startsWith("deny_"));
  const metadata: Record<string, unknown> = {};
  const source = parent.metadata ?? {};
  for (const key of TURN_LIMIT_METADATA_KEYS) if (source[key] !== undefined) metadata[key] = source[key];
  if (source.actorAuthorizationMode === "user-overlay") metadata.actorAuthorizationMode = "user-overlay";
  return { capabilities, metadata };
}

const PROJECTED_SESSION_ACTOR_KEYS = [
  "actorPrincipal",
  "actorResolution",
  "actorDisplayName",
  "consoleUserId",
  "consoleOrgId",
] as const;

/**
 * Resolve the verified human actor of a delegated session from its live
 * runtime-issued turn context. Fails closed unless the actor is a resolved
 * contact; the projection is never reconstructed from traces or env.
 */
function resolveDelegatedSessionActor(
  identity: { agentId: string; sessionKey?: string; sessionName?: string },
  now: number,
): { source: ContextRecord; metadata: Record<string, unknown> } {
  if (!identity.sessionKey) throw delegatedSessionActorRequiresSessionError();

  const turns = dbListContexts({
    agentId: identity.agentId,
    sessionKey: identity.sessionKey,
    kind: TURN_SCOPED_AUTHORITY_KIND,
    includeInactive: false,
  })
    .filter((ctx) => isContextLive(ctx, now))
    .sort((a, b) => b.createdAt - a.createdAt);
  const source = turns[0];
  if (!source) throw delegatedSessionActorUnavailableError("no_live_turn");

  const sourceMetadata = source.metadata ?? {};
  const actorPrincipal = sourceMetadata.actorPrincipal;
  if (sourceMetadata.actorResolution !== "resolved") {
    throw delegatedSessionActorUnavailableError("actor_not_resolved");
  }
  if (typeof actorPrincipal !== "string" || !actorPrincipal.startsWith("contact:")) {
    throw delegatedSessionActorUnavailableError("actor_not_human");
  }

  const metadata: Record<string, unknown> = {};
  for (const key of PROJECTED_SESSION_ACTOR_KEYS) {
    const value = sourceMetadata[key];
    if (typeof value === "string" && value) metadata[key] = value;
  }
  metadata.actorProjection = {
    source: "delegated-session-turn",
    sourceContextId: source.contextId,
    agentId: identity.agentId,
    sessionKey: identity.sessionKey,
    projectedAt: now,
  };
  return { source, metadata };
}

function capExpiresAt(expiresAt: number | undefined, cap: number | undefined): number | undefined {
  if (cap === undefined) return expiresAt;
  if (expiresAt === undefined) return cap;
  return Math.min(expiresAt, cap);
}

function resolveDelegatedIdentity(
  parent: ContextRecord,
  requested: {
    agentId: string;
    sessionKey?: string;
    sessionName?: string;
    projectSessionActor?: boolean;
  },
): { agentId: string; sessionKey?: string; sessionName?: string } {
  if (!canWithCapabilityContext(parent, "admin", "system", "*")) {
    throw identityDelegationRequiresAdminError();
  }

  const agentId = requested.agentId.trim();
  const sessionKey = requested.sessionKey?.trim();
  const sessionName = requested.sessionName?.trim();
  if (!agentId) throw delegatedAgentIdRequiredError();
  if (Boolean(sessionKey) !== Boolean(sessionName)) {
    throw delegatedSessionBindingsMustBePairedError();
  }

  return {
    agentId,
    ...(sessionKey ? { sessionKey } : {}),
    ...(sessionName ? { sessionName } : {}),
  };
}

function resolveChildExpiresAt(
  parentExpiresAt: number | undefined,
  ttlMs: number | undefined,
  now: number,
): number | undefined {
  const requestedExpiresAt = ttlMs === 0 ? undefined : now + (ttlMs ?? DEFAULT_DERIVED_CONTEXT_TTL_MS);
  if (parentExpiresAt === undefined) return requestedExpiresAt;
  if (requestedExpiresAt === undefined) return parentExpiresAt;
  return Math.min(parentExpiresAt, requestedExpiresAt);
}

function generateOpaqueToken(prefix: string): string {
  return `${prefix}_${randomBytes(18).toString("base64url")}`;
}
