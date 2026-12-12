import { callerIsInstallationOwner } from "../../permissions/source/owner-check.js";
import { GITHUB_LOGIN, PR_ATTRIBUTION_SETTING, PR_COMMIT_IDENTITY_SETTING } from "../../pr/contracts.js";
import {
  DISK_CRITICAL_FREE_GIB_SETTING,
  DISK_WARN_FREE_GIB_SETTING,
  validateFreeGibSetting,
} from "../../runtime/disk-space.js";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";
/**
 * Settings Commands - Global settings management CLI
 */

import "reflect-metadata";
import { z } from "zod";
import { Group, Command, CommandAccess, Arg, Option, Returns } from "../decorators.js";
import { fail } from "../context.js";
import { contractDryRun, contractFail, pickFields, suggestSimilar } from "../agent-contract.js";
import { buildCliOffsetPagination, paginateCliItems } from "../pagination.js";
import { cliOffsetPaginationSchema, commandTargetSchema } from "../return-schemas.js";
import { nats } from "../../nats.js";
import { parseDurationMs } from "../../cron/schedule.js";
import { DEFAULT_RUNTIME_EFFORT, formatRuntimeEffortLevels, parseRuntimeEffort } from "../../runtime/effort.js";
import {
  HARDCODED_RUNTIME_MODEL,
  RUNTIME_DEFAULT_EFFORT_SETTING,
  RUNTIME_DEFAULT_MODEL_ENV,
  RUNTIME_DEFAULT_MODEL_SETTING,
  RUNTIME_DEFAULT_PROVIDER_SETTING,
} from "../../runtime/runtime-defaults.js";
import { DEFAULT_RUNTIME_PROVIDER_ID, listRegisteredRuntimeProviderIds } from "../../runtime/provider-registry.js";
import { validateRuntimeModelSelector } from "../../runtime/model-validation.js";
import { getScopeContext, isScopeEnforced } from "../../permissions/scope.js";
import {
  PERMISSION_PROVIDER_IDS_SETTING,
  listRegisteredPermissionProviderIds,
  parsePermissionProviderIds,
} from "../../permissions/provider-registry.js";
import { isConnectorModeSettingKey } from "../../link/connector-mode.js";
import {
  EXTERNAL_AUTHORITY_ASSERTION_SETTING,
  EXTERNAL_AUTHORITY_AUDIENCE_SETTING,
  EXTERNAL_AUTHORITY_PUBKEY_SETTING,
} from "../../permissions/external-authority-provider.js";
import {
  DEFAULT_KNOWLEDGE_DIGEST_TIME,
  KNOWLEDGE_CONTACT_MEMORY_AGENTS_SETTING,
  KNOWLEDGE_CURATOR_AGENT_SETTING,
  KNOWLEDGE_DIGEST_TIME_SETTING,
  KNOWLEDGE_DIGEST_TIMEZONE_SETTING,
  KNOWLEDGE_EGRESS_ALLOW_SETTING,
  KNOWLEDGE_OWNER_TARGET_SETTING,
  KNOWLEDGE_PROJECT_SETTING,
  validateContactMemoryAgents,
  validateCuratorAgent,
  validateDigestTime,
  validateDigestTimezone,
  validateEgressAllow,
  validateKnowledgeProject,
  validateOwnerTarget,
} from "../../knowledge/settings.js";

/**
 * Settings `permissions.*` definem QUEM tem autoridade (cadeia de providers e
 * raiz de confiança externa). Mudar isso equivale a conceder admin system:*,
 * então exige superadmin — `settings` como grupo exige só admin.
 */
const PERMISSION_SETTINGS_PREFIX = "permissions.";

/**
 * The grace period of an installation with no owner (`permissions.no_owner.*`) decides when the DM of that
 * installation closes: stretching it, or resetting its clock, keeps the door open. Holding `admin:system:*` is not
 * enough to change it: only the installation owner (the local operator, or the owner's own direct turn) may.
 */
const NO_OWNER_SETTINGS_PREFIX = "permissions.no_owner.";

function assertCanMutatePermissionSetting(key: string): void {
  if (!key.startsWith(PERMISSION_SETTINGS_PREFIX)) return;
  if (isScopeEnforced(getScopeContext())) {
    fail(`Permission denied: ${key} requires admin on system:* (superadmin)`);
  }
  if (key.startsWith(NO_OWNER_SETTINGS_PREFIX) && !callerIsInstallationOwner()) {
    fail(
      `Permission denied: ${key} changes when an installation with no owner closes its DM, so only the installation owner may change it: the operator at the host terminal, or the owner in their own direct message.`,
    );
  }
}

/**
 * `connectors.mode.*` decide whose account an agent uses. Only the operator
 * changes them, through `ravi connectors mode`, which checks who is asking
 * and brakes an expansion; `settings set` and `settings delete` would skip
 * both. Reading them (`settings get`/`list`) stays open to whoever may run
 * settings commands: the value only names a mode.
 */
function assertNotConnectorModeSetting(key: string, command: "set" | "delete"): void {
  if (!isConnectorModeSettingKey(key)) return;
  fail(
    command === "set"
      ? `${key} is set with \`ravi connectors mode <agent> <provider> <owner|person-asking|shared>\`, not settings set.`
      : `${key} is changed with \`ravi connectors mode <agent> <provider> owner\`, not settings delete.`,
  );
}

/**
 * `pr.publish.commit_identity` decides whose name every published commit carries. Only the installation owner (the
 * operator at the host terminal, or the owner's own direct turn) sets or deletes it; an agent never picks the identity.
 */
function assertOwnerOnlyCommitIdentity(key: string): void {
  if ((key !== PR_COMMIT_IDENTITY_SETTING && key !== PR_ATTRIBUTION_SETTING) || callerIsInstallationOwner()) return;
  fail(
    `Permission denied: ${key} decides what every published commit and PR says about who made it, so only the installation owner may change it: the operator at the host terminal, or the owner in their own direct message.`,
  );
}

/** Notify gateway that config changed */
function emitConfigChanged() {
  nats.emit("ravi.config.changed", {}).catch(() => {});
}
import {
  dbGetSetting,
  dbSetSetting,
  dbDeleteSetting,
  dbListSettings,
  dbGetAgent,
  dbListAgents,
  DmScopeSchema,
} from "../../router/router-db.js";

const GROUP_POLICIES = ["open", "allowlist", "closed"] as const;
const DM_POLICIES = ["open", "pairing", "closed"] as const;
const INSTANCE_SETTING_FIELDS = new Set(["agent", "instanceId", "dmPolicy", "groupPolicy", "dmScope", "channel"]);

const settingReturnSchema = z.object({
  key: z.string(),
  value: z.string().nullable(),
  isSet: z.boolean(),
  known: z.boolean(),
  legacy: z.boolean(),
  description: z.string().nullable(),
  defaultValue: z.string().nullable(),
  hint: z.string().nullable(),
});

const settingsListReturnSchema = z.object({
  total: z.number(),
  showLegacy: z.boolean(),
  knownSettings: z.array(settingReturnSchema),
  customSettings: z.array(settingReturnSchema),
  legacySettings: z.object({
    total: z.number(),
    hidden: z.boolean(),
    settings: z.array(settingReturnSchema),
  }),
  pagination: cliOffsetPaginationSchema,
  items: z.array(settingReturnSchema.extend({ section: z.string() })),
});

const settingsGetReturnSchema = z.object({
  setting: settingReturnSchema,
});

const settingsMutationReturnSchema = z.object({
  status: z.string(),
  target: commandTargetSchema,
  changedCount: z.number(),
  setting: settingReturnSchema,
});

// Validate timezone by trying to use it with Intl
function isValidTimezone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const KNOWN_SETTINGS: Record<string, { description: string; validate?: (value: string) => void }> = {
  [PR_ATTRIBUTION_SETTING]: {
    description:
      "on (default) or off. On: ravi pr publish requires the Ravi co-author trailer on every commit it uploads (once the project's identity is defined) and ends new PR bodies with the Ravi footer. Off: neither, e.g. for a client's repository. Owner only",
    validate: (value: string) => {
      if (!["on", "off"].includes(value.trim().toLowerCase())) throw new Error("expected on or off");
    },
  },
  [PR_COMMIT_IDENTITY_SETTING]: {
    description:
      "GitHub login (a user, or a GitHub App bot as <slug>[bot]) that authors every commit ravi pr publish uploads; its noreply address comes from GitHub. Unset: the account whose token publishes. Owner only",
    validate: (value: string) => {
      if (!GITHUB_LOGIN.test(value.trim())) throw new Error("expected a GitHub login, e.g. ravi-bot or ravi-app[bot]");
    },
  },
  [DISK_WARN_FREE_GIB_SETTING]: {
    description:
      "Free space (GiB) on the state disk below which the owner is warned and doctor warns. Default 15; must stay above the critical band",
    validate: validateFreeGibSetting,
  },
  [DISK_CRITICAL_FREE_GIB_SETTING]: {
    description:
      "Free space (GiB) on the state disk below which heavy commands are refused and the owner gets a critical notice. Default 5",
    validate: validateFreeGibSetting,
  },
  [RUNTIME_DEFAULT_PROVIDER_SETTING]: {
    description: "Stored global runtime provider default for the next unshadowed turn",
    validate: (value: string) => {
      const normalized = value.trim();
      if (!listRegisteredRuntimeProviderIds().includes(normalized)) {
        throw new Error(`Invalid provider. Must be one of: ${listRegisteredRuntimeProviderIds().join(", ")}`);
      }
    },
  },
  [RUNTIME_DEFAULT_MODEL_SETTING]: {
    description: "Stored global runtime model default. Env RAVI_MODEL is fallback only when this is unset",
    validate: (value: string) => {
      const provider = dbGetSetting(RUNTIME_DEFAULT_PROVIDER_SETTING) ?? DEFAULT_RUNTIME_PROVIDER_ID;
      const result = validateRuntimeModelSelector(provider, value);
      if (!result.ok) {
        throw new Error(result.error ?? `Invalid model: ${value}`);
      }
    },
  },
  [RUNTIME_DEFAULT_EFFORT_SETTING]: {
    description: "Stored global runtime effort default for the next unshadowed turn",
    validate: (value: string) => {
      parseRuntimeEffort(value);
    },
  },
  "runtime.model_broker.required": {
    description: "Require every active agent to resolve inference through its selected model broker",
    validate: (value: string) => {
      if (value !== "true" && value !== "false") {
        throw new Error("Invalid value. Must be one of: true, false");
      }
    },
  },
  announceCompaction: {
    description: "Post compacting/compacted notices to the conversation channel (default: false)",
    validate: (value: string) => {
      if (value !== "true" && value !== "false") {
        throw new Error("Invalid value. Must be one of: true, false");
      }
    },
  },
  [PERMISSION_PROVIDER_IDS_SETTING]: {
    description:
      "Authorization provider chain, comma-separated (default: operator-control,context-capabilities). operator-control is always kept for the local operator. Superadmin only",
    validate: (value: string) => {
      const ids = parsePermissionProviderIds(value);
      const registered = listRegisteredPermissionProviderIds();
      const unknown = ids.filter((id) => !registered.includes(id));
      if (ids.length === 0 || unknown.length > 0) {
        throw new Error(
          `Invalid provider ids${unknown.length ? `: ${unknown.join(", ")}` : ""}. Available: ${registered.join(", ")}`,
        );
      }
    },
  },
  [EXTERNAL_AUTHORITY_ASSERTION_SETTING]: {
    description: "Path to the signed external authority assertion JSON. Superadmin only",
  },
  [EXTERNAL_AUTHORITY_PUBKEY_SETTING]: {
    description:
      "External authority public key: inline PEM or path to a PEM file (must not be group/world-writable). Superadmin only",
  },
  [EXTERNAL_AUTHORITY_AUDIENCE_SETTING]: {
    description: "Expected audience (aud) of external authority assertions. Superadmin only",
  },
  defaultAgent: {
    description: "Default agent when no route matches",
    validate: (value: string) => {
      if (!dbGetAgent(value)) {
        throw new Error(`Agent not found: ${value}`);
      }
    },
  },
  defaultDmScope: {
    description: `Default DM scope (${DmScopeSchema.options.join(", ")})`,
    validate: (value: string) => {
      const result = DmScopeSchema.safeParse(value);
      if (!result.success) {
        throw new Error(`Invalid value: ${value}`);
      }
    },
  },
  defaultTimezone: {
    description: "Default timezone for cron jobs (e.g., America/Sao_Paulo)",
    validate: (value: string) => {
      if (!isValidTimezone(value)) {
        throw new Error(`Invalid timezone: ${value}`);
      }
    },
  },
  "image.provider": {
    description: "Global default image provider (gemini or openai)",
    validate: (value: string) => {
      if (!["gemini", "openai"].includes(value)) {
        throw new Error("Invalid value. Must be one of: gemini, openai");
      }
    },
  },
  "image.model": {
    description:
      "Global default image model. Used only for the provider it belongs to (gpt-image-*/chatgpt-image-*/dall-e-* for openai, gemini-*/imagen-* for gemini); a model of the other provider is skipped with a warning",
  },
  "image.mode": {
    description: "Global default image mode (fast or quality)",
    validate: (value: string) => {
      if (!["fast", "quality"].includes(value)) {
        throw new Error("Invalid value. Must be one of: fast, quality");
      }
    },
  },
  "image.quality": {
    description: "Global default OpenAI image quality (low, medium, high, auto)",
    validate: (value: string) => {
      if (!["low", "medium", "high", "auto"].includes(value)) {
        throw new Error("Invalid value. Must be one of: low, medium, high, auto");
      }
    },
  },
  "image.format": {
    description: "Global default OpenAI image output format (png, jpeg, webp)",
    validate: (value: string) => {
      if (!["png", "jpeg", "webp"].includes(value)) {
        throw new Error("Invalid value. Must be one of: png, jpeg, webp");
      }
    },
  },
  "tasks.sessionTtl": {
    description: "Default TTL for task work sessions (duration like 1d, 12h, or off)",
    validate: (value: string) => {
      const normalized = value.trim().toLowerCase();
      if (["off", "false", "disabled", "none", "0"].includes(normalized)) return;
      parseDurationMs(normalized);
    },
  },
  "tasks.sessionTtl.knowledgeEngineer": {
    description: "TTL for knowledge-engineer-* task work sessions (duration like 5m, 1h, or off)",
    validate: (value: string) => {
      const normalized = value.trim().toLowerCase();
      if (["off", "false", "disabled", "none", "0"].includes(normalized)) return;
      parseDurationMs(normalized);
    },
  },
  "whatsapp.groupPolicy": {
    description: `WhatsApp group policy (${GROUP_POLICIES.join(", ")})`,
    validate: (value: string) => {
      if (!GROUP_POLICIES.includes(value as (typeof GROUP_POLICIES)[number])) {
        throw new Error(`Invalid value. Must be one of: ${GROUP_POLICIES.join(", ")}`);
      }
    },
  },
  "whatsapp.dmPolicy": {
    description: `WhatsApp DM policy (${DM_POLICIES.join(", ")})`,
    validate: (value: string) => {
      if (!DM_POLICIES.includes(value as (typeof DM_POLICIES)[number])) {
        throw new Error(`Invalid value. Must be one of: ${DM_POLICIES.join(", ")}`);
      }
    },
  },
  [KNOWLEDGE_CONTACT_MEMORY_AGENTS_SETTING]: {
    description:
      "Knowledge: comma-separated agent ids opted in to contact memory and the contact packet (default: none)",
    validate: (value: string) => validateContactMemoryAgents(value),
  },
  [KNOWLEDGE_PROJECT_SETTING]: {
    description:
      "Knowledge: Console project ref for gaps, notes and transcripts (default: none; propose needs --project)",
    validate: validateKnowledgeProject,
  },
  [KNOWLEDGE_CURATOR_AGENT_SETTING]: {
    description: "Knowledge: agent id that runs the nightly curator; it must be chat-only or no-exec (default: off)",
    validate: (value: string) => validateCuratorAgent(value),
  },
  [KNOWLEDGE_DIGEST_TIME_SETTING]: {
    description: `Knowledge: local HH:MM of the morning DM (default: ${DEFAULT_KNOWLEDGE_DIGEST_TIME})`,
    validate: validateDigestTime,
  },
  [KNOWLEDGE_DIGEST_TIMEZONE_SETTING]: {
    description: "Knowledge: IANA timezone of the morning DM (default: system timezone)",
    validate: validateDigestTimezone,
  },
  [KNOWLEDGE_OWNER_TARGET_SETTING]: {
    description:
      "Knowledge: <channel>:<instance>:<to> picking among the owner contact's own identities (default: resolved from the owner contact)",
    validate: (value: string) => validateOwnerTarget(value),
  },
  [KNOWLEDGE_EGRESS_ALLOW_SETTING]: {
    description:
      'Knowledge: JSON map of hostnames allowed in contact-packet replies per instance, e.g. {"main":["example.com"]} (default: unrestricted)',
    validate: (value: string) => validateEgressAllow(value),
  },
};

function isLegacyAccountSetting(key: string): boolean {
  return key.startsWith("account.");
}

function legacyAccountSettingHint(key: string): string {
  const parts = key.split(".");
  if (parts.length < 3) {
    return "Use `ravi instances` instead.";
  }

  const instanceName = parts[1];
  const field = parts.at(-1);
  if (!instanceName || !field || !INSTANCE_SETTING_FIELDS.has(field)) {
    return "Use `ravi instances` instead.";
  }

  return `Use \`ravi instances set ${instanceName} ${field} <value>\` instead.`;
}

function printJson(payload: unknown): void {
  console.log(JSON.stringify(payload, null, 2));
}

function knownSettingDefault(key: string): string | null {
  if (key === "defaultAgent") return "main";
  if (key === "defaultDmScope") return "per-peer";
  if (key === "announceCompaction") return "false";
  if (key === "image.mode") return "fast";
  if (key === "tasks.sessionTtl") return "1d";
  if (key === "tasks.sessionTtl.knowledgeEngineer") return "5m";
  if (key === RUNTIME_DEFAULT_PROVIDER_SETTING) return DEFAULT_RUNTIME_PROVIDER_ID;
  if (key === RUNTIME_DEFAULT_MODEL_SETTING)
    return process.env[RUNTIME_DEFAULT_MODEL_ENV]?.trim() || HARDCODED_RUNTIME_MODEL;
  if (key === RUNTIME_DEFAULT_EFFORT_SETTING) return DEFAULT_RUNTIME_EFFORT;
  return null;
}

function serializeSetting(key: string, value: string | null) {
  const legacy = isLegacyAccountSetting(key);
  const meta = KNOWN_SETTINGS[key];
  return {
    key,
    value,
    isSet: value !== null,
    known: Boolean(meta),
    legacy,
    description: meta?.description ?? null,
    defaultValue: value === null ? knownSettingDefault(key) : null,
    hint: legacy ? legacyAccountSettingHint(key) : null,
  };
}

// ============================================================
// Manual v2 contract helpers (error envelope + suggestions).
// Exit taxonomy: 1 not-found · 2 usage · 3 policy (write brake).
// ============================================================

/** Real candidate keys for NOT_FOUND suggestions: known settings + keys actually set. */
function settingKeyCandidates(): string[] {
  return [...Object.keys(KNOWN_SETTINGS), ...Object.keys(dbListSettings())];
}

function failSettingNotFound(op: string, key: string, asJson?: boolean): never {
  contractFail(op, "SETTING_NOT_FOUND", `Setting not found: ${key}`, {
    ...{
      asJson,
      details: {
        suggestedAction: "Check the setting key (see suggestions) or run `ravi settings list`",
        suggestions: suggestSimilar(key, settingKeyCandidates()),
      },
    },
    diagnostic: errorDiagnostic(`Setting not found: ${key}`, { operation: op }),
  });
}

function buildSettingsListPayload(showLegacy: boolean) {
  const settings = dbListSettings();
  const customKeys = Object.keys(settings).filter((key) => !KNOWN_SETTINGS[key]);
  const legacyKeys = customKeys.filter((key) => isLegacyAccountSetting(key));
  const unknownKeys = customKeys.filter((key) => !isLegacyAccountSetting(key));

  return {
    total: Object.keys(settings).length,
    showLegacy,
    knownSettings: Object.entries(KNOWN_SETTINGS).map(([key]) => serializeSetting(key, settings[key] ?? null)),
    customSettings: unknownKeys.map((key) => serializeSetting(key, settings[key] ?? null)),
    legacySettings: {
      total: legacyKeys.length,
      hidden: !showLegacy,
      settings: showLegacy ? legacyKeys.map((key) => serializeSetting(key, settings[key] ?? null)) : [],
    },
  };
}

@Group({
  name: "settings",
  description: "Global settings management",
  scope: "admin",
})
export class SettingsCommands {
  @Command({ name: "list", description: "List live settings (legacy account.* hidden by default)" })
  @CommandAccess({ kind: "read", resource: "settings", action: "list", risk: "low" })
  @Returns(settingsListReturnSchema)
  list(
    @Option({ flags: "--legacy", description: "Show legacy account.* settings shadowed by instances" })
    showLegacy = false,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
    @Option({ flags: "--limit <n>", description: "Page size (default: 50, max: 500)" }) limit?: string,
    @Option({ flags: "--offset <n>", description: "Number of matching settings to skip (default: 0)" }) offset?: string,
    @Option({ flags: "--fields <a,b,c>", description: "Compact mode: keep only these fields of each item" })
    fields?: string,
  ) {
    const basePayload = buildSettingsListPayload(showLegacy);
    const settingItems = [
      ...basePayload.knownSettings.map((setting) => ({ ...setting, section: "known" })),
      ...basePayload.customSettings.map((setting) => ({ ...setting, section: "custom" })),
      ...(showLegacy ? basePayload.legacySettings.settings.map((setting) => ({ ...setting, section: "legacy" })) : []),
    ];
    const page = paginateCliItems(settingItems, { limit, offset });
    const pagination = buildCliOffsetPagination({
      fields,
      baseCommand: ["ravi", "settings", "list"],
      limit: page.limit,
      offset: page.offset,
      returned: page.items.length,
      total: page.total,
      options: [showLegacy ? "--legacy" : null],
    });
    const payload = {
      ...basePayload,
      total: page.total,
      pagination,
      items: pickFields(page.items, fields),
    };

    if (asJson) {
      printJson(payload);
    } else {
      console.log(
        `\nSettings (${page.items.length} returned of ${page.total}, limit ${page.limit}, offset ${page.offset}):\n`,
      );
      for (const item of page.items) {
        const meta = KNOWN_SETTINGS[item.key];
        console.log(`  ${item.key}: ${item.value ?? "(not set)"}`);
        if (meta) console.log(`    ${meta.description}`);
        console.log(`    section: ${item.section}\n`);
      }
      if (basePayload.legacySettings.hidden && basePayload.legacySettings.total > 0) {
        console.log(
          `  Legacy account.* settings hidden by default: ${basePayload.legacySettings.total} key(s) shadowed by instances. Use --legacy to inspect them.\n`,
        );
      }
      if (pagination.nextCommand) {
        console.log("Next page:");
        console.log(`  ${pagination.nextCommand}`);
      }
    }
    return payload;
  }

  @Command({ name: "get", description: "Get a setting value" })
  @CommandAccess({ kind: "read", resource: "settings", action: "get", risk: "low" })
  @Returns(settingsGetReturnSchema)
  get(
    @Arg("key", { description: "Setting key" }) key: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ) {
    const value = dbGetSetting(key);
    const legacy = isLegacyAccountSetting(key);
    if (value === null && !legacy && !KNOWN_SETTINGS[key]) {
      // Not a known setting, not set, not a legacy account.* row: contract not-found.
      failSettingNotFound("settings get", key, asJson);
    }
    const payload = { setting: serializeSetting(key, value) };

    if (asJson) {
      printJson(payload);
    } else if (value === null) {
      if (legacy) {
        console.log(`Legacy setting not set: ${key}`);
        console.log(`  ${legacyAccountSettingHint(key)}`);
      } else {
        console.log(`Setting not set: ${key}`);
        if (key === "defaultAgent") {
          console.log("  Default: main");
        } else if (key === "defaultDmScope") {
          console.log("  Default: per-peer");
        } else if (key === "announceCompaction") {
          console.log("  Default: false");
        } else if (key === RUNTIME_DEFAULT_PROVIDER_SETTING) {
          console.log(`  Fallback: ${DEFAULT_RUNTIME_PROVIDER_ID} (hardcoded)`);
        } else if (key === RUNTIME_DEFAULT_MODEL_SETTING) {
          const envModel = process.env[RUNTIME_DEFAULT_MODEL_ENV]?.trim();
          console.log(
            envModel
              ? `  Fallback: ${envModel} (env ${RUNTIME_DEFAULT_MODEL_ENV})`
              : `  Fallback: ${HARDCODED_RUNTIME_MODEL} (hardcoded; env ${RUNTIME_DEFAULT_MODEL_ENV} unset)`,
          );
        } else if (key === RUNTIME_DEFAULT_EFFORT_SETTING) {
          console.log(`  Fallback: ${DEFAULT_RUNTIME_EFFORT} (hardcoded; ${formatRuntimeEffortLevels()})`);
        }
      }
    } else if (legacy) {
      console.log(`Legacy setting shadowed by instances: ${key}: ${value}`);
      console.log(`  ${legacyAccountSettingHint(key)}`);
    } else {
      console.log(`${key}: ${value}`);
    }
    return payload;
  }

  @Command({ name: "set", description: "Set a setting value" })
  @CommandAccess({ kind: "mutate", resource: "settings", action: "set", risk: "medium", redactions: ["value"] })
  @Returns(settingsMutationReturnSchema)
  set(
    @Arg("key", { description: "Setting key" }) key: string,
    @Arg("value", { description: "Setting value" }) value: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ) {
    if (isLegacyAccountSetting(key)) {
      fail(`Legacy setting shadowed by instances: ${key}. ${legacyAccountSettingHint(key)}`);
    }
    assertCanMutatePermissionSetting(key);
    assertNotConnectorModeSetting(key, "set");
    assertOwnerOnlyCommitIdentity(key);

    // Validate known settings (exact match first, then pattern-based)
    const meta = KNOWN_SETTINGS[key];
    const validator = meta?.validate;
    if (validator) {
      try {
        validator(value);
      } catch (err) {
        const hint =
          key === "defaultAgent"
            ? `. Available: ${dbListAgents()
                .map((a) => a.id)
                .join(", ")}`
            : key === "defaultDmScope"
              ? `. Valid scopes: ${DmScopeSchema.options.join(", ")}`
              : "";
        fail(`Invalid value for ${key}: ${err instanceof Error ? err.message : err}${hint}`);
      }
    }

    try {
      dbSetSetting(key, value);
      const payload = {
        status: "set" as const,
        target: { type: "setting" as const, key },
        changedCount: 1,
        setting: serializeSetting(key, value),
      };
      if (asJson) {
        printJson(payload);
      } else {
        console.log(`✓ ${key} set: ${value}`);
      }
      emitConfigChanged();
      return payload;
    } catch (err) {
      fail(`Error: ${err instanceof Error ? err.message : err}`);
    }
  }

  @Command({ name: "delete", description: "Delete a setting (dry-run by default; requires --execute)" })
  @CommandAccess({
    kind: "mutate",
    resource: "settings",
    action: "delete",
    risk: "destructive",
    requiresConfirmation: true,
  })
  @Returns(settingsMutationReturnSchema)
  delete(
    @Arg("key", { description: "Setting key" }) key: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
    @Option({
      flags: "--execute",
      description: "Actually delete the setting; default is a dry-run that only shows the plan (exit 3)",
    })
    execute?: boolean,
  ) {
    assertCanMutatePermissionSetting(key);
    assertNotConnectorModeSetting(key, "delete");
    assertOwnerOnlyCommitIdentity(key);
    const legacy = isLegacyAccountSetting(key);
    const currentValue = dbGetSetting(key);
    // Not-found fires BEFORE the brake (exit 1, never 3).
    if (currentValue === null) {
      failSettingNotFound("settings delete", key, asJson);
    }
    if (execute !== true) {
      // Write brake (Manual v2 7.8): destructive delete is dry-run by default, exit 3.
      contractDryRun(
        "settings delete",
        {
          key,
          valuePresent: currentValue !== null,
          legacy,
          known: Boolean(KNOWN_SETTINGS[key]),
        },
        { asJson },
      );
    }
    const deleted = dbDeleteSetting(key);
    const payload = {
      status: deleted ? ("deleted" as const) : ("not_found" as const),
      target: { type: "setting" as const, key },
      changedCount: deleted ? 1 : 0,
      setting: serializeSetting(key, null),
    };
    if (asJson) {
      printJson(payload);
    } else if (deleted) {
      console.log(
        legacy ? `\u2713 Deleted legacy setting shadowed by instances: ${key}` : `\u2713 Setting deleted: ${key}`,
      );
    } else {
      console.log(legacy ? `Legacy setting not found: ${key}` : `Setting not found: ${key}`);
    }
    if (deleted) emitConfigChanged();
    return payload;
  }
}
