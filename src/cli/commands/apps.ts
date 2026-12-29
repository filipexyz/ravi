import "reflect-metadata";
import { z } from "zod";
import { Arg, Command, CommandAccess, Group, Option, Returns } from "../decorators.js";
import { fail, getContext, hasRuntimeInvocationContext } from "../context.js";
import { buildCliOffsetPagination, paginateCliItems } from "../pagination.js";
import { enforceRaviAppRunResult, throwRaviAppContractError } from "../../apps/error-contract.js";
import {
  buildAppsGuide,
  checkAppManifests,
  deleteApp,
  discoverAppManifests,
  getAppManifest,
  importCliApp,
  normalizeAppSource,
  normalizeAppId,
  RaviAppError,
  scaffoldApp,
  printAppRunResult,
  runAppOperation,
  APPS_RUN_REMOTE_TIMEOUT_MS,
  assertCanUseApp,
  filterVisibleAppChecks,
  filterVisibleAppManifests,
  type RaviAppManifestRecord,
} from "../../apps/index.js";

import { contractDryRun, contractFail, errorDiagnostic } from "../agent-contract.js";
import { AppRequestPlanError, buildAppTrustPlan } from "../../apps/owner-request.js";
import { appsOwnerRequestReturnSchema, failAppRequestPlan, sendAppOwnerRequest } from "../app-owner-request.js";
import type { AppTrustGrantPlan } from "../../permissions/grant-requests/types.js";
import { trustApp, untrustApp } from "../../apps/trust.js";

function printJson(payload: unknown): void {
  console.log(JSON.stringify(payload, null, 2));
}

function failAppsCommand(op: string, error: unknown, asJson?: boolean): never {
  if (error instanceof RaviAppError) throwRaviAppContractError(op, error, asJson);
  fail(error instanceof Error ? error.message : String(error));
}

const jsonValueSchema: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

const appPermissionProviderSchemaSummarySchema = z.object({
  kind: z.enum(["ref", "inline", "unknown"]),
  ref: z.string().nullable(),
  schema: z.string().nullable(),
  type: z.string().nullable(),
});

const appPermissionProviderSchema = z.object({
  id: z.string(),
  version: z.string(),
  interface: z.enum(["builtin", "cli", "script"]),
  operation: z.string(),
  decisionSchema: appPermissionProviderSchemaSummarySchema,
  requestSchema: appPermissionProviderSchemaSummarySchema,
  timeoutMs: z.number().optional(),
  cacheTtlSec: z.number().optional(),
  failClosed: z.literal(true),
  scope: z.array(z.string()).optional(),
});

const appPermissionsSchema = z.object({
  required: z.array(z.string()),
  optional: z.array(z.string()),
  mutating: z.array(z.string()),
  provider: appPermissionProviderSchema.nullable(),
});

const appSummarySchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  version: z.string().nullable(),
  description: z.string().nullable(),
  schema: z.string().nullable(),
  source: z.enum(["repo", "plugin", "state"]),
  path: z.string(),
  relativePath: z.string(),
  rootPath: z.string(),
  interfaceNames: z.array(z.string()),
  permissions: appPermissionsSchema,
  valid: z.boolean(),
  errors: z.array(z.string()),
  warnings: z.array(z.string()),
});

const appDetailSchema = appSummarySchema.extend({
  manifest: z.unknown().nullable(),
});

const paginationSchema = z.object({
  limit: z.number(),
  offset: z.number(),
  returned: z.number(),
  total: z.number(),
  hasMore: z.boolean(),
  nextOffset: z.number().nullable(),
  nextCommand: z.string().nullable(),
});

const appCheckResultSchema = z.object({
  id: z.string(),
  path: z.string(),
  source: z.enum(["repo", "plugin", "state"]),
  ok: z.boolean(),
  errors: z.array(z.string()),
  warnings: z.array(z.string()),
});

const appsListReturnSchema = z.object({
  total: z.number(),
  pagination: paginationSchema,
  items: z.array(appSummarySchema),
  apps: z.array(appSummarySchema),
});

const appsShowReturnSchema = z.object({
  app: appDetailSchema,
});

const appsCheckReturnSchema = z.object({
  ok: z.boolean(),
  checked: z.number(),
  results: z.array(appCheckResultSchema),
});

const appScaffoldFileSchema = z.object({
  kind: z.enum(["cli", "manifest", "spec", "skill"]),
  path: z.string(),
  action: z.enum(["planned", "created", "overwritten", "preserved"]),
});

const appBuilderGuidanceSchema = z.object({
  skill: z.string(),
  command: z.string(),
  spec: z.string(),
  reviewChecklist: z.array(z.string()),
});

const appsScaffoldReturnSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  command: z.string(),
  dryRun: z.boolean(),
  force: z.boolean(),
  cliPath: z.string().nullable(),
  manifestPath: z.string(),
  specPath: z.string().nullable(),
  skillPath: z.string().nullable(),
  skill: z.string().nullable(),
  files: z.array(appScaffoldFileSchema),
  manifest: z.record(z.string(), jsonValueSchema),
  builder: appBuilderGuidanceSchema,
  nextCommands: z.array(z.string()),
});

const appDeleteFileSchema = z.object({
  kind: z.enum(["manifest", "spec", "skill"]),
  path: z.string(),
  action: z.enum(["planned", "deleted", "not_found"]),
});

const appsDeleteReturnSchema = z.object({
  id: z.string(),
  dryRun: z.boolean(),
  files: z.array(appDeleteFileSchema),
  removedDirs: z.array(z.string()),
  nextCommands: z.array(z.string()),
});

const appImportCliOperationCandidateSchema = z.object({
  id: z.string(),
  name: z.string(),
  command: z.string(),
  description: z.string().nullable(),
  json: z.boolean(),
  mutating: z.boolean(),
  destructive: z.boolean(),
  streaming: z.boolean(),
  interactive: z.boolean(),
  confidence: z.enum(["high", "medium", "low"]),
  reviewRequired: z.array(z.string()),
});

const appsImportCliReturnSchema = appsScaffoldReturnSchema.extend({
  sourceCommand: z.string(),
  source: z.enum(["manifest", "registry", "help"]),
  confidence: z.enum(["high", "medium", "low"]),
  operationCandidates: z.array(appImportCliOperationCandidateSchema),
  debugCandidates: z.array(appImportCliOperationCandidateSchema),
  warnings: z.array(z.string()),
  reviewRequired: z.array(z.string()),
});

const appGuidePromptSchema = z.object({
  id: z.string(),
  title: z.string(),
  prompt: z.string(),
  commands: z.array(z.string()),
});

const appsGuideReturnSchema = z.object({
  appId: z.string().nullable(),
  app: appDetailSchema.nullable(),
  skill: z.string(),
  skillGate: z.object({
    group: z.string(),
    skill: z.string(),
  }),
  builder: appBuilderGuidanceSchema,
  prompts: z.array(appGuidePromptSchema),
  nextCommands: z.array(z.string()),
});

const appsRunReturnSchema = z.object({
  ok: z.boolean(),
  appId: z.string().nullable(),
  operation: z.string().nullable(),
  operationId: z.string().nullable(),
  interface: z.enum(["builtin", "cli", "script"]).nullable(),
  mutating: z.boolean(),
  status: z.enum(["completed", "blocked", "failed"]),
  durationMs: z.number(),
  result: z.unknown().optional(),
  error: z.string().optional(),
  errorCode: z.string().optional(),
  dryRun: z.literal(true).optional(),
  plan: z
    .object({
      appId: z.string(),
      operationId: z.string(),
      interface: z.enum(["builtin", "cli", "script"]),
      mutating: z.literal(true),
      argumentCount: z.number(),
    })
    .optional(),
  command: z.string().optional(),
  handler: z.string().optional(),
  channel: z.string().optional(),
  exitCode: z.number().nullable().optional(),
  stdout: z.string().optional(),
  stderr: z.string().optional(),
  callerContextId: z.string().optional(),
  childContextId: z.string().optional(),
  permissionProvider: z
    .object({
      providerId: z.string(),
      providerVersion: z.string(),
      providerOperationId: z.string(),
      interface: z.enum(["builtin", "cli", "script"]),
      requestId: z.string(),
      decision: z.enum(["allow", "deny", "needs_grant", "not_applicable", "error", "invalid"]),
      reasonCode: z.string().nullable(),
      reason: z.string().optional(),
      reasonPresent: z.boolean().optional(),
      durationMs: z.number(),
      cache: z.object({
        hit: z.boolean(),
        ttlSec: z.number().optional(),
      }),
      grantSuggestion: z
        .object({
          subject: z.object({ type: z.string(), id: z.string() }),
          relation: z.string(),
          object: z.object({ type: z.string(), id: z.string() }),
          ttlSec: z.number().optional(),
          reasonPresent: z.boolean().optional(),
        })
        .optional(),
      audit: z
        .object({
          policyVersion: z.string().optional(),
          evidenceCount: z.number(),
        })
        .optional(),
      error: z.string().optional(),
    })
    .optional(),
});

function toProviderSchemaSummary(value: unknown): z.infer<typeof appPermissionProviderSchemaSummarySchema> {
  if (typeof value === "string") {
    return { kind: "ref", ref: value, schema: null, type: null };
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    return {
      kind: "inline",
      ref: null,
      schema: typeof record.schema === "string" ? record.schema : null,
      type: typeof record.type === "string" ? record.type : null,
    };
  }
  return { kind: "unknown", ref: null, schema: null, type: null };
}

function toPermissionsSummary(record: RaviAppManifestRecord): z.infer<typeof appPermissionsSchema> {
  const provider = record.permissions.provider
    ? {
        ...record.permissions.provider,
        decisionSchema: toProviderSchemaSummary(record.permissions.provider.decisionSchema),
        requestSchema: toProviderSchemaSummary(record.permissions.provider.requestSchema),
      }
    : null;
  return { ...record.permissions, provider };
}

function toSummary(record: RaviAppManifestRecord): z.infer<typeof appSummarySchema> {
  return {
    id: record.id,
    name: record.name,
    version: record.version,
    description: record.description,
    schema: record.schema,
    source: record.source,
    path: record.path,
    relativePath: record.relativePath,
    rootPath: record.rootPath,
    interfaceNames: record.interfaceNames,
    permissions: toPermissionsSummary(record),
    valid: record.valid,
    errors: record.errors,
    warnings: record.warnings,
  };
}

function toDetail(record: RaviAppManifestRecord): z.infer<typeof appDetailSchema> {
  return {
    ...toSummary(record),
    manifest: record.manifest,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * One line of the text output of `apps list`, `apps show` and `apps check`, which also print invalid manifests and
 * the errors that quote them: control characters (escape sequences and line breaks included), the line and paragraph
 * separators and the bidirectional marks are printed as `\uXXXX`, so a manifest value can neither drive the terminal
 * nor start a line of its own. `--json` keeps the manifest and the errors as they are.
 */
function escapeControls(value: string): string {
  return value.replace(
    /[\p{Cc}\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function printLine(line: string): void {
  console.log(escapeControls(line));
}

/** The credential providers and the engine range a manifest declares, read as-is: `apps check` reports malformed ones. */
function manifestDeclarationLines(manifest: unknown): string[] {
  if (!isRecord(manifest)) return [];
  const lines: string[] = [];
  for (const [provider, entry] of Object.entries(isRecord(manifest.credentials) ? manifest.credentials : {})) {
    const declaration = isRecord(entry) ? entry : {};
    const connection = isRecord(declaration.connection) ? declaration.connection : {};
    const parts: string[] = [];
    if (typeof connection.flag === "string") {
      const fallback = typeof connection.default === "string" ? `, default "${connection.default}"` : "";
      parts.push(`flag ${connection.flag}${fallback}`);
    }
    if (typeof declaration.health === "string") parts.push(`health ${declaration.health}`);
    const operations = isRecord(declaration.actions) ? Object.keys(declaration.actions).length : 0;
    parts.push(`${operations} ${operations === 1 ? "operation declares" : "operations declare"} actions`);
    lines.push(`credentials: ${provider} (${parts.join("; ")})`);
  }
  if (isRecord(manifest.engines) && typeof manifest.engines.ravi === "string") {
    lines.push(`engines: ravi ${manifest.engines.ravi}`);
  }
  return lines;
}

function printAppLine(record: z.infer<typeof appSummarySchema>): void {
  const status = record.valid ? "ok" : "invalid";
  const interfaces = record.interfaceNames.length > 0 ? record.interfaceNames.join(",") : "none";
  printLine(`- ${record.id} :: ${record.source} :: ${status} :: ${interfaces} :: ${record.name ?? "(unnamed)"}`);
}

@Group({
  name: "apps",
  description: "Discover and validate Ravi app manifests",
  scope: "open",
})
export class AppsCommands {
  @Command({
    name: "trust",
    description:
      "Trust this exact app manifest for restricted turns. From the operator's terminal it applies; from a turn it asks the installation owner, who approves in their channel",
  })
  @CommandAccess({ kind: "mutate", resource: "apps", action: "trust", risk: "high", requiresConfirmation: true })
  @Returns(
    z.union([z.object({ id: z.string(), trusted: z.boolean(), changed: z.boolean() }), appsOwnerRequestReturnSchema]),
  )
  trust(
    @Arg("id", { description: "App id" }) id: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({
      flags: "--execute",
      description:
        "Trust it (terminal), or send the request to the owner (turn). Without it, prints the plan and exits 3",
    })
    execute?: boolean,
  ) {
    if (hasRuntimeInvocationContext()) {
      // A turn never writes trust itself and is never sent to a terminal: the owner approves the exact plan.
      let plan: AppTrustGrantPlan;
      try {
        plan = buildAppTrustPlan(id);
      } catch (error) {
        if (error instanceof AppRequestPlanError) failAppRequestPlan("apps trust", error, asJson);
        failAppsCommand("apps trust", error, asJson);
      }
      return sendAppOwnerRequest("apps trust", plan, { asJson, execute: execute === true });
    }
    let record: RaviAppManifestRecord;
    try {
      record = getAppManifest(id);
    } catch (error) {
      failAppsCommand("apps trust", error, asJson);
    }
    if (!record.valid || record.manifest?.sandbox?.callableFromRestrictedTurns !== true) {
      contractFail(
        "apps trust",
        "APP_TRUST_NOT_REQUESTED",
        "A valid manifest must request sandbox.callableFromRestrictedTurns.",
        {
          asJson,
          exitCode: 3,
          diagnostic: errorDiagnostic("Manifest did not request restricted-turn calls", { operation: "apps trust" }),
        },
      );
    }
    if (execute !== true) contractDryRun("apps trust", { id: record.id, manifest: record.path }, { asJson });
    const result = { id: record.id, trusted: true, changed: trustApp(record).changed };
    if (asJson) printJson(result);
    else console.log(`Trusted ${record.id}. Changing its manifest revokes this trust.`);
    return result;
  }

  @Command({
    name: "untrust",
    description: "Revoke restricted-turn app trust. It only takes power away, so a turn may run it too",
  })
  @CommandAccess({ kind: "mutate", resource: "apps", action: "untrust", risk: "high" })
  @Returns(z.object({ id: z.string(), trusted: z.boolean(), changed: z.boolean() }))
  untrust(
    @Arg("id", { description: "App id" }) id: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    id = normalizeAppId(id);
    const result = { id, trusted: false, changed: untrustApp(id).changed };
    if (asJson) printJson(result);
    else console.log(`Revoked trust for ${id}.`);
    return result;
  }

  @Command({ name: "list", description: "List discovered Ravi apps" })
  @CommandAccess({ kind: "read", resource: "apps", action: "list", risk: "low" })
  @Returns(appsListReturnSchema)
  list(
    @Option({ flags: "--source <source>", description: "Filter by source: repo|plugin|state" }) source?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({ flags: "--limit <n>", description: "Page size (default: 50, max: 500)" }) limit?: string,
    @Option({ flags: "--offset <n>", description: "Number of matching apps to skip (default: 0)" }) offset?: string,
  ) {
    try {
      const normalizedSource = normalizeAppSource(source);
      const records = filterVisibleAppManifests(
        discoverAppManifests({ ...(normalizedSource ? { source: normalizedSource } : {}) }),
      );
      const page = paginateCliItems(records.map(toSummary), { limit, offset });
      const pagination = buildCliOffsetPagination({
        baseCommand: ["ravi", "apps", "list"],
        limit: page.limit,
        offset: page.offset,
        returned: page.items.length,
        total: page.total,
        options: ["--source", normalizedSource ?? null],
      });
      const payload = { total: page.total, pagination, items: page.items, apps: page.items };

      if (asJson) {
        printJson(payload);
        return payload;
      }

      if (page.items.length === 0) {
        console.log("No Ravi apps found.");
      } else {
        console.log(
          `Ravi apps (${page.items.length} returned of ${page.total}, limit ${page.limit}, offset ${page.offset}):`,
        );
        for (const app of page.items) printAppLine(app);
        if (pagination.nextCommand) {
          console.log("\nNext page:");
          console.log(`  ${pagination.nextCommand}`);
        }
      }
      return payload;
    } catch (error) {
      failAppsCommand("apps list", error, asJson);
    }
  }

  @Command({ name: "show", description: "Show a Ravi app manifest" })
  @CommandAccess({ kind: "read", resource: "apps", action: "show", risk: "low" })
  @Returns(appsShowReturnSchema)
  show(
    @Arg("id", { description: "App id" }) id: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    try {
      assertCanUseApp(id);
      const app = toDetail(getAppManifest(id));
      const payload = { app };

      if (asJson) {
        printJson(payload);
        return payload;
      }

      printLine(`${app.id} :: ${app.name ?? "(unnamed)"}`);
      printLine(`version: ${app.version ?? "unknown"}`);
      printLine(`source: ${app.source}`);
      printLine(`path: ${app.path}`);
      printLine(`interfaces: ${app.interfaceNames.join(", ") || "none"}`);
      for (const line of manifestDeclarationLines(app.manifest)) printLine(line);
      printLine(`status: ${app.valid ? "ok" : "invalid"}`);
      if (app.errors.length > 0) {
        printLine("errors:");
        for (const error of app.errors) printLine(`  - ${error}`);
      }
      if (app.warnings.length > 0) {
        printLine("warnings:");
        for (const warning of app.warnings) printLine(`  - ${warning}`);
      }
      return payload;
    } catch (error) {
      failAppsCommand("apps show", error, asJson);
    }
  }

  @Command({ name: "check", description: "Validate Ravi app manifests without executing app code" })
  @CommandAccess({ kind: "read", resource: "apps", action: "check", risk: "low" })
  @Returns(appsCheckReturnSchema)
  check(
    @Arg("id", { required: false, description: "Optional app id. Omit to check all discovered apps." }) id?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    try {
      if (id?.trim()) assertCanUseApp(id);
      const results = filterVisibleAppChecks(checkAppManifests(id));
      const payload = {
        ok: results.every((result) => result.ok),
        checked: results.length,
        results,
      };

      if (asJson) {
        printJson(payload);
        if (!payload.ok && getContext({ localOnly: true })?.suppressCliOutput !== true) process.exitCode = 1;
        return payload;
      }

      if (payload.checked === 0) {
        console.log("No Ravi apps found.");
      } else if (payload.ok) {
        console.log(`All ${payload.checked} Ravi app manifest(s) are valid.`);
      } else {
        console.log(
          `${payload.results.filter((result) => !result.ok).length} of ${payload.checked} app manifest(s) failed.`,
        );
        for (const result of payload.results.filter((entry) => !entry.ok)) {
          printLine(`- ${result.id} :: ${result.path}`);
          for (const error of result.errors) printLine(`  error: ${error}`);
        }
      }

      for (const result of payload.results.filter((entry) => entry.warnings.length > 0)) {
        printLine(`warnings for ${result.id}:`);
        for (const warning of result.warnings) printLine(`  - ${warning}`);
      }
      if (!payload.ok && getContext({ localOnly: true })?.suppressCliOutput !== true) process.exitCode = 1;
      return payload;
    } catch (error) {
      failAppsCommand("apps check", error, asJson);
    }
  }

  @Command({
    name: "run",
    description: "Run a Ravi app operation through the runtime app router",
    // App CLI operations have no time bound of their own (a blog publish renders, ships a Page and waits on GitHub).
    // The gateway's 30 s default cut the wait while the app kept running; see APPS_RUN_REMOTE_TIMEOUT_MS.
    remoteTimeoutMs: APPS_RUN_REMOTE_TIMEOUT_MS,
  })
  @CommandAccess({
    kind: "mutate",
    resource: "apps",
    action: "run",
    risk: "high",
    redactions: ["args"],
    requiresConfirmation: true,
  })
  @Returns(appsRunReturnSchema)
  async run(
    @Arg("id", { description: "App id" }) id: string,
    @Arg("operation", { required: false, description: "Operation name. Defaults to app help." }) operation?: string,
    @Arg("args", { required: false, variadic: true, description: "Operation arguments" }) rest?: string[],
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({ flags: "--execute", description: "Execute a mutating app operation" }) execute?: boolean,
  ) {
    const callContext = getContext({ localOnly: true });
    const wantsJson = asJson === true || callContext?.suppressCliOutput === true;
    // The native apps_run runs in the daemon: the app is looked up in the session workspace the runtime host recorded
    // for the turn (`turnCwd`), the same one its trust gate read (spec runtime/native-tools). `cwd` is never read here:
    // through the gateway it is the caller's x-ravi-cwd, and `tools invoke` re-stamps that context as transport "tool".
    // Without `turnCwd` apps are looked up as before, from the process cwd (the daemon's, or the local CLI's).
    const toolCall = callContext?.transport === "tool";
    const turnCwd = callContext?.turnCwd;
    const callerCwd = toolCall && typeof turnCwd === "string" && turnCwd ? turnCwd : undefined;
    // A tool call runs in the daemon, where an app's inherited stdout reaches nobody: its output is captured and given
    // back to the caller as text even without --json (printAppRunResult).
    const captureOutput = wantsJson || toolCall;
    const result = await runAppOperation({
      appId: id,
      operation,
      args: rest ?? [],
      json: captureOutput,
      execute: execute === true,
      ...(callerCwd ? { cwd: callerCwd } : {}),
    });

    enforceRaviAppRunResult(result, wantsJson);
    printAppRunResult(result, { json: wantsJson });
    return result;
  }

  @Command({ name: "scaffold", description: "Create a Ravi app scaffold from the app contract" })
  @CommandAccess({ kind: "mutate", resource: "apps", action: "scaffold", risk: "medium" })
  @Returns(appsScaffoldReturnSchema)
  scaffold(
    @Arg("id", { description: "Stable app id, e.g. music or music/player" }) id: string,
    @Option({ flags: "--name <name>", description: "Human display name" }) name?: string,
    @Option({ flags: "--description <text>", description: "Short app description" }) description?: string,
    @Option({ flags: "--command <command>", description: "Implementation CLI command (default: generated bun cli.ts)" })
    command?: string,
    @Option({ flags: "--dry-run", description: "Print planned files without writing" }) dryRun?: boolean,
    @Option({
      flags: "--force",
      description: "Overwrite scaffold contracts while preserving an existing implementation CLI",
    })
    force?: boolean,
    @Option({ flags: "--skip-ui", description: "Do not include interfaces.ui in the manifest" }) skipUi?: boolean,
    @Option({ flags: "--skip-skill", description: "Do not create a skill skeleton" }) skipSkill?: boolean,
    @Option({ flags: "--skip-spec", description: "Do not create an app spec skeleton" }) skipSpec?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    try {
      const payload = scaffoldApp({
        id,
        name,
        description,
        command,
        dryRun,
        force,
        includeUi: skipUi !== true,
        includeSkill: skipSkill !== true,
        includeSpec: skipSpec !== true,
      });

      if (asJson) {
        printJson(payload);
        return payload;
      }

      console.log(`${payload.dryRun ? "Planned" : "Created"} Ravi app scaffold: ${payload.id}`);
      for (const file of payload.files) {
        console.log(`- ${file.action} ${file.kind}: ${file.path}`);
      }
      console.log(`\nBuilder: ${payload.builder.command}`);
      console.log("Review checklist:");
      for (const item of payload.builder.reviewChecklist) console.log(`- ${item}`);
      console.log("\nNext commands:");
      for (const nextCommand of payload.nextCommands) console.log(`  ${nextCommand}`);
      return payload;
    } catch (error) {
      failAppsCommand("apps scaffold", error, asJson);
    }
  }

  @Command({ name: "delete", description: "Delete scaffold-owned artifacts for a Ravi app" })
  @CommandAccess({ kind: "mutate", resource: "apps", action: "delete", risk: "high" })
  @Returns(appsDeleteReturnSchema)
  delete(
    @Arg("id", { description: "App id to delete" }) id: string,
    @Option({ flags: "--dry-run", description: "Print planned deletions without removing files" }) dryRun?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    try {
      const payload = deleteApp({ id, dryRun });

      if (asJson) {
        printJson(payload);
        return payload;
      }

      console.log(`${payload.dryRun ? "Planned" : "Deleted"} scaffold artifacts for app: ${payload.id}`);
      for (const file of payload.files) {
        console.log(`- ${file.action} ${file.kind}: ${file.path}`);
      }
      for (const dir of payload.removedDirs) {
        console.log(`- removed empty dir: ${dir}`);
      }
      if (payload.nextCommands.length > 0) {
        console.log("\nNext commands:");
        for (const nextCommand of payload.nextCommands) console.log(`  ${nextCommand}`);
      }
      return payload;
    } catch (error) {
      failAppsCommand("apps delete", error, asJson);
    }
  }

  @Command({ name: "import-cli", description: "Create a Ravi app draft from an existing CLI contract" })
  @CommandAccess({ kind: "mutate", resource: "apps", action: "import-cli", risk: "high" })
  @Returns(appsImportCliReturnSchema)
  importCli(
    @Arg("command", { description: "CLI command to import, e.g. 'ravi apps' or 'my-cli'" }) command: string,
    @Option({ flags: "--id <id>", description: "Stable app id to generate" }) id?: string,
    @Option({ flags: "--name <name>", description: "Human display name" }) name?: string,
    @Option({ flags: "--description <text>", description: "Short app description" }) description?: string,
    @Option({ flags: "--source <source>", description: "Import source: auto|manifest|registry|help" }) source?: string,
    @Option({ flags: "--dry-run", description: "Print planned files without writing" }) dryRun?: boolean,
    @Option({ flags: "--force", description: "Overwrite existing scaffold files" }) force?: boolean,
    @Option({ flags: "--skip-ui", description: "Do not include interfaces.ui in the manifest" }) skipUi?: boolean,
    @Option({ flags: "--skip-skill", description: "Do not create a skill skeleton" }) skipSkill?: boolean,
    @Option({ flags: "--skip-spec", description: "Do not create an app spec skeleton" }) skipSpec?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    try {
      const appId = id?.trim();
      if (!appId) throw new Error("Missing --id <app-id> for CLI import.");
      const normalizedSource = normalizeImportSource(source);
      const payload = importCliApp({
        id: appId,
        command,
        name,
        description,
        ...(normalizedSource ? { source: normalizedSource } : {}),
        dryRun,
        force,
        includeUi: skipUi !== true,
        includeSkill: skipSkill !== true,
        includeSpec: skipSpec !== true,
      });

      if (asJson) {
        printJson(payload);
        return payload;
      }

      console.log(`${payload.dryRun ? "Planned" : "Created"} Ravi app import: ${payload.id}`);
      console.log(`source: ${payload.source} (${payload.confidence})`);
      console.log(`command: ${payload.sourceCommand}`);
      console.log(`operations: ${payload.operationCandidates.length}`);
      if (payload.debugCandidates.length > 0) console.log(`debug candidates: ${payload.debugCandidates.length}`);
      for (const warning of payload.warnings) console.log(`warning: ${warning}`);
      for (const item of payload.reviewRequired) console.log(`review: ${item}`);
      for (const file of payload.files) console.log(`- ${file.action} ${file.kind}: ${file.path}`);
      console.log(`\nBuilder: ${payload.builder.command}`);
      console.log("Review checklist:");
      for (const item of payload.builder.reviewChecklist) console.log(`- ${item}`);
      console.log("\nNext commands:");
      for (const nextCommand of payload.nextCommands) console.log(`  ${nextCommand}`);
      return payload;
    } catch (error) {
      failAppsCommand("apps import-cli", error, asJson);
    }
  }

  @Command({ name: "guide", description: "Print agent guidance for discovering, scaffolding, and operating Ravi apps" })
  @CommandAccess({ kind: "read", resource: "apps", action: "guide", risk: "low" })
  @Returns(appsGuideReturnSchema)
  guide(
    @Arg("id", { required: false, description: "Optional app id for app-specific prompts" }) id?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    return this.printGuide(id, asJson);
  }

  @Command({ name: "prompts", description: "Print all built-in Ravi apps agent prompts" })
  @CommandAccess({ kind: "read", resource: "apps", action: "prompts", risk: "low" })
  @Returns(appsGuideReturnSchema)
  prompts(
    @Arg("id", { required: false, description: "Optional app id for app-specific prompts" }) id?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    return this.printGuide(id, asJson);
  }

  private printGuide(id?: string, asJson?: boolean): z.infer<typeof appsGuideReturnSchema> | undefined {
    try {
      const guide = buildAppsGuide(id);
      const payload = {
        ...guide,
        app: guide.app ? toDetail(guide.app) : null,
      };

      if (asJson) {
        printJson(payload);
        return payload;
      }

      console.log("Ravi Apps guide");
      console.log(`skill: ${payload.skill}`);
      console.log(`skill gate: ${payload.skillGate.group} -> ${payload.skillGate.skill}`);
      console.log(`builder: ${payload.builder.command}`);
      if (payload.app) {
        console.log(`app: ${payload.app.id} (${payload.app.interfaceNames.join(", ") || "no interfaces"})`);
      }
      for (const prompt of payload.prompts) {
        console.log(`\n${prompt.id}: ${prompt.title}`);
        console.log(prompt.prompt);
        for (const command of prompt.commands) console.log(`  ${command}`);
      }
      return payload;
    } catch (error) {
      failAppsCommand("apps prompts", error, asJson);
    }
  }
}

function normalizeImportSource(value?: string): "auto" | "manifest" | "registry" | "help" | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === "auto" || normalized === "manifest" || normalized === "registry" || normalized === "help") {
    return normalized;
  }
  throw new Error(`Invalid import source: ${value}. Use auto|manifest|registry|help.`);
}
