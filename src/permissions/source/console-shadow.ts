// Simulation of the Console as the permission authority (slice 0 of spec cloud/authority, "simulação bloqueada").
//
// Next to every person-turn decision the local source takes, this computes the decision the Console's signed authority
// document would give the same person, agent and chat, and records the two side by side. It never changes the decision
// applied: the caller always gets the local answer, the simulation runs after it and any failure in the simulation is
// swallowed (a broken simulation can never take or give power). Nothing here reads the Console: the document is the one
// the daemon's reader already holds, handed in by the wiring (`local-default.ts`).

import type { ContextCapability } from "../../router/router-db.js";
import { capabilitySetHash } from "./canonical.js";
import type {
  AccessDecision,
  PermissionSource,
  PersonTurnQuery,
  ResourceAccessDecision,
  ResourceAccessQuery,
  SnapshotAnyDecision,
  SnapshotAnyQuery,
} from "./types.js";

/** What the Console would give: the capabilities, or why there is no answer. */
export type ConsoleSimulatedDecision =
  | {
      readonly kind: "decided";
      readonly capabilities: readonly ContextCapability[];
      /** Whether the person is linked in the document (mode `vinculado`: an unlinked person gets nothing). */
      readonly linked: boolean;
      readonly documentVersion: number;
      readonly documentEpoch: number;
    }
  | { readonly kind: "no_document" };

export type ShadowRecord = {
  readonly at: number;
  /** The decision point: only person turns are simulated in this slice. */
  readonly point: "person-turn";
  readonly agentId: string;
  readonly contactId: string;
  readonly chatId: string;
  readonly localHash: string;
  /** Null when there was no document to simulate with. */
  readonly consoleHash: string | null;
  readonly outcome: "equal" | "diverges" | "no_document";
  readonly linked: boolean | null;
  /** `permission:objectType:objectId` the Console would allow and today does not. */
  readonly gains: readonly string[];
  /** `permission:objectType:objectId` today allows and the Console would not. */
  readonly losses: readonly string[];
  readonly documentVersion: number | null;
};

export interface ConsoleShadowDeps {
  /** The Console's answer for this turn, given the agent's ceiling in that chat. */
  simulate(input: {
    agentId: string;
    contactId: string;
    chatId: string;
    ceiling: readonly ContextCapability[];
  }): ConsoleSimulatedDecision;
  record(entry: ShadowRecord): void;
  /** What today allows, for gains and losses: true when the set covers the capability. */
  covers(set: readonly ContextCapability[], entry: ContextCapability): boolean;
  now(): number;
}

function key(entry: ContextCapability): string {
  return `${entry.permission}:${entry.objectType}:${entry.objectId}`;
}

/**
 * The record for one decision. Exported for tests and for the report; it reads nothing and cannot fail on valid input.
 */
export function shadowRecordFor(
  query: PersonTurnQuery,
  decision: AccessDecision,
  simulated: ConsoleSimulatedDecision,
  deps: Pick<ConsoleShadowDeps, "covers">,
  at: number,
): ShadowRecord {
  const base = {
    at,
    point: "person-turn" as const,
    agentId: query.agentId,
    contactId: query.contactId,
    chatId: query.chatId,
    localHash: decision.hash,
  };
  if (simulated.kind === "no_document") {
    return {
      ...base,
      consoleHash: null,
      outcome: "no_document",
      linked: null,
      gains: [],
      losses: [],
      documentVersion: null,
    };
  }
  const today = decision.capabilities;
  const next = simulated.capabilities;
  // What each side allows is asked of the matcher, probe by probe. The probes are every capability either side names
  // (its grants) and the concrete targets of every exception (`deny_use:tool:Bash` probes `use:tool:Bash`): a wildcard
  // both sides hold (`use:tool:*`) covers itself on both, but only one side may carve Bash out of it, and that
  // difference must show as a gain or a loss, never as "equal".
  const probes = new Map<string, ContextCapability>();
  for (const entry of [...today, ...next]) {
    const target = entry.permission.startsWith("deny_")
      ? { ...entry, permission: entry.permission.slice("deny_".length) }
      : entry;
    probes.set(key(target), target);
  }
  const gains: string[] = [];
  const losses: string[] = [];
  for (const [name, probe] of probes) {
    const local = deps.covers(today, probe);
    const consoleSide = deps.covers(next, probe);
    if (consoleSide && !local) gains.push(name);
    else if (local && !consoleSide) losses.push(name);
  }
  gains.sort();
  losses.sort();
  const consoleHash = capabilitySetHash(next);
  return {
    ...base,
    consoleHash,
    outcome: gains.length === 0 && losses.length === 0 ? "equal" : "diverges",
    linked: simulated.linked,
    gains,
    losses,
    documentVersion: simulated.documentVersion,
  };
}

/**
 * The source with the simulation beside it. Every method is the wrapped source's; `decide` of a person turn also
 * records what the Console would have decided, after the local decision is taken and without touching it. Only a
 * question that carries the turn (a live turn) is recorded.
 */
export function withConsoleShadow(source: PermissionSource, deps: ConsoleShadowDeps): PermissionSource {
  function decide(query: PersonTurnQuery): AccessDecision;
  function decide(query: SnapshotAnyQuery): SnapshotAnyDecision;
  function decide(query: ResourceAccessQuery): ResourceAccessDecision;
  function decide(
    query: PersonTurnQuery | SnapshotAnyQuery | ResourceAccessQuery,
  ): AccessDecision | SnapshotAnyDecision | ResourceAccessDecision {
    // The local answer first, and it is the one returned: a failure here propagates exactly as without the shadow.
    const decision = source.decide(query as never) as AccessDecision | SnapshotAnyDecision | ResourceAccessDecision;
    // Only a live turn is simulated: a report or a replay asks about a person in a chat without a turn (`turn` absent)
    // and must not fill the log with decisions no turn ran with.
    if (query.kind === "person-turn" && query.turn !== undefined) {
      try {
        const local = decision as AccessDecision;
        const simulated = deps.simulate({
          agentId: query.agentId,
          contactId: query.contactId,
          chatId: query.chatId,
          ceiling: local.ceiling,
        });
        deps.record(shadowRecordFor(query, local, simulated, deps, deps.now()));
      } catch (_error) {
        // no-cause: the simulation is evidence only; its failure must never change or block the decision applied.
        // The simulation never changes the outcome: a failed read of the document or a failed write of the record is
        // a gap in the report, not a decision.
      }
    }
    return decision;
  }
  return {
    kind: source.kind,
    ownerPresence: () => source.ownerPresence(),
    decide,
    status: () => source.status(),
  };
}

/** Decision points that do not go through the simulated selector in this slice (spec cloud/authority, SIMULATION.md). */
export const NOT_SIMULATED_DECISION_POINTS = [
  {
    id: "non-direct-turns",
    where:
      "src/runtime/runtime-request-context.ts (deriveAgentIdentityForTurn, buildAgentIdentityRuntimeContextInputForPrompt)",
    what: "Turns that are not a direct human turn (job, relay, cron, trigger, observation, task, bridge) are derived outside the person-turn question.",
  },
  {
    id: "snapshot-any",
    where: "src/permissions/source/local.ts (decide snapshot-any)",
    what: "Gateway checks of a capability snapshot a turn already holds: the document has no answer for them.",
  },
  {
    id: "resource-access",
    where: "src/permissions/source/local-resource.ts (decide resource-access)",
    what: "Mailbox, calendar and gateway resource checks through the provider chain.",
  },
  {
    id: "outside-the-source",
    where: "src/permissions/source/inventory-code.ts (PERMISSION_CODE_FAMILIES)",
    what: "Code outside the source that still reads capabilities, chat grants, owner/admin tags, agent ceilings or turn marks on its own (the frozen baseline in code-baseline.json).",
  },
] as const;
