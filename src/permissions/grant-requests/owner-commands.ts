/**
 * Operator commands a turn may ask the installation owner to run. The core
 * keeps one registry; the module that owns a command registers how to describe
 * it, how to tell it is already in place, and how to apply it after checking
 * that nothing the owner read has moved. Channel-free: the adapters only render
 * the description and hand back the verified decision.
 */
import type { OwnerCommandGrantPlan } from "./types.js";

export type OwnerCommandLanguage = "en" | "pt";

export interface OwnerCommandDescription {
  readonly title: string;
  /** One line per fact the owner must see before deciding. */
  readonly lines: readonly string[];
  readonly scope: string;
  /** What changed, said after an approval that applied. */
  readonly applied: string;
  /** For a command that applies in the background: what the owner reads right after approving. */
  readonly running?: string;
}

export interface OwnerCommandApplyResult {
  readonly changed: boolean;
  /** Something the owner should know about a successful run (kept as the request's reason). */
  readonly note?: string;
}

export interface OwnerCommandDefinition {
  /** Registry name of the command, e.g. `bridge.enroll`. */
  readonly command: string;
  /**
   * The words the owner reads. `who` is the core's line for the asker ("Agent
   * nba", or where an agent-less request came from). Values the asker gave must
   * go through `shown()` and be labelled as given by the agent.
   */
  describe(plan: OwnerCommandGrantPlan, who: string, language: OwnerCommandLanguage): OwnerCommandDescription;
  /** Everything the plan would do is already in place: nobody is asked. */
  held(plan: OwnerCommandGrantPlan): boolean;
  /**
   * Apply the approved plan. Re-reads every pin and throws, with nothing
   * written, when one moved since the request. A command whose work is
   * asynchronous (batched deletes, VACUUM) returns a promise instead: the
   * approval is recorded at once and the outcome (`applied` or `failed`) when
   * the promise settles.
   */
  apply(plan: OwnerCommandGrantPlan): OwnerCommandApplyResult | Promise<OwnerCommandApplyResult>;
}

const definitions = new Map<string, OwnerCommandDefinition>();

export function registerOwnerCommand(definition: OwnerCommandDefinition): void {
  definitions.set(definition.command, definition);
}

/** A plan whose command has no definition in this process is refused: nothing is applied. */
export function ownerCommandDefinition(command: string): OwnerCommandDefinition {
  const definition = definitions.get(command);
  if (!definition) {
    throw new Error(`No owner-approved command "${command}" is registered in this runtime; nothing was applied.`);
  }
  return definition;
}

export function hasOwnerCommand(command: string): boolean {
  return definitions.has(command);
}
