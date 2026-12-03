import { breakGlassCapabilities } from "../break-glass.js";
import type { ContextCapability } from "../../router/router-db.js";
import type { AccessDecision } from "./types.js";

export type BreakGlassState = "held" | "withheld" | "none";

/** Held when a granted capability is break-glass, withheld when only `deny_*` entries stand in its way, else none. */
export function breakGlassStateOf(capabilities: readonly ContextCapability[]): BreakGlassState {
  const denied = capabilities.some((cap) => cap.permission.startsWith("deny_"));
  const granted = capabilities.filter((cap) => !cap.permission.startsWith("deny_"));
  if (breakGlassCapabilities(granted).length > 0) return "held";
  return denied ? "withheld" : "none";
}

export interface PermissionShowResult {
  readonly source: "local";
  readonly contactId: string;
  readonly contactName: string | null;
  readonly chatId: string;
  readonly chatLabel: string;
  readonly agentId: string;
  readonly capabilityCount: number;
  readonly ceilingCount: number;
  readonly hash: string;
  readonly sources: readonly string[];
  readonly breakGlass: BreakGlassState;
  /** The `deny_*` entries in the decision: what the turn is held back from even though a wildcard would reach it. */
  readonly denied: readonly string[];
  /** The answer in one sentence, with where it comes from. */
  readonly sentence: string;
}

/**
 * The single question, answered in a sentence: what does this person get in this chat with this agent, and why.
 * It describes today's model (capabilities), which is what `LocalPermissionSource` decides; the levels of the ideal
 * model come with the PRs that introduce them.
 */
export function describePermissionDecision(input: {
  contactId: string;
  contactName: string | null;
  chatId: string;
  chatLabel: string;
  agentId: string;
  decision: AccessDecision;
}): PermissionShowResult {
  const { decision } = input;
  const denied = decision.capabilities
    .filter((cap) => cap.permission.startsWith("deny_"))
    .map((cap) => `${cap.permission}:${cap.objectType}:${cap.objectId}`)
    .sort();
  const granted = decision.capabilities.filter((cap) => !cap.permission.startsWith("deny_"));
  const breakGlass = breakGlassStateOf(decision.capabilities);
  const who = input.contactName?.trim() || input.contactId;
  const from = decision.sources.length > 0 ? decision.sources.join(", ") : "no source";
  const bgText =
    breakGlass === "held"
      ? "break-glass: HELD"
      : breakGlass === "withheld"
        ? `break-glass: withheld (${denied.length} deny entr${denied.length === 1 ? "y" : "ies"})`
        : "break-glass: none";
  const sentence =
    `${who} in ${input.chatLabel} with agent ${input.agentId}: ${granted.length} capabilit` +
    `${granted.length === 1 ? "y" : "ies"} from ${from}; ${bgText}; agent ceiling ${decision.ceiling.length}.`;
  return {
    source: "local",
    contactId: input.contactId,
    contactName: input.contactName,
    chatId: input.chatId,
    chatLabel: input.chatLabel,
    agentId: input.agentId,
    capabilityCount: granted.length,
    ceilingCount: decision.ceiling.length,
    hash: decision.hash,
    sources: decision.sources,
    breakGlass,
    denied,
    sentence,
  };
}
