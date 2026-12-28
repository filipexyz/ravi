import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import "reflect-metadata";
import { Arg, Command, CommandAccess, Group, Option, Returns } from "../decorators.js";
import { CONTRACT_EXIT_USAGE, ContractError, contractFail, pickFields, suggestSimilar } from "../agent-contract.js";
import { fail } from "../context.js";
import { buildCliOffsetPagination } from "../pagination.js";
import {
  runtimeCredentialClassifyReturnSchema,
  runtimeCredentialEnvelopeReturnSchema,
  runtimeCredentialRefreshReturnSchema,
  runtimeCredentialRenameReturnSchema,
  runtimeCredentialSelectReturnSchema,
  runtimeCredentialsListReturnSchema,
  runtimeCredentialStatusReturnSchema,
  runtimeCredentialsStatusReturnSchema,
  runtimeCredentialsUsageReturnSchema,
} from "./operational-return-schemas.js";
import {
  createRuntimeCredential,
  getRuntimeCredential,
  getRuntimeCredentialHealth,
  listRuntimeCredentials,
  listRuntimeProviderHealth,
  recordRuntimeCredentialLimitPressure,
  recordRuntimeCredentialFailure,
  resetRuntimeCredentialHealth,
  serializeRuntimeCredential,
  RuntimeCredentialLabelError,
  RuntimeCredentialIdentifierError,
  assertRuntimeCredentialIdentifiers,
  displayRuntimeCredentialIdentifier,
  displayRuntimeCredentialLabel,
  displayRuntimeCredentialText,
  assertRuntimeCredentialLabelPrintable,
  setRuntimeCredentialEnabled,
} from "../../runtime/credential-store.js";
import {
  previewRuntimeCredentialRename,
  renameRuntimeCredential,
  RuntimeCredentialRenameBlockedError,
  shellQuoteLabel,
} from "../../runtime/credential-rename.js";
import { previewRuntimeCredentialResolution } from "../../runtime/credential-resolver.js";
import {
  readRuntimeCredentialLiveStatuses,
  type RuntimeCredentialLiveStatus,
} from "../../runtime/credential-live-status.js";
import { isDaemonRunArgv } from "../../daemon-stdin.js";
import { findRuntimeCredentialSecretShapeMismatch } from "../../runtime/credential-secret-shape.js";
import { refreshRuntimeCredential, refreshRuntimeCredentialPool } from "../../runtime/credential-refresh.js";
import {
  classifyRuntimeCredentialFailure,
  evaluateCredentialLimitPressure,
} from "../../runtime/credential-classifier.js";
import type {
  RuntimeCredentialInput,
  RuntimeCredentialRecord,
  RuntimeCredentialSecretBinding,
  RuntimeCredentialStatus,
} from "../../runtime/credential-types.js";

/** `usage` reads at most this many credentials per call (the store's page ceiling). */
const USAGE_MAX_CREDENTIALS = 500;
/** Time `usage` spends probing; credentials not reached by then come back as `timeout` without a call. */
const USAGE_PROBE_BUDGET_MS = 90_000;
/** The gateway waits for the probe budget plus one in-flight probe (15 s) and the answer. */
const USAGE_REMOTE_TIMEOUT_MS = 120_000;

function printJson(payload: unknown): void {
  console.log(JSON.stringify(payload, null, 2));
}

function printPayload(payload: unknown, asJson: boolean, human: () => void): void {
  if (asJson) printJson(payload);
  else human();
}

function splitCsv(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseIntOption(value: string | undefined, label: string, fallback = 0): number {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) fail(`${label} must be an integer.`);
  return parsed;
}

function parseHeaders(value: string | undefined): Record<string, string> | undefined {
  if (!value?.trim()) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      fail("--headers must be a JSON object.");
    }
    return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).map(([key, v]) => [key, String(v)]));
  } catch (err) {
    fail(`--headers must be valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function parseSecretEnvBindings(
  secretEnv: string | undefined,
  targetEnv: string | undefined,
  remoteForward: boolean,
): Array<Omit<RuntimeCredentialSecretBinding, "id" | "credentialId" | "createdAt" | "updatedAt">> {
  const sourceNames = splitCsv(secretEnv);
  const targetNames = splitCsv(targetEnv);
  if (sourceNames.length === 0 && targetNames.length === 0) return [];
  if (sourceNames.length !== targetNames.length) {
    fail(
      "Each --secret-env entry must have one matching --target-env entry. Use comma-separated pairs for composite credentials.",
    );
  }
  const seen = new Set<string>();
  return sourceNames.map((source, index) => {
    const target = targetNames[index];
    if (!target) fail("Missing target env for secret env binding.");
    const key = `${source}->${target}`;
    if (seen.has(key)) fail(`Duplicated secret env binding: ${key}`);
    seen.add(key);
    return {
      sourceKind: "env",
      targetKind: "env",
      targetName: target,
      secretRef: `env:${source}`,
      sourceHint: source,
      sensitive: true,
      remoteForward,
    };
  });
}

function buildCredentialInput(options: {
  provider?: string;
  upstream?: string;
  label?: string;
  authMethod?: string;
  secretEnv?: string;
  targetEnv?: string;
  authProfile?: string;
  models?: string;
  agents?: string;
  taskProfiles?: string;
  priority?: string;
  remoteForward?: boolean;
  notes?: string;
  readOnly?: boolean;
}): RuntimeCredentialInput {
  if (!options.provider?.trim()) fail("--provider is required.");
  if (!options.label?.trim()) fail("--label is required.");

  const bindings = parseSecretEnvBindings(options.secretEnv, options.targetEnv, Boolean(options.remoteForward));
  if (options.authProfile?.trim()) {
    bindings.push({
      sourceKind: "provider-profile",
      targetKind: "auth-profile",
      targetName: "profile",
      secretRef: `file:${options.authProfile.trim()}`,
      sourceHint: options.authProfile.trim(),
      sensitive: true,
      remoteForward: false,
    });
  }
  if (!bindings.length) fail("Provide at least one credential source via --secret-env/--target-env or --auth-profile.");

  return {
    label: options.label.trim(),
    runtimeProvider: options.provider.trim(),
    upstreamProvider: options.upstream?.trim() || undefined,
    authMethod: options.authMethod?.trim() || undefined,
    authProfileRef: options.authProfile?.trim() || undefined,
    sourceKind: options.authProfile ? "provider-profile" : "env",
    modelAllowlist: splitCsv(options.models),
    agentAllowlist: splitCsv(options.agents),
    taskProfileAllowlist: splitCsv(options.taskProfiles),
    priority: parseIntOption(options.priority, "--priority", 0),
    notes: options.notes?.trim() || (options.readOnly ? "read-only external credential source" : undefined),
    bindings,
  };
}

// ============================================================
// Manual v2 contract helpers (error envelope + suggestions).
// Text mode keeps the legacy `fail()` behavior; `--json` emits the
// {success:false, error:{code, ...suggestions}} envelope. Exit taxonomy:
// 1 not-found/provider · 2 usage · 3 policy (write brake / dry-run).
//
// SECURITY NOTE: secret values (env var contents, auth profiles) never reach
// this layer — the store only exposes redacted serializations. Envelopes and
// suggestions carry only credential ids and labels.
// ============================================================

function failRuntimeCredentialNotFound(op: string, credentialId: string, asJson?: boolean): never {
  const candidates = listRuntimeCredentials({ includeDisabled: true, limit: 40 }).items.flatMap((credential) => [
    credential.id,
    credential.label,
  ]);
  contractFail(op, "CREDENTIAL_NOT_FOUND", `Runtime credential not found: ${credentialId}`, {
    ...{
      asJson,
      details: {
        suggestedAction:
          "Check the credential id (see suggestions; list with: ravi runtime credentials list --all --json)",
        suggestions: suggestSimilar(credentialId, candidates),
      },
    },
    diagnostic: errorDiagnostic(`Runtime credential not found: ${credentialId}`, { operation: op }),
  });
}

/**
 * The credential store throws plain `Runtime credential not found: <id>`
 * errors; map those to the CREDENTIAL_NOT_FOUND envelope and keep every other
 * store error on the legacy `fail()` path.
 */
/** The provider setup command that looks a credential up by label, per runtime provider. */
const LABEL_LOOKUP_COMMANDS: Record<string, (label: string) => string> = {
  claude: (label) => `ravi runtime providers claude configure --stdin --label ${shellQuoteLabel(label)}`,
  codex: (label) => `ravi runtime providers codex login complete <login-id> --label ${shellQuoteLabel(label)}`,
  grok: (label) => `ravi runtime providers grok login complete <login-id> --label ${shellQuoteLabel(label)}`,
};

function renameNotices(rename: { runtimeProvider: string; label: string; changed: boolean }): string[] {
  // Own keys only: a provider id such as "constructor" must not resolve to an inherited property.
  if (!rename.changed || !Object.hasOwn(LABEL_LOOKUP_COMMANDS, rename.runtimeProvider)) return [];
  const command = LABEL_LOOKUP_COMMANDS[rename.runtimeProvider]?.(rename.label);
  if (!command) return [];
  return [
    `If this credential came from provider setup, the setup command finds it by label (plus auth method and profile or source); reconfigure it with: ${command} (<login-id> is the id printed by the matching login start; the Claude token comes from stdin). The old label would create a second credential.`,
  ];
}

function failRuntimeCredentialRenameBlocked(
  op: string,
  err: RuntimeCredentialRenameBlockedError,
  asJson?: boolean,
): never {
  contractFail(op, "RENAME_BLOCKED_ORDER", err.message, {
    asJson,
    exitCode: 1,
    details: {
      suggestedAction:
        "Nada foi gravado. Escolha um rótulo que não passe por cima de outra credencial do mesmo provider e prioridade, ou dê uma prioridade própria à credencial",
    },
    diagnostic: errorDiagnostic(err.message, { operation: op }),
  });
}

function failRuntimeCredentialLabel(op: string, err: RuntimeCredentialLabelError, asJson?: boolean): never {
  const conflict = err.kind === "conflict";
  const rename = op === "runtime credentials rename";
  contractFail(op, conflict ? "CREDENTIAL_LABEL_CONFLICT" : "USAGE_ERROR", err.message, {
    asJson,
    exitCode: conflict ? 1 : 2,
    details: {
      suggestedAction: conflict
        ? "Pick a label that no other credential of the same runtime provider uses (list with: ravi runtime credentials list --all --json)"
        : rename
          ? "Use 1 to 80 characters without line breaks, control or bidi characters"
          : "Use a label without line breaks, control, bidi or invisible characters",
    },
    diagnostic: errorDiagnostic(err.message, { operation: op }),
  });
}

function failRuntimeCredentialIdentifier(op: string, err: RuntimeCredentialIdentifierError, asJson?: boolean): never {
  contractFail(op, "USAGE_ERROR", err.message, {
    asJson,
    exitCode: 2,
    details: {
      field: err.field,
      suggestedAction: "Use a lowercase identifier such as claude, codex, anthropic, claude-oauth or api-key",
    },
    diagnostic: errorDiagnostic(err.message, { operation: op }),
  });
}

/** Refuse a provider, upstream or auth method as given (before any trim), with a `USAGE_ERROR` envelope. */
function refuseUnsafeIdentifiers(
  op: string,
  fields: { runtimeProvider?: string; upstreamProvider?: string; authMethod?: string },
  asJson: boolean | undefined,
): void {
  try {
    assertRuntimeCredentialIdentifiers(fields);
  } catch (err) {
    if (err instanceof RuntimeCredentialIdentifierError) failRuntimeCredentialIdentifier(op, err, asJson);
    throw err;
  }
}

/** Refuse an unsafe label as given (before any trim), with the same `USAGE_ERROR` envelope as `rename`. */
function refuseUnsafeLabel(op: string, label: string | undefined, asJson: boolean | undefined): void {
  if (label === undefined) return;
  try {
    assertRuntimeCredentialLabelPrintable(label);
  } catch (err) {
    if (err instanceof RuntimeCredentialLabelError) failRuntimeCredentialLabel(op, err, asJson);
    throw err;
  }
}

/** Create a credential; a refused label answers with the same `USAGE_ERROR` envelope as `rename`. */
function createLabeledCredential(
  op: string,
  asJson: boolean | undefined,
  buildInput: () => Parameters<typeof createRuntimeCredential>[0],
): ReturnType<typeof createRuntimeCredential> {
  const input = buildInput();
  try {
    return createRuntimeCredential(input);
  } catch (err) {
    if (err instanceof RuntimeCredentialLabelError) failRuntimeCredentialLabel(op, err, asJson);
    if (err instanceof RuntimeCredentialIdentifierError) failRuntimeCredentialIdentifier(op, err, asJson);
    throw err;
  }
}

function runCredentialOp<T>(op: string, credentialId: string, asJson: boolean | undefined, action: () => T): T {
  try {
    return action();
  } catch (err) {
    if (err instanceof ContractError) throw err;
    if (err instanceof RuntimeCredentialLabelError) failRuntimeCredentialLabel(op, err, asJson);
    if (err instanceof RuntimeCredentialRenameBlockedError) failRuntimeCredentialRenameBlocked(op, err, asJson);
    const message = err instanceof Error ? err.message : String(err);
    if (/runtime credential not found/i.test(message)) {
      failRuntimeCredentialNotFound(op, credentialId, asJson);
    }
    fail(message);
  }
}

async function runCredentialOpAsync<T>(
  op: string,
  credentialId: string,
  asJson: boolean | undefined,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action();
  } catch (err) {
    if (err instanceof ContractError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    if (/runtime credential not found/i.test(message)) {
      failRuntimeCredentialNotFound(op, credentialId, asJson);
    }
    fail(message);
  }
}

/**
 * Whose environment the `select` preview checked secrets against. The daemon
 * resolves a real turn's credential from its own environment (it loads
 * `~/.ravi/.env`); through the gateway the preview runs in the daemon and sees
 * the same. Run in the CLI process (local mode), it sees the CLI's environment
 * instead, so `missing_secret` or `selected` may differ from what a turn gets.
 */
export function runtimeCredentialSecretEnvironment(argv: readonly string[] = process.argv): {
  secretEnvironment: "daemon" | "cli";
  secretEnvironmentNote: string | null;
} {
  if (isDaemonRunArgv(argv)) return { secretEnvironment: "daemon", secretEnvironmentNote: null };
  return {
    secretEnvironment: "cli",
    secretEnvironmentNote:
      "Secrets were checked against this CLI process, not the daemon that starts turns; a secret the daemon loads from ~/.ravi/.env can be missing here. Run the preview through the daemon (gateway) to see what a turn gets.",
  };
}

@Group({
  name: "runtime.credentials",
  description: "Runtime provider credential pools",
  scope: "admin",
})
export class RuntimeCredentialsCommands {
  @Command({ name: "list", description: "List runtime provider credentials" })
  @CommandAccess({ kind: "read", resource: "runtime.credentials", action: "list", risk: "low" })
  @Returns(runtimeCredentialsListReturnSchema)
  list(
    @Option({ flags: "--provider <id>", description: "Filter by runtime provider" }) provider?: string,
    @Option({ flags: "--upstream <id>", description: "Filter by upstream provider" }) upstream?: string,
    @Option({ flags: "--status <status>", description: "Filter by credential status" })
    status?: RuntimeCredentialStatus,
    @Option({ flags: "--all", description: "Include disabled credentials" }) includeDisabled = false,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
    @Option({ flags: "--limit <n>", description: "Page size (default: 50, max: 500)" }) limit?: string,
    @Option({ flags: "--offset <n>", description: "Number of matching credentials to skip (default: 0)" })
    offset?: string,
    @Option({ flags: "--fields <a,b,c>", description: "Compact mode: keep only these fields of each item" })
    fields?: string,
  ) {
    const page = listRuntimeCredentials({
      runtimeProvider: provider,
      upstreamProvider: upstream,
      status,
      includeDisabled,
      limit,
      offset,
    });
    const pagination = buildCliOffsetPagination({
      fields,
      baseCommand: ["ravi", "runtime", "credentials", "list"],
      limit: page.limit,
      offset: page.offset,
      returned: page.items.length,
      total: page.total,
      options: ["--provider", provider, "--upstream", upstream, "--status", status, includeDisabled ? "--all" : null],
    });
    const serialized = page.items.map((item) => serializeRuntimeCredential(item, { includeBindings: true }));
    const payload = {
      total: page.total,
      pagination,
      credentials: pickFields(serialized, fields),
      providerHealth: listRuntimeProviderHealth(),
    };
    printPayload(payload, asJson, () => {
      console.log(`\nRuntime credentials (${page.items.length} returned of ${page.total}):\n`);
      for (const [index, credential] of serialized.entries()) {
        console.log(`  ${credential.id}  ${displayRuntimeCredentialLabel(credential.label)}`);
        console.log(
          `    provider=${displayRuntimeCredentialIdentifier(credential.runtimeProvider)} upstream=${credential.upstreamProvider ? displayRuntimeCredentialIdentifier(credential.upstreamProvider) : "-"} status=${credential.status} auth=${credential.authMethod ? displayRuntimeCredentialIdentifier(credential.authMethod) : "-"}`,
        );
        console.log(`    priority=${credential.priority} fingerprint=${credential.fingerprint}`);
        if (credential.lastErrorMessageRedacted && credential.status !== "healthy") {
          console.log(`    error=${displayRuntimeCredentialText(credential.lastErrorMessageRedacted)}`);
        }
        const shapeWarning = describeLocalSecretShapeWarning(page.items[index]);
        if (shapeWarning) console.log(`    warning=${displayRuntimeCredentialText(shapeWarning)}`);
      }
      if (pagination.nextCommand) {
        console.log("\nNext page:");
        console.log(`  ${pagination.nextCommand}`);
      }
    });
    return payload;
  }

  @Command({ name: "add", description: "Add a managed runtime provider credential" })
  @CommandAccess({ kind: "mutate", resource: "runtime.credentials", action: "add", risk: "medium" })
  @Returns(runtimeCredentialEnvelopeReturnSchema)
  add(
    @Option({ flags: "--provider <id>", description: "Runtime provider id, e.g. claude, codex, pi, grok" })
    provider?: string,
    @Option({ flags: "--label <label>", description: "Human label that does not contain secrets" }) label?: string,
    @Option({ flags: "--upstream <id>", description: "Upstream provider id, e.g. anthropic, openai" })
    upstream?: string,
    @Option({ flags: "--auth-method <method>", description: "Auth method, e.g. claude-oauth, api-key, codex-profile" })
    authMethod?: string,
    @Option({ flags: "--secret-env <names>", description: "Comma-separated source env vars holding secrets" })
    secretEnv?: string,
    @Option({ flags: "--target-env <names>", description: "Comma-separated provider-facing env vars" })
    targetEnv?: string,
    @Option({ flags: "--auth-profile <path>", description: "Provider-native auth profile path" }) authProfile?: string,
    @Option({ flags: "--models <list>", description: "Comma-separated model allowlist" }) models?: string,
    @Option({ flags: "--agents <list>", description: "Comma-separated agent allowlist" }) agents?: string,
    @Option({ flags: "--task-profiles <list>", description: "Comma-separated task profile allowlist" })
    taskProfiles?: string,
    @Option({ flags: "--priority <n>", description: "Selection priority (higher first)" }) priority?: string,
    @Option({
      flags: "--remote-forward",
      description: "Allow selected target env vars to be forwarded to remote workers",
    })
    remoteForward = false,
    @Option({ flags: "--notes <text>", description: "Operator notes, without secrets" }) notes?: string,
    @Option({ flags: "--read-only", description: "Mark the source as external/read-only in notes" }) readOnly = false,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ) {
    refuseUnsafeLabel("runtime credentials add", label, asJson);
    // An omitted option is "absent"; any value given, empty or blank included, is checked as given.
    if (provider !== undefined) {
      refuseUnsafeIdentifiers(
        "runtime credentials add",
        { runtimeProvider: provider, upstreamProvider: upstream, authMethod },
        asJson,
      );
    }
    const credential = createLabeledCredential("runtime credentials add", asJson, () =>
      buildCredentialInput({
        provider,
        label,
        upstream,
        authMethod,
        secretEnv,
        targetEnv,
        authProfile,
        models,
        agents,
        taskProfiles,
        priority,
        remoteForward,
        notes,
        readOnly,
      }),
    );
    const payload = { credential: serializeRuntimeCredential(credential, { includeBindings: true }) };
    printPayload(payload, asJson, () => {
      console.log(
        `Added runtime credential ${credential.id} (${displayRuntimeCredentialLabel(credential.label)}) status=${credential.status} auth=${credential.authMethod ? displayRuntimeCredentialIdentifier(credential.authMethod) : "-"}`,
      );
      if (credential.status === "invalid" && credential.lastErrorMessageRedacted) {
        console.log(credential.lastErrorMessageRedacted);
      }
    });
    return payload;
  }

  @Command({ name: "import", description: "Import/reference an existing provider-native credential source" })
  @CommandAccess({ kind: "mutate", resource: "runtime.credentials", action: "import", risk: "high" })
  @Returns(runtimeCredentialEnvelopeReturnSchema)
  importCredential(
    @Option({ flags: "--provider <id>", description: "Runtime provider id" }) provider?: string,
    @Option({ flags: "--label <label>", description: "Human label that does not contain secrets" }) label?: string,
    @Option({ flags: "--from-codex-home <path>", description: "Reference a Codex CODEX_HOME profile" })
    codexHome?: string,
    @Option({ flags: "--from-claude-code", description: "Reference the default Claude Code OAuth profile" })
    fromClaudeCode = false,
    @Option({ flags: "--managed-refresh", description: "Allow future provider-specific refresh/write-back" })
    managedRefresh = false,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ) {
    refuseUnsafeLabel("runtime credentials import", label, asJson);
    if (provider === undefined) fail("--provider is required.");
    refuseUnsafeIdentifiers("runtime credentials import", { runtimeProvider: provider }, asJson);
    if (!label?.trim()) fail("--label is required.");
    const authProfile = codexHome?.trim() || (fromClaudeCode ? "~/.claude" : undefined);
    if (!authProfile) fail("Provide --from-codex-home <path> or --from-claude-code.");
    const credential = createLabeledCredential("runtime credentials import", asJson, () => ({
      label: label.trim(),
      runtimeProvider: provider.trim(),
      authMethod: provider === "codex" ? "codex-profile" : provider === "claude" ? "claude-oauth" : "provider-profile",
      sourceKind: "provider-profile",
      authProfileRef: authProfile,
      notes: managedRefresh
        ? "provider-native profile, managed refresh allowed"
        : "provider-native profile, read-only import",
      bindings: [
        {
          sourceKind: "provider-profile",
          targetKind: "auth-profile",
          targetName: "profile",
          secretRef: `file:${authProfile}`,
          sourceHint: authProfile,
          sensitive: true,
          remoteForward: false,
        },
      ],
    }));
    const payload = { credential: serializeRuntimeCredential(credential, { includeBindings: true }) };
    printPayload(payload, asJson, () => {
      console.log(`Imported runtime credential ${credential.id} (${displayRuntimeCredentialLabel(credential.label)})`);
    });
    return payload;
  }

  @Command({
    name: "status",
    description:
      "Show credential health and provider health as the pool knows them (account usage from the provider: runtime credentials usage)",
  })
  @CommandAccess({ kind: "read", resource: "runtime.credentials", action: "status", risk: "low" })
  @Returns(runtimeCredentialsStatusReturnSchema)
  status(
    @Arg("id", { required: false, description: "Credential id" }) id?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ) {
    if (id) {
      const credential = getRuntimeCredential(id);
      if (!credential) failRuntimeCredentialNotFound("runtime credentials status", id, asJson);
      const payload = {
        credential: serializeRuntimeCredential(credential, { includeBindings: true }),
        health: getRuntimeCredentialHealth(id),
      };
      printPayload(payload, asJson, () => {
        console.log(`${credential.id} (${displayRuntimeCredentialLabel(credential.label)})`);
        console.log(
          `  status=${credential.status} provider=${displayRuntimeCredentialIdentifier(credential.runtimeProvider)} auth=${credential.authMethod ? displayRuntimeCredentialIdentifier(credential.authMethod) : "-"}`,
        );
        if (credential.lastErrorMessageRedacted && credential.status !== "healthy") {
          console.log(`  error=${displayRuntimeCredentialText(credential.lastErrorMessageRedacted)}`);
        }
        const shapeWarning = describeLocalSecretShapeWarning(credential);
        if (shapeWarning) console.log(`  warning=${displayRuntimeCredentialText(shapeWarning)}`);
        console.log(`  health=${JSON.stringify(payload.health)}`);
      });
      return payload;
    }
    return this.list(undefined, undefined, undefined, true, asJson, undefined, undefined, undefined);
  }

  @Command({
    name: "usage",
    description:
      "Ask the provider how much of each usage window is spent and when it resets (Claude subscription tokens today; Codex answers unsupported). Uses the stored credential against the provider's account endpoint; never spends model quota",
    remoteTimeoutMs: USAGE_REMOTE_TIMEOUT_MS,
  })
  @CommandAccess({ kind: "mutate", resource: "runtime.credentials", action: "usage", risk: "high" })
  @Returns(runtimeCredentialsUsageReturnSchema)
  async usage(
    @Arg("id", { required: false, description: "Credential id (default: every credential, up to 500)" }) id?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ) {
    let credentials: RuntimeCredentialRecord[];
    let total: number;
    if (id !== undefined) {
      // An empty id is a malformed single read, never a request for the whole pool.
      if (id.trim() === "") {
        const message = "The credential id is empty; pass a credential id, or omit it to read every credential.";
        contractFail("runtime credentials usage", "INVALID_ARGUMENT", message, {
          asJson,
          exitCode: CONTRACT_EXIT_USAGE,
          diagnostic: errorDiagnostic(message, { operation: "runtime credentials usage" }),
        });
      }
      const credential = getRuntimeCredential(id);
      if (!credential) failRuntimeCredentialNotFound("runtime credentials usage", id, asJson);
      credentials = [credential];
      total = 1;
    } else {
      const page = listRuntimeCredentials({ includeDisabled: true, limit: USAGE_MAX_CREDENTIALS });
      credentials = page.items;
      total = page.total;
    }
    // Disabled credentials come back as `disabled` without a provider call.
    const usage = await readRuntimeCredentialLiveStatuses(credentials, {
      deadlineAt: Date.now() + USAGE_PROBE_BUDGET_MS,
    });
    const payload = { total, truncated: total > credentials.length, usage };
    printPayload(payload, asJson, () => {
      printLiveStatuses(usage);
      if (payload.truncated) console.log(`\nShowing ${credentials.length} of ${total} credentials.`);
    });
    return payload;
  }

  @Command({ name: "disable", description: "Disable a runtime credential immediately" })
  @CommandAccess({ kind: "mutate", resource: "runtime.credentials", action: "disable", risk: "medium" })
  @Returns(runtimeCredentialEnvelopeReturnSchema)
  disable(
    @Arg("id", { description: "Credential id" }) id: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ) {
    const credential = runCredentialOp("runtime credentials disable", id, asJson, () =>
      setRuntimeCredentialEnabled(id, false),
    );
    const payload = { credential: serializeRuntimeCredential(credential, { includeBindings: true }) };
    printPayload(payload, asJson, () => console.log(`Disabled runtime credential ${credential.id}`));
    return payload;
  }

  @Command({ name: "enable", description: "Enable a runtime credential" })
  @CommandAccess({ kind: "mutate", resource: "runtime.credentials", action: "enable", risk: "medium" })
  @Returns(runtimeCredentialEnvelopeReturnSchema)
  enable(
    @Arg("id", { description: "Credential id" }) id: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ) {
    const credential = runCredentialOp("runtime credentials enable", id, asJson, () =>
      setRuntimeCredentialEnabled(id, true),
    );
    const payload = { credential: serializeRuntimeCredential(credential, { includeBindings: true }) };
    printPayload(payload, asJson, () => console.log(`Enabled runtime credential ${credential.id}`));
    return payload;
  }

  @Command({
    name: "rename",
    description: "Change only the display label of a runtime credential (dry run unless --execute)",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "runtime.credentials",
    action: "rename",
    risk: "medium",
    requiresConfirmation: true,
  })
  @Returns(runtimeCredentialRenameReturnSchema)
  rename(
    @Arg("id", { description: "Credential id" }) id: string,
    @Arg("label", { description: "New label (no secrets; unique per runtime provider; max 80 characters)" })
    label: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
    @Option({ flags: "--execute", description: "Apply the rename; without it only the before/after is shown" })
    execute = false,
  ) {
    const op = "runtime credentials rename";
    if (execute) {
      const result = runCredentialOp(op, id, asJson, () => renameRuntimeCredential(id, label));
      const payload = {
        executed: true,
        rename: result.rename,
        notices: renameNotices(result.rename),
        credential: serializeRuntimeCredential(result.credential, { includeBindings: true }),
      };
      printPayload(payload, asJson, () => {
        console.log(
          result.rename.changed
            ? `Renamed runtime credential ${result.credential.id}: "${displayRuntimeCredentialLabel(result.rename.previousLabel)}" -> "${displayRuntimeCredentialLabel(result.rename.label)}"`
            : `Runtime credential ${result.credential.id} already has the label "${displayRuntimeCredentialLabel(result.rename.label)}"`,
        );
        for (const notice of payload.notices) console.log(`Note: ${notice}`);
      });
      return payload;
    }
    const rename = runCredentialOp(op, id, asJson, () => previewRuntimeCredentialRename(id, label));
    const current = runCredentialOp(op, id, asJson, () => {
      const record = getRuntimeCredential(id);
      if (!record) throw new Error(`Runtime credential not found: ${id}`);
      return record;
    });
    const payload = {
      executed: false,
      rename,
      notices: renameNotices(rename),
      credential: serializeRuntimeCredential(current, { includeBindings: true }),
    };
    printPayload(payload, asJson, () => {
      console.log(
        `Dry run: would rename ${rename.credentialId} "${displayRuntimeCredentialLabel(rename.previousLabel)}" -> "${displayRuntimeCredentialLabel(rename.label)}"${
          rename.changed ? "" : " (no change)"
        }. Re-run with --execute to apply.`,
      );
      for (const notice of payload.notices) console.log(`Note: ${notice}`);
    });
    return payload;
  }

  @Command({ name: "reset-health", description: "Clear cooldown/error state for a credential" })
  @CommandAccess({ kind: "mutate", resource: "runtime.credentials", action: "reset-health", risk: "medium" })
  @Returns(runtimeCredentialStatusReturnSchema)
  resetHealth(
    @Arg("id", { description: "Credential id" }) id: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ) {
    const result = runCredentialOp("runtime credentials reset-health", id, asJson, () =>
      resetRuntimeCredentialHealth(id),
    );
    const payload = {
      credential: serializeRuntimeCredential(result.credential, { includeBindings: true }),
      health: result.health,
    };
    printPayload(payload, asJson, () => console.log(`Reset runtime credential health ${result.credential.id}`));
    return payload;
  }

  @Command({ name: "refresh", description: "Refresh or recover credential health before pool selection" })
  @CommandAccess({ kind: "mutate", resource: "runtime.credentials", action: "refresh", risk: "high" })
  @Returns(runtimeCredentialRefreshReturnSchema)
  async refresh(
    @Arg("id", { required: false, description: "Credential id" }) id?: string,
    @Option({ flags: "--provider <id>", description: "Runtime provider id for pool refresh" }) provider?: string,
    @Option({ flags: "--upstream <id>", description: "Upstream provider id for pool refresh" }) upstream?: string,
    @Option({ flags: "--model <model>", description: "Model selector for pool refresh" }) model?: string,
    @Option({ flags: "--agent <id>", description: "Agent id for pool refresh" }) agentId?: string,
    @Option({ flags: "--task-profile <id>", description: "Task profile id for pool refresh" }) taskProfile?: string,
    @Option({ flags: "--force", description: "Attempt provider hook even when health does not require it" })
    force = false,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ) {
    if (id) {
      const result = await runCredentialOpAsync("runtime credentials refresh", id, asJson, () =>
        refreshRuntimeCredential(id, { reason: "operator", force }),
      );
      const payload = { refreshed: [result] };
      printPayload(payload, asJson, () => {
        console.log(`${result.credentialId} ${result.action}: ${result.message ?? result.statusAfter}`);
      });
      return payload;
    }
    if (!provider?.trim()) fail("Provide a credential id or --provider for pool refresh.");
    const refreshed = await refreshRuntimeCredentialPool({
      runtimeProvider: provider.trim(),
      upstreamProvider: upstream?.trim() || undefined,
      model: model?.trim() || undefined,
      agentId: agentId?.trim() || undefined,
      taskProfile: taskProfile?.trim() || undefined,
      reason: "operator",
      force,
    });
    const payload = { refreshed };
    printPayload(payload, asJson, () => {
      if (refreshed.length === 0) {
        console.log("No runtime credentials needed refresh.");
        return;
      }
      for (const result of refreshed) {
        console.log(`${result.credentialId} ${result.action}: ${result.message ?? result.statusAfter}`);
      }
    });
    return payload;
  }

  @Command({ name: "select", description: "Preview which credential the pool would select" })
  @CommandAccess({ kind: "read", resource: "runtime.credentials", action: "select", risk: "low" })
  @Returns(runtimeCredentialSelectReturnSchema)
  select(
    @Option({ flags: "--provider <id>", description: "Runtime provider id" }) provider?: string,
    @Option({ flags: "--upstream <id>", description: "Upstream provider id" }) upstream?: string,
    @Option({ flags: "--model <model>", description: "Model selector" }) model?: string,
    @Option({ flags: "--agent <id>", description: "Agent id" }) agentId?: string,
    @Option({ flags: "--task-profile <id>", description: "Task profile id" }) taskProfile?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ) {
    if (!provider?.trim()) fail("--provider is required.");
    const requestedUpstream = upstream?.trim() || undefined;
    // The same normalized request, pool filter and secret checks a session
    // start and the `sessions update` probe run: when this says "selected",
    // the start binds it; when it does not, each refusal says why.
    const result = previewRuntimeCredentialResolution({
      runtimeProvider: provider.trim(),
      upstreamProvider: requestedUpstream,
      model: model?.trim() || undefined,
      agentId: agentId?.trim() || undefined,
      taskProfile: taskProfile?.trim() || undefined,
    });
    const secretEnvironment = runtimeCredentialSecretEnvironment();
    const payload = {
      ...secretEnvironment,
      request: {
        runtimeProvider: result.request.runtimeProvider,
        upstreamProvider: result.request.upstreamProvider ?? null,
        upstreamSource: requestedUpstream ? "requested" : result.request.upstreamProvider ? "derived" : "none",
        model: result.request.model ?? null,
        agentId: result.request.agentId ?? null,
        taskProfile: result.request.taskProfile ?? null,
      },
      selected: result.selected ? serializeRuntimeCredential(result.selected, { includeBindings: true }) : null,
      candidates: result.candidates.map((item) => serializeRuntimeCredential(item)),
      rejected: result.rejected,
    };
    printPayload(payload, asJson, () => {
      if (result.selected)
        console.log(`Selected ${result.selected.id} (${displayRuntimeCredentialLabel(result.selected.label)})`);
      else console.log("No eligible runtime credential selected.");
      for (const item of result.rejected) {
        console.log(
          `  refused ${displayRuntimeCredentialLabel(item.label)}: ${displayRuntimeCredentialText(item.reason)}${item.detail ? ` (${displayRuntimeCredentialText(item.detail)})` : ""}`,
        );
      }
      if (secretEnvironment.secretEnvironmentNote) console.log(`Note: ${secretEnvironment.secretEnvironmentNote}`);
    });
    return payload;
  }

  @Command({ name: "classify", description: "Classify a provider failure for credential fallback" })
  @CommandAccess({ kind: "mutate", resource: "runtime.credentials", action: "classify", risk: "medium" })
  @Returns(runtimeCredentialClassifyReturnSchema)
  classify(
    @Option({ flags: "--provider <id>", description: "Runtime provider id" }) provider?: string,
    @Option({ flags: "--status <code>", description: "HTTP status code" }) status?: string,
    @Option({ flags: "--upstream <id>", description: "Upstream provider id" }) upstream?: string,
    @Option({ flags: "--credential <id>", description: "Credential id to update" }) credentialId?: string,
    @Option({ flags: "--provider-code <code>", description: "Provider error code" }) providerCode?: string,
    @Option({ flags: "--provider-type <type>", description: "Provider error type" }) providerType?: string,
    @Option({ flags: "--message <text>", description: "Provider error message" }) message?: string,
    @Option({ flags: "--headers <json>", description: "Provider response headers as JSON object" })
    headersJson?: string,
    @Option({ flags: "--record", description: "Record the failure against --credential" }) record = false,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ) {
    if (!provider?.trim()) fail("--provider is required.");
    const signal = classifyRuntimeCredentialFailure({
      runtimeProvider: provider.trim(),
      upstreamProvider: upstream?.trim() || undefined,
      credentialId: credentialId?.trim() || undefined,
      httpStatus: status ? parseIntOption(status, "--status") : undefined,
      providerCode,
      providerType,
      message,
      headers: parseHeaders(headersJson),
    });
    const pressure = evaluateCredentialLimitPressure(signal);
    const transition =
      record && credentialId
        ? pressure.nearLimit && signal.kind === "unknown"
          ? recordRuntimeCredentialLimitPressure(credentialId, signal)
          : recordRuntimeCredentialFailure(credentialId, signal)
        : undefined;
    const payload = {
      signal,
      pressure,
      ...(transition
        ? {
            transition: {
              credential: serializeRuntimeCredential(transition.credential, { includeBindings: true }),
              health: transition.health,
              providerHealth: transition.providerHealth ?? null,
            },
          }
        : {}),
    };
    printPayload(payload, asJson, () => {
      console.log(`kind=${signal.kind} confidence=${signal.confidence} retryable=${signal.retryableByCredential}`);
      if (pressure.nearLimit) console.log("limit pressure: near limit");
    });
    return payload;
  }
}

/**
 * Read commands only warn: this CLI's env can differ from the daemon's, so the
 * shape check is persisted by the resolver, enable, and reset-health instead.
 */
function describeLocalSecretShapeWarning(credential: RuntimeCredentialRecord | undefined): string | null {
  if (!credential?.enabled || (credential.status !== "healthy" && credential.status !== "unknown")) return null;
  const mismatch = findRuntimeCredentialSecretShapeMismatch(credential);
  return mismatch ? `${mismatch.message} (seen in this shell's env; not saved)` : null;
}

/** Never throws: one credential with an unprintable time must not stop the listing of the others. */
function formatLiveTime(ms: number | null): string {
  if (ms === null) return "?";
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return "?";
  // Cut at the "T", not at a fixed width: years past 9999 are written with six digits and a sign.
  return `${date.toISOString().replace(/T(\d{2}:\d{2}).*$/, " $1")} UTC`;
}

function printLiveStatuses(statuses: RuntimeCredentialLiveStatus[]): void {
  console.log("\nAccount usage (asked to each provider):\n");
  for (const item of statuses) {
    const who = [item.account?.email, item.plan].filter(Boolean).join(" ");
    console.log(`  ${displayRuntimeCredentialLabel(item.label)}  ${item.provider}${who ? `  ${who}` : ""}`);
    if (item.error) {
      const retry = item.error.retryAfterMs ? ` (retry in ${Math.ceil(item.error.retryAfterMs / 60_000)} min)` : "";
      console.log(`    not read: ${item.error.code}: ${displayRuntimeCredentialText(item.error.message)}${retry}`);
      continue;
    }
    for (const window of item.windows) {
      const used = window.usedPercent === null ? "?" : `${window.usedPercent}%`;
      console.log(`    ${window.name}: ${used} used, resets ${formatLiveTime(window.resetAt)}`);
    }
    if (item.credits) {
      const balance = item.credits.unlimited ? "unlimited" : (item.credits.balance ?? "?");
      console.log(`    credits: ${balance}`);
    }
    if (item.usageAllowed === false) console.log(`    usage blocked: ${item.limitReached ?? "limit reached"}`);
    if (item.usageAllowed === null) console.log("    usage permission: unknown (the provider did not say)");
  }
}
