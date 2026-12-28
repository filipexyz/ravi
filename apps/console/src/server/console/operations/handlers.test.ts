import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { INSTALLED_DISTRIBUTION } from "@/server/console/modules/installed.generated";

import { composeOperationHandlers, operationHandlers } from "./handlers";
import { installedOperations } from "./installed.generated";
import { listOperationDefinitions, operationAllowedForBoundProject } from "./registry";
import type { OperationClass, OperationHandler, OperationSurface } from "./types";

// The operations of a distribution: the open ones `handlers.ts` lists, and the ones modules contribute to `core/operations`
// through the generated root (plan A3b, PR 3a). The fixture holds the operations of `main` before they were contributed: what
// moving an operation to a module may not change, and what only a deliberate edit of the fixture may.

type Fixture = {
  definitions: Array<{ id: string; class: OperationClass; surfaces: OperationSurface[]; guests: boolean; needsConfirmation: boolean; projectBound: boolean }>;
  /** The ids the cloud-agents module contributes: the cloud distribution lists them, the open one does not. */
  cloudAgents: string[];
};

const FIXTURE = join(process.cwd(), "src/server/console/operations/operations-parity.fixture.json");
const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as Fixture;
const idOf = (handler: OperationHandler) => handler.definition.id;
const byId = <T extends { id: string }>(a: T, b: T) => a.id.localeCompare(b.id);

function handler(id: string): OperationHandler {
  return { definition: { id, title: id, description: id, inputSchema: () => ({ type: "object" }), class: "read", needsConfirmation: false, surfaces: ["mcp"], guests: false }, projectBound: true, run: async () => ({}) } as OperationHandler;
}

describe("the operation handlers of a distribution", () => {
  test("the roots are well formed: the list builds on the first call, has no repeated id, and is built once", () => {
    // Contributions are read on the first call, so a root that is broken (a repeated id, a missing export) fails here.
    const handlers = operationHandlers();
    expect(handlers.length).toBeGreaterThan(30);
    expect(new Set(handlers.map(idOf)).size).toBe(handlers.length);
    expect(operationHandlers()).toBe(handlers);
  });

  test("the contributed operations come last, in the order the root lists them", () => {
    const ids = operationHandlers().map(idOf);
    const contributed = installedOperations().flat().map(idOf);
    expect(ids.slice(ids.length - contributed.length)).toEqual(contributed);
    expect(contributed.slice().sort()).toEqual(INSTALLED_DISTRIBUTION === "cloud" ? fixture.cloudAgents : []);
  });

  test("two handlers with the same id throw, naming it, whichever lists they come from", () => {
    expect(() => composeOperationHandlers([[handler("a"), handler("b")], [handler("c")]])).not.toThrow();
    expect(composeOperationHandlers([[handler("a")], [handler("b"), handler("c")]]).map(idOf)).toEqual(["a", "b", "c"]);
    expect(() => composeOperationHandlers([[handler("a"), handler("b")], [handler("a")]])).toThrow('operation "a" is registered twice');
    expect(() => composeOperationHandlers([[handler("a"), handler("a")]])).toThrow('operation "a" is registered twice');
  });
});

describe("the operations of this distribution are the ones of main before they were contributed", () => {
  const current = () =>
    listOperationDefinitions()
      .map((definition) => ({
        id: definition.id,
        class: definition.class,
        surfaces: definition.surfaces,
        guests: definition.guests,
        needsConfirmation: definition.needsConfirmation,
        projectBound: operationAllowedForBoundProject(definition.id),
      }))
      .sort(byId);

  test("same ids, class, surfaces, guests, confirmation and project binding; the open distribution lacks only what cloud-agents contributes", () => {
    const expected = fixture.definitions.filter((definition) => INSTALLED_DISTRIBUTION === "cloud" || !fixture.cloudAgents.includes(definition.id));
    expect(current()).toEqual(expected);
  });

  test("the order of the list is not part of what is promised: only the set is", () => {
    // The six open product operations come before the cloud ones since they are listed by `handlers.ts`; every consumer that
    // depended on the order (the ravi MCP tool lists of a deployed agent) is sorted.
    const ids = listOperationDefinitions().map((definition) => definition.id);
    expect([...ids].sort()).toEqual(current().map((definition) => definition.id));
  });

  // The fixture is regenerated from the cloud root when an operation is added, removed or changed on purpose:
  //   UPDATE_OPERATIONS_PARITY=1 bun test src/server/console/operations/handlers.test.ts
  test.skipIf(process.env.UPDATE_OPERATIONS_PARITY !== "1")("regenerates the fixture from the cloud root", () => {
    if (INSTALLED_DISTRIBUTION !== "cloud") throw new Error("the fixture is generated with the cloud root");
    const cloudAgents = installedOperations().flat().map(idOf).sort();
    writeFileSync(FIXTURE, `${JSON.stringify({ definitions: current(), cloudAgents }, null, 2)}\n`);
  });
});
