import "reflect-metadata";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as allCommands from "../cli/commands/index.js";
import { buildRegistry } from "../cli/registry-snapshot.js";
import { buildRouteTable } from "../sdk/gateway/route-table.js";
import { consoleControlRefusal } from "./eligibility.js";

const table = buildRouteTable(buildRegistry(Object.values(allCommands) as Array<new () => object>));

test("the Console's read list is exactly the installation's short list", () => {
  const consoleList = JSON.parse(
    readFileSync(
      join(import.meta.dir, "../../apps/console/src/server/console/installation-gateway-reads.json"),
      "utf8",
    ),
  ) as string[];
  const allowedPaths = [...table.byPath.entries()]
    .filter(([, cmd]) => consoleControlRefusal(cmd) === null)
    .map(([path]) => path)
    .sort();
  // Regenerate apps/console/src/server/console/installation-gateway-reads.json when the short list changes.
  expect(consoleList).toEqual(allowedPaths);
});
