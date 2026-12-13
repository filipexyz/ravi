// Offline only. The operator verifies the generation against the installation's
// inventory. No database connection, implicit root, scan of contents or bulk import.
import { lstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  inspectLocalWatchState,
  inventoryLocalWatchState,
  reconcileLocalWatchState,
} from "../src/watch/local-state.js";

const [root, id, timestamp, ...action] = process.argv.slice(2);
if (!root || !isAbsolute(root)) throw new Error("Pass an absolute state root (see watch RUNBOOK)");
if (!lstatSync(root, {throwIfNoEntry:false})?.isDirectory()) throw new Error("Pass an existing state directory (see watch RUNBOOK)");
if (id === undefined) {
  console.log(JSON.stringify(inventoryLocalWatchState(root), null, 2));
} else {
  if (!timestamp || !/^\d+$/.test(timestamp)) throw new Error("Expected watch ID and createdAt in milliseconds");
  const watch = { id, createdAt: Number(timestamp) };
  if (action.length) {
    const [flag, choice, single, nested] = action;
    if (
      flag !== "--execute" ||
      action.length !== 4 ||
      (choice !== "single" && choice !== "nested" && choice !== "fresh")
    )
      throw new Error("Expected --execute <single|nested|fresh> <single sha or -> <nested sha or ->");
    reconcileLocalWatchState(
      watch,
      root,
      { single: single === "-" ? null : single, nested: nested === "-" ? null : nested },
      choice,
    );
  }
  console.log(JSON.stringify(inspectLocalWatchState(watch, root), null, 2));
}
