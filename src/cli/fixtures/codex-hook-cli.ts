// The full CLI for `context codex-bash-hook`, with the same bootstrap as src/cli/index.ts before any command runs:
// `../env.js` first (it reads <state dir>/.env), then the app hook guard. Only the command registry is narrowed.
import "../env.js";
import "reflect-metadata";
import { Command } from "commander";
import { renderContractError } from "../agent-contract.js";
import { appHookNoRaviAccessError, runsInsideAppHookWithoutKey } from "../app-hook-guard.js";
import { ContextCommands } from "../commands/context.js";
import { registerCommands } from "../registry.js";

if (runsInsideAppHookWithoutKey()) {
  const refusal = appHookNoRaviAccessError(process.argv.slice(2));
  renderContractError(refusal, process.argv.includes("--json"));
  process.exit(refusal.exitCode);
}

const program = new Command();
registerCommands(program, [ContextCommands]);
await program.parseAsync();
