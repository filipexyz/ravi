import "reflect-metadata";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as allCommands from "../cli/commands/index.js";
import { buildRegistry } from "../cli/registry-snapshot.js";
import { buildRouteTable } from "../sdk/gateway/route-table.js";
import { CONSOLE_CONTROL_READS, consoleControlRefusal } from "./eligibility.js";

const table = buildRouteTable(buildRegistry(Object.values(allCommands) as Array<new () => object>));

test("the Console's copy of the read contract is exactly the installation's: paths, input and fields", () => {
  const consoleContract = JSON.parse(
    readFileSync(
      join(import.meta.dir, "../../apps/console/src/server/console/installation-gateway-reads.json"),
      "utf8",
    ),
  ) as Record<string, { input: string[]; fields: string[] }>;
  const allowedPaths = [...table.byPath.entries()]
    .filter(([, cmd]) => consoleControlRefusal(cmd) === null)
    .map(([path]) => path)
    .sort();
  // Regenerate apps/console/src/server/console/installation-gateway-reads.json when the contract changes.
  expect(Object.keys(consoleContract).sort()).toEqual(allowedPaths);
  const installationContract = Object.fromEntries(
    Object.values(CONSOLE_CONTROL_READS).map((read) => [
      read.path,
      { input: [...read.input], fields: [...read.fields] },
    ]),
  );
  expect(consoleContract).toEqual(installationContract);
});
