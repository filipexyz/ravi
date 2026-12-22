#!/usr/bin/env tsx
/**
 * Ravi Bot CLI - Unified command-line interface
 *
 * Uses Commander.js + custom decorators for declarative command definition.
 *
 * For programmatic access to CLI tools (without running the CLI),
 * import from "./cli/exports.js" instead.
 */

// MUST be first import: replace fd 0 on `daemon run` before the command graph
// (including ink) can arm stdin. See src/daemon-stdin.ts.
import "../daemon-stdin.js";
// Loads ~/.ravi/.env before other modules initialize
import "./env.js";
import { currentId } from "../distribution/releases.js";
import { migratedPredecessor } from "../distribution/journal.js";
import { BOOTSTRAP, RECOVERY_PROBE, recoveryAnswer, verifiedCli } from "../distribution/lifecycle.js";
import { releaseId, ReleaseStore } from "../distribution/releases.js";
import { check } from "../distribution/artifact.js";
import { getRuntimeBootObservation } from "../runtime-process-identity.js";
import { getRaviStateDir } from "../utils/paths.js";
import { errorDiagnostic } from "../utils/error-diagnostic.js";

import "reflect-metadata";
import { Command } from "commander";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { registerCommands } from "./registry.js";
import { AGENT_CONTRACT_DOMAINS } from "./agent-contract-domains.js";
import {
  argsForUsageContract,
  CONTRACT_EXIT_USAGE,
  ContractError,
  contractFail,
  contractFailureOutcome,
  installRootUsageContract,
  installUsageContract,
  renderContractError,
  sqliteCapacityToContractError,
  stateNotReadyToContractError,
  unexpectedErrorToContractError,
} from "./agent-contract.js";
import { decodeManagedRuntimeRebindRequest, runUpdateSupervisorEntry } from "../managed-runtime-rebind.js";
import type { RaviUpdateOptions } from "./commands/update.js";
import { emitCliAuditEvent, runWithCliAudit, wasContractErrorAudited } from "./audit.js";
import { configureCliLogging } from "./logging.js";
import { spawnDirectTui } from "./tui-launcher.js";
import { requireTuiSessionName } from "../tui/session-arg.js";
import { maybeRunAppAliasRoute, resolveAppAliasInvocation } from "../apps/router.js";
import { cliOnlyCommandError, REMOTE_GATEWAY_URL_ENV, requiresRemoteGateway } from "./remote-gateway.js";
import { buildRootOperationalHelp } from "../runtime/runtime-operational-context.js";
import { runWithContext } from "./context.js";
import { usesOperatorRecoveryPath } from "./operator-runtime.js";
import { appHookNoRaviAccessError, runsInsideAppHookWithoutKey } from "./app-hook-guard.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(__dirname, "../../package.json"), "utf-8"));
const projectRoot = join(__dirname, "../..");

configureCliLogging();

// An app hook child without its own key never reaches a command: no default credential, no operator terminal path
// (spec apps/hooks). With the hook's own key (PR 6) it runs as that key.
if (runsInsideAppHookWithoutKey()) {
  const refusal = appHookNoRaviAccessError(process.argv.slice(2));
  renderContractError(refusal, process.argv.includes("--json"));
  process.exit(refusal.exitCode);
}

const program = new Command();

function isRootVersionRequest(args: string[]): boolean {
  return args.length === 1 && (args[0] === "--version" || args[0] === "-V");
}

if (isRootVersionRequest(process.argv.slice(2))) {
  console.log(pkg.version);
  process.exit(0);
}

program
  .name("ravi")
  .description("Ravi Bot CLI - Claude-powered bot management")
  .addHelpText(
    "after",
    () => `\nRoot options:\n  ravi --version    Print Ravi CLI version\n${buildRootOperationalHelp()}`,
  );

program.showSuggestionAfterError();

// These exact read-only context paths need only the context family. Load the
// same decorated classes into the canonical registry, without initializing
// unrelated command groups. Every other invocation (including ambiguous help,
// aliases and unknown commands) keeps the full command tree and suggestions.
const argv = process.argv.slice(2);
const contextRead = argv[0] === "context" && ["whoami", "check", "info"].includes(argv[1] ?? "");
// PM2 requires the CLI bundle synchronously; lazy loading must not introduce
// top-level await in this entrypoint.
const commands = contextRead
  ? (require("./commands/context.js") as typeof import("./commands/context.js"))
  : (require("./commands/index.js") as typeof import("./commands/index.js"));
registerCommands(program, Object.values(commands) as Array<new () => object>);

// Manual v2 contract, installed per migrated domain group: commander usage
// errors (unknown flag, missing required argument) exit 2 with the error
// envelope instead of plain text with exit 1. Unlisted groups keep commander's
// default behavior until they are migrated (src/cli/agent-contract-domains.ts).
for (const domain of AGENT_CONTRACT_DOMAINS) installUsageContract(program, domain);

/**
 * Root commands run outside registry.ts, so they apply its context-key gate
 * themselves: a CLI holding RAVI_CONTEXT_KEY (or pointed at a gateway) acts for
 * a runtime context and must never run an operator-terminal command locally.
 */
function refuseRootCommandInRuntimeSession(name: string, json?: boolean): void {
  if (!runsForRuntimeContext()) return;
  const error = cliOnlyCommandError(name);
  renderContractError(error, json === true);
  process.exit(error.exitCode);
}

function runsForRuntimeContext(): boolean {
  return requiresRemoteGateway(process.env) || Boolean(process.env[REMOTE_GATEWAY_URL_ENV]?.trim());
}

// Top-level commands (not via decorator groups)
program
  .command("doctor")
  .description("Inspect critical Ravi runtime, substrate, and contract health")
  .option("--json", "Print raw JSON result")
  .option("--full", "Print full informational findings and evidence")
  .option("--strict", "Exit non-zero on warnings")
  .option("--domain <domain>", "Run one doctor domain")
  .action(async (options: { json?: boolean; full?: boolean; strict?: boolean; domain?: string }) => {
    refuseRootCommandInRuntimeSession("doctor", options.json);
    const { runDoctor } = await import("./commands/doctor.js");
    await runWithCliAudit(
      {
        group: "_root",
        name: "doctor",
        tool: "root_doctor",
        input: options,
        closeLazyConnection: true,
      },
      () =>
        runDoctor({
          json: options.json,
          full: options.full,
          strict: options.strict,
          domain: options.domain,
          setExitCode: true,
        }),
    );
  });

program
  .command("setup")
  .description("Wizard interativo de configuração")
  .action(async () => {
    refuseRootCommandInRuntimeSession("setup");
    const { runSetup } = await import("./commands/setup.js");
    await runWithCliAudit(
      {
        group: "_root",
        name: "setup",
        tool: "root_setup",
        closeLazyConnection: true,
      },
      () => runSetup(),
    );
  });

program
  .command("update")
  .description("Update Ravi CLI to an authorized version or the saved release channel")
  .option("--version <version>", "Install one exact Ravi release")
  .option("--expected-integrity <sri>", "Require the npm sha512 SRI for an exact release")
  .option("--next", "Switch to next (development builds from dev)")
  .option("--stable", "Switch to latest (stable releases from main)")
  .option("--rollback", "Go back to the release before the last update, with its state (a preview; add --execute)")
  .option("--execute", "Apply --rollback")
  .option(
    "--running-release <release>",
    "Accepted for older scripts and has no effect: the update no longer takes the waypoint by itself",
  )
  .option("--json", "Print a machine-readable result")
  .action(async (options: RaviUpdateOptions) => {
    const { daemonUpdateArgs, runUpdate } = await import("./commands/update.js");
    // From a turn, the daemon runs it (`ravi daemon update`): it checks that the turn is the operator's own, hands the
    // install to a detached worker and reports the outcome to the session after the restart. --rollback stays a
    // terminal command.
    if (runsForRuntimeContext() && !options.rollback && !options.execute) {
      const leaf = program.commands
        .find((command: Command) => command.name() === "daemon")
        ?.commands.find((command: Command) => command.name() === "update");
      if (!leaf) throw new Error("ravi daemon update is not registered");
      await leaf.parseAsync(daemonUpdateArgs(options), { from: "user" });
      return;
    }
    refuseRootCommandInRuntimeSession("update", options.json);
    const update = () =>
      runWithCliAudit(
        {
          group: "_root",
          name: "update",
          tool: "root_update",
          input: { ...options },
          closeLazyConnection: true,
        },
        () => runUpdate(options),
      );
    // An update must work while state is not prepared for the running release:
    // the operator's terminal runs it without resolving a credential from SQLite.
    await (usesOperatorRecoveryPath() ? runWithContext({}, update) : update());
  });

program
  .command("login")
  .description("Link this local Ravi CLI to a Console-compatible endpoint")
  .option("--console <url>", "Console base URL", "https://console.ravi.bot")
  .option("--json", "Print raw JSON result")
  .option("--no-open", "Do not open a browser")
  .option("--no-poll", "Do not poll the exchange endpoint when auth is pending")
  .option("--timeout-seconds <seconds>", "Maximum login polling time", "300")
  .option("--interval-seconds <seconds>", "Login polling interval")
  .action(
    async (options: {
      console?: string;
      json?: boolean;
      open?: boolean;
      poll?: boolean;
      timeoutSeconds?: string;
      intervalSeconds?: string;
    }) => {
      refuseRootCommandInRuntimeSession("login", options.json);
      const { runCloudAuthRootCommand, runLogin } = await import("./commands/cloud-auth.js");
      await runWithCliAudit(
        {
          group: "_root",
          name: "login",
          tool: "root_login",
          input: options,
          closeLazyConnection: true,
        },
        () => runCloudAuthRootCommand(options.json, () => runLogin(options)),
      );
    },
  );

program
  .command("whoami")
  .description("Show the linked Ravi Cloud CLI identity")
  .option("--console <url>", "Console base URL")
  .option("--json", "Print raw JSON result")
  .action(async (options: { console?: string; json?: boolean }) => {
    refuseRootCommandInRuntimeSession("whoami", options.json);
    const { runCloudAuthRootCommand, runWhoami } = await import("./commands/cloud-auth.js");
    await runWithCliAudit(
      {
        group: "_root",
        name: "whoami",
        tool: "root_whoami",
        input: options,
        closeLazyConnection: true,
      },
      () => runCloudAuthRootCommand(options.json, () => runWhoami(options), "whoami"),
    );
  });

program
  .command("logout")
  .description("Remove local Ravi Cloud CLI credentials and revoke them in Console when possible")
  .option("--console <url>", "Console base URL")
  .option("--json", "Print raw JSON result")
  .action(async (options: { console?: string; json?: boolean }) => {
    refuseRootCommandInRuntimeSession("logout", options.json);
    const { runCloudAuthRootCommand, runLogout } = await import("./commands/cloud-auth.js");
    await runWithCliAudit(
      {
        group: "_root",
        name: "logout",
        tool: "root_logout",
        input: options,
        closeLazyConnection: true,
      },
      () => runCloudAuthRootCommand(options.json, () => runLogout(options), "logout"),
    );
  });

// `ravi link` / `ravi unlink` are the short names of `ravi identity link|unlink`.
// They run the decorated commands, so a turn's CLI forwards them to the daemon
// gateway with its context like any other command.
for (const name of ["link", "unlink"] as const) {
  program
    .command(name)
    .description(
      name === "link"
        ? "Send the message author a private link to approve in the Console (alias of `ravi identity link`)"
        : "Remove the message author's Console link (alias of `ravi identity unlink`)",
    )
    .option("--json", "Print raw JSON result")
    .action(async (options: { json?: boolean }) => {
      const leaf = program.commands
        .find((command: Command) => command.name() === "identity")
        ?.commands.find((command: Command) => command.name() === name);
      if (!leaf) throw new Error(`ravi identity ${name} is not registered`);
      await leaf.parseAsync(options.json ? ["--json"] : [], { from: "user" });
    });
}

// TUI - full-screen terminal interface
program
  .command("tui")
  .description("Open the terminal UI for a session")
  .argument("[session]", "Session name or key")
  .action(async (session?: string) => {
    refuseRootCommandInRuntimeSession("tui");
    const sessionName = session?.trim();
    if (!sessionName) {
      contractFail("tui", "USAGE_ERROR", "Usage: ravi tui <session>", {
        ...{
          exitCode: CONTRACT_EXIT_USAGE,
          details: {
            suggestedAction: "Pass a session name: ravi tui <session>",
            usage: "ravi tui <session>",
          },
        },
        diagnostic: errorDiagnostic("Usage: ravi tui <session>", { operation: "tui" }),
      });
    }
    await runWithCliAudit(
      {
        group: "_root",
        name: "tui",
        tool: "root_tui",
        input: { session: sessionName },
        closeLazyConnection: true,
      },
      async () => {
        await spawnDirectTui(requireTuiSessionName(sessionName), projectRoot);
      },
    );
  });

program
  .command("stream")
  .description("Run the Ravi JSONL stdio stream server")
  .option("--scope <scope>", "Stream scope preset", "events")
  .option("--topic <pattern...>", "Override topic patterns")
  .option("--heartbeat-ms <ms>", "Heartbeat interval in milliseconds", "5000")
  .action(async (options: { scope: string; topic?: string[]; heartbeatMs: string }) => {
    refuseRootCommandInRuntimeSession("stream");
    await emitCliAuditEvent({
      group: "_root",
      name: "stream",
      tool: "root_stream",
      input: options,
      status: "started",
      closeLazyConnection: false,
    });
    await runWithCliAudit(
      {
        group: "_root",
        name: "stream",
        tool: "root_stream",
        input: options,
        closeLazyConnection: false,
      },
      async () => {
        const { runCliStreamServer } = await import("../stream/server.js");
        await runCliStreamServer({
          scope: options.scope,
          topicPatterns: options.topic,
          heartbeatMs: Number.parseInt(options.heartbeatMs, 10) || 5000,
        });
      },
    );
  });

// Parse and execute. Root parser failures use the same exit-2 contract as
// migrated domain nodes, including unknown command suggestions.
installRootUsageContract(program);

void bootstrapCli().catch(async (error: unknown) => {
  // A refusal before the runner's own entry (resolving the default credential opens the database) is paused for
  // here too; one the runner already paused for is not repeated.
  if (process.argv[2] === "channels" && process.argv[3] === "run") {
    const { pauseAfterRunnerStateRefusal } = await import("../channels/runner.js");
    await pauseAfterRunnerStateRefusal(error);
  }
  if (error instanceof ContractError) {
    // Contract helpers render once and throw. Audit the semantic outcome before
    // preserving the process taxonomy (1 failure · 2 usage · 3 blocked).
    if (!wasContractErrorAudited(error)) {
      const [group = "cli", ...operationParts] = error.op.trim().split(/\s+/);
      await emitCliAuditEvent({
        group,
        name: operationParts.join("_") || "root",
        tool: error.op.replace(/\s+/g, "_"),
        outcome: contractFailureOutcome(error),
        exitCode: error.exitCode,
        errorCode: error.code,
        status: "completed",
        closeLazyConnection: true,
      });
    }
    process.exitCode = error.exitCode;
    return;
  }
  const contractError =
    stateNotReadyToContractError("cli bootstrap", error) ??
    sqliteCapacityToContractError("cli bootstrap", error) ??
    unexpectedErrorToContractError("cli bootstrap", error);
  renderContractError(contractError, process.argv.includes("--json"));
  await emitCliAuditEvent({
    group: "cli",
    name: "bootstrap",
    tool: "cli_bootstrap",
    outcome: contractFailureOutcome(contractError),
    exitCode: contractError.exitCode,
    errorCode: contractError.code,
    status: "completed",
    closeLazyConnection: true,
  });
  process.exitCode = contractError.exitCode;
});

async function bootstrapCli(): Promise<void> {
  // Before the command registry resolves a credential (the first ravi.db read):
  // a database written by a pre-fence release is adopted here, with no operator command.
  if (process.argv[2] === "daemon" && process.argv[3] === "run") {
    const { adoptThreadFenceAtDaemonEntry } =
      require("../threads/fence-adoption-live.js") as typeof import("../threads/fence-adoption-live.js");
    await adoptThreadFenceAtDaemonEntry();
  }
  // A pre-distribution CLI cannot interpret this private invocation as a legacy update.
  if ([BOOTSTRAP, RECOVERY_PROBE, "--ravi-github-probe-v1"].includes(process.argv[2])) {
    refuseRootCommandInRuntimeSession("update");
    const store = new ReleaseStore(getRaviStateDir());
    const [operation, id, selector, mode, ...extra] = process.argv.slice(2);
    check(releaseId(store.stateDir, projectRoot) === id && !extra.length, "unexpected bootstrap location");
    const entry = verifiedCli(store, id, process.argv[1], getRuntimeBootObservation());
    if (operation === RECOVERY_PROBE) {
      check(!selector && !mode, "unexpected recovery probe arguments");
      const target = { cwd: entry.cwd, bundlePath: entry.bundlePath, version: entry.version };
      const decoded = decodeManagedRuntimeRebindRequest(
        Buffer.from(
          JSON.stringify({
            schemaVersion: 3,
            recoveryId: id,
            previousProcesses: [],
            target,
          }),
        ).toString("base64url"),
      );
      const hasRollback = program.commands.some(
        (command: Command) =>
          command.name() === "update" &&
          command.options.some((option: { long?: string }) => option.long === "--rollback"),
      );
      check(hasRollback && decoded.recoveryId === id, "recovery protocol unavailable");
      console.log(recoveryAnswer(id));
      return;
    }
    if (operation !== BOOTSTRAP) {
      check(!selector && !mode, "unexpected probe arguments");
      console.log(id);
      return;
    }
    check(
      mode === "managed" &&
        ["--stable", "--next"].includes(selector) &&
        (!store.current() || migratedPredecessor(store.stateDir, currentId(store.stateDir))),
      "invalid migration request",
    );
    await program.parseAsync(["update", selector], { from: "user" });
    return;
  }
  // The update supervisor starts in the package directory the update replaces: the entry leaves it first.
  // Its result and log are already written: end now. A connection a module opened on the
  // way (NATS) must not keep a converged supervisor alive, and with it the caller that waits.
  if (await runUpdateSupervisorEntry()) process.exit(process.exitCode ?? 0);

  // A runtime context never runs an app alias in-process: it goes through
  // `apps run`, which the gateway authorizes (command access, write-after-read).
  if (runsForRuntimeContext()) {
    const argv = process.argv.slice(2);
    const invocation = resolveAppAliasInvocation(argv, {
      staticRootCommands: rootCommandNames(program),
      // Visibility is the gateway's call on `apps run`; asking the local store here
      // is refused for a process that holds only a runtime context.
      skipVisibility: true,
    });
    if (invocation) {
      await program.parseAsync(
        [
          "apps",
          "run",
          invocation.appId,
          ...(invocation.operation !== undefined ? [invocation.operation] : []),
          ...(invocation.json ? ["--json"] : []),
          ...(invocation.execute ? ["--execute"] : []),
          ...(invocation.args.length > 0 ? ["--", ...invocation.args] : []),
        ],
        { from: "user" },
      );
      return;
    }
    await parseCli();
    return;
  }

  const handledByAppAlias = await maybeRunAppAliasRoute(process.argv.slice(2), {
    staticRootCommands: rootCommandNames(program),
  });
  if (handledByAppAlias) {
    process.exit(process.exitCode ?? 0);
  }

  await parseCli();
}

/** Parse the process arguments. An unknown command, at any level, is a usage error even when a help flag follows it. */
function parseCli(): Promise<Command> {
  return program.parseAsync([...process.argv.slice(0, 2), ...argsForUsageContract(process.argv.slice(2), program)]);
}

function rootCommandNames(command: Command): Set<string> {
  const names = new Set<string>();
  for (const subcommand of command.commands) {
    names.add(subcommand.name());
    for (const alias of subcommand.aliases()) names.add(alias);
  }
  return names;
}
