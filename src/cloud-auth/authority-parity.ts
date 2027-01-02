// The authority parity report (spec cloud/authority): for every person active here in the last days, what they can do
// today on each agent and chat, and what the Console's authority document would give them after the cut. Read-only and
// disposable: it runs once per installation, and Luís accepts it before the cut.
//
// - today: the capabilities a live turn of that person in that chat gets now (`contactTurnAuthority`);
// - next: for a person linked in the document, the capabilities of their Ravi actions (`capabilitiesForActions`) cut
//   by the agent's ceiling in that chat, the intersection the runtime already applies to chat grants; for anyone else,
//   nothing (mode `vinculado`: without `ravi link`, nothing runs);
// - gains: what `next` allows and `today` does not. The cut requires none;
// - losses: what `today` allows and `next` does not;
// - jobs: crons and triggers, and whether their owner can still run them after the cut.

import { z } from "zod";
import type { ContextCapability } from "../router/router-db.js";
import { capabilitySetCovers } from "../permissions/delegation.js";
import type { AuthorityDocument } from "./authority-document.js";
import { consoleTurnCapabilities } from "./authority-simulation.js";

export const AUTHORITY_PARITY_DEFAULT_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export type ParityRow = {
  contactId: string;
  contactName: string | null;
  agentId: string;
  chatId: string;
  lastSeenAt: number;
  linked: boolean;
  consoleUserId: string | null;
  actions: string[];
  /** The mode the surface would have: `vinculado` unless the Console sets another. */
  mode: "vinculado";
  today: string[];
  next: string[];
  gains: string[];
  losses: string[];
};

export type ParityJob = {
  kind: "cron" | "trigger";
  id: string;
  name: string;
  enabled: boolean;
  owner: string | null;
  /** Whether the owner keeps running it after the cut: a person linked here, or the operator's own login. */
  runsAfterCut: boolean;
  reason: "linked_owner" | "operator" | "owner_not_linked" | "no_owner" | "owner_not_a_person";
};

export type ParityReport = {
  generatedAt: number;
  days: number;
  document: { installationId: string; version: number; epoch: number; people: number } | null;
  /** Why there is no document, when there is none. */
  documentError: string | null;
  rows: ParityRow[];
  /** Sessions active in the window with no chat: their turns are not reported. */
  sessionsWithoutChat: number;
  jobs: ParityJob[];
  summary: {
    rows: number;
    people: number;
    linkedPeople: number;
    unlinkedPeople: string[];
    rowsWithGains: number;
    rowsWithLosses: number;
    jobsStopping: number;
  };
};

type ActiveSession = { contactId: string; sessionKey: string; agentId: string; lastSeenAt: number };
type OwnedAutomation = { id: string; name: string; enabled: boolean; ownerPrincipal?: string | null };

export type ParityDeps = {
  now: () => number;
  listActiveContactSessions: (sinceMs: number) => ActiveSession[];
  sessionChatId: (sessionKey: string) => string | null;
  contactTurnAuthority: (input: { agentId: string; contactId: string; chatId: string }) => {
    today: ContextCapability[];
    ceiling: ContextCapability[];
  };
  /** The document to compare against, or why there is none. */
  document: () => { document: AuthorityDocument | null; error: string | null };
  contactName: (contactId: string) => string | null;
  listCronJobs: () => OwnedAutomation[];
  listTriggers: () => OwnedAutomation[];
};

export function buildParityReport(deps: ParityDeps, days: number = AUTHORITY_PARITY_DEFAULT_DAYS): ParityReport {
  const now = deps.now();
  const { document, error: documentError } = deps.document();
  const people = new Map((document?.content.people ?? []).map((person) => [person.contactId, person]));

  const triples = new Map<string, { contactId: string; agentId: string; chatId: string; lastSeenAt: number }>();
  let sessionsWithoutChat = 0;
  for (const active of deps.listActiveContactSessions(now - days * DAY_MS)) {
    const chatId = deps.sessionChatId(active.sessionKey);
    if (!chatId) {
      sessionsWithoutChat += 1;
      continue;
    }
    const key = `${active.contactId}\u0000${active.agentId}\u0000${chatId}`;
    const seen = triples.get(key);
    if (!seen || seen.lastSeenAt < active.lastSeenAt) {
      triples.set(key, { contactId: active.contactId, agentId: active.agentId, chatId, lastSeenAt: active.lastSeenAt });
    }
  }

  const rows: ParityRow[] = [...triples.values()].map((triple) => {
    const { today, ceiling } = deps.contactTurnAuthority(triple);
    const person = people.get(triple.contactId);
    const actions = person?.actions ?? [];
    // The same answer the live simulation records (`authority-simulation.ts`).
    const next = document ? consoleTurnCapabilities(document, triple.contactId, ceiling).capabilities : [];
    // What today actually allows: a capability the agent carries but a `deny_*` of this turn withholds (break-glass)
    // is not the person's, so it is neither listed for today nor reported as a loss.
    const grants = today.filter(
      (entry) => !entry.permission.startsWith("deny_") && capabilitySetCovers(today, [entry]),
    );
    return {
      ...triple,
      contactName: deps.contactName(triple.contactId),
      linked: Boolean(person),
      consoleUserId: person?.consoleUserId ?? null,
      actions: [...actions],
      mode: "vinculado",
      today: keys(grants),
      next: keys(next),
      gains: keys(next.filter((entry) => !capabilitySetCovers(today, [entry]))),
      losses: keys(grants.filter((entry) => !capabilitySetCovers(next, [entry]))),
    };
  });
  rows.sort((a, b) => b.lastSeenAt - a.lastSeenAt || a.contactId.localeCompare(b.contactId));

  const jobs = [
    ...deps.listCronJobs().map((job) => parityJob("cron", job, people)),
    ...deps.listTriggers().map((trigger) => parityJob("trigger", trigger, people)),
  ];
  const activePeople = new Set(rows.map((row) => row.contactId));
  const linkedPeople = new Set(rows.filter((row) => row.linked).map((row) => row.contactId));

  return {
    generatedAt: now,
    days,
    document: document
      ? {
          installationId: document.installationId,
          version: document.version,
          epoch: document.epoch,
          people: document.content.people.length,
        }
      : null,
    documentError: document ? null : documentError,
    rows,
    sessionsWithoutChat,
    jobs,
    summary: {
      rows: rows.length,
      people: activePeople.size,
      linkedPeople: linkedPeople.size,
      unlinkedPeople: [...activePeople].filter((contactId) => !linkedPeople.has(contactId)).sort(),
      rowsWithGains: rows.filter((row) => row.gains.length > 0).length,
      rowsWithLosses: rows.filter((row) => row.losses.length > 0).length,
      jobsStopping: jobs.filter((job) => job.enabled && !job.runsAfterCut).length,
    },
  };
}

function parityJob(kind: ParityJob["kind"], job: OwnedAutomation, people: ReadonlyMap<string, unknown>): ParityJob {
  const owner = job.ownerPrincipal?.trim() || null;
  const reason: ParityJob["reason"] = !owner
    ? "no_owner"
    : owner === "operator"
      ? "operator"
      : owner.startsWith("contact:")
        ? people.has(owner.slice("contact:".length))
          ? "linked_owner"
          : "owner_not_linked"
        : "owner_not_a_person";
  return {
    kind,
    id: job.id,
    name: job.name,
    enabled: job.enabled,
    owner,
    runsAfterCut: reason === "linked_owner" || reason === "operator",
    reason,
  };
}

function keys(capabilities: readonly ContextCapability[]): string[] {
  return [...new Set(capabilities.map((entry) => `${entry.permission}:${entry.objectType}:${entry.objectId}`))].sort();
}

const parityRowSchema = z.object({
  contactId: z.string(),
  contactName: z.string().nullable(),
  agentId: z.string(),
  chatId: z.string(),
  lastSeenAt: z.number(),
  linked: z.boolean(),
  consoleUserId: z.string().nullable(),
  actions: z.array(z.string()),
  mode: z.literal("vinculado"),
  today: z.array(z.string()),
  next: z.array(z.string()),
  gains: z.array(z.string()),
  losses: z.array(z.string()),
});

export const authorityParityReportSchema = z.object({
  generatedAt: z.number(),
  days: z.number(),
  document: z
    .object({ installationId: z.string(), version: z.number(), epoch: z.number(), people: z.number() })
    .nullable(),
  documentError: z.string().nullable(),
  rows: z.array(parityRowSchema),
  sessionsWithoutChat: z.number(),
  jobs: z.array(
    z.object({
      kind: z.enum(["cron", "trigger"]),
      id: z.string(),
      name: z.string(),
      enabled: z.boolean(),
      owner: z.string().nullable(),
      runsAfterCut: z.boolean(),
      reason: z.enum(["linked_owner", "operator", "owner_not_linked", "no_owner", "owner_not_a_person"]),
    }),
  ),
  summary: z.object({
    rows: z.number(),
    people: z.number(),
    linkedPeople: z.number(),
    unlinkedPeople: z.array(z.string()),
    rowsWithGains: z.number(),
    rowsWithLosses: z.number(),
    jobsStopping: z.number(),
  }),
});
