import "reflect-metadata";
import { z } from "zod";
import { Arg, CliOnly, Command, CommandAccess, Group, Option, Returns } from "../decorators.js";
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
  assertCanUseApp,
  filterVisibleAppChecks,
  filterVisibleAppManifests,
  type RaviAppManifestRecord,
} from "../../apps/index.js";

import {
  CONTRACT_EXIT_POLICY,
  CONTRACT_EXIT_USAGE,
  contractDryRun,
  contractFail,
  errorDiagnostic,
} from "../agent-contract.js";
import { AppRequestPlanError, buildAppInstallPlan, buildAppTrustPlan } from "../../apps/owner-request.js";
import { AppStoreError } from "../../apps/store/types.js";
import { GrantRequestError, previewGrantRequest, requestGrant } from "../../permissions/grant-requests/service.js";
import type { AppInstallGrantPlan, AppTrustGrantPlan } from "../../permissions/grant-requests/types.js";
import { grantRequester } from "../grant-requester.js";
import { trustApp, untrustApp } from "../../apps/trust.js";

function requireTrustOperator(op: string, asJson?: boolean): void {
  if (hasRuntimeInvocationContext()) {
    contractFail(
      op,
      "APP_TRUST_OPERATOR_ONLY",
      "App trust is written directly only from the operator's local terminal; a turn asks the installation owner instead.",
      {
        asJson,
        exitCode: 3,
        diagnostic: errorDiagnostic("Runtime invocations cannot manage app trust", { operation: op }),
        details: {
          suggestedAction:
            op === "apps trust"
              ? "ravi apps request-trust <id> --execute: the owner approves it on Slack or WhatsApp; nothing changes until then."
              : "Revoking trust stays with the operator's terminal; tell the owner which app to untrust.",
        },
      },
    );
  }
}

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

const appsOwnerRequestReturnSchema = z.object({
  status: z.literal("pending"),
  requestId: z.string(),
  reused: z.boolean(),
  expiresAt: z.number(),
  profile: z.enum(["app-trust", "app-install"]),
  app: z.string(),
  deliveries: z.array(z.object({ contactId: z.string(), channel: z.string() })),
  hints: z.array(z.string()),
});

function failAppRequestPlan(op: string, error: AppRequestPlanError, asJson?: boolean): never {
  return contractFail(op, error.code, error.message, {
    asJson,
    exitCode: error.code === "APP_TRUST_NOT_REQUESTED" ? CONTRACT_EXIT_POLICY : CONTRACT_EXIT_USAGE,
    diagnostic: errorDiagnostic(error, { operation: op }),
    details: { suggestedAction: error.suggestedAction },
  });
}

const APP_REQUEST_ERROR_CODES: Record<GrantRequestError["code"], string> = {
  already_held: "APP_REQUEST_ALREADY_HELD",
  recently_rejected: "APP_REQUEST_RECENTLY_REJECTED",
  no_adapter: "APP_APPROVAL_UNAVAILABLE",
  no_eligible_grantor: "APP_APPROVER_UNAVAILABLE",
  undeliverable: "APP_APPROVER_UNREACHABLE",
};

const APP_REQUEST_NEXT_STEP: Record<GrantRequestError["code"], string> = {
  already_held: "Nothing was requested: it is already in place. Use the app.",
  recently_rejected:
    "Nothing was requested. The owner said no; do not ask again until the window ends or something changed, and tell the person who asked.",
  no_adapter:
    "Nothing was requested. No channel that reaches the owner is connected to this runtime; the operator can still run `ravi apps trust|install` from a terminal.",
  no_eligible_grantor:
    "Nothing was requested. The installation needs an owner (a contact tagged permission-owner that holds admin) reachable on a connected channel; the operator can still run `ravi apps trust|install` from a terminal.",
  undeliverable: "Nothing was requested. The owner exists but the message did not go out; retry in a minute.",
};

/** Offer an app plan to the owner (or show the plan without --execute). */
async function sendAppOwnerRequest(
  op: string,
  plan: AppTrustGrantPlan | AppInstallGrantPlan,
  options: { asJson?: boolean; execute: boolean },
) {
  const mapError = (error: unknown): never => {
    if (!(error instanceof GrantRequestError)) throw error;
    return contractFail(op, APP_REQUEST_ERROR_CODES[error.code], error.message, {
      asJson: options.asJson,
      exitCode: error.code === "undeliverable" ? 1 : CONTRACT_EXIT_POLICY,
      diagnostic: errorDiagnostic(error, { operation: op }),
      details: {
        suggestedAction: APP_REQUEST_NEXT_STEP[error.code],
        retryable: error.code === "undeliverable",
      },
    });
  };
  if (!options.execute) {
    let preview: ReturnType<typeof previewGrantRequest>;
    try {
      preview = previewGrantRequest(plan);
    } catch (error) {
      return mapError(error);
    }
    contractDryRun(
      op,
      {
        ...plan,
        approverMode: "owner",
        approvers: preview.grantors.length,
        channels: [...new Set(preview.grantors.map((grantor) => grantor.channel))],
        effect:
          "The owner is asked on the channel where they can be reached (a card on Slack, a reply 'aprovo' on WhatsApp). Nothing changes unless they approve this exact plan, once, within 10 minutes.",
      },
      { asJson: options.asJson },
    );
  }
  let result: Awaited<ReturnType<typeof requestGrant>>;
  try {
    result = await requestGrant({ plan, requester: grantRequester() });
  } catch (error) {
    return mapError(error);
  }
  const payload = {
    status: "pending" as const,
    requestId: result.request.id,
    reused: result.reused,
    expiresAt: result.request.expiresAt,
    profile: plan.profile,
    app: plan.appId,
    deliveries: result.deliveries.map((delivery) => ({ contactId: delivery.contactId, channel: delivery.channel })),
    hints: [
      `Asked the owner on ${[...new Set(result.deliveries.map((delivery) => delivery.channel))].join(", ")}. Nothing changes until they approve. Check with: ravi permissions request-status ${result.request.id}`,
    ],
  };
  if (options.asJson) printJson(payload);
  else {
    console.log(
      `${payload.reused ? "already pending" : "requested"}: ${plan.profile} for app:${plan.appId}, request ${payload.requestId}`,
    );
    for (const hint of payload.hints) console.log(hint);
  }
  return payload;
}

function printAppLine(record: z.infer<typeof appSummarySchema>): void {
  const status = record.valid ? "ok" : "invalid";
  const interfaces = record.interfaceNames.length > 0 ? record.interfaceNames.join(",") : "none";
  console.log(`- ${record.id} :: ${record.source} :: ${status} :: ${interfaces} :: ${record.name ?? "(unnamed)"}`);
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
      "Trust this exact app manifest for restricted turns (operator terminal; from a turn use `apps request-trust`)",
  })
  @CliOnly({
    inTurn: {
      message: "From a turn, ask the installation owner to approve it in their channel instead.",
      suggestedAction:
        "ravi apps request-trust <id> --execute (the owner approves on Slack or WhatsApp; nothing changes until then)",
    },
  })
  @CommandAccess({ kind: "mutate", resource: "apps", action: "trust", risk: "high", requiresConfirmation: true })
  @Returns(z.object({ id: z.string(), trusted: z.boolean(), changed: z.boolean() }))
  trust(
    @Arg("id", { description: "App id" }) id: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({ flags: "--execute", description: "Confirm trust in the current manifest" }) execute?: boolean,
  ) {
    requireTrustOperator("apps trust", asJson);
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

  @Command({ name: "untrust", description: "Revoke restricted-turn app trust (operator terminal only)" })
  @CliOnly()
  @CommandAccess({ kind: "mutate", resource: "apps", action: "untrust", risk: "high" })
  @Returns(z.object({ id: z.string(), trusted: z.boolean(), changed: z.boolean() }))
  untrust(
    @Arg("id", { description: "App id" }) id: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    requireTrustOperator("apps untrust", asJson);
    id = normalizeAppId(id);
    const result = { id, trusted: false, changed: untrustApp(id).changed };
    if (asJson) printJson(result);
    else console.log(`Revoked trust for ${id}.`);
    return result;
  }

  @Command({
    name: "request-trust",
    description:
      "Ask the installation owner, in the channel where they are, to trust this app's exact manifest for restricted turns",
  })
  @CommandAccess({ kind: "mutate", resource: "apps", action: "request", risk: "medium", requiresConfirmation: true })
  @Returns(appsOwnerRequestReturnSchema)
  async requestTrust(
    @Arg("id", { description: "App id" }) id: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({
      flags: "--execute",
      description: "Send the request to the owner. Without it, prints the plan and exits 3",
    })
    execute?: boolean,
  ) {
    const op = "apps request-trust";
    let plan: AppTrustGrantPlan;
    try {
      plan = buildAppTrustPlan(id);
    } catch (error) {
      if (error instanceof AppRequestPlanError) failAppRequestPlan(op, error, asJson);
      failAppsCommand(op, error, asJson);
    }
    return sendAppOwnerRequest(op, plan, { asJson, execute: execute === true });
  }

  @Command({
    name: "request-install",
    description:
      "Ask the installation owner, in the channel where they are, to install an app from a local folder (and optionally show it to agents and trust it)",
  })
  @CommandAccess({ kind: "mutate", resource: "apps", action: "request", risk: "medium", requiresConfirmation: true })
  @Returns(appsOwnerRequestReturnSchema)
  async requestInstall(
    @Option({ flags: "--from <dir>", description: "Absolute path of the app folder on the host (holds ravi.app.json)" })
    from?: string,
    @Option({ flags: "--allow <agents>", description: "Comma-separated agents that see and run the app after install" })
    allow?: string,
    @Option({ flags: "--trust", description: "Also trust the installed manifest for restricted turns" })
    trust?: boolean,
    @Option({ flags: "--allow-code", description: "Accept an app that runs commands other than ravi" })
    allowCode?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({
      flags: "--execute",
      description: "Send the request to the owner. Without it, prints the plan and exits 3",
    })
    execute?: boolean,
  ) {
    const op = "apps request-install";
    if (!from?.trim()) {
      contractFail(op, "USAGE_ERROR", "--from <dir> is required.", {
        asJson,
        exitCode: CONTRACT_EXIT_USAGE,
        diagnostic: errorDiagnostic("--from <dir> is required.", { operation: op }),
        details: { suggestedAction: "Pass the absolute path of the app folder, the one that holds ravi.app.json." },
      });
    }
    let plan: AppInstallGrantPlan;
    try {
      plan = buildAppInstallPlan({
        sourceDir: from.trim(),
        allowCode: allowCode === true,
        trust: trust === true,
        allowAgents: (allow ?? "").split(","),
      });
    } catch (error) {
      if (error instanceof AppRequestPlanError) failAppRequestPlan(op, error, asJson);
      if (error instanceof AppStoreError) {
        contractFail(op, error.code, error.message, {
          asJson,
          exitCode: error.exitCode === 3 ? CONTRACT_EXIT_POLICY : error.exitCode === 2 ? CONTRACT_EXIT_USAGE : 1,
          diagnostic: errorDiagnostic(error, { operation: op }),
          details: {
            suggestedAction:
              error.code === "APP_CODE_REQUIRES_OPT_IN"
                ? "If the owner should be asked anyway, repeat with --allow-code; the request says the app runs its own code."
                : "Fix the app folder and ask again; nothing was requested.",
          },
        });
      }
      failAppsCommand(op, error, asJson);
    }
    return sendAppOwnerRequest(op, plan, { asJson, execute: execute === true });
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

      console.log(`${app.id} :: ${app.name ?? "(unnamed)"}`);
      console.log(`version: ${app.version ?? "unknown"}`);
      console.log(`source: ${app.source}`);
      console.log(`path: ${app.path}`);
      console.log(`interfaces: ${app.interfaceNames.join(", ") || "none"}`);
      console.log(`status: ${app.valid ? "ok" : "invalid"}`);
      if (app.errors.length > 0) {
        console.log("errors:");
        for (const error of app.errors) console.log(`  - ${error}`);
      }
      if (app.warnings.length > 0) {
        console.log("warnings:");
        for (const warning of app.warnings) console.log(`  - ${warning}`);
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
          console.log(`- ${result.id} :: ${result.path}`);
          for (const error of result.errors) console.log(`  error: ${error}`);
        }
      }

      for (const result of payload.results.filter((entry) => entry.warnings.length > 0)) {
        console.log(`warnings for ${result.id}:`);
        for (const warning of result.warnings) console.log(`  - ${warning}`);
      }
      if (!payload.ok && getContext({ localOnly: true })?.suppressCliOutput !== true) process.exitCode = 1;
      return payload;
    } catch (error) {
      failAppsCommand("apps check", error, asJson);
    }
  }

  @Command({ name: "run", description: "Run a Ravi app operation through the runtime app router" })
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
    const wantsJson = asJson === true || getContext({ localOnly: true })?.suppressCliOutput === true;
    const result = await runAppOperation({
      appId: id,
      operation,
      args: rest ?? [],
      json: wantsJson,
      execute: execute === true,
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
