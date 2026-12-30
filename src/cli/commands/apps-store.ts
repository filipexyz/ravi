import "reflect-metadata";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import {
  addBlock,
  buildIndex,
  renewBlocklist,
  signFile,
  verifyRepo,
  writeKeysFile,
} from "../../apps/store/index-build.js";
import {
  commitChange,
  commitRollback,
  planRollback,
  prepareLocalInstall,
  prepareOfficialInstall,
  prepareOfficialUpdate,
  searchIndex,
  setExposure,
  uninstallApp,
  verifyInstalled,
  type StorePlan,
} from "../../apps/store/install.js";
import { loadCachedSource, refreshSource } from "../../apps/store/source.js";
import { OFFICIAL_APP_SOURCE } from "../../apps/store/trust.js";
import { APP_CLASSES, AppStoreError, appGrantsSchema, appReceiptSchema } from "../../apps/store/types.js";
import { publish } from "../../nats.js";
import {
  AppRequestPlanError,
  buildAppAllowPlan,
  buildAppInstallPlan,
  buildAppRollbackPlan,
  buildOfficialAppPlan,
} from "../../apps/owner-request.js";
import { clearAppHookMutes } from "../../apps/hooks/bindings.js";
import { readReceipt } from "../../apps/store/receipts.js";
import { trustApp } from "../../apps/trust.js";
import type { AppInstallGrantPlan } from "../../permissions/grant-requests/types.js";
import {
  appsOwnerRequestReturnSchema,
  failAppRequestPlan,
  ownerCommandRequestReturnSchema,
  sendAppOwnerRequest,
  sendOwnerRequest,
} from "../app-owner-request.js";
import { buildAppsIndexSignPlan } from "../../apps/store/sign-owner-command.js";
import { grantRequester } from "../grant-requester.js";
import { getAppManifest, normalizeAppId } from "../../apps/service.js";
import {
  CONTRACT_EXIT_POLICY,
  CONTRACT_EXIT_USAGE,
  contractDryRun,
  contractFail,
  errorDiagnostic,
} from "../agent-contract.js";
import { resolveCallerPath } from "../caller-cwd.js";
import { getContext, hasRuntimeInvocationContext } from "../context.js";
import { Arg, CliOnly, Command, CommandAccess, Group, Option, Returns } from "../decorators.js";

function printJson(payload: unknown): void {
  console.log(JSON.stringify(payload, null, 2));
}

function failStore(op: string, error: unknown, asJson?: boolean): never {
  if (error instanceof AppStoreError) {
    contractFail(op, error.code, error.message, {
      asJson,
      exitCode: error.exitCode === 2 ? CONTRACT_EXIT_USAGE : error.exitCode === 3 ? CONTRACT_EXIT_POLICY : 1,
      details: error.details as Record<string, unknown>,
      diagnostic: errorDiagnostic(error.message, { operation: op }),
    });
  }
  throw error;
}

/**
 * Installing, exposing and signing belong to the operator's own terminal.
 * A process launched by an agent turn or the gateway is refused, even when
 * its grants would cover the command (spec apps/store, "Who installs").
 */
const exposureReturnSchema = z.object({
  id: z.string(),
  agent: z.string(),
  changed: z.boolean(),
  /** The operator's terminal only: a turn is not told which agents see the app. */
  exposedTo: z.array(z.string()).optional(),
});

/** The store plan and receipt as the operator's terminal returns them. */
const storeChangeListSchema = z.object({ added: z.array(z.string()), removed: z.array(z.string()) });
const storePlanReturnSchema = z.object({
  action: z.enum(["install", "update", "rollback"]),
  id: z.string(),
  source: z.enum(["official", "local"]),
  version: z.string(),
  class: z.enum(APP_CLASSES),
  treeHash: z.string(),
  grants: appGrantsSchema,
  from: z.object({ version: z.string(), treeHash: z.string() }).nullable(),
  grantsDiff: z
    .object({
      contextAllow: storeChangeListSchema,
      operations: storeChangeListSchema.extend({ changed: z.array(z.string()) }),
      hooks: storeChangeListSchema.extend({ changed: z.array(z.string()) }),
    })
    .nullable(),
  exposedTo: z.array(z.string()),
  notes: z.array(z.string()),
});
const storeReceiptReturnSchema = appReceiptSchema;

/** Build the official install or update plan a turn sends to the owner; plan errors carry their next step. */
async function officialPlanForTurn(
  op: string,
  input: {
    id: string;
    version?: string;
    skipCooldown?: boolean;
    allowAgents: readonly string[];
    trust: boolean;
    dryRun: boolean;
    asJson?: boolean;
  },
): Promise<AppInstallGrantPlan | { upToDate: true; id: string; version: string }> {
  try {
    return await buildOfficialAppPlan({ ...input, askedBy: grantRequester() });
  } catch (error) {
    if (error instanceof AppRequestPlanError) failAppRequestPlan(op, error, input.asJson);
    failStore(op, error, input.asJson);
  }
}

/**
 * Best effort: an audit event with who removed the app. It stays in the audit
 * stream; nothing notifies the owner today. Never blocks the uninstall.
 */
function auditTurnUninstall(id: string, version: string): void {
  const ctx = getContext();
  void Promise.resolve()
    .then(() =>
      publish("ravi.audit.app_uninstall", {
        appId: id,
        version,
        agentId: ctx?.agentId ?? null,
        sessionName: ctx?.sessionName ?? null,
        timestamp: new Date().toISOString(),
      }),
    )
    .catch((error: unknown) => {
      console.error(
        `[audit] app uninstall event could not be emitted: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
}

function requireOperatorTerminal(op: string, asJson?: boolean): void {
  if (!hasRuntimeInvocationContext()) return;
  const message = `${op} runs only in the operator's own terminal, not from an agent turn or the gateway.`;
  contractFail(op, "APP_STORE_OPERATOR_ONLY", message, {
    asJson,
    exitCode: CONTRACT_EXIT_POLICY,
    diagnostic: errorDiagnostic(message, { operation: op }),
  });
}

function appId(op: string, value: string, asJson?: boolean): string {
  try {
    return normalizeAppId(value);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    contractFail(op, "USAGE_ERROR", message, {
      asJson,
      exitCode: CONTRACT_EXIT_USAGE,
      diagnostic: errorDiagnostic(message, { operation: op }),
    });
  }
}

function printPlan(plan: StorePlan): void {
  console.log(`${plan.action} ${plan.id}@${plan.version} (${plan.class}, ${plan.source})`);
  if (plan.from) console.log(`  from ${plan.from.version}`);
  console.log(`  tree ${plan.treeHash}`);
  console.log(`  context.allow: ${plan.grants.contextAllow.join(", ") || "(none)"}`);
  if (plan.grants.connections.length > 0) {
    console.log(`  credentials: ${plan.grants.connections.join(", ")} (the connection is chosen per installation)`);
  }
  for (const [id, operation] of Object.entries(plan.grants.operations)) {
    console.log(`  ${operation.mutating ? "writes" : "reads "} ${id}: ${operation.runs ?? "(none)"}`);
  }
  for (const [name, line] of Object.entries(plan.grants.hooks ?? {})) {
    console.log(`  turn hook ${name}: ${line}`);
  }
  console.log(`  visible to: ${plan.exposedTo.join(", ") || "no agent"}`);
  for (const note of plan.notes) console.log(`  note: ${note}`);
}

const searchReturnSchema = z.object({
  source: z.string(),
  indexSerial: z.number(),
  refreshedAt: z.string().nullable(),
  apps: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      description: z.string(),
      publisher: z.string(),
      latest: z.string().nullable(),
      class: z.enum(["compose", "connector", "code"]).nullable(),
      installed: z.string().nullable(),
      blocked: z.boolean(),
    }),
  ),
});

const refreshReturnSchema = z.object({
  source: z.string(),
  changed: z.boolean(),
  keysSerial: z.number(),
  indexSerial: z.number(),
  blockSerial: z.number(),
  apps: z.number(),
  refreshedAt: z.string().nullable(),
});

const verifyReturnSchema = z.object({
  ok: z.boolean(),
  apps: z.array(
    z.object({
      id: z.string(),
      version: z.string(),
      source: z.enum(["official", "local"]),
      state: z.enum(["active", "quarantined"]),
      ok: z.boolean(),
      problems: z.array(z.string()),
      exposedTo: z.array(z.string()),
    }),
  ),
});

@Group({
  name: "apps",
  description: "Discover and validate Ravi app manifests",
  scope: "open",
})
export class AppsStoreCommands {
  @Command({ name: "search", description: "Search the official Ravi Apps index" })
  @CommandAccess({ kind: "read", resource: "apps", action: "search", risk: "low" })
  @Returns(searchReturnSchema)
  async search(
    @Arg("query", { required: false, description: "Text to match in id, name or description" }) query?: string,
    @Option({ flags: "--refresh", description: "Fetch the signed index before searching" }) refresh?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const op = "apps search";
    try {
      const verified = (!refresh && loadCachedSource()) || (await refreshSource());
      const payload = {
        source: verified.source.id,
        indexSerial: verified.index.serial,
        refreshedAt: verified.state.refreshedAt,
        apps: searchIndex(verified, query),
      };
      if (asJson) printJson(payload);
      else if (payload.apps.length === 0) console.log("No app matches.");
      else {
        for (const app of payload.apps) {
          const installed = app.installed ? ` (installed ${app.installed})` : "";
          const blocked = app.blocked ? " [blocked]" : "";
          console.log(`- ${app.id}@${app.latest ?? "?"} :: ${app.class ?? "?"} :: ${app.name}${installed}${blocked}`);
          if (app.description) console.log(`    ${app.description}`);
        }
      }
      return payload;
    } catch (error) {
      failStore(op, error, asJson);
    }
  }

  @Command({ name: "refresh", description: "Fetch and verify the signed official index, keys and block list" })
  @CommandAccess({ kind: "mutate", resource: "apps", action: "refresh", risk: "low" })
  @Returns(refreshReturnSchema)
  async refresh(@Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean) {
    try {
      const verified = await refreshSource();
      const payload = {
        source: verified.source.id,
        changed: verified.changed,
        keysSerial: verified.keys.serial,
        indexSerial: verified.index.serial,
        blockSerial: verified.blocklist.serial,
        apps: Object.keys(verified.index.apps).length,
        refreshedAt: verified.state.refreshedAt,
      };
      if (asJson) printJson(payload);
      else
        console.log(
          `Index ${payload.indexSerial} verified: ${payload.apps} apps${payload.changed ? " (updated)" : ""}.`,
        );
      return payload;
    } catch (error) {
      failStore("apps refresh", error, asJson);
    }
  }

  @Command({ name: "verify", description: "Check installed store apps against their receipts and the block list" })
  @CommandAccess({ kind: "read", resource: "apps", action: "verify", risk: "low" })
  @Returns(verifyReturnSchema)
  async verify(
    @Arg("id", { required: false, description: "Installed app id. Omit to verify every store app." }) id?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const op = "apps verify";
    try {
      const all = verifyInstalled(id ? appId(op, id, asJson) : undefined);
      // An agent sees only the store apps exposed to it, and never who else sees them.
      const caller = hasRuntimeInvocationContext() ? (getContext()?.agentId ?? null) : undefined;
      const apps =
        caller === undefined
          ? all
          : all
              .filter((app) => caller !== null && app.exposedTo.includes(caller))
              .map((app) => ({ ...app, exposedTo: [] }));
      if (id && caller !== undefined && apps.length === 0) {
        throw new AppStoreError("APP_NOT_INSTALLED", `${id} is not installed from the store.`, 1);
      }
      const payload = { ok: apps.every((app) => app.ok), apps };
      if (!payload.ok && getContext({ localOnly: true })?.suppressCliOutput !== true) process.exitCode = 1;
      if (asJson) printJson(payload);
      else if (apps.length === 0) console.log("No app was installed from the store.");
      else {
        for (const app of apps) {
          console.log(
            `- ${app.id}@${app.version} :: ${app.ok ? "ok" : "PROBLEM"} :: visible to ${app.exposedTo.join(", ") || "no agent"}`,
          );
          for (const problem of app.problems) console.log(`    ${problem}`);
        }
      }
      return payload;
    } catch (error) {
      failStore(op, error, asJson);
    }
  }

  @Command({
    name: "install",
    description:
      "Install an app from the official index, or from a folder with --from. From a turn, a folder install asks the installation owner, who approves in their channel",
  })
  @CommandAccess({ kind: "mutate", resource: "apps", action: "install", risk: "high", requiresConfirmation: true })
  @Returns(
    z.union([
      z.object({
        installed: z.literal(true),
        id: z.string(),
        version: z.string(),
        treeHash: z.string(),
        exposedTo: z.array(z.string()),
        trusted: z.boolean(),
      }),
      appsOwnerRequestReturnSchema,
    ]),
  )
  async install(
    @Arg("id", { required: false, description: "App id in the index (omit with --from)" }) id?: string,
    @Option({ flags: "--version <version>", description: "Exact version (default: newest installable)" })
    version?: string,
    @Option({
      flags: "--from <dir>",
      description: "Install a local app folder instead of the index (absolute path when called from a turn)",
    })
    from?: string,
    @Option({ flags: "--allow-code", description: "With --from: accept an app that runs commands other than ravi" })
    allowCode?: boolean,
    @Option({ flags: "--allow <agents>", description: "Comma-separated agents that see and run the app after install" })
    allow?: string,
    @Option({ flags: "--trust", description: "Also trust the installed manifest for restricted turns" })
    trust?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({
      flags: "--execute",
      description:
        "Install (terminal), or send the request to the owner (turn); default is a dry-run that shows the plan (exit 3)",
    })
    execute?: boolean,
  ) {
    const op = "apps install";
    if (!id && !from) {
      contractFail(op, "USAGE_ERROR", "Give an app id, or --from <dir>.", {
        asJson,
        exitCode: CONTRACT_EXIT_USAGE,
        diagnostic: errorDiagnostic("Give an app id, or --from <dir>.", { operation: op }),
      });
    }
    const allowAgents = (allow ?? "").split(",");
    if (hasRuntimeInvocationContext()) {
      if (!from) {
        // The index version is downloaded and verified now; the owner's approval applies exactly those files.
        const official = await officialPlanForTurn(op, {
          id: appId(op, id!, asJson),
          version,
          allowAgents,
          trust: trust === true,
          dryRun: execute !== true,
          asJson,
        });
        if ("upToDate" in official) {
          const message = `${official.id}@${official.version} is already installed; use ravi apps update.`;
          contractFail(op, "APP_ALREADY_INSTALLED", message, {
            asJson,
            exitCode: CONTRACT_EXIT_USAGE,
            diagnostic: errorDiagnostic(message, { operation: op }),
          });
        }
        return sendAppOwnerRequest(op, official, { asJson, execute: execute === true });
      }
      // A turn never installs itself and is never sent to a terminal: the owner approves the exact plan.
      let plan: AppInstallGrantPlan;
      try {
        plan = buildAppInstallPlan({
          // The plan reads the folder in the daemon: it first passes the asking person's file authority.
          sourceDir: resolveCallerPath(from.trim(), "read"),
          allowCode: allowCode === true,
          trust: trust === true,
          allowAgents,
        });
        if (id && plan.appId !== appId(op, id, asJson)) {
          throw new AppStoreError("APP_PACKAGE_INVALID", `The folder holds app ${plan.appId}, not ${id}.`, 2);
        }
      } catch (error) {
        if (error instanceof AppRequestPlanError) failAppRequestPlan(op, error, asJson);
        failStore(op, error, asJson);
      }
      return sendAppOwnerRequest(op, plan, { asJson, execute: execute === true });
    }
    try {
      const prepared = from
        ? prepareLocalInstall(resolveCallerPath(from, "read"), { allowCode })
        : await prepareOfficialInstall(appId(op, id!, asJson), { version, persist: execute === true });
      if (from && id && prepared.plan.id !== appId(op, id, asJson)) {
        throw new AppStoreError("APP_PACKAGE_INVALID", `The folder holds app ${prepared.plan.id}, not ${id}.`, 2);
      }
      if (!execute) {
        if (!asJson) printPlan(prepared.plan);
        contractDryRun(op, { ...prepared.plan, allow: allowAgents.filter(Boolean), trust: trust === true }, { asJson });
      }
      const receipt = commitChange(prepared);
      let exposedTo = receipt.exposedTo;
      for (const agent of [...new Set(allowAgents.map((entry) => entry.trim()).filter(Boolean))]) {
        exposedTo = setExposure(receipt.id, agent, true).receipt.exposedTo;
      }
      let trusted = false;
      if (trust === true) {
        const record = getAppManifest(receipt.id);
        if (!record.valid || record.manifest?.sandbox?.callableFromRestrictedTurns !== true) {
          throw new AppStoreError(
            "APP_TRUST_NOT_REQUESTED",
            `${receipt.id} was installed, but its manifest does not request sandbox.callableFromRestrictedTurns: it was not trusted.`,
            3,
          );
        }
        trustApp(record);
        trusted = true;
      }
      const payload = {
        installed: true as const,
        id: receipt.id,
        version: receipt.version,
        treeHash: receipt.treeHash,
        exposedTo,
        trusted,
      };
      if (asJson) printJson(payload);
      else {
        console.log(`Installed ${receipt.id}@${receipt.version}.${trusted ? " Trusted for restricted turns." : ""}`);
        if (exposedTo.length === 0)
          console.log(`No agent sees it yet. Next: ravi apps allow ${receipt.id} --agent <agent> --execute`);
        else console.log(`Visible to ${exposedTo.join(", ")}.`);
      }
      return payload;
    } catch (error) {
      failStore(op, error, asJson);
    }
  }

  @Command({
    name: "update",
    description:
      "Update an installed official app to the newest version. From a turn it asks the installation owner, who approves on their channel; from the operator's terminal it applies",
  })
  @CommandAccess({ kind: "mutate", resource: "apps", action: "update", risk: "high", requiresConfirmation: true })
  @Returns(
    z.union([
      z.object({ updated: z.literal(false), id: z.string(), version: z.string() }),
      z.object({ updated: z.literal(true), plan: storePlanReturnSchema, receipt: storeReceiptReturnSchema }),
      appsOwnerRequestReturnSchema,
    ]),
  )
  async update(
    @Arg("id", { description: "Installed app id" }) id: string,
    @Option({ flags: "--version <version>", description: "Exact version (default: newest installable)" })
    version?: string,
    @Option({ flags: "--now", description: "Skip the 24-hour wait after a version is published" }) now?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({
      flags: "--execute",
      description:
        "Update (terminal), or send the request to the owner (turn); default is a dry-run that shows the plan (exit 3)",
    })
    execute?: boolean,
  ) {
    const op = "apps update";
    const normalized = appId(op, id, asJson);
    if (hasRuntimeInvocationContext()) {
      if (!readReceipt(normalized)) {
        failStore(
          op,
          new AppStoreError("APP_NOT_INSTALLED", `${normalized} is not installed from the store.`, 1, {
            id: normalized,
          }),
          asJson,
        );
      }
      // The new version is downloaded and verified now; the owner's approval applies exactly those files.
      const official = await officialPlanForTurn(op, {
        id: normalized,
        version,
        skipCooldown: now === true,
        allowAgents: [],
        trust: false,
        dryRun: execute !== true,
        asJson,
      });
      if ("upToDate" in official) {
        const payload = { updated: false as const, id: official.id, version: official.version };
        if (asJson) printJson(payload);
        else console.log(`${official.id}@${official.version} is up to date.`);
        return payload;
      }
      return sendAppOwnerRequest(op, official, { asJson, execute: execute === true });
    }
    try {
      const prepared = await prepareOfficialUpdate(normalized, {
        version,
        skipCooldown: now,
        persist: execute === true,
      });
      if ("upToDate" in prepared) {
        const payload = { updated: false as const, id: prepared.id, version: prepared.version };
        if (asJson) printJson(payload);
        else console.log(`${prepared.id}@${prepared.version} is up to date.`);
        return payload;
      }
      if (!execute) {
        if (!asJson) printPlan(prepared.plan);
        contractDryRun(op, { ...prepared.plan }, { asJson });
      }
      const receipt = commitChange(prepared);
      const payload = { updated: true as const, plan: prepared.plan, receipt };
      if (asJson) printJson(payload);
      else console.log(`Updated ${receipt.id} to ${receipt.version}.`);
      return payload;
    } catch (error) {
      failStore(op, error, asJson);
    }
  }

  @Command({
    name: "rollback",
    description:
      "Go back to the previous installed version of a store app. From a turn it asks the installation owner, who approves on their channel; from the operator's terminal it applies",
  })
  @CommandAccess({ kind: "mutate", resource: "apps", action: "rollback", risk: "medium", requiresConfirmation: true })
  @Returns(
    z.union([
      z.object({
        rolledBack: z.literal(true),
        plan: storePlanReturnSchema.extend({ packagePath: z.string() }),
        receipt: storeReceiptReturnSchema,
      }),
      appsOwnerRequestReturnSchema,
    ]),
  )
  async rollback(
    @Arg("id", { description: "Installed app id" }) id: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({
      flags: "--execute",
      description:
        "Roll back (terminal), or send the request to the owner (turn); default is a dry-run that shows the plan (exit 3)",
    })
    execute?: boolean,
  ) {
    const op = "apps rollback";
    const normalized = appId(op, id, asJson);
    if (hasRuntimeInvocationContext()) {
      // The earlier version can carry other grants: the owner approves the exact version the store kept.
      let plan: AppInstallGrantPlan;
      try {
        plan = buildAppRollbackPlan(normalized);
      } catch (error) {
        failStore(op, error, asJson);
      }
      return sendAppOwnerRequest(op, plan, { asJson, execute: execute === true });
    }
    try {
      const plan = planRollback(normalized);
      if (!execute) {
        if (!asJson) printPlan(plan);
        contractDryRun(op, { ...plan }, { asJson });
      }
      const receipt = commitRollback(plan);
      const payload = { rolledBack: true as const, plan, receipt };
      if (asJson) printJson(payload);
      else console.log(`${receipt.id} is back on ${receipt.version}.`);
      return payload;
    } catch (error) {
      failStore(op, error, asJson);
    }
  }

  @Command({
    name: "uninstall",
    description:
      "Remove a store app for every agent (kept in the store's trash; only the operator restores it). It only takes power away, so a turn may run it too; a turn's uninstall publishes an audit event (ravi.audit.app_uninstall), and nobody is notified",
  })
  @CommandAccess({ kind: "mutate", resource: "apps", action: "uninstall", risk: "medium" })
  @Returns(z.object({ uninstalled: z.literal(true), id: z.string(), version: z.string(), trash: z.string() }))
  async uninstall(
    @Arg("id", { description: "Installed app id" }) id: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const op = "apps uninstall";
    try {
      const result = uninstallApp(appId(op, id, asJson));
      clearAppHookMutes({ appId: result.id });
      const payload = { uninstalled: true, ...result };
      // The removal reaches every agent: from a turn it leaves an audit event with who did it.
      if (hasRuntimeInvocationContext()) auditTurnUninstall(result.id, result.version);
      if (asJson) printJson(payload);
      else console.log(`Uninstalled ${result.id}@${result.version}; its files are in ${result.trash}.`);
      return payload;
    } catch (error) {
      failStore(op, error, asJson);
    }
  }

  @Command({
    name: "allow",
    description:
      "Let one agent see and run a store app. From a turn it asks the installation owner, who approves on their channel; from the operator's terminal it applies",
    requiredAnyOfOptions: ["agent"],
  })
  @CommandAccess({ kind: "mutate", resource: "apps", action: "allow", risk: "high", requiresConfirmation: true })
  @Returns(z.union([exposureReturnSchema, appsOwnerRequestReturnSchema]))
  async allow(
    @Arg("id", { description: "Installed app id" }) id: string,
    @Option({ flags: "--agent <agent>", description: "Agent id" }) agent?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({ flags: "--execute", description: "Allow; default is a dry-run that shows the plan (exit 3)" })
    execute?: boolean,
  ) {
    const op = "apps allow";
    if (!agent) {
      contractFail(op, "USAGE_ERROR", "--agent is required.", {
        asJson,
        exitCode: CONTRACT_EXIT_USAGE,
        diagnostic: errorDiagnostic("--agent is required.", { operation: op }),
      });
    }
    const normalized = appId(op, id, asJson);
    if (hasRuntimeInvocationContext()) {
      // A turn never widens which agents see an app by itself, and is never sent to a terminal:
      // the owner approves this exact version for this one agent.
      let plan: ReturnType<typeof buildAppAllowPlan>;
      try {
        plan = buildAppAllowPlan(normalized, agent);
      } catch (error) {
        if (error instanceof AppRequestPlanError) failAppRequestPlan(op, error, asJson);
        failStore(op, error, asJson);
      }
      return sendAppOwnerRequest(op, plan, { asJson, execute: execute === true });
    }
    try {
      if (!execute) {
        const hooks = readReceipt(normalized)?.grants.hooks ?? {};
        contractDryRun(
          op,
          {
            id: normalized,
            agent,
            note: "The agent still needs its own grants for what the app runs (for example execute:group:pages).",
            ...(Object.keys(hooks).length > 0
              ? {
                  turnHooks: hooks,
                  turnHooksNote: `On every turn of ${agent}, external contacts included, the app's sandboxed hook runs and what it returns goes into the turn as an operator instruction. Switch it off at once with: ravi apps hooks off ${normalized} --agent ${agent}`,
                }
              : {}),
          },
          { asJson },
        );
      }
      const agentId = agent.trim();
      const { receipt, changed } = setExposure(normalized, agentId, true);
      // A fresh allow starts the hooks the preview showed: an old "switch off" does not outlive it.
      clearAppHookMutes({ appId: receipt.id, agentId });
      const payload = { id: receipt.id, agent: agentId, changed, exposedTo: receipt.exposedTo };
      if (asJson) printJson(payload);
      else console.log(`${receipt.id} is visible to ${receipt.exposedTo.join(", ")}.`);
      return payload;
    } catch (error) {
      failStore(op, error, asJson);
    }
  }

  @Command({
    name: "revoke",
    description: "Hide a store app from one agent. It only takes power away, so a turn may run it too",
    requiredAnyOfOptions: ["agent"],
  })
  @CommandAccess({ kind: "mutate", resource: "apps", action: "revoke", risk: "low" })
  @Returns(exposureReturnSchema)
  async revoke(
    @Arg("id", { description: "Installed app id" }) id: string,
    @Option({ flags: "--agent <agent>", description: "Agent id" }) agent?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const op = "apps revoke";
    if (!agent) {
      contractFail(op, "USAGE_ERROR", "--agent is required.", {
        asJson,
        exitCode: CONTRACT_EXIT_USAGE,
        diagnostic: errorDiagnostic("--agent is required.", { operation: op }),
      });
    }
    try {
      const { receipt, changed } = setExposure(appId(op, id, asJson), agent, false);
      // Which agents see the app is the operator's view: a turn learns only what it changed.
      const payload = hasRuntimeInvocationContext()
        ? { id: receipt.id, agent, changed }
        : { id: receipt.id, agent, changed, exposedTo: receipt.exposedTo };
      if (asJson) printJson(payload);
      else if ("exposedTo" in payload)
        console.log(`${receipt.id} is visible to ${receipt.exposedTo.join(", ") || "no agent"}.`);
      else console.log(`${receipt.id} is hidden from ${agent}.`);
      return payload;
    } catch (error) {
      failStore(op, error, asJson);
    }
  }
}

function readKey(op: string, path: string | undefined, asJson?: boolean): string {
  if (!path) {
    contractFail(op, "USAGE_ERROR", "--key <path> is required.", {
      asJson,
      exitCode: CONTRACT_EXIT_USAGE,
      diagnostic: errorDiagnostic("--key <path> is required.", { operation: op }),
    });
  }
  // The private key is read with this process's authority: the caller must be able to read it.
  return readFileSync(resolveCallerPath(path, "read"), "utf8");
}

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

@Group({
  name: "apps.index",
  description: "Build and sign a Ravi Apps index repository (maintainers)",
  scope: "open",
})
export class AppsIndexCommands {
  @Command({ name: "build", description: "Build bundles and an unsigned index.json from apps/<id>/ folders" })
  @CommandAccess({ kind: "mutate", resource: "apps.index", action: "build", risk: "low" })
  @CliOnly()
  async build(
    @Arg("dir", { required: false, description: "Index repository folder (default: current folder)" }) dir?: string,
    @Option({ flags: "--publisher <name>", description: "Publisher name for new apps (default: ravi)" })
    publisher?: string,
    @Option({ flags: "--expires-days <n>", description: "Days until the index expires (default: 30)" })
    expiresDays?: string,
    @Option({ flags: "--check", description: "Validate and print the result without writing" }) check?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const op = "apps index build";
    requireOperatorTerminal(op, asJson);
    try {
      const result = buildIndex({
        repoDir: resolve(dir ?? "."),
        publisher,
        expiresDays: expiresDays ? Number(expiresDays) : undefined,
        dryRun: check === true,
      });
      if (asJson) printJson(result);
      else {
        for (const entry of result.added)
          console.log(`+ ${entry.id}@${entry.version} (${entry.class}) ${entry.treeHash}`);
        for (const entry of result.unchanged) console.log(`= ${entry.id}@${entry.version}`);
        console.log(
          result.written
            ? `index.json serial ${result.index.serial} written; sign it with ravi apps index sign index.json --key <publish key>.`
            : "Check passed; nothing was written.",
        );
      }
      return result;
    } catch (error) {
      failStore(op, error, asJson);
    }
  }

  @Command({
    name: "sign",
    description:
      "Sign keys.json, index.json or blocklist.json with an Ed25519 key file. From a turn it asks the installation owner, who approves on their channel; from the operator's terminal it applies",
  })
  @CommandAccess({ kind: "mutate", resource: "apps.index", action: "sign", risk: "medium", requiresConfirmation: true })
  @Returns(
    z.union([
      z.object({ file: z.string(), signature: z.string(), publicKey: z.string() }),
      ownerCommandRequestReturnSchema,
    ]),
  )
  async sign(
    @Arg("file", { description: "File to sign; writes <file>.sig (absolute from a turn)" }) file: string,
    @Option({ flags: "--key <path>", description: "Ed25519 private key (PKCS#8 PEM; absolute from a turn)" })
    key?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({ flags: "--execute", description: "From a turn: send the request to the owner (default shows the plan)" })
    execute?: boolean,
  ) {
    const op = "apps index sign";
    if (hasRuntimeInvocationContext()) {
      // A turn never signs with the host's key by itself: the owner approves this file and this key.
      if (!key) {
        contractFail(op, "USAGE_ERROR", "--key <path> is required.", {
          asJson,
          exitCode: CONTRACT_EXIT_USAGE,
          diagnostic: errorDiagnostic("--key <path> is required.", { operation: op }),
        });
      }
      let plan: ReturnType<typeof buildAppsIndexSignPlan>;
      try {
        // The plan reads the file and the key in the daemon: both pass the asking person's file authority.
        plan = buildAppsIndexSignPlan(resolveCallerPath(file, "read"), resolveCallerPath(key, "read"));
      } catch (error) {
        failStore(op, error, asJson);
      }
      return sendOwnerRequest(op, plan, { asJson, execute: execute === true });
    }
    try {
      const result = signFile(resolve(file), readKey(op, key, asJson));
      const payload = { file: resolve(file), signature: `${resolve(file)}.sig`, publicKey: result.publicKey };
      if (asJson) printJson(payload);
      else console.log(`Signed ${payload.file} with ${payload.publicKey}.`);
      return payload;
    } catch (error) {
      failStore(op, error, asJson);
    }
  }

  @Command({ name: "keys", description: "Write keys.json naming the publication and block keys" })
  @CommandAccess({ kind: "mutate", resource: "apps.index", action: "keys", risk: "medium" })
  @CliOnly()
  async keys(
    @Arg("dir", { required: false, description: "Index repository folder (default: current folder)" }) dir?: string,
    @Option({ flags: "--publish <keys>", description: "Publication public keys, comma-separated" }) publish?: string,
    @Option({ flags: "--block <keys>", description: "Block-list public keys, comma-separated" }) block?: string,
    @Option({ flags: "--expires-days <n>", description: "Days until keys.json expires (default: 365)" })
    expiresDays?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const op = "apps index keys";
    requireOperatorTerminal(op, asJson);
    try {
      const keys = writeKeysFile({
        repoDir: resolve(dir ?? "."),
        publish: list(publish),
        block: list(block),
        expiresDays: expiresDays ? Number(expiresDays) : undefined,
      });
      if (asJson) printJson(keys);
      else console.log(`keys.json serial ${keys.serial} written; sign it with the root key.`);
      return keys;
    } catch (error) {
      failStore(op, error, asJson);
    }
  }

  @Command({ name: "block", description: "Add an app version to blocklist.json, or renew it without --id" })
  @CommandAccess({ kind: "mutate", resource: "apps.index", action: "block", risk: "medium" })
  @CliOnly()
  async block(
    @Arg("dir", { required: false, description: "Index repository folder (default: current folder)" }) dir?: string,
    @Option({ flags: "--id <id>", description: "App id to block; omit to only renew the list" }) id?: string,
    @Option({ flags: "--version <version>", description: "Version to block (default: every version)" })
    version?: string,
    @Option({ flags: "--reason <text>", description: "Why it is blocked (shown to operators)" }) reason?: string,
    @Option({ flags: "--expires-days <n>", description: "Days until the list expires (default: 30)" })
    expiresDays?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const op = "apps index block";
    requireOperatorTerminal(op, asJson);
    try {
      const options = {
        repoDir: resolve(dir ?? "."),
        expiresDays: expiresDays ? Number(expiresDays) : undefined,
      };
      const blocklist = id
        ? addBlock({ ...options, id: appId(op, id, asJson), version, reason: reason ?? "" })
        : renewBlocklist(options);
      if (asJson) printJson(blocklist);
      else console.log(`blocklist.json serial ${blocklist.serial} written; sign it with the block key.`);
      return blocklist;
    } catch (error) {
      failStore(op, error, asJson);
    }
  }

  @Command({ name: "verify", description: "Verify a source folder the way a Ravi client would" })
  @CommandAccess({ kind: "read", resource: "apps.index", action: "verify", risk: "low" })
  @CliOnly()
  async verify(
    @Arg("dir", { required: false, description: "Index repository folder (default: current folder)" }) dir?: string,
    @Option({ flags: "--root <keys>", description: "Root public keys, comma-separated (default: the ones in Ravi)" })
    root?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const rootKeys = root ? list(root) : [...OFFICIAL_APP_SOURCE.rootKeys];
    const report = verifyRepo(resolve(dir ?? "."), rootKeys);
    if (!report.ok) {
      if (!asJson) for (const problem of report.problems) console.log(`- ${problem}`);
      contractFail("apps index verify", "APP_INDEX_INVALID", report.problems.join("; "), {
        asJson,
        details: { problems: report.problems },
        diagnostic: errorDiagnostic("The index folder does not verify.", { operation: "apps index verify" }),
      });
    }
    if (asJson) printJson(report);
    else console.log(`OK: ${report.apps} apps, index serial ${report.indexSerial}.`);
    return report;
  }
}
