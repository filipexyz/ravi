// Operation handlers outside the Pages connectors catalog, one module per
// area. The registry lists them after the catalog operations and dispatches
// them by id. See `.ravi/specs/console/operations/SPEC.md`.
//
// The open operations are listed here; the ones a module contributes to the
// `core/operations` point come from the generated root (`installed.generated.ts`),
// which the cloud distribution fills and the open one leaves empty. The list is
// built on the first call, never when this module loads: a contribution that
// needs heavy cloud code loads it with `import()` inside its `run`, and the root is
// never in a cycle of static value imports (`modules:check`).

import { AGENT_PRODUCT_OPERATIONS } from "./agent-product";
import { BASES_ADMIN_OPERATIONS } from "./bases-admin";
import { installedOperations } from "./installed.generated";
import { KNOWLEDGE_MEETINGS_OPERATIONS } from "./knowledge-meetings";
import { LIBRARY_BUGS_OPERATIONS } from "./library-bugs";
import { LIBRARY_SKILLS_OPERATIONS } from "./library-skills";
import type { OperationHandler } from "./types";

/** The handlers of `lists`, in order. Two handlers with the same id throw, naming it: a module that contributes an id the core or another module already has. */
export function composeOperationHandlers(lists: ReadonlyArray<readonly OperationHandler[]>): readonly OperationHandler[] {
  const all = lists.flat();
  const seen = new Set<string>();
  for (const handler of all) {
    const id = handler.definition.id;
    if (seen.has(id)) throw new Error(`operation "${id}" is registered twice: two modules contribute the same id`);
    seen.add(id);
  }
  return all;
}

let handlers: readonly OperationHandler[] | null = null;

/**
 * Every operation handler of this distribution, open ones first, then the contributed ones in the order the root lists them.
 * Built on the first call and kept; a call that throws (a repeated id) keeps nothing, so the next call fails the same way.
 */
export function operationHandlers(): readonly OperationHandler[] {
  if (handlers) return handlers;
  handlers = composeOperationHandlers([
    BASES_ADMIN_OPERATIONS,
    LIBRARY_BUGS_OPERATIONS,
    LIBRARY_SKILLS_OPERATIONS,
    KNOWLEDGE_MEETINGS_OPERATIONS,
    AGENT_PRODUCT_OPERATIONS,
    ...installedOperations(),
  ]);
  return handlers;
}
