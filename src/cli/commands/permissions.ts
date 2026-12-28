import { errorDiagnostic } from "../../utils/error-diagnostic.js";
/**
 * Permissions Commands - provider-runtime introspection only.
 *
 * Authorization and inspection are provider-runtime only.
 */

import "reflect-metadata";
import { z } from "zod";
import { existsSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { getContact, getContactDetails, removeContactTag, type Contact } from "../../contacts.js";
import { callerIsAgentOrRemote } from "../../permissions/break-glass.js";
import { buildPermissionDataInventory } from "../../permissions/source/inventory-data.js";
import { scanPermissionCode } from "../../permissions/source/inventory-code.js";
import { getLocalPermissionSource } from "../../permissions/source/local-default.js";
import { PermissionSourceError } from "../../permissions/source/types.js";
import {
  replayPermissionDecisions,
  type ReplayMissingReason,
  type ReplayReport,
} from "../../permissions/source/replay.js";
import { describePermissionDecision, type PermissionShowResult } from "../../permissions/source/show.js";
import type { PermissionDataInventory } from "../../permissions/source/inventory-data.js";
import type { PermissionCodeInventory } from "../../permissions/source/inventory-code.js";
import {
  dbDeleteContactChatGrant,
  dbGetContactChatGrant,
  dbListContactChatGrants,
  type ContactChatGrantScopeType,
} from "../../permissions/contact-chat-grants.js";
import {
  formatContactGrantScope,
  isUserOverlayActiveForChat,
  listContactGlobalProfileGrants,
  listContactProfileGrantsCoveringChat,
  listContactScopedProfileGrants,
  readProfileCapabilityStrings,
  resolveContactChatOverlay,
  type ContactGrantScope,
  type ContactProfileGrant,
} from "../../permissions/contact-policy-permissions-provider.js";
import {
  dbGetAgent,
  dbGetChat,
  dbGetThreadParentChat,
  dbListChatsByRef,
  type ChatRecord,
} from "../../router/router-db.js";
import { revokeLiveRuntimeContextsForContactGrant } from "../../runtime/context-registry.js";
import { canonicalAssetIdsForTag, canonicalTagSlugsForAsset, tryNormalizeTagSlug } from "../../tags/index.js";
import {
  CONTRACT_EXIT_ERROR,
  CONTRACT_EXIT_POLICY,
  CONTRACT_EXIT_USAGE,
  contractDryRun,
  contractFail,
} from "../agent-contract.js";
import { getContext } from "../context.js";
import { resolveContactPolicyActor } from "../contact-policy-actor.js";
import { buildCliOffsetPagination, paginateCliItems } from "../pagination.js";
import { strictCliOffsetPaginationSchema } from "../return-schemas.js";
import {
  AGENT_RUNTIME_PERMISSION_PROFILES,
  isChatOnlyRuntimePermissions,
  materializeAgentRuntimeProfileCapabilities,
  normalizeAgentRuntimePermissionProfile,
  readAgentRuntimePermissionsConfig,
} from "../../permissions/agent-default-capabilities-provider.js";
import { bootstrapCapabilitiesFor } from "../../permissions/runtime-bootstrap-provider.js";
import {
  buildAuthorizationGuidance,
  formatCanonicalCapability,
  normalizeAuthorizationCapabilityInput,
  readPermissionTagCapabilities,
  type AuthorizationCapability,
  type AuthorizationSubject,
} from "../../permissions/authorization-guidance.js";
import { getPermissionDenial, type PermissionDenial } from "../../permissions/denials.js";
import {
  assertProviderOwnedPermissionTag as assertProviderOwnedPermissionProfile,
  derivePermissionProfileSlugForCapability,
  ensureAgentCeilingCapability,
  grantContactProfile,
  BUILT_IN_ADMIN_PROFILE_MESSAGE,
  FULL_ACCESS_PROFILE,
  isAdminPermissionProfile,
  labelFromProfile,
  normalizePermissionProfileSlug,
  permissionProfileDefinitionDiffers,
  upsertPermissionProfileDefinition,
} from "../../permissions/apply-grant.js";
import { dbGetTagDefinition, dbListTagDefinitions } from "../../tags/index.js";
import type { TagDefinition, TagListCursor } from "../../tags/types.js";
import type { OffsetPagination } from "../../utils/pagination.js";
import { Arg, Command, CommandAccess, Group, Option, Returns } from "../decorators.js";
import {
  getConfiguredCapabilityMaterializers,
  getConfiguredPermissionProviders,
} from "../../permissions/provider-registry.js";
import {
  GrantRequestError,
  getGrantRequestStatus,
  grantRequestCallHint,
  grantRequestCallStatus,
  previewGrantRequest,
  requestGrant,
} from "../../permissions/grant-requests/service.js";
import { safeLabel } from "../../permissions/grant-requests/labels.js";
import type { GrantRequestPlan } from "../../permissions/grant-requests/types.js";
import {
  isAppAllowGrantPlan,
  isAppGrantPlan,
  isAppInstallGrantPlan,
  isOwnerCommandGrantPlan,
  isOwnerDescribedPlan,
  isAppTrustGrantPlan,
  isContactChatGrantPlan,
} from "../../permissions/grant-requests/types.js";
import { appAllowHeld, appInstallHeld, appTrustHeld } from "../../permissions/grant-requests/apply-app.js";
import { ownerCommandDefinition } from "../../permissions/grant-requests/owner-commands.js";
import { grantRequester } from "../grant-requester.js";
import { agentContactSandboxOf, agentRuntimeProfileOf } from "../../permissions/grant-requests/apply-agent.js";
import { canWithCapabilities } from "../../permissions/capability-snapshot.js";
import {
  BREAK_GLASS_REQUEST_COMMAND,
  contactAuthorityWriteRefused,
  contactsWriteShellReasons,
  permissionProfileCapabilities,
  profileWriteShellReasons,
  isAdminProfileSlug,
  profileBreakGlassReasons,
  shellGrantReasons,
  tagDefinitionBreakGlassReasons,
} from "../../permissions/break-glass.js";
import { confinedToSessionWorkspace } from "../../permissions/source/hold.js";
import { authorizePermission, materializeSubjectCapabilities } from "../../permissions/provider-runtime.js";

function printJson(payload: unknown): void {
  console.log(JSON.stringify(payload, null, 2));
}

const CHAT_OPTION_DESCRIPTION =
  "Scope contact grants to one chat (canonical chat id, platform chat id, or 'current'). Threads inherit their chat.";
const CHAT_TAG_OPTION_DESCRIPTION = "Scope contact grants to every chat carrying this chat tag";
const FORCE_OPTION_DESCRIPTION =
  "Explicitly use the global (all chats) contact scope. Prefer --chat; ask the human before going global.";
const FULL_ACCESS_APPROVAL_MESSAGE =
  "full-access requires verified operator approval. This command cannot consume an operator approval; --apply is blocked.";

function breakGlassApprovalMessage(reasons: readonly string[]): string {
  return (
    `This profile confers break-glass power (${reasons.join(", ")}), the same as full-access. ` +
    "It requires verified operator approval; this command cannot consume one, so --apply is blocked."
  );
}

const providerSchema = z.object({
  id: z.string(),
  version: z.string(),
  required: z.boolean(),
});

const permissionsStatusReturnSchema = z.object({
  status: z.literal("provider-runtime"),
  mutationCommands: z.object({
    enabled: z.boolean(),
    message: z.string(),
  }),
  guidance: z.object({
    inspect: z.array(z.string()),
    recurringAccess: z.string(),
    breakGlass: z.string(),
  }),
  authorizationProviders: z.array(providerSchema),
  capabilityMaterializers: z.array(providerSchema),
});

const permissionProviderSubjectReturnSchema = z.object({
  type: z.string(),
  id: z.string(),
});

const permissionProviderDecisionReturnSchema = z.object({
  decision: z.enum(["allow", "deny", "needs_approval", "not_applicable"]),
  allowed: z.boolean(),
  providerId: z.string(),
  providerVersion: z.string(),
  reasonCode: z.string(),
  permission: z.string(),
  objectType: z.string(),
  objectId: z.string(),
  requestId: z.string().optional(),
  durationMs: z.number().optional(),
  subject: permissionProviderSubjectReturnSchema.optional(),
  contextId: z.string().optional(),
  evidence: z
    .array(
      z.object({
        kind: z.string().optional(),
        message: z.string().optional(),
        source: z.string().optional(),
        providerId: z.string().optional(),
        permission: z.string().optional(),
        objectType: z.string().optional(),
        objectId: z.string().optional(),
      }),
    )
    .optional(),
});

const permissionsCheckReturnSchema = z.object({
  allowed: z.boolean(),
  decision: permissionProviderDecisionReturnSchema,
  guidance: z
    .object({
      canonicalCapability: z.string(),
      scope: z.string(),
      inspectCommands: z.array(z.string()),
      preferredPath: z.object({
        kind: z.string(),
        message: z.string(),
        allowCommand: z.string().optional(),
        suggestedTags: z.array(
          z.object({
            slug: z.string(),
            label: z.string(),
            description: z.string().optional(),
            capabilities: z.array(z.string()),
          }),
        ),
      }),
      candidateCapabilities: z.array(z.string()).optional(),
      rawCapabilityFallback: z.string(),
      breakGlass: z.string(),
      requestShape: z.object({
        subject: z.string().optional(),
        scope: z.string(),
        profileOrTag: z.string(),
        reason: z.string(),
        ttl: z.string(),
      }),
      nextSteps: z.array(z.string()),
    })
    .optional(),
  diagnosticNote: z.string().optional(),
});

const permissionsMaterializeReturnSchema = z.object({
  subject: z.object({
    type: z.string(),
    id: z.string(),
  }),
  capabilities: z.array(
    z.object({
      permission: z.string(),
      objectType: z.string(),
      objectId: z.string(),
      source: z.string().optional(),
    }),
  ),
  profile: z.string().optional(),
  chatGrants: z
    .array(
      z.object({
        grantId: z.string(),
        profile: z.string(),
        scope: z.string(),
        scopeType: z.enum(["chat", "chat_tag"]),
        capabilities: z.array(z.string()),
        breakGlass: z.array(z.string()),
      }),
    )
    .optional(),
  guidance: z.object({
    recurringAccess: z.string(),
    breakGlass: z.string(),
    chatOnly: z.string().optional(),
    chatGrants: z.string().optional(),
  }),
});

const permissionCapabilityReturnSchema = z.object({
  permission: z.string(),
  objectType: z.string(),
  objectId: z.string(),
});

const permissionTargetReturnSchema = z.object({
  type: z.string(),
  id: z.string(),
});

const permissionAllowOperationReturnSchema = z.object({
  kind: z.string(),
  status: z.enum(["planned", "applied", "unchanged", "blocked"]),
  target: z.string().optional(),
  capability: z.string().optional(),
  message: z.string(),
});

const permissionContactScopeReturnSchema = z.object({
  type: z.enum(["chat", "chat_tag", "global"]),
  label: z.string(),
  chatId: z.string().optional(),
  requestedChatId: z.string().optional(),
  threadChatId: z.string().optional(),
  channel: z.string().optional(),
  title: z.string().optional(),
  known: z.boolean().optional(),
  chatTag: z.string().optional(),
  taggedChatCount: z.number().optional(),
});

const permissionConfirmationReturnSchema = z.object({
  action: z.enum(["allow", "deny", "list"]),
  dryRun: z.boolean(),
  contacts: z.array(z.string()),
  agents: z.array(z.string()),
  scopes: z.array(z.string()),
  global: z.boolean(),
  force: z.boolean(),
  profile: z.string().optional(),
  capabilities: z.array(z.string()),
  message: z.string(),
});

const permissionsRequestReturnSchema = z.object({
  status: z.enum(["pending", "approved", "rejected"]),
  requestId: z.string(),
  reused: z.boolean(),
  expiresAt: z.number(),
  profile: z.enum(["full-access", "agent-full-access", "agent-contact-sandbox"]),
  contactId: z.string().optional(),
  chatId: z.string().optional(),
  agent: z.string(),
  raiseExecutorCeiling: z.boolean().optional(),
  deliveries: z.array(z.object({ contactId: z.string(), channel: z.string() })),
  hints: z.array(z.string()),
});

const permissionsRequestStatusReturnSchema = z.object({
  requestId: z.string(),
  status: z.enum(["pending", "approved", "rejected", "expired", "failed"]),
  profile: z.enum([
    "full-access",
    "agent-full-access",
    "agent-contact-sandbox",
    "app-trust",
    "app-install",
    "app-allow",
    "owner-command",
  ]),
  contactId: z.string().optional(),
  chatId: z.string().optional(),
  /** The agent the plan is about; for an app plan, the agent that asked (or "unknown"). */
  agent: z.string(),
  app: z.string().optional(),
  /** For an operator command: which one, and what it is about. */
  command: z.string().optional(),
  target: z.string().optional(),
  raiseExecutorCeiling: z.boolean().optional(),
  expiresAt: z.number(),
  /** Why the request failed, when it did (for example: what changed after the request). */
  reason: z.string().nullable().optional(),
  decidedByContactId: z.string().nullable(),
  decidedVia: z.string().nullable(),
  /** True only when the grant is read back in place. */
  applied: z.boolean(),
  deliveries: z.array(z.object({ contactId: z.string(), channel: z.string() })),
});

const permissionsAllowReturnSchema = z.object({
  dryRun: z.boolean(),
  profile: z.string(),
  tagSlug: z.string(),
  label: z.string(),
  description: z.string().optional(),
  capabilities: z.array(permissionCapabilityReturnSchema),
  targets: z.array(permissionTargetReturnSchema),
  agentCeilings: z.array(z.string()),
  scopes: z.array(permissionContactScopeReturnSchema),
  force: z.boolean(),
  operations: z.array(permissionAllowOperationReturnSchema),
  changedCount: z.number(),
  confirmation: permissionConfirmationReturnSchema,
  hints: z.array(z.string()),
  nextCommand: z.string().optional(),
});

const permissionsDenyReturnSchema = z.object({
  dryRun: z.boolean(),
  profile: z.string(),
  tagSlug: z.string(),
  capabilities: z.array(permissionCapabilityReturnSchema),
  targets: z.array(permissionTargetReturnSchema),
  scopes: z.array(permissionContactScopeReturnSchema),
  force: z.boolean(),
  operations: z.array(permissionAllowOperationReturnSchema),
  changedCount: z.number(),
  confirmation: permissionConfirmationReturnSchema,
  hints: z.array(z.string()),
  nextCommand: z.string().optional(),
});

const permissionContactGrantReturnSchema = z.object({
  contact: z.string(),
  profile: z.string(),
  scope: z.string(),
  scopeType: z.enum(["chat", "chat_tag", "global"]),
  source: z.enum(["contact-chat-grant", "contact-tag"]),
  capabilities: z.array(z.string()),
});

const permissionContactChatOverlayReturnSchema = z.object({
  contact: z.string(),
  chat: z.string(),
  governed: z.boolean(),
  eligible: z.boolean(),
  capabilities: z.array(z.string()),
});

const permissionsListReturnSchema = z.object({
  targets: z.array(permissionTargetReturnSchema),
  scopes: z.array(permissionContactScopeReturnSchema),
  force: z.boolean(),
  total: z.number(),
  pagination: strictCliOffsetPaginationSchema,
  grants: z.array(permissionContactGrantReturnSchema),
  overlays: z.array(permissionContactChatOverlayReturnSchema),
  confirmation: permissionConfirmationReturnSchema,
  everyScope: z.boolean().optional(),
  hints: z.array(z.string()),
});

const permissionsShowReturnSchema = z.object({
  source: z.literal("local"),
  contactId: z.string(),
  contactName: z.string().nullable(),
  chatId: z.string(),
  chatLabel: z.string(),
  agentId: z.string(),
  capabilityCount: z.number(),
  ceilingCount: z.number(),
  hash: z.string(),
  sources: z.array(z.string()),
  breakGlass: z.enum(["held", "withheld", "none"]),
  denied: z.array(z.string()),
  sentence: z.string(),
});

const permissionsInventoryReturnSchema = z.object({
  data: z.object({
    owners: z.object({ withOwnerTag: z.number(), inertOwnerTag: z.number() }),
    agents: z.object({
      total: z.number(),
      byProfile: z.array(z.object({ profile: z.string(), count: z.number() })),
      withContactSandbox: z.number(),
    }),
    chatGrants: z.object({
      total: z.number(),
      byProfileAndScope: z.array(z.object({ profile: z.string(), scope: z.string(), count: z.number() })),
      orphaned: z.number(),
      onBlockedOrOptedOut: z.number(),
    }),
    contacts: z.object({ byStatus: z.array(z.object({ status: z.string(), count: z.number() })) }),
  }),
  code: z
    .object({
      root: z.string(),
      method: z.string(),
      scannedFiles: z.number(),
      families: z.array(
        z.object({
          id: z.string(),
          label: z.string(),
          files: z.number(),
          lines: z.number(),
          byFile: z.array(z.object({ file: z.string(), lines: z.number() })),
        }),
      ),
    })
    .nullable(),
});

const permissionsReplayRowShape = {
  agentId: z.string(),
  contactId: z.string(),
  chatId: z.string(),
  channel: z.string().nullable(),
  accountId: z.string().nullable(),
  turnId: z.string().nullable(),
  recordedHash: z.string(),
  recordedAt: z.number(),
};

const permissionsDiffReturnSchema = z.object({
  days: z.number(),
  sinceMs: z.number(),
  compared: z.number(),
  same: z.number(),
  different: z.array(z.object({ ...permissionsReplayRowShape, currentHash: z.string() })),
  unavailable: z.array(z.object({ ...permissionsReplayRowShape, code: z.string(), message: z.string() })),
  missingDecision: z.array(
    z.object({
      agentId: z.string(),
      contactId: z.string(),
      chatId: z.string(),
      turnId: z.string(),
      startedAt: z.number(),
      reason: z.enum(["no_decision", "decision_without_hash", "decision_unreadable", "request_unreadable"]),
    }),
  ),
  recordingStartedAt: z.number().nullable(),
  excludedTaskSelf: z.number(),
  readyToMove: z.boolean(),
  coveredDays: z.number(),
  windowCovered: z.boolean(),
  truncated: z.boolean(),
});

const permissionsResolveReturnSchema = permissionsAllowReturnSchema.extend({
  denial: z.object({
    id: z.number(),
    missingCapability: z.string(),
    subject: z.string(),
    agentId: z.string().nullable(),
    sessionName: z.string().nullable(),
    contextId: z.string().nullable(),
  }),
  guidance: permissionsCheckReturnSchema.shape.guidance.optional(),
});

@Group({
  name: "permissions",
  description: "Inspect provider-runtime authorization",
  scope: "open",
})
export class PermissionsCommands {
  @Command({ name: "status", description: "Show the active provider-runtime permission chain" })
  @CommandAccess({ kind: "read", resource: "permissions", action: "status", risk: "low" })
  @Returns(permissionsStatusReturnSchema)
  status(@Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean) {
    const payload = {
      status: "provider-runtime" as const,
      mutationCommands: {
        enabled: true,
        message:
          "Permission mutation commands are provider-owned orchestration only; use dry-run first and --apply explicitly.",
      },
      guidance: {
        inspect: [
          "ravi permissions check --permission <perm> --object-type <type> --object-id <id>",
          "ravi permissions materialize --subject-type <type> --subject-id <id>",
          "ravi permissions resolve <denial-id>",
          "ravi permissions list --to contact:<id> --chat <chat-id>",
        ],
        recurringAccess:
          "Use ravi permissions allow <profile> --to agent:<agent-id> for recurring agent identity access.",
        breakGlass: "Do not ask for full-access unless the operator explicitly approves break-glass.",
      },
      authorizationProviders: getConfiguredPermissionProviders().map(serializeProvider),
      capabilityMaterializers: getConfiguredCapabilityMaterializers().map(serializeProvider),
    };

    if (asJson) {
      printJson(payload);
      return payload;
    }

    console.log("permissions: provider-runtime");
    console.log("mutation commands: provider-owned orchestration enabled");
    console.log(`authorization providers: ${payload.authorizationProviders.map((item) => item.id).join(", ")}`);
    console.log(`capability materializers: ${payload.capabilityMaterializers.map((item) => item.id).join(", ")}`);
    console.log("next: use resolve <denial-id> or allow <profile> --apply for recurring access");
    return payload;
  }

  @Command({ name: "check", description: "Evaluate a provider-runtime permission request" })
  @CommandAccess({ kind: "read", resource: "permissions", action: "check", risk: "low" })
  @Returns(permissionsCheckReturnSchema)
  check(
    @Option({ flags: "--permission <permission>", description: "Permission/relation to check" }) permission?: string,
    @Option({ flags: "--object-type <type>", description: "Object type" }) objectType?: string,
    @Option({ flags: "--object-id <id>", description: "Object id" }) objectId?: string,
    @Option({ flags: "--local-operator", description: "Evaluate through explicit operator-control local path" })
    localOperator?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const normalizedPermission = requiredOption(permission, "--permission");
    const normalizedObjectType = requiredOption(objectType, "--object-type");
    const normalizedObjectId = requiredOption(objectId, "--object-id");
    const decision = authorizePermission({
      ...(localOperator === true ? { localOperator: true } : {}),
      permission: normalizedPermission,
      objectType: normalizedObjectType,
      objectId: normalizedObjectId,
    });
    const guidance = buildAuthorizationGuidance({
      capability: {
        permission: normalizedPermission,
        objectType: normalizedObjectType,
        objectId: normalizedObjectId,
      },
      scope: "diagnostic",
      includeProviderOwnedTags: true,
    });
    const diagnosticNote =
      !decision.allowed && decision.reasonCode === "no_permission_provider_configured"
        ? "This check has no subject or runtime context, so authorize cannot see agent-default-capabilities. Inspect with `ravi permissions materialize --subject-type agent --subject-id <id> --json`. Recurring grants use `ravi permissions allow <profile> --to agent:<id> --apply`."
        : undefined;
    const payload = {
      allowed: decision.allowed,
      decision,
      ...(!decision.allowed
        ? {
            guidance,
            ...(diagnosticNote ? { diagnosticNote } : {}),
          }
        : {}),
    };

    if (asJson) {
      printJson(payload);
      return payload;
    }

    console.log(decision.allowed ? "allowed" : "denied");
    console.log(`${decision.providerId}@${decision.providerVersion}: ${decision.reasonCode}`);
    if (!decision.allowed && payload.guidance) {
      if (payload.guidance.candidateCapabilities && payload.guidance.candidateCapabilities.length > 1) {
        console.log(`required candidates: ${payload.guidance.candidateCapabilities.join(", ")}`);
      }
      console.log(`missing capability: ${payload.guidance.canonicalCapability}`);
      console.log(`inspect: ${payload.guidance.inspectCommands[0]}`);
      console.log(`recurring: ${payload.guidance.preferredPath.message}`);
      if (payload.guidance.preferredPath.allowCommand) {
        console.log(`allow: ${payload.guidance.preferredPath.allowCommand}`);
      }
      console.log(`fallback: ${payload.guidance.rawCapabilityFallback}`);
      console.log(`break-glass: ${payload.guidance.breakGlass}`);
      if (payload.diagnosticNote) {
        console.log(`note: ${payload.diagnosticNote}`);
      }
    }
    return payload;
  }

  @Command({ name: "allow", description: "Plan or apply a provider-owned permission profile to subjects" })
  @CommandAccess({ kind: "mutate", resource: "permissions", action: "allow", risk: "medium" })
  @Returns(permissionsAllowReturnSchema)
  allow(
    @Arg("profile", { description: "Permission profile/tag name, with or without permission- prefix" }) profile: string,
    @Option({
      flags: "--to <subjects>",
      description:
        "Comma-separated subjects to receive the profile: agent:<id> (identity ceiling) or contact:<id> (user overlay; requires --chat, --chat-tag or --force).",
    })
    subjects?: string,
    @Option({
      flags: "--agent <ids>",
      description: "Comma-separated executor agents whose runtime ceiling must include the profile capabilities",
    })
    agentIds?: string,
    @Option({
      flags: "--capabilities <caps>",
      description: "Comma-separated capabilities, e.g. mutate:image:generate,execute:executable:curl",
    })
    capabilities?: string,
    @Option({ flags: "--label <label>", description: "Human label when creating/updating the profile tag" })
    label?: string,
    @Option({ flags: "--description <description>", description: "Description when creating/updating the profile tag" })
    description?: string,
    @Option({ flags: "--apply", description: "Apply the planned provider-owned mutations" })
    apply?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({ flags: "--chat <chat>", description: CHAT_OPTION_DESCRIPTION }) chat?: string,
    @Option({ flags: "--chat-tag <tag>", description: CHAT_TAG_OPTION_DESCRIPTION }) chatTag?: string,
    @Option({ flags: "--force", description: FORCE_OPTION_DESCRIPTION }) force?: boolean,
  ) {
    const payload = buildPermissionAllowPlan({
      profile,
      subjects,
      agentIds,
      capabilities,
      label,
      description,
      apply: apply === true,
      chat,
      chatTag,
      force: force === true,
      asJson,
    });

    if (asJson) {
      printJson(payload);
      return payload;
    }

    printPermissionAllowPlan(payload);
    return payload;
  }

  @Command({
    name: "request",
    description:
      "Ask, on any channel that can reach them, for full access: for one contact in one chat or for an agent's own profile; only the installation owner approves; applies only when approved",
    requiredAnyOfOptions: ["to", "chat", "agent"],
  })
  @CommandAccess({
    kind: "mutate",
    resource: "permissions",
    action: "request",
    risk: "medium",
    requiresConfirmation: true,
  })
  @Returns(permissionsRequestReturnSchema)
  async request(
    @Arg("profile", {
      description:
        "full-access (a contact in one chat, or an agent) or contact-sandbox (an agent); other profiles use `permissions allow`",
    })
    profile: string,
    @Option({
      flags: "--to <subject>",
      description: "Exactly one subject: contact:<id> (with --chat and --agent) or agent:<id> (raise that agent)",
    })
    to?: string,
    @Option({
      flags: "--chat <chat>",
      description:
        "The one chat where the contact gets full access (canonical chat id, platform chat id, or 'current')",
    })
    chat?: string,
    @Option({
      flags: "--agent <id>",
      description:
        "Executor agent that serves that chat. If it does not hold admin, the same request also raises its ceiling, and only the owner may approve it",
    })
    agentId?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({
      flags: "--execute",
      description: "Send the request to the approvers. Without it, prints the plan and exits 3",
    })
    execute?: boolean,
  ) {
    const payload = await requestFullAccessApproval({ profile, to, chat, agentId, asJson, execute: execute === true });
    if (asJson) {
      printJson(payload);
      return payload;
    }
    console.log(
      payload.profile === "agent-contact-sandbox"
        ? `${payload.reused ? "already pending" : "requested"}: contact sandbox for agent:${payload.agent}, request ${payload.requestId}`
        : payload.profile === "agent-full-access"
          ? `${payload.reused ? "already pending" : "requested"}: full-access profile for agent:${payload.agent}, request ${payload.requestId}`
          : `${payload.reused ? "already pending" : "requested"}: full access for contact:${payload.contactId} in chat:${payload.chatId} (executor ${payload.agent}), request ${payload.requestId}`,
    );
    for (const hint of payload.hints) console.log(hint);
    return payload;
  }

  @Command({
    name: "request-status",
    description: "Show the state of a full-access request made with `permissions request`",
  })
  @CommandAccess({ kind: "read", resource: "permissions", action: "request-status", risk: "low" })
  @Returns(permissionsRequestStatusReturnSchema)
  requestStatus(
    @Arg("requestId", { description: "Request id printed by `permissions request`" }) requestId: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const found = getGrantRequestStatus(requestId);
    if (!found) {
      return contractFail("permissions request-status", "REQUEST_NOT_FOUND", `Grant request not found: ${requestId}`, {
        asJson,
        exitCode: CONTRACT_EXIT_USAGE,
        details: { suggestedAction: "Use the request id that `ravi permissions request` printed." },
        diagnostic: errorDiagnostic(`Grant request not found: ${requestId}`, {
          operation: "permissions request-status",
        }),
      });
    }
    const { request, deliveries } = found;
    const plan = request.plan;
    const approvedAndApplied = request.status === "approved" && request.outcome === "applied";
    const payload = {
      requestId: request.id,
      status: request.status,
      profile: plan.profile,
      ...(isContactChatGrantPlan(plan) ? { contactId: plan.contactId, chatId: plan.chatId } : {}),
      agent: isContactChatGrantPlan(plan)
        ? plan.executorAgentId
        : isOwnerDescribedPlan(plan)
          ? (request.requester.agentId ?? "unknown")
          : plan.agentId,
      ...(isAppGrantPlan(plan) ? { app: plan.appId } : {}),
      ...(isOwnerCommandGrantPlan(plan) ? { command: plan.command, target: plan.target } : {}),
      ...(isContactChatGrantPlan(plan) && plan.raiseExecutorCeiling ? { raiseExecutorCeiling: true } : {}),
      expiresAt: request.expiresAt,
      decidedByContactId: request.decidedByContactId,
      decidedVia: request.decidedVia,
      reason: request.reason,
      // The grant is read back instead of trusting the status alone.
      applied:
        approvedAndApplied &&
        (isOwnerCommandGrantPlan(plan)
          ? ownerCommandDefinition(plan.command).held(plan)
          : isAppTrustGrantPlan(plan)
            ? appTrustHeld(plan)
            : isAppInstallGrantPlan(plan)
              ? appInstallHeld(plan)
              : isAppAllowGrantPlan(plan)
                ? appAllowHeld(plan)
                : isContactChatGrantPlan(plan)
                  ? dbGetContactChatGrant({
                      contactId: plan.contactId,
                      profileSlug: FULL_ACCESS_PROFILE,
                      scopeType: "chat",
                      scopeId: plan.chatId,
                    }) !== null &&
                    // A plan that raised the executor is applied only if its ceiling holds admin too.
                    (plan.raiseExecutorCeiling !== true ||
                      canWithCapabilities(
                        materializeSubjectCapabilities("agent", plan.executorAgentId),
                        "admin",
                        "system",
                        "*",
                      ))
                  : plan.profile === "agent-contact-sandbox"
                    ? agentContactSandboxOf(plan.agentId) === "agent"
                    : agentRuntimeProfileOf(plan.agentId) === "full-access"),
      deliveries: deliveries.map((delivery) => ({ contactId: delivery.contactId, channel: delivery.channel })),
    };
    if (asJson) {
      printJson(payload);
      return payload;
    }
    console.log(
      isOwnerCommandGrantPlan(plan)
        ? `${payload.status}: ${plan.command} for ${plan.target}`
        : isAppGrantPlan(plan)
          ? `${payload.status}: ${plan.profile} for app:${plan.appId}${isAppAllowGrantPlan(plan) ? ` to agent:${plan.agentId}` : ""}`
          : isContactChatGrantPlan(plan)
            ? `${payload.status}: full access for contact:${plan.contactId} in chat:${plan.chatId}`
            : plan.profile === "agent-contact-sandbox"
              ? `${payload.status}: contact sandbox for agent:${plan.agentId}`
              : `${payload.status}: full-access profile for agent:${plan.agentId}`,
    );
    if (payload.decidedByContactId)
      console.log(`decided by contact:${payload.decidedByContactId} via ${payload.decidedVia}`);
    if (payload.status === "approved")
      console.log(payload.applied ? "grant is in place" : "approved, grant not in place");
    if (request.reason) console.log(`reason: ${request.reason}`);
    return payload;
  }

  @Command({ name: "deny", description: "Plan or revoke a contact permission profile grant in a chat scope" })
  @CommandAccess({ kind: "mutate", resource: "permissions", action: "deny", risk: "medium" })
  @Returns(permissionsDenyReturnSchema)
  deny(
    @Arg("profile", { description: "Permission profile/tag name, with or without permission- prefix" }) profile: string,
    @Option({
      flags: "--to <subjects>",
      description: "Comma-separated contact:<id> subjects to revoke the profile from",
    })
    subjects?: string,
    @Option({ flags: "--chat <chat>", description: CHAT_OPTION_DESCRIPTION }) chat?: string,
    @Option({ flags: "--chat-tag <tag>", description: CHAT_TAG_OPTION_DESCRIPTION }) chatTag?: string,
    @Option({ flags: "--force", description: FORCE_OPTION_DESCRIPTION }) force?: boolean,
    @Option({ flags: "--apply", description: "Apply the planned provider-owned mutations" })
    apply?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const payload = buildPermissionDenyPlan({
      profile,
      subjects,
      chat,
      chatTag,
      force: force === true,
      apply: apply === true,
      asJson,
    });

    if (asJson) {
      printJson(payload);
      return payload;
    }

    printPermissionDenyPlan(payload);
    return payload;
  }

  @Command({ name: "list", description: "List contact permission profile grants in a chat scope" })
  @CommandAccess({ kind: "read", resource: "permissions", action: "list", risk: "low" })
  @Returns(permissionsListReturnSchema)
  list(
    @Option({ flags: "--to <subjects>", description: "Optional comma-separated contact:<id> subjects to filter by" })
    subjects?: string,
    @Option({ flags: "--chat <chat>", description: CHAT_OPTION_DESCRIPTION }) chat?: string,
    @Option({ flags: "--chat-tag <tag>", description: CHAT_TAG_OPTION_DESCRIPTION }) chatTag?: string,
    @Option({ flags: "--force", description: "List global (unscoped) contact grants instead of a chat scope" })
    force?: boolean,
    @Option({ flags: "--profile <profile>", description: "Only show grants for this permission profile" })
    profile?: string,
    @Option({ flags: "--limit <n>", description: "Page size for grants (default: 50, max: 500)" }) limit?: string,
    @Option({ flags: "--offset <n>", description: "Number of matching grants to skip (default: 0)" }) offset?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const payload = buildPermissionListResult({
      subjects,
      chat,
      chatTag,
      force: force === true,
      profile,
      limit,
      offset,
      asJson,
    });

    if (asJson) {
      printJson(payload);
      return payload;
    }

    printPermissionListResult(payload);
    return payload;
  }

  @Command({
    name: "show",
    description: "Say what a person gets in a chat with an agent, in one sentence, with where it comes from",
  })
  @CommandAccess({ kind: "read", resource: "permissions", action: "show", risk: "low" })
  @Returns(permissionsShowReturnSchema)
  show(
    @Arg("contact", { description: "Contact id, phone or platform identity" }) contactRef: string,
    @Option({ flags: "--chat <chat>", description: CHAT_OPTION_DESCRIPTION }) chat?: string,
    @Option({ flags: "--agent <agent>", description: "Agent that answers in that chat" }) agent?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const payload = buildPermissionShow({ contactRef, chat, agent, asJson });
    if (asJson) {
      printJson(payload);
      return payload;
    }
    console.log(payload.sentence);
    console.log(`  source: ${payload.source}  hash: ${payload.hash.slice(0, 12)}  chat: ${payload.chatId}`);
    if (payload.denied.length > 0) console.log(`  withheld: ${payload.denied.join(", ")}`);
    return payload;
  }

  @Command({
    name: "inventory",
    description: "Count what this installation holds in permissions (data) and where code still decides (--code)",
  })
  @CommandAccess({ kind: "read", resource: "permissions", action: "inventory", risk: "low" })
  @Returns(permissionsInventoryReturnSchema)
  inventory(
    @Option({ flags: "--code", description: "Also scan the source tree for code that decides permission itself" })
    code?: boolean,
    @Option({ flags: "--root <dir>", description: "Source tree for --code (default: the current checkout)" })
    root?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const payload = buildPermissionInventory({ code: code === true, root, asJson });
    if (asJson) {
      printJson(payload);
      return payload;
    }
    printPermissionInventory(payload);
    return payload;
  }

  @Command({
    name: "diff",
    description:
      "Replay the permission source over recent person turns and list the ones whose permission would change",
  })
  @CommandAccess({ kind: "read", resource: "permissions", action: "diff", risk: "low" })
  @Returns(permissionsDiffReturnSchema)
  diff(
    @Option({
      flags: "--replay",
      description: "Compare what recent person turns ran with (the trace) against what the source decides now",
    })
    replay?: boolean,
    @Option({ flags: "--days <n>", description: "Window in days (default: 30, max: 90)" }) days?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const payload = buildPermissionDiff({ replay: replay === true, days, asJson });
    if (asJson) {
      printJson(payload);
      return payload;
    }
    printPermissionDiff(payload);
    return payload;
  }

  @Command({ name: "resolve", description: "Plan or apply a provider-owned fix for a recorded permission denial" })
  @CommandAccess({ kind: "mutate", resource: "permissions", action: "resolve", risk: "medium" })
  @Returns(permissionsResolveReturnSchema)
  resolve(
    @Arg("denialId", { description: "Permission denial id" }) denialId: string,
    @Option({ flags: "--profile <profile>", description: "Permission profile/tag to use instead of the suggested one" })
    profile?: string,
    @Option({
      flags: "--capabilities <caps>",
      description: "Optional capabilities to merge into the profile; defaults to the denied capability",
    })
    capabilities?: string,
    @Option({ flags: "--apply", description: "Apply the planned provider-owned mutations" })
    apply?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({ flags: "--chat <chat>", description: CHAT_OPTION_DESCRIPTION }) chat?: string,
    @Option({ flags: "--chat-tag <tag>", description: CHAT_TAG_OPTION_DESCRIPTION }) chatTag?: string,
    @Option({ flags: "--force", description: FORCE_OPTION_DESCRIPTION }) force?: boolean,
  ) {
    const denial = requirePermissionDenial(denialId);
    const missingCapability = {
      permission: denial.relation,
      objectType: denial.objectType,
      objectId: denial.objectId,
    };
    const guidance = buildAuthorizationGuidance({
      capability: missingCapability,
      subject: { type: denial.subjectType, id: denial.subjectId },
      scope: "recurring",
      includeProviderOwnedTags: true,
    });
    const inferred = inferResolutionTargets(denial);
    const resolvedProfile =
      profile?.trim() || guidance.preferredPath.suggestedTags[0]?.slug || deriveProfileName(missingCapability);
    const hasExplicitScope = Boolean(chat?.trim() || chatTag?.trim() || force === true);
    const payload = {
      ...buildPermissionAllowPlan({
        profile: resolvedProfile,
        subjects: inferred.subjects,
        agentIds: inferred.agentIds,
        capabilities: capabilities ?? formatCanonicalCapability(missingCapability),
        label: labelFromProfile(resolvedProfile),
        description: `Provider-owned permission profile for ${formatCanonicalCapability(missingCapability)}.`,
        apply: apply === true,
        chat: hasExplicitScope ? chat : inferred.chat,
        chatTag: hasExplicitScope ? chatTag : undefined,
        force: hasExplicitScope ? force === true : false,
        asJson,
        op: "permissions resolve",
        commandPrefix: ["ravi", "permissions", "resolve", String(denial.id)],
      }),
      denial: {
        id: denial.id,
        missingCapability: formatCanonicalCapability(missingCapability),
        subject: `${denial.subjectType}:${denial.subjectId}`,
        agentId: denial.agentId,
        sessionName: denial.sessionName,
        contextId: denial.contextId,
      },
      guidance,
    };

    if (asJson) {
      printJson(payload);
      return payload;
    }

    console.log(`denial: #${denial.id} ${payload.denial.missingCapability}`);
    printPermissionAllowPlan(payload);
    return payload;
  }

  @Command({ name: "materialize", description: "Materialize provider-runtime capabilities for a subject" })
  @CommandAccess({ kind: "read", resource: "permissions", action: "materialize", risk: "low" })
  @Returns(permissionsMaterializeReturnSchema)
  materialize(
    @Option({ flags: "--subject-type <type>", description: "Subject type" }) subjectType?: string,
    @Option({ flags: "--subject-id <id>", description: "Subject id" }) subjectId?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const normalizedSubjectType = requiredOption(subjectType, "--subject-type");
    const normalizedSubjectId = requiredOption(subjectId, "--subject-id");
    const storedProfile =
      normalizedSubjectType === "agent"
        ? readAgentRuntimePermissionsConfig(normalizedSubjectId)
        : normalizedSubjectType === "agent_identity"
          ? readAgentRuntimePermissionsConfig(normalizedSubjectId.split(":")[0] ?? "")
          : null;
    const chatOnly = isChatOnlyRuntimePermissions(storedProfile);
    // A contact's capabilities above are its global scope only. Its grants bound
    // to a chat or chat tag apply there, still count for break-glass while the
    // contact is blocked or pending, and were invisible here (NBA, 01/12).
    const chatGrants = normalizedSubjectType === "contact" ? materializeContactChatGrants(normalizedSubjectId) : null;
    const payload = {
      subject: { type: normalizedSubjectType, id: normalizedSubjectId },
      capabilities: materializeSubjectCapabilities(normalizedSubjectType, normalizedSubjectId),
      ...(storedProfile?.profile || chatOnly ? { profile: storedProfile?.profile ?? "chat-only" } : {}),
      ...(chatGrants ? { chatGrants } : {}),
      guidance: {
        recurringAccess:
          "Recurring access should come from provider-owned agent identity profiles/tags, not ad-hoc capability lists.",
        breakGlass: "full-access is break-glass and should be explicit.",
        ...(chatOnly
          ? {
              chatOnly:
                "chat-only is conversation only (no tools/shell/CLI groups). none/clear/off resets to the bootstrap minimum; it is not zero-authority.",
            }
          : {}),
        ...(chatGrants
          ? {
              chatGrants:
                "capabilities are the contact's global scope; chatGrants apply only inside their chat or chat tag, and count for break-glass even while the contact is blocked or pending. List them with `ravi permissions list --to contact:<id>`.",
            }
          : {}),
      },
    };

    if (asJson) {
      printJson(payload);
      return payload;
    }

    if (payload.capabilities.length === 0) {
      if (chatOnly) {
        console.log(
          `${normalizedSubjectType}:${normalizedSubjectId} is chat-only: conversation only, no tools/shell/CLI groups.`,
        );
        console.log("none/clear/off resets to the bootstrap minimum; it is not zero-authority.");
        return payload;
      }
      console.log(
        chatGrants
          ? `${normalizedSubjectType}:${normalizedSubjectId} has no global capabilities.`
          : `${normalizedSubjectType}:${normalizedSubjectId} has no materialized capabilities.`,
      );
      if (!chatGrants || chatGrants.length === 0) {
        console.log("next: attach a provider-owned permission profile/tag, or add the narrowest explicit capability");
      }
    }

    for (const capability of payload.capabilities) {
      console.log(
        `${capability.permission} ${capability.objectType}:${capability.objectId}` +
          (capability.source ? ` (${capability.source})` : ""),
      );
    }
    if (chatGrants && chatGrants.length > 0) {
      console.log("grants in chats (apply only there; count for break-glass even while blocked or pending):");
      for (const grant of chatGrants) {
        console.log(
          `- ${grant.grantId} ${grant.profile} @ ${grant.scope}: ${grant.capabilities.join(", ") || "(no caps)"}` +
            (grant.breakGlass.length > 0 ? ` [break-glass: ${grant.breakGlass.join(", ")}]` : ""),
        );
      }
    }
    return payload;
  }
}

/** A contact's grants bound to a chat or chat tag, in any chat, with the break-glass each carries. */
function materializeContactChatGrants(contactId: string): Array<{
  grantId: string;
  profile: string;
  scope: string;
  scopeType: "chat" | "chat_tag";
  capabilities: string[];
  breakGlass: string[];
}> {
  return dbListContactChatGrants({ contactId: getContact(contactId)?.id ?? contactId }).map((grant) => {
    const scope: ContactGrantScope =
      grant.scopeType === "chat"
        ? { type: "chat", chatId: grant.scopeId }
        : { type: "chat_tag", chatTag: grant.scopeId };
    return {
      grantId: grant.id,
      profile: grant.profileSlug,
      scope: formatContactGrantScope(scope),
      scopeType: grant.scopeType,
      capabilities: readProfileCapabilityStrings(grant.profileSlug),
      breakGlass: tagDefinitionBreakGlassReasons(grant.profileSlug, dbGetTagDefinition(grant.profileSlug)),
    };
  });
}

function serializeProvider(provider: { id: string; version: string; required: boolean }) {
  return {
    id: provider.id,
    version: provider.version,
    required: provider.required,
  };
}

interface ContactScopeInput {
  chat?: string;
  chatTag?: string;
  force: boolean;
  asJson?: boolean;
}

interface PermissionAllowInput extends Omit<ContactScopeInput, "force"> {
  profile: string;
  subjects?: string;
  agentIds?: string;
  capabilities?: string;
  label?: string;
  description?: string;
  apply: boolean;
  force?: boolean;
  op?: string;
  commandPrefix?: string[];
}

type ResolvedContactScope =
  | {
      type: "chat";
      label: string;
      chatId: string;
      requestedChatId: string;
      threadChatId?: string;
      channel?: string;
      title?: string;
      known: boolean;
      chatTags: string[];
    }
  | { type: "chat_tag"; label: string; chatTag: string; taggedChatCount: number }
  | { type: "global"; label: "global" };

interface PermissionConfirmation {
  action: "allow" | "deny" | "list";
  dryRun: boolean;
  contacts: string[];
  agents: string[];
  scopes: string[];
  global: boolean;
  force: boolean;
  profile?: string;
  capabilities: string[];
  message: string;
}

interface PermissionAllowOperation {
  kind: string;
  /**
   * `planned` in a preview means the apply writes it; `blocked` means it would, but `--apply` refuses the whole batch
   * (break-glass needs the owner's approval), so nothing is written.
   */
  status: "planned" | "applied" | "unchanged" | "blocked";
  target?: string;
  capability?: string;
  message: string;
}

interface PermissionAllowPlan {
  dryRun: boolean;
  profile: string;
  tagSlug: string;
  label: string;
  description?: string;
  capabilities: AuthorizationCapability[];
  targets: AuthorizationSubject[];
  agentCeilings: string[];
  scopes: ReturnType<typeof serializeContactScope>[];
  force: boolean;
  operations: PermissionAllowOperation[];
  changedCount: number;
  confirmation: PermissionConfirmation;
  hints: string[];
  nextCommand?: string;
}

function buildPermissionAllowPlan(input: PermissionAllowInput): PermissionAllowPlan {
  const op = input.op ?? "permissions allow";
  const profile = requiredOption(input.profile, "profile");
  const tagSlug = normalizePermissionTagSlug(profile);
  const targets = parseSubjectRefs(input.subjects);
  const agentCeilings = parseCsv(input.agentIds);
  const operations: PermissionAllowOperation[] = [];
  const force = input.force === true;

  ensureSupportedTargets(targets);
  // A person's turn held below the agent (or narrowed to chat grants) never grants a permission, to itself or anyone:
  // the agent's admin shortcut would otherwise let it write what the owner did not give (review of #1565, B1).
  if (input.apply && confinedToSessionWorkspace(getContext()?.context)) {
    const message =
      "Permissão negada: um turno limitado abaixo do agente não concede permissões, nem a si mesmo nem a outra pessoa; quem concede é o dono.";
    contractFail(op, "PERMISSION_DENIED", message, {
      asJson: input.asJson,
      exitCode: CONTRACT_EXIT_ERROR,
      diagnostic: errorDiagnostic(message, { operation: op }),
      details: {
        suggestedAction:
          "Nothing was written. Ask the owner to run the same command from their own turn or from the operator terminal.",
      },
    });
  }
  // Every agent the plan touches exists before anything is planned or written, so neither a preview nor a partial
  // apply reaches an agent that is not there.
  for (const agentId of dedupeStrings([
    ...targets.filter((target) => target.type === "agent").map((target) => target.id),
    ...agentCeilings,
  ])) {
    if (!dbGetAgent(agentId)) {
      contractFail(op, "AGENT_NOT_FOUND", `Agent not found: ${agentId}`, {
        asJson: input.asJson,
        exitCode: CONTRACT_EXIT_USAGE,
        details: { suggestedAction: "List agents with `ravi agents list`." },
        diagnostic: errorDiagnostic(`Agent not found: ${agentId}`, { operation: op }),
      });
    }
  }
  const contacts = resolveContactTargets(op, targets, input.asJson);
  const scopes =
    contacts.length > 0
      ? resolveContactScopes(op, { ...input, force }, { requireKnownChat: true, suggest: allowScopeSuggester(input) })
      : rejectScopeWithoutContacts(op, { ...input, force });
  const existingTag = dbGetTagDefinition(tagSlug);
  const explicitCapabilities = parseCapabilityList(input.capabilities);
  const capabilities = resolveProfileCapabilities(op, tagSlug, existingTag, explicitCapabilities, input.asJson);
  // Command authority and --apply do not prove operator approval. The guard is
  // on the power the grant confers (spec permissions/break-glass), not on the
  // profile name: any profile whose capabilities include admin:system:* or
  // execute:executable:*, or that is an admin profile by name, fails here,
  // before any provider write, for every caller.
  const breakGlass = tagSlug === "permission-full-access" ? [tagSlug] : profileBreakGlassReasons(tagSlug, capabilities);
  const breakGlassMessage =
    tagSlug === "permission-full-access" ? FULL_ACCESS_APPROVAL_MESSAGE : breakGlassApprovalMessage(breakGlass);
  if (input.apply && breakGlass.length > 0) {
    contractFail(op, "FULL_ACCESS_APPROVAL_REQUIRED", breakGlassMessage, {
      asJson: input.asJson,
      exitCode: CONTRACT_EXIT_POLICY,
      diagnostic: errorDiagnostic(breakGlassMessage, { operation: op }),
      details: {
        // The contract keeps suggestedAction, so the reasons travel there too.
        suggestedAction:
          `Break-glass: ${breakGlass.join(", ")}. Preview without --apply. To get full access approved by the operator, run: ` +
          `${BREAK_GLASS_REQUEST_COMMAND} (from any turn).`,
      },
    });
  }
  // The shell of a person runs with the agent's executables (`bun`, `node`), so granting it to a contact needs the
  // owner, like break-glass: the operator terminal or an owner-approved grant (review of #1565, B1).
  // Two ways to widen a contact's shell: bind a profile that reaches it, or change what a profile reaching the shell
  // (before or after) confers, such as one more executable (every contact holding the profile gets it; round 4).
  // The storage sinks refuse both; this gives the good error first.
  const shellAfter = shellGrantReasons(capabilities);
  // Round 6: judged on each contact's effective authority (every profile it holds), before and after.
  const shellGrant = [
    ...new Set([
      ...(contacts.length > 0 ? shellAfter : []),
      ...profileWriteShellReasons(tagSlug, permissionProfileCapabilities(existingTag), capabilities),
      ...contactsWriteShellReasons(
        contacts.map((contact) => ({
          contactId: contact.id,
          override: { slug: tagSlug, capabilities },
          addedProfiles: [tagSlug],
        })),
      ),
    ]),
  ];
  if (input.apply && breakGlass.length === 0 && contactAuthorityWriteRefused(shellGrant)) {
    const message =
      "Not written: a profile that reaches the shell (use:tool:Bash), when bound to a contact or when what it confers changes, gives whoever holds it the agent's executables, as break-glass does; only the owner writes it.";
    contractFail(op, "FULL_ACCESS_APPROVAL_REQUIRED", message, {
      asJson: input.asJson,
      exitCode: CONTRACT_EXIT_POLICY,
      diagnostic: errorDiagnostic(message, { operation: op }),
      details: {
        suggestedAction:
          "Preview without --apply. The owner gives the shell from their own turn or from the operator terminal (the same command); no other agent turn can.",
      },
    });
  }
  const label = input.label?.trim() || existingTag?.label || labelFromProfile(tagSlug);
  const description = input.description?.trim() || existingTag?.description;
  const governedBefore = new Map(scopes.map((scope) => [scope.label, isScopeGoverned(scope)]));

  planPermissionTagOperation({
    existingTag,
    tagSlug,
    label,
    description,
    capabilities,
    operations,
    apply: input.apply,
    explicitCapabilitiesProvided: explicitCapabilities !== undefined,
  });

  for (const contact of contacts) {
    for (const scope of scopes) {
      if (scope.type === "global") {
        planContactProfileOperation({ contact, tagSlug, operations, apply: input.apply });
      } else {
        planContactChatGrantOperation({ contact, tagSlug, scope, operations, apply: input.apply });
      }
    }
  }
  // The preview walks the plan in the order the apply does and remembers what each item would write per agent, so a
  // later item that an earlier one covers is reported as the apply will find it.
  const plannedCeilings = new Map<string, AuthorizationCapability[]>();
  // A batch `--apply` refuses writes nothing, so its preview answers every item against the ceiling as it is today:
  // no item is reported as covered by another item that will never be written.
  const blockedBatch = !input.apply && breakGlass.length > 0;
  for (const target of targets) {
    if (target.type !== "agent") continue;
    for (const capability of capabilities) {
      planAgentCapabilityOperation({
        agentId: target.id,
        capability,
        operations,
        apply: input.apply,
        plannedCeilings,
        simulatePlan: !blockedBatch,
      });
    }
  }

  for (const agentId of agentCeilings) {
    for (const capability of capabilities) {
      planAgentCapabilityOperation({
        agentId,
        capability,
        operations,
        apply: input.apply,
        kind: "agent-ceiling",
        plannedCeilings,
        simulatePlan: !blockedBatch,
      });
    }
  }

  // A batch that carries break-glass is refused whole by `--apply` (above): its preview promises no write. An item the
  // apply would otherwise write is `blocked`, and its message starts from that decision. The owner-approved request is
  // a separate path that may store an equivalent grant (full access in a chat; the executor only when its plan says so).
  if (blockedBatch) {
    for (const [index, operation] of operations.entries()) {
      if (operation.status !== "planned") continue;
      operations[index] = {
        ...operation,
        status: "blocked",
        message: `Not written: \`allow --apply\` refuses this whole batch (FULL_ACCESS_APPROVAL_REQUIRED, break-glass: ${breakGlass.join(", ")}), so this batch does not write this item. ${cardEffectOn(operation, tagSlug)} Without break-glass in the batch: ${operation.message}`,
      };
    }
  }
  const changedCount = operations.filter((operation) => operation.status === "applied").length;
  const contactRefs = contacts.map((contact) => `contact:${contact.id}`);
  const agentRefs = dedupeStrings([
    ...targets.filter((target) => target.type === "agent").map((target) => `agent:${target.id}`),
    ...agentCeilings.map((agentId) => `agent:${agentId}`),
  ]);
  const capabilityRefs = capabilities.map(formatCanonicalCapability);
  const payload: PermissionAllowPlan = {
    dryRun: !input.apply,
    profile,
    tagSlug,
    label,
    ...(description ? { description } : {}),
    capabilities,
    targets,
    agentCeilings,
    scopes: scopes.map(serializeContactScope),
    force,
    operations,
    changedCount,
    confirmation: buildConfirmation({
      action: "allow",
      dryRun: !input.apply,
      contacts: contactRefs,
      agents: agentRefs,
      scopes,
      force,
      profile: tagSlug,
      capabilities: capabilityRefs,
      ...(blockedBatch ? { blockedBy: breakGlass } : {}),
    }),
    hints: buildAllowHints({
      contacts: contactRefs,
      scopes,
      force,
      tagSlug,
      capabilityRefs,
      agentCeilings,
      governedBefore,
      apply: input.apply,
      breakGlassMessage: breakGlass.length > 0 ? breakGlassMessage : undefined,
    }),
  };
  if (!input.apply && breakGlass.length === 0) {
    payload.nextCommand = buildAllowApplyCommand(input);
  }
  return payload;
}

export interface FullAccessRequestInput {
  profile: string;
  to?: string;
  chat?: string;
  agentId?: string;
  asJson?: boolean;
  /** Without it the request is only planned: nothing is shown to anyone. */
  execute?: boolean;
}

/**
 * `permissions request full-access`: the CLI side of the operator approval that
 * `permissions allow full-access --apply` cannot consume. It never writes a
 * grant itself, and it does not care which channel the turn came from. It
 * records a grant request in the core and offers it to every contact that holds
 * admin on whichever channel can reach them; it returns right away, and the
 * grant is applied only when one of them approves. Nobody reachable: fail closed.
 */
export async function requestFullAccessApproval(input: FullAccessRequestInput) {
  const op = "permissions request";
  const usage = (message: string, suggestedAction: string): never =>
    contractFail(op, "USAGE_ERROR", message, {
      asJson: input.asJson,
      exitCode: CONTRACT_EXIT_USAGE,
      details: { suggestedAction },
      diagnostic: errorDiagnostic(message, { operation: op }),
    });
  const policy = (code: string, message: string, suggestedAction: string, caught?: unknown): never =>
    contractFail(op, code, message, {
      asJson: input.asJson,
      exitCode: CONTRACT_EXIT_POLICY,
      details: { suggestedAction },
      // A caught error reaches the diagnostic as itself (cause chain), not as its message.
      diagnostic: errorDiagnostic(caught ?? message, { operation: op }),
    });

  const contactSandbox = input.profile.trim().toLowerCase() === "contact-sandbox";
  if (!contactSandbox && normalizePermissionTagSlug(input.profile) !== "permission-full-access") {
    usage(
      "permissions request supports full-access (a contact in one chat, or an agent) and contact-sandbox (an agent).",
      "Other profiles do not need an operator approval: use `ravi permissions allow <profile> ...`.",
    );
  }
  const targets = parseSubjectRefs(input.to);
  if (contactSandbox) {
    if (targets.length !== 1 || targets[0].type !== "agent") {
      usage(
        "contact-sandbox is asked for one agent: --to agent:<id>.",
        "Find the agent id with `ravi agents list --json`.",
      );
    }
    return requestAgentContactSandboxApproval(input, targets[0].id, { usage, policy });
  }
  if (targets.length === 1 && targets[0].type === "agent") {
    return requestAgentFullAccessApproval(input, targets[0].id, { usage, policy });
  }
  if (targets.length !== 1 || targets[0].type !== "contact") {
    usage(
      "--to must name exactly one contact (--to contact:<id> --chat <chat>) or one agent (--to agent:<id>).",
      "Find the contact id with `ravi contacts find`, or the agent id with `ravi agents list --json`.",
    );
  }
  const [contact] = resolveContactTargets(op, targets, input.asJson);
  const chatRef = input.chat?.trim();
  if (!chatRef) {
    usage(
      "--chat <chat-id|current> is required: full access is never global and never covers more than one chat.",
      "Ask which chat/group this is for, then pass --chat <chat-id>.",
    );
  }
  const [scope] = resolveContactScopes(
    op,
    { chat: chatRef, force: false, asJson: input.asJson },
    {
      requireKnownChat: true,
      suggest: (scopeFlags) => [
        "ravi",
        "permissions",
        "request",
        "full-access",
        "--to",
        `contact:${contact.id}`,
        ...scopeFlags,
      ],
    },
  );
  if (!scope || scope.type !== "chat") {
    usage("--chat must resolve to one known chat.", "Find the chat id with `ravi chats list --json`.");
  }
  const chatScope = scope as Extract<ResolvedContactScope, { type: "chat" }>;
  const executorAgent = input.agentId?.trim();
  if (!executorAgent) {
    return usage(
      "--agent <id> is required: the executor that serves that chat.",
      "Name the agent whose chat this is; it must already hold admin on its own.",
    );
  }
  if (!dbGetAgent(executorAgent)) {
    usage(`Agent not found: ${executorAgent}`, "List agents with `ravi agents list --json`.");
  }
  // The grant is the contact's overlay in one chat; it only takes effect up to the
  // executor's own ceiling. An executor without admin is raised in the same request:
  // that reaches every chat the agent serves, so the plan says so and only the owner
  // may approve it. A chat-only executor drops every capability at runtime, so a
  // ceiling capability would do nothing: its profile has to be raised instead.
  const executorHoldsAdmin = canWithCapabilities(
    materializeSubjectCapabilities("agent", executorAgent),
    "admin",
    "system",
    "*",
  );
  if (!executorHoldsAdmin && agentRuntimeProfileOf(executorAgent) === "chat-only") {
    policy(
      "FULL_ACCESS_EXECUTOR_CEILING",
      `Agent ${executorAgent} is chat-only: it drops every capability at runtime, so full access granted to a contact in its chats would not take effect.`,
      `Ask the owner to raise the agent first, in their own channel: ravi permissions request full-access --to agent:${executorAgent} --execute`,
    );
  }

  const plan: GrantRequestPlan = {
    profile: "full-access",
    contactId: contact.id,
    chatId: chatScope.chatId,
    executorAgentId: executorAgent,
    contactLabel: safeLabel(contact.name, "contact"),
    chatLabel: safeLabel(chatScope.title || chatScope.label, "chat"),
    ...(executorHoldsAdmin
      ? {}
      : {
          raiseExecutorCeiling: true as const,
          executorBeforeProfile: agentRuntimeProfileOf(executorAgent) ?? "bootstrap",
        }),
  };
  const mapGrantRequestError = (error: unknown): never => {
    if (!(error instanceof GrantRequestError)) throw error;
    if (error.code === "recently_rejected") {
      return policy(
        "FULL_ACCESS_REQUEST_RECENTLY_REJECTED",
        error.message,
        "Nothing was requested. The approver said no; do not ask again until the window ends or something changed, and tell the person who asked.",
        error,
      );
    }
    if (error.code === "already_held") {
      return policy(
        "FULL_ACCESS_ALREADY_HELD",
        error.message,
        "Nothing was requested. If a command of theirs was refused, its message names the cause: a relayed turn (a thread or a thread's return) is held by the relay, and in a chat governed by contact grants, automation from their turn (triggers, followups, hooks, signals, tasks) is refused unless their full access comes from their own permissions outside that chat; a cron job bound to that chat is allowed. No chat grant lifts either.",
        error,
      );
    }
    const code =
      error.code === "no_adapter"
        ? "FULL_ACCESS_APPROVAL_UNAVAILABLE"
        : error.code === "no_eligible_grantor"
          ? "FULL_ACCESS_APPROVER_UNAVAILABLE"
          : error.code === "closed"
            ? "FULL_ACCESS_REQUEST_CLOSED"
            : "FULL_ACCESS_APPROVER_UNREACHABLE";
    return policy(
      code,
      error.message,
      error.nextStep ?? "Nothing was requested. Only the installation owner approves.",
      error,
    );
  };

  if (input.execute !== true) {
    let preview: ReturnType<typeof previewGrantRequest>;
    try {
      preview = previewGrantRequest(plan);
    } catch (error) {
      return mapGrantRequestError(error);
    }
    contractDryRun(
      op,
      {
        profile: "full-access",
        contact: { id: contact.id, label: plan.contactLabel },
        chat: { id: chatScope.chatId, label: plan.chatLabel },
        executor: executorAgent,
        ...(plan.raiseExecutorCeiling
          ? { raiseExecutorCeiling: true, executorBeforeProfile: plan.executorBeforeProfile }
          : {}),
        approverMode: "owner",
        // People, not prompts: one owner reached on two channels is one approver.
        approvers: new Set(preview.grantors.map((grantor) => grantor.contactId)).size,
        channels: [...new Set(preview.grantors.map((grantor) => grantor.channel))],
        effect: plan.raiseExecutorCeiling
          ? `The executor ${executorAgent} does not hold admin, so the same approval also gives it admin in every chat it serves. Only the owner is asked, on the channel where they can be reached; nothing is written unless they approve.`
          : "Only the owner is asked, on the channel where they can be reached; the grant is written only if they approve.",
      },
      { asJson: input.asJson },
    );
  }

  let result: Awaited<ReturnType<typeof requestGrant>>;
  try {
    result = await requestGrant({ plan, requester: grantRequester() });
  } catch (error) {
    return mapGrantRequestError(error);
  }
  return {
    status: grantRequestCallStatus(result.request),
    requestId: result.request.id,
    reused: result.reused,
    expiresAt: result.request.expiresAt,
    profile: "full-access" as const,
    contactId: contact.id,
    chatId: chatScope.chatId,
    agent: executorAgent,
    ...(plan.raiseExecutorCeiling ? { raiseExecutorCeiling: true } : {}),
    deliveries: result.deliveries.map((delivery) => ({ contactId: delivery.contactId, channel: delivery.channel })),
    hints: [
      grantRequestCallHint(
        result,
        `Asked ${new Set(result.deliveries.map((delivery) => delivery.contactId)).size} approver(s). Nothing is granted until one approves. Check with: ravi permissions request-status ${result.request.id}`,
      ),
      `After approval, revoke with: ravi permissions deny ${FULL_ACCESS_PROFILE} --to contact:${contact.id} --chat ${chatScope.chatId} --apply`,
    ],
  };
}

/**
 * `permissions request full-access --to agent:<id>`: ask the installation owner,
 * in whatever channel reaches them, to raise one agent's own runtime profile to
 * full-access. The operator never needs a terminal for this; an agent never
 * raises another agent on its own: nothing changes until the owner approves the
 * exact plan (agent and current profile), once, within the request window.
 */
async function requestAgentFullAccessApproval(
  input: FullAccessRequestInput,
  agentId: string,
  fail: {
    usage: (message: string, suggestedAction: string) => never;
    policy: (code: string, message: string, suggestedAction: string, caught?: unknown) => never;
  },
) {
  const op = "permissions request";
  if (input.chat?.trim()) {
    fail.usage(
      "--chat does not apply to an agent: its full-access profile reaches every chat it serves.",
      "Drop --chat, or ask full access for a contact in one chat with --to contact:<id> --chat <chat>.",
    );
  }
  const agent = dbGetAgent(agentId);
  if (!agent) fail.usage(`Agent not found: ${agentId}`, "List agents with `ravi agents list --json`.");
  const beforeProfile = agentRuntimeProfileOf(agentId) ?? "bootstrap";
  const plan: GrantRequestPlan = {
    profile: "agent-full-access",
    agentId,
    agentLabel: safeLabel(agent?.name ?? agentId, "agent"),
    beforeProfile,
  };
  const mapError = (error: unknown): never => {
    if (!(error instanceof GrantRequestError)) throw error;
    if (error.code === "already_held") {
      return fail.policy("FULL_ACCESS_ALREADY_HELD", error.message, "Nothing was requested.", error);
    }
    if (error.code === "recently_rejected") {
      return fail.policy(
        "FULL_ACCESS_REQUEST_RECENTLY_REJECTED",
        error.message,
        "Nothing was requested. The owner said no; do not ask again until the window ends or something changed, and tell the person who asked.",
        error,
      );
    }
    const code =
      error.code === "no_adapter"
        ? "FULL_ACCESS_APPROVAL_UNAVAILABLE"
        : error.code === "no_eligible_grantor"
          ? "FULL_ACCESS_APPROVER_UNAVAILABLE"
          : error.code === "closed"
            ? "FULL_ACCESS_REQUEST_CLOSED"
            : "FULL_ACCESS_APPROVER_UNREACHABLE";
    return fail.policy(
      code,
      error.message,
      error.nextStep ?? "Nothing was requested. Raising an agent needs the installation owner.",
      error,
    );
  };

  if (input.execute !== true) {
    let preview: ReturnType<typeof previewGrantRequest>;
    try {
      preview = previewGrantRequest(plan);
    } catch (error) {
      return mapError(error);
    }
    contractDryRun(
      op,
      {
        profile: "agent-full-access",
        agentId,
        beforeProfile,
        afterProfile: "full-access",
        approverMode: "owner",
        approvers: new Set(preview.grantors.map((grantor) => grantor.contactId)).size,
        channels: [...new Set(preview.grantors.map((grantor) => grantor.channel))],
        effect:
          "The owner is asked on the channel where they can be reached; the agent becomes full-access in every chat it serves only if they approve.",
      },
      { asJson: input.asJson },
    );
  }

  let result: Awaited<ReturnType<typeof requestGrant>>;
  try {
    result = await requestGrant({ plan, requester: grantRequester() });
  } catch (error) {
    return mapError(error);
  }
  return {
    status: grantRequestCallStatus(result.request),
    requestId: result.request.id,
    reused: result.reused,
    expiresAt: result.request.expiresAt,
    profile: "agent-full-access" as const,
    agent: agentId,
    deliveries: result.deliveries.map((delivery) => ({ contactId: delivery.contactId, channel: delivery.channel })),
    hints: [
      grantRequestCallHint(
        result,
        `Asked the owner (${new Set(result.deliveries.map((delivery) => delivery.contactId)).size} contact(s)). Nothing changes until they approve. Check with: ravi permissions request-status ${result.request.id}`,
      ),
      // The stored capabilities and settings are kept by the raise, so naming the profile back restores the config.
      `After approval, revert with: ravi agents permissions ${agentId} ${beforeProfile}`,
    ],
  };
}

/**
 * `permissions request contact-sandbox --to agent:<id> --execute`: ask the installation
 * owner, in the channel where they are, to let one agent run its contacts in
 * the agent's own sandbox (`contactSandbox: "agent"`), which gives them the
 * agent's disk. Nothing changes until the owner approves that exact plan (the
 * agent and the sandbox mode it has now), once, within the request window.
 */
async function requestAgentContactSandboxApproval(
  input: FullAccessRequestInput,
  agentId: string,
  fail: {
    usage: (message: string, suggestedAction: string) => never;
    policy: (code: string, message: string, suggestedAction: string, caught?: unknown) => never;
  },
) {
  const op = "permissions request";
  if (input.chat?.trim()) {
    fail.usage("--chat does not apply: an agent's contact sandbox covers every chat it serves.", "Drop --chat.");
  }
  const agent = dbGetAgent(agentId);
  if (!agent) fail.usage(`Agent not found: ${agentId}`, "List agents with `ravi agents list --json`.");
  const beforeContactSandbox = agentContactSandboxOf(agentId) ?? "agent";
  if (beforeContactSandbox === "agent") {
    fail.policy(
      "CONTACT_SANDBOX_ALREADY_HELD",
      `The people who talk to agent ${agentId} already run in its own sandbox: the contact sandbox is off unless the agent sets contactSandbox restricted.`,
      "Nothing was requested. Nothing to ask the owner for.",
    );
  }
  const plan: GrantRequestPlan = {
    profile: "agent-contact-sandbox",
    agentId,
    agentLabel: safeLabel(agent?.name ?? agentId, "agent"),
    beforeContactSandbox,
  };
  const mapError = (error: unknown): never => {
    if (!(error instanceof GrantRequestError)) throw error;
    if (error.code === "already_held") {
      return fail.policy("CONTACT_SANDBOX_ALREADY_HELD", error.message, "Nothing was requested.", error);
    }
    if (error.code === "recently_rejected") {
      return fail.policy(
        "FULL_ACCESS_REQUEST_RECENTLY_REJECTED",
        error.message,
        "Nothing was requested. The owner said no; do not ask again until the window ends or something changed, and tell the person who asked.",
        error,
      );
    }
    const code =
      error.code === "no_adapter"
        ? "FULL_ACCESS_APPROVAL_UNAVAILABLE"
        : error.code === "no_eligible_grantor"
          ? "FULL_ACCESS_APPROVER_UNAVAILABLE"
          : error.code === "closed"
            ? "FULL_ACCESS_REQUEST_CLOSED"
            : "FULL_ACCESS_APPROVER_UNREACHABLE";
    return fail.policy(
      code,
      error.message,
      error.nextStep ?? "Nothing was requested. An agent's contact sandbox needs the installation owner.",
      error,
    );
  };

  if (input.execute !== true) {
    let preview: ReturnType<typeof previewGrantRequest>;
    try {
      preview = previewGrantRequest(plan);
    } catch (error) {
      return mapError(error);
    }
    contractDryRun(
      op,
      {
        profile: "agent-contact-sandbox",
        agentId,
        beforeContactSandbox,
        afterContactSandbox: "agent",
        approverMode: "owner",
        approvers: new Set(preview.grantors.map((grantor) => grantor.contactId)).size,
        channels: [...new Set(preview.grantors.map((grantor) => grantor.channel))],
        effect:
          "The owner is asked on the channel where they can be reached; only if they approve, the people who talk to this agent run in its own sandbox, with its disk.",
      },
      { asJson: input.asJson },
    );
  }

  let result: Awaited<ReturnType<typeof requestGrant>>;
  try {
    result = await requestGrant({ plan, requester: grantRequester() });
  } catch (error) {
    return mapError(error);
  }
  return {
    status: grantRequestCallStatus(result.request),
    requestId: result.request.id,
    reused: result.reused,
    expiresAt: result.request.expiresAt,
    profile: "agent-contact-sandbox" as const,
    agent: agentId,
    deliveries: result.deliveries.map((delivery) => ({ contactId: delivery.contactId, channel: delivery.channel })),
    hints: [
      grantRequestCallHint(
        result,
        `Asked the owner (${new Set(result.deliveries.map((delivery) => delivery.contactId)).size} contact(s)). Nothing changes until they approve. Check with: ravi permissions request-status ${result.request.id}`,
      ),
      `After approval, turn it off with: ravi agents permissions ${agentId} --contact-sandbox restricted --execute`,
    ],
  };
}

interface PermissionDenyInput extends ContactScopeInput {
  profile: string;
  subjects?: string;
  apply: boolean;
}

interface PermissionDenyPlan {
  dryRun: boolean;
  profile: string;
  tagSlug: string;
  capabilities: AuthorizationCapability[];
  targets: AuthorizationSubject[];
  scopes: ReturnType<typeof serializeContactScope>[];
  force: boolean;
  operations: PermissionAllowOperation[];
  changedCount: number;
  confirmation: PermissionConfirmation;
  hints: string[];
  nextCommand?: string;
}

function buildPermissionDenyPlan(input: PermissionDenyInput): PermissionDenyPlan {
  const op = "permissions deny";
  const profile = requiredOption(input.profile, "profile");
  const tagSlug = normalizePermissionTagSlug(profile);
  const existingTag = dbGetTagDefinition(tagSlug);
  const targets = parseSubjectRefs(input.subjects);
  if (targets.length === 0 || targets.some((target) => target.type !== "contact")) {
    contractFail(op, "USAGE_ERROR", "permissions deny revokes contact grants; pass --to contact:<id>.", {
      ...{
        asJson: input.asJson,
        exitCode: CONTRACT_EXIT_USAGE,
        details: {
          suggestedAction:
            "Pass --to contact:<id>. Agent identity ceilings are managed with `ravi agents permissions <agent>`.",
          acceptedFlags: ["--to contact:<id>", "--chat <chat-id|current>", "--chat-tag <tag>", "--force"],
        },
      },
      diagnostic: errorDiagnostic("permissions deny revokes contact grants; pass --to contact:<id>.", {
        operation: op,
      }),
    });
  }
  const contacts = resolveContactTargets(op, targets, input.asJson);
  const scopes = resolveContactScopes(op, input, {
    requireKnownChat: false,
    suggest: (scopeFlags) => buildDenyCommand(input, scopeFlags),
  });
  const capabilities = resolveProfileCapabilities(op, tagSlug, existingTag, undefined, input.asJson);
  const governedBefore = new Map(scopes.map((scope) => [scope.label, isScopeGoverned(scope)]));
  const operations: PermissionAllowOperation[] = [];

  for (const contact of contacts) {
    for (const scope of scopes) {
      if (scope.type === "global") {
        planContactProfileRevokeOperation({ contact, tagSlug, operations, apply: input.apply });
      } else {
        planContactChatGrantRevokeOperation({ contact, tagSlug, scope, operations, apply: input.apply });
      }
    }
  }

  const contactRefs = contacts.map((contact) => `contact:${contact.id}`);
  const capabilityRefs = capabilities.map(formatCanonicalCapability);
  const payload: PermissionDenyPlan = {
    dryRun: !input.apply,
    profile,
    tagSlug,
    capabilities,
    targets,
    scopes: scopes.map(serializeContactScope),
    force: input.force,
    operations,
    changedCount: operations.filter((operation) => operation.status === "applied").length,
    confirmation: buildConfirmation({
      action: "deny",
      dryRun: !input.apply,
      contacts: contactRefs,
      agents: [],
      scopes,
      force: input.force,
      profile: tagSlug,
      capabilities: capabilityRefs,
    }),
    hints: buildDenyHints({ contacts, scopes, tagSlug, governedBefore, apply: input.apply }),
  };
  if (!input.apply) {
    payload.nextCommand = [...buildDenyCommand(input, scopeFlagsFor(input)), "--apply"].join(" ");
  }
  return payload;
}

interface PermissionListInput extends ContactScopeInput {
  subjects?: string;
  profile?: string;
  limit?: string;
  offset?: string;
}

interface PermissionListResult {
  targets: AuthorizationSubject[];
  scopes: ReturnType<typeof serializeContactScope>[];
  force: boolean;
  total: number;
  pagination: OffsetPagination;
  grants: Array<{
    contact: string;
    profile: string;
    scope: string;
    scopeType: ContactGrantScope["type"];
    source: ContactProfileGrant["source"];
    capabilities: string[];
  }>;
  overlays: Array<{ contact: string; chat: string; governed: boolean; eligible: boolean; capabilities: string[] }>;
  confirmation: PermissionConfirmation;
  /** True when `--to contact:<id>` was given with no scope flag: every scope of those contacts. */
  everyScope?: boolean;
  hints: string[];
}

function buildPermissionListResult(input: PermissionListInput): PermissionListResult {
  const op = "permissions list";
  const targets = parseSubjectRefs(input.subjects);
  if (targets.some((target) => target.type !== "contact")) {
    contractFail(op, "USAGE_ERROR", "permissions list filters contact grants; pass --to contact:<id>.", {
      ...{
        asJson: input.asJson,
        exitCode: CONTRACT_EXIT_USAGE,
        details: {
          suggestedAction: "Inspect agent identity ceilings with `ravi permissions materialize --subject-type agent`.",
          acceptedFlags: ["--to contact:<id>", "--chat <chat-id|current>", "--chat-tag <tag>", "--force", "--profile"],
        },
      },
      diagnostic: errorDiagnostic("permissions list filters contact grants; pass --to contact:<id>.", {
        operation: op,
      }),
    });
  }
  const contacts = resolveContactTargets(op, targets, input.asJson);
  // `--to contact:<id>` with no scope flag lists that contact's grants in EVERY
  // scope: its global permission tags and its grants in any chat or chat tag.
  // Without it, a grant bound to another chat stays invisible (NBA, 01/12).
  const everyScope = contacts.length > 0 && !input.force && !input.chat?.trim() && !input.chatTag?.trim();
  const requestedScopes = everyScope
    ? []
    : resolveContactScopes(op, input, {
        requireKnownChat: false,
        suggest: (scopeFlags) => buildListCommand(input, scopeFlags),
      });
  const profileSlug = input.profile?.trim() ? normalizePermissionTagSlug(input.profile) : null;
  const contactIds = contacts.map((contact) => contact.id);
  const grants: ContactProfileGrant[] = [];
  const overlays: PermissionListResult["overlays"] = [];

  if (everyScope) {
    for (const contactId of contactIds) {
      grants.push(...listContactGlobalProfileGrants(contactId), ...listContactScopedProfileGrants({ contactId }));
    }
  }

  for (const scope of requestedScopes) {
    if (scope.type === "global") {
      grants.push(
        ...(contactIds.length > 0
          ? contactIds.flatMap((contactId) => listContactGlobalProfileGrants(contactId))
          : listContactGlobalProfileGrants()),
      );
    } else if (scope.type === "chat_tag") {
      const grantScope = { type: "chat_tag" as const, chatTag: scope.chatTag };
      grants.push(
        ...(contactIds.length > 0
          ? contactIds.flatMap((contactId) => listContactScopedProfileGrants({ contactId, scope: grantScope }))
          : listContactScopedProfileGrants({ scope: grantScope })),
      );
    } else {
      grants.push(
        ...(contactIds.length > 0
          ? contactIds.flatMap((contactId) => listContactProfileGrantsCoveringChat(scope, contactId))
          : listContactProfileGrantsCoveringChat(scope)),
      );
      for (const contactId of contactIds) {
        const overlay = resolveContactChatOverlay({ contactId, chatId: scope.chatId });
        grants.push(...overlay.grants.filter((grant) => grant.scope.type === "global"));
        overlays.push({
          contact: `contact:${overlay.contactId}`,
          chat: `chat:${overlay.scope.chatId}`,
          governed: overlay.active,
          eligible: overlay.eligible,
          capabilities: dedupeStrings(overlay.capabilities.map(formatCanonicalCapability)),
        });
      }
    }
  }

  const visibleGrants = dedupeGrants(grants).filter((grant) => !profileSlug || grant.profile === profileSlug);
  const scopes = everyScope ? scopesOfGrants(visibleGrants) : requestedScopes;
  const page = paginateCliItems(visibleGrants, { limit: input.limit, offset: input.offset });
  const pagination = buildCliOffsetPagination({
    baseCommand: ["ravi", "permissions", "list"],
    limit: page.limit,
    offset: page.offset,
    returned: page.items.length,
    total: page.total,
    options: [
      "--to",
      input.subjects?.trim() || null,
      "--chat",
      input.chat?.trim() || null,
      "--chat-tag",
      input.chatTag?.trim() || null,
      "--profile",
      input.profile?.trim() || null,
      input.force ? "--force" : null,
    ],
  });
  const contactRefs = contacts.map((contact) => `contact:${contact.id}`);
  return {
    targets,
    scopes: scopes.map(serializeContactScope),
    force: input.force,
    total: page.total,
    pagination,
    grants: page.items.map((grant) => ({
      contact: `contact:${grant.contactId}`,
      profile: grant.profile,
      scope: formatContactGrantScope(grant.scope),
      scopeType: grant.scope.type,
      source: grant.source,
      capabilities: grant.capabilities,
    })),
    overlays,
    confirmation: buildConfirmation({
      action: "list",
      dryRun: false,
      ...(everyScope ? { everyScope: true } : {}),
      contacts: contactRefs,
      agents: [],
      scopes,
      force: input.force,
      ...(profileSlug ? { profile: profileSlug } : {}),
      capabilities: dedupeStrings(page.items.flatMap((grant) => grant.capabilities)),
      count: page.items.length,
      total: page.total,
    }),
    ...(everyScope ? { everyScope: true } : {}),
    hints: buildListHints({ scopes, contactIds, grants: visibleGrants, pagination, everyScope }),
  };
}

/** The scopes a set of grants lives in, for a contact listed across every scope. */
function scopesOfGrants(grants: readonly ContactProfileGrant[]): ResolvedContactScope[] {
  const scopes = new Map<string, ResolvedContactScope>();
  for (const grant of grants) {
    const label = formatContactGrantScope(grant.scope);
    if (scopes.has(label)) continue;
    if (grant.scope.type === "global") {
      scopes.set(label, { type: "global", label: "global" });
    } else if (grant.scope.type === "chat_tag") {
      const chatTag = grant.scope.chatTag;
      scopes.set(label, {
        type: "chat_tag",
        label,
        chatTag,
        taggedChatCount: canonicalAssetIdsForTag("chat", chatTag)?.length ?? 0,
      });
    } else {
      const chatId = grant.scope.chatId;
      const chat = dbGetChat(chatId);
      scopes.set(label, {
        type: "chat",
        label,
        chatId,
        requestedChatId: chatId,
        ...(chat?.channel ? { channel: chat.channel } : {}),
        ...(chat?.title ? { title: chat.title } : {}),
        known: Boolean(chat),
        chatTags: canonicalTagSlugsForAsset("chat", chatId),
      });
    }
  }
  return [...scopes.values()];
}

function resolveContactTargets(op: string, targets: AuthorizationSubject[], asJson?: boolean): Contact[] {
  const contacts: Contact[] = [];
  for (const target of targets) {
    if (target.type !== "contact") continue;
    const contact = getContact(target.id);
    if (!contact) {
      contractFail(op, "CONTACT_NOT_FOUND", `Contact not found: ${target.id}`, {
        ...{
          asJson,
          details: { suggestedAction: "Check the contact id with `ravi contacts find <query> --json`" },
        },
        diagnostic: errorDiagnostic(`Contact not found: ${target.id}`, { operation: op }),
      });
    }
    if (!contacts.some((existing) => existing.id === contact.id)) contacts.push(contact);
  }
  return contacts;
}

function rejectScopeWithoutContacts(op: string, input: ContactScopeInput): ResolvedContactScope[] {
  if (!input.chat?.trim() && !input.chatTag?.trim() && !input.force) return [];
  return contractFail(
    op,
    "USAGE_ERROR",
    "--chat, --chat-tag and --force scope contact grants; add --to contact:<id> or drop them.",
    {
      ...{
        asJson: input.asJson,
        exitCode: CONTRACT_EXIT_USAGE,
        details: {
          suggestedAction:
            "Agent targets and --agent ceilings are not chat-scoped. Pass --to contact:<id> to grant a user in a chat.",
        },
      },
      diagnostic: errorDiagnostic(
        "--chat, --chat-tag and --force scope contact grants; add --to contact:<id> or drop them.",
        { operation: op },
      ),
    },
  );
}

function resolveContactScopes(
  op: string,
  input: ContactScopeInput,
  options: { requireKnownChat: boolean; suggest: (scopeFlags: string[]) => string[] },
): ResolvedContactScope[] {
  const chatRef = input.chat?.trim();
  const chatTagRef = input.chatTag?.trim();
  if (input.force && (chatRef || chatTagRef)) {
    contractFail(op, "USAGE_ERROR", "--force selects the global scope; it cannot be combined with --chat/--chat-tag.", {
      ...{
        asJson: input.asJson,
        exitCode: CONTRACT_EXIT_USAGE,
        details: {
          suggestedAction: "Keep --chat/--chat-tag for a scoped grant (recommended), or use only --force for global.",
          suggestions: [options.suggest(scopeFlagsFor({ chat: chatRef, chatTag: chatTagRef, force: false })).join(" ")],
        },
      },
      diagnostic: errorDiagnostic("--force selects the global scope; it cannot be combined with --chat/--chat-tag.", {
        operation: op,
      }),
    });
  }
  if (!input.force && !chatRef && !chatTagRef) {
    const currentChat = readCurrentChatId();
    const suggestions = [
      ...(currentChat ? [options.suggest(["--chat", shellArg(currentChat)]).join(" ")] : []),
      options.suggest(["--chat", "<chat-id>"]).join(" "),
      options.suggest(["--chat-tag", "<tag>"]).join(" "),
    ];
    contractFail(
      op,
      "CHAT_SCOPE_REQUIRED",
      "Contact permissions are chat-scoped: pass --chat <chat-id|current> or --chat-tag <tag>. Use --force only for an explicit global grant.",
      {
        ...{
          asJson: input.asJson,
          exitCode: CONTRACT_EXIT_USAGE,
          details: {
            suggestedAction: currentChat
              ? `Ask the human whether this should apply only in this chat (--chat ${currentChat}) before considering --force.`
              : "Ask the human which chat/group this should apply to before considering --force.",
            suggestions,
            acceptedFlags: ["--chat <chat-id|current>", "--chat-tag <tag>", "--force"],
            ...(currentChat ? { currentChat } : {}),
          },
        },
        diagnostic: errorDiagnostic(
          "Contact permissions are chat-scoped: pass --chat <chat-id|current> or --chat-tag <tag>. Use --force only for an explicit global grant.",
          { operation: op },
        ),
      },
    );
  }
  if (input.force) return [{ type: "global", label: "global" }];

  const scopes: ResolvedContactScope[] = [];
  if (chatRef) scopes.push(resolveChatScope(op, chatRef, { ...options, asJson: input.asJson }));
  if (chatTagRef) {
    const chatTag = tryNormalizeTagSlug(chatTagRef);
    if (!chatTag) {
      contractFail(op, "USAGE_ERROR", `Invalid chat tag: ${chatTagRef}`, {
        ...{
          asJson: input.asJson,
          exitCode: CONTRACT_EXIT_USAGE,
          details: {
            suggestedAction: "Use a tag slug: lowercase letters, numbers, dots, underscores, colons or dashes.",
          },
        },
        diagnostic: errorDiagnostic(`Invalid chat tag: ${chatTagRef}`, { operation: op }),
      });
    }
    scopes.push({
      type: "chat_tag",
      label: `chat-tag:${chatTag}`,
      chatTag,
      taggedChatCount: canonicalAssetIdsForTag("chat", chatTag)?.length ?? 0,
    });
  }
  return scopes;
}

function resolveChatScope(
  op: string,
  chatRef: string,
  options: { requireKnownChat: boolean; asJson?: boolean },
): ResolvedContactScope {
  const current = chatRef === "current" ? readCurrentChatSource() : null;
  if (chatRef === "current" && !current) {
    contractFail(op, "USAGE_ERROR", "No current chat in this context; pass --chat <chat-id>.", {
      ...{
        asJson: options.asJson,
        exitCode: CONTRACT_EXIT_USAGE,
        details: { suggestedAction: "Find the chat id with `ravi chats list --json` and pass --chat <chat-id>." },
      },
      diagnostic: errorDiagnostic("No current chat in this context; pass --chat <chat-id>.", { operation: op }),
    });
  }
  const ref = current?.chatId ?? chatRef;
  const chat = findChatForScope(op, ref, { channel: current?.channel, instanceId: current?.instanceId }, options);
  if (!chat) {
    return {
      type: "chat",
      label: `chat:${ref}`,
      chatId: ref,
      requestedChatId: ref,
      known: false,
      chatTags: canonicalTagSlugsForAsset("chat", ref),
    };
  }
  const parent = dbGetThreadParentChat(chat);
  const container = parent ?? chat;
  return {
    type: "chat",
    label: `chat:${container.id}`,
    chatId: container.id,
    requestedChatId: ref,
    ...(parent ? { threadChatId: chat.id } : {}),
    channel: container.channel,
    ...(container.title ? { title: container.title } : {}),
    known: true,
    chatTags: canonicalTagSlugsForAsset("chat", container.id),
  };
}

function findChatForScope(
  op: string,
  ref: string,
  hint: { channel?: string; instanceId?: string },
  options: { requireKnownChat: boolean; asJson?: boolean },
): ChatRecord | null {
  const direct = dbGetChat(ref);
  if (direct) return direct;
  const matches = dbListChatsByRef({ ref, channel: hint.channel, instanceId: hint.instanceId, limit: 10 });
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    contractFail(op, "CHAT_AMBIGUOUS", `Chat reference ${ref} matches ${matches.length} chats; pass a canonical id.`, {
      ...{
        asJson: options.asJson,
        exitCode: CONTRACT_EXIT_USAGE,
        details: {
          suggestedAction: "Re-run with --chat <canonical-chat-id> from the suggestions.",
          suggestions: matches.map((chat) => `${chat.id} (${chat.channel}${chat.title ? `: ${chat.title}` : ""})`),
        },
      },
      diagnostic: errorDiagnostic(`Chat reference ${ref} matches ${matches.length} chats; pass a canonical id.`, {
        operation: op,
      }),
    });
  }
  if (options.requireKnownChat) {
    contractFail(op, "CHAT_NOT_FOUND", `Chat not found: ${ref}`, {
      ...{
        asJson: options.asJson,
        details: { suggestedAction: "Find the chat id with `ravi chats list --json` and pass --chat <chat-id>." },
      },
      diagnostic: errorDiagnostic(`Chat not found: ${ref}`, { operation: op }),
    });
  }
  return null;
}

function readCurrentChatSource(): { chatId: string; channel?: string; instanceId?: string } | null {
  const source = getContext()?.source;
  const chatId = cleanString(source?.canonicalChatId) ?? cleanString(source?.chatId);
  if (!chatId) return null;
  return {
    chatId,
    ...(cleanString(source?.channel) ? { channel: source!.channel } : {}),
    ...(cleanString(source?.instanceId) ? { instanceId: source!.instanceId } : {}),
  };
}

function readCurrentChatId(): string | null {
  const current = readCurrentChatSource();
  if (!current) return null;
  return findChatSilently(current)?.id ?? current.chatId;
}

function findChatSilently(current: { chatId: string; channel?: string; instanceId?: string }): ChatRecord | null {
  const chat =
    dbGetChat(current.chatId) ??
    dbListChatsByRef({ ref: current.chatId, channel: current.channel, instanceId: current.instanceId, limit: 2 })[0] ??
    null;
  return chat ? (dbGetThreadParentChat(chat) ?? chat) : null;
}

function isScopeGoverned(scope: ResolvedContactScope): boolean {
  return scope.type === "chat" ? isUserOverlayActiveForChat(scope) : false;
}

function serializeContactScope(scope: ResolvedContactScope) {
  if (scope.type === "global") return { type: scope.type, label: scope.label };
  if (scope.type === "chat_tag") {
    return { type: scope.type, label: scope.label, chatTag: scope.chatTag, taggedChatCount: scope.taggedChatCount };
  }
  return {
    type: scope.type,
    label: scope.label,
    chatId: scope.chatId,
    requestedChatId: scope.requestedChatId,
    ...(scope.threadChatId ? { threadChatId: scope.threadChatId } : {}),
    ...(scope.channel ? { channel: scope.channel } : {}),
    ...(scope.title ? { title: scope.title } : {}),
    known: scope.known,
  };
}

function buildConfirmation(input: {
  action: PermissionConfirmation["action"];
  dryRun: boolean;
  everyScope?: boolean;
  contacts: string[];
  agents: string[];
  scopes: ResolvedContactScope[];
  force: boolean;
  profile?: string;
  capabilities: string[];
  count?: number;
  total?: number;
  /** Break-glass reasons that make `--apply` refuse the whole batch. */
  blockedBy?: string[];
}): PermissionConfirmation {
  const scopeLabels = input.scopes.map((scope) => scope.label);
  const global = input.scopes.some((scope) => scope.type === "global");
  return {
    action: input.action,
    dryRun: input.dryRun,
    contacts: input.contacts,
    agents: input.agents,
    scopes: scopeLabels,
    global,
    force: input.force,
    ...(input.profile ? { profile: input.profile } : {}),
    capabilities: input.capabilities,
    message: confirmationMessage({ ...input, scopeLabels, global }),
  };
}

function confirmationMessage(input: {
  action: PermissionConfirmation["action"];
  dryRun: boolean;
  everyScope?: boolean;
  contacts: string[];
  agents: string[];
  scopeLabels: string[];
  global: boolean;
  profile?: string;
  count?: number;
  total?: number;
  blockedBy?: string[];
}): string {
  const where = input.global ? "globally (all chats, --force)" : `only in ${input.scopeLabels.join(" and ")}`;
  const who = input.contacts.join(", ");
  if (input.action === "list") {
    const filter = who ? ` for ${who}` : "";
    const count = input.count ?? 0;
    const listed = input.total !== undefined && input.total > count ? `${count} of ${input.total}` : `${count}`;
    if (input.everyScope) {
      return `Listed ${listed} contact grant(s)${filter} in every scope (global tags, chats and chat tags).`;
    }
    return `Listed ${listed} contact grant(s)${filter} ${input.global ? "in the global scope" : `covering ${input.scopeLabels.join(" and ")}`}.`;
  }
  const verb =
    input.action === "allow" ? (input.dryRun ? "Would grant" : "Granted") : input.dryRun ? "Would revoke" : "Revoked";
  const parts: string[] = [];
  if (who) {
    const preposition = input.action === "allow" ? "to" : "from";
    parts.push(`${verb} ${input.profile} ${preposition} ${who} ${where}${input.global ? "" : " (not global)"}.`);
  }
  if (input.agents.length > 0) {
    parts.push(
      `${input.dryRun ? "Would ensure" : "Ensured"} ${input.agents.join(", ")} ceiling includes ${input.profile}.`,
    );
  }
  const summary = parts.join(" ") || `No contact or agent targets for ${input.profile}.`;
  return input.blockedBy && input.blockedBy.length > 0
    ? `Nothing would be written: \`allow --apply\` refuses this batch (FULL_ACCESS_APPROVAL_REQUIRED, break-glass: ${input.blockedBy.join(", ")}). Without break-glass in the batch: ${summary}`
    : summary;
}

/**
 * What the separate owner-approved request (`permissions request full-access`) would do to an item this batch does not
 * write: it grants full access (`admin:system:*`) to a person in a chat, and raises the executor ceiling with the same
 * `admin:system:*` only when its plan says so. Only those items can come out the same; anything else it never writes.
 */
function cardEffectOn(operation: PermissionAllowOperation, tagSlug: string): string {
  const request =
    "Full access in a chat is a separate request the owner approves (`ravi permissions request full-access`)";
  const profile = normalizePermissionProfileSlug(tagSlug);
  if (operation.kind === "contact-chat-grant" && isAdminPermissionProfile(profile)) {
    // The card stores one key: the contact, the full-access profile, and a chat (never a chat tag).
    if (operation.target?.includes("@chat:") !== true) {
      return `${request}, which stores a full-access grant for one chat under ${FULL_ACCESS_PROFILE}, never this chat-tag grant.`;
    }
    return profile === FULL_ACCESS_PROFILE
      ? `${request}, which stores this same full-access grant for that contact in that chat.`
      : `${request}, which stores an equivalent full-access grant for that contact in that chat under ${FULL_ACCESS_PROFILE}, a separate entry from this ${profile} one.`;
  }
  if (
    (operation.kind === "agent-ceiling" || operation.kind === "agent-profile") &&
    operation.capability === "admin:system:*"
  ) {
    return `${request}, which raises an agent ceiling with admin:system:* only when its approved plan names that agent as the executor and says so.`;
  }
  return `${request}: it grants admin:system:* to a person in a chat and never writes this item.`;
}

function buildAllowHints(input: {
  contacts: string[];
  scopes: ResolvedContactScope[];
  force: boolean;
  tagSlug: string;
  capabilityRefs: string[];
  agentCeilings: string[];
  governedBefore: Map<string, boolean>;
  apply: boolean;
  breakGlassMessage?: string;
}): string[] {
  const hints: string[] = [];
  // A preview of a batch `--apply` refuses: nothing here changes, so the scope hints say what a stored grant would do.
  const refusedPreview = Boolean(input.breakGlassMessage) && !input.apply;
  if (input.breakGlassMessage) {
    hints.push(input.breakGlassMessage);
  }
  if (input.contacts.length === 0) return hints;
  if (input.force) {
    const currentChat = readCurrentChatId();
    hints.push(
      (refusedPreview
        ? `Global contact grant (--force): this batch writes nothing; stored, it would give ${input.contacts.join(", ")} ${input.tagSlug} in every chat governed by contact grants. `
        : `Global contact grant (--force): ${input.contacts.join(", ")} gets ${input.tagSlug} in every chat governed by contact grants. `) +
        `Safer default: confirm with the human whether this should apply only in a specific chat/group` +
        (currentChat ? ` (e.g. --chat ${currentChat}).` : " (--chat <chat-id>)."),
    );
    hints.push(
      "Global grants do not govern a chat by themselves; they only apply where a chat-scoped or chat-tag grant exists.",
    );
  }
  for (const scope of input.scopes) {
    if (scope.type === "chat") {
      if (scope.threadChatId) {
        hints.push(
          refusedPreview
            ? `chat:${scope.threadChatId} is a thread; a grant for it would be stored on its chat ${scope.label} and inherited, and this batch stores none.`
            : `chat:${scope.threadChatId} is a thread; the grant is stored on its chat ${scope.label} and inherited.`,
        );
      }
      if (refusedPreview && input.governedBefore.get(scope.label)) {
        hints.push(`${scope.label} is not changed by this batch, which writes nothing.`);
      }
      if (!input.governedBefore.get(scope.label)) {
        hints.push(
          refusedPreview
            ? `${scope.label} is not changed by this batch, which writes nothing. A contact grant stored there (for example ` +
                "through an owner-approved full-access request) would make it governed by contact grants: tool caps there " +
                "become agent_ceiling ∩ contact_chat_caps, and senders without a grant covering this chat get no tool capabilities."
            : `${scope.label} ${input.apply ? "is now" : "would become"} governed by contact grants: tool caps there become ` +
                "agent_ceiling ∩ contact_chat_caps, and senders without a grant covering this chat get no tool capabilities.",
        );
      }
    } else if (scope.type === "chat_tag") {
      hints.push(
        refusedPreview
          ? `${scope.label} covers ${scope.taggedChatCount} chat(s) currently tagged ${scope.chatTag}; this batch writes nothing, so none of them changes.`
          : `${scope.label} covers ${scope.taggedChatCount} chat(s) currently tagged ${scope.chatTag}; each becomes governed by contact grants.`,
      );
    }
  }
  if (input.capabilityRefs.length === 0) {
    hints.push("This profile grants no capabilities. Other covering grants remain additive.");
  } else if (input.agentCeilings.length === 0) {
    hints.push(
      `Contact grants never exceed the executor agent ceiling. Pass --agent <id> to ensure the agent can use ${input.capabilityRefs.join(", ")}.`,
    );
  }
  return hints;
}

function buildDenyHints(input: {
  contacts: Contact[];
  scopes: ResolvedContactScope[];
  tagSlug: string;
  governedBefore: Map<string, boolean>;
  apply: boolean;
}): string[] {
  const hints: string[] = [];
  for (const scope of input.scopes) {
    if (scope.type === "chat" && !scope.known) {
      hints.push(`${scope.label} is not a known chat; only an exact stored grant on that id can be revoked.`);
    }
    if (scope.type !== "chat") continue;
    const revokedHere = (grant: ContactProfileGrant) =>
      grant.profile === input.tagSlug &&
      grant.scope.type === "chat" &&
      grant.scope.chatId === scope.chatId &&
      input.contacts.some((contact) => contact.id === grant.contactId);
    const governedAfter = input.apply
      ? isUserOverlayActiveForChat(scope)
      : listContactProfileGrantsCoveringChat(scope).some((grant) => !revokedHere(grant));
    for (const contact of input.contacts) {
      const remaining = [
        ...listContactProfileGrantsCoveringChat(scope, contact.id),
        ...listContactGlobalProfileGrants(contact.id),
      ].filter((grant) => grant.profile === input.tagSlug && !revokedHere(grant));
      for (const grant of remaining) {
        hints.push(
          grant.scope.type === "global" && !governedAfter
            ? `contact:${contact.id} keeps a global ${input.tagSlug} grant; it only applies in chats governed by a chat or chat-tag grant.`
            : `contact:${contact.id} still receives ${input.tagSlug} in ${scope.label} through ${formatContactGrantScope(grant.scope)}.`,
        );
      }
    }
    if (input.governedBefore.get(scope.label) && !governedAfter) {
      hints.push(
        input.apply
          ? `${scope.label} is no longer governed by contact grants; turns there use the agent identity again.`
          : `${scope.label} would no longer be governed by contact grants; turns there would use the agent identity again.`,
      );
    }
  }
  return hints;
}

function buildListHints(input: {
  scopes: ResolvedContactScope[];
  contactIds: string[];
  grants: ContactProfileGrant[];
  pagination: OffsetPagination;
  everyScope?: boolean;
}): string[] {
  const hints: string[] = [];
  if (input.everyScope) {
    hints.push(
      "Every scope of the contact: global permission tags and grants in any chat or chat tag. Grants count even while the contact is blocked or pending. Pass --chat <chat-id> to see the overlay of one chat.",
    );
    for (const grant of input.grants) {
      const reasons = grantBreakGlassReasonsForHint(grant);
      if (reasons.length === 0) continue;
      const scopeFlag =
        grant.scope.type === "global"
          ? "--force"
          : grant.scope.type === "chat"
            ? `--chat ${grant.scope.chatId}`
            : `--chat-tag ${grant.scope.chatTag}`;
      hints.push(
        `contact:${grant.contactId} holds break-glass (${reasons.join(", ")}) through ${grant.profile} in ${formatContactGrantScope(grant.scope)}; while it does, an agent cannot approve, allow or link this contact. Removing it is the decision of the person responsible for this access; only if they ask, run: ravi permissions deny ${grant.profile} --to contact:${grant.contactId} ${scopeFlag} --apply (if it is the last contact grant in that scope, revoking it widens access there).`,
      );
    }
  }
  for (const scope of input.scopes) {
    if (scope.type !== "chat") continue;
    if (scope.threadChatId) {
      hints.push(`chat:${scope.threadChatId} is a thread; showing grants of its chat ${scope.label}.`);
    }
    if (!isUserOverlayActiveForChat(scope)) {
      hints.push(`${scope.label} is not governed by contact grants; turns there use the agent identity.`);
    }
    if (input.contactIds.length === 0 && listContactGlobalProfileGrants().length > 0) {
      hints.push("Global contact grants also apply in governed chats; list them with `ravi permissions list --force`.");
    }
  }
  if (input.grants.length === 0) {
    hints.push("No contact grants match this scope.");
  }
  if (input.pagination.nextCommand) {
    hints.push(`More grants match this scope; next page: ${input.pagination.nextCommand}`);
  }
  return hints;
}

/** Break-glass a listed grant carries, read the way the contact break-glass guard reads it. */
function grantBreakGlassReasonsForHint(grant: ContactProfileGrant): string[] {
  return tagDefinitionBreakGlassReasons(grant.profile, dbGetTagDefinition(grant.profile));
}

function dedupeGrants(grants: ContactProfileGrant[]): ContactProfileGrant[] {
  const seen = new Set<string>();
  return grants.filter((grant) => {
    const key = `${grant.contactId}|${grant.profile}|${formatContactGrantScope(grant.scope)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function scopeFlagsFor(input: { chat?: string; chatTag?: string; force?: boolean }): string[] {
  const flags: string[] = [];
  if (input.chat?.trim()) flags.push("--chat", shellArg(input.chat.trim()));
  if (input.chatTag?.trim()) flags.push("--chat-tag", shellArg(input.chatTag.trim()));
  if (input.force) flags.push("--force");
  return flags;
}

function allowScopeSuggester(input: PermissionAllowInput): (scopeFlags: string[]) => string[] {
  return (scopeFlags) =>
    input.commandPrefix
      ? [...input.commandPrefix, ...scopeFlags]
      : [...buildAllowCommandParts({ ...input, chat: undefined, chatTag: undefined, force: false }), ...scopeFlags];
}

function buildDenyCommand(input: PermissionDenyInput, scopeFlags: string[]): string[] {
  const parts = ["ravi", "permissions", "deny", shellArg(input.profile)];
  if (input.subjects?.trim()) parts.push("--to", shellArg(input.subjects.trim()));
  return [...parts, ...scopeFlags];
}

function buildListCommand(input: PermissionListInput, scopeFlags: string[]): string[] {
  const parts = ["ravi", "permissions", "list"];
  if (input.subjects?.trim()) parts.push("--to", shellArg(input.subjects.trim()));
  if (input.profile?.trim()) parts.push("--profile", shellArg(input.profile.trim()));
  return [...parts, ...scopeFlags];
}

function resolveProfileCapabilities(
  op: string,
  tagSlug: string,
  existingTag: TagDefinition | null,
  explicitCapabilities: AuthorizationCapability[] | undefined,
  asJson?: boolean,
): AuthorizationCapability[] {
  // Admin profiles have no definition: the contact-policy provider gives them
  // admin:system:* by name, so the plan shows that power and the guard sees it.
  if (isAdminProfileSlug(tagSlug)) return [{ permission: "admin", objectType: "system", objectId: "*" }];
  const normalized = normalizeAgentRuntimePermissionProfile(tagSlug.slice("permission-".length));
  const builtin = normalized === "none" ? null : normalized;
  // A known zero-authority profile is valid. chat-only never inherits stale
  // explicit capabilities, matching the executor runtime's reception ceiling.
  if (builtin === "chat-only") return [];
  const profileCapabilities =
    builtin === "bootstrap"
      ? bootstrapCapabilitiesFor("agent")
      : builtin
        ? materializeAgentRuntimeProfileCapabilities(builtin, `permission-profile:${tagSlug}`)
        : [];
  const existingCapabilities = existingTag ? readPermissionTagCapabilities(existingTag) : [];
  const capabilities = dedupeCapabilities([
    ...profileCapabilities.map(({ permission, objectType, objectId }) => ({ permission, objectType, objectId })),
    ...existingCapabilities,
    ...(explicitCapabilities ?? []),
  ]);
  // Revocation must work even after a definition was removed or emptied:
  // the stored grant identity is enough, and live contexts still need revoking.
  if (capabilities.length === 0 && !builtin && op !== "permissions deny") {
    const profiles: string[] = [...AGENT_RUNTIME_PERMISSION_PROFILES];
    const pageSize = 500;
    let cursor: TagListCursor | undefined;
    for (;;) {
      const page = dbListTagDefinitions({
        kind: "system",
        source: "permissions",
        limit: pageSize,
        sort: "updated",
        order: "desc",
        cursor,
      });
      profiles.push(...page.filter((tag) => tag.slug.startsWith("permission-")).map((tag) => tag.slug));
      // Advance over every tag, including pages containing no profiles.
      const lastTag = page.at(-1);
      if (!lastTag || page.length < pageSize) break;
      cursor = { sort: "updated", order: "desc", value: lastTag.updatedAt, id: lastTag.id };
    }
    const inspectCommands = [
      "ravi skills show permissions",
      "ravi tags list --kind system --source permissions --json",
    ];
    // Keep the diagnostic within the remote transport's safe-line budget.
    // Complete discovery stays in the listing command and structured details.
    const inlineProfiles: string[] = [];
    for (const choice of profiles) {
      if ([...inlineProfiles, choice].join(", ").length > 300) break;
      inlineProfiles.push(choice);
    }
    const profileSummary = inlineProfiles.join(", ") + (inlineProfiles.length < profiles.length ? ", ..." : "");
    contractFail(
      op,
      "USAGE_ERROR",
      `Unknown or empty permission profile: ${tagSlug.slice(0, 160)}. Available profiles: ${profileSummary}. ` +
        `Inspect built-ins with '${inspectCommands[0]}' and stored profiles with '${inspectCommands[1]}'. ` +
        "Provide --capabilities <permission>:<objectType>:<objectId> to bootstrap a custom profile.",
      {
        asJson,
        exitCode: CONTRACT_EXIT_USAGE,
        diagnostic: errorDiagnostic(`Unknown or empty permission profile: ${tagSlug.slice(0, 160)}`, { operation: op }),
        details: {
          acceptedValues: profiles,
          inspectCommands,
          suggestedAction: `Run '${inspectCommands[0]}' for built-ins or '${inspectCommands[1]}' for stored profiles.`,
        },
      },
    );
  }
  return capabilities;
}

function planPermissionTagOperation(input: {
  existingTag: TagDefinition | null;
  tagSlug: string;
  label: string;
  description?: string;
  capabilities: AuthorizationCapability[];
  operations: PermissionAllowOperation[];
  apply: boolean;
  explicitCapabilitiesProvided: boolean;
}): void {
  if (input.apply) {
    // Provider-owned profile upsert lives in src/permissions/apply-grant.ts so
    // the CLI and an approved `ravi permissions request` share one rule.
    const result = upsertPermissionProfileDefinition({
      profile: input.tagSlug,
      capabilities: input.capabilities,
      label: input.label,
      ...(input.description ? { description: input.description } : {}),
      explicitCapabilities: input.explicitCapabilitiesProvided,
      updatedBy: "permissions.allow",
    });
    input.operations.push({
      kind: "profile",
      status: result.status,
      target: result.tagSlug,
      message: result.message,
    });
    return;
  }

  // Same decision as the upsert: a built-in admin profile has no definition to create or update, so the preview
  // never shows (or blocks) a write the apply and an approved request do not make.
  if (isAdminPermissionProfile(normalizePermissionProfileSlug(input.tagSlug))) {
    input.operations.push({
      kind: "profile",
      status: "unchanged",
      target: input.tagSlug,
      message: BUILT_IN_ADMIN_PROFILE_MESSAGE,
    });
    return;
  }

  if (input.existingTag) {
    assertProviderOwnedPermissionProfile(input.tagSlug, input.existingTag.kind, input.existingTag.source);
    // Same question as the upsert: a repeat with the same explicit capabilities, label and description is unchanged.
    const shouldUpdate = permissionProfileDefinitionDiffers(input.existingTag, {
      label: input.label,
      description: input.description,
      capabilities: input.capabilities,
    });
    if (!shouldUpdate) {
      input.operations.push({
        kind: "profile",
        status: "unchanged",
        target: input.tagSlug,
        message: "Provider-owned permission profile already matches the requested capabilities.",
      });
      return;
    }
    input.operations.push({
      kind: "profile",
      status: "planned",
      target: input.tagSlug,
      message: "Would update provider-owned permission profile.",
    });
    return;
  }

  input.operations.push({
    kind: "profile",
    status: "planned",
    target: input.tagSlug,
    message: "Would create provider-owned permission profile.",
  });
}

function planContactProfileOperation(input: {
  contact: Contact;
  tagSlug: string;
  operations: PermissionAllowOperation[];
  apply: boolean;
}): void {
  const target = `contact:${input.contact.id}`;
  if (input.contact.tags.includes(input.tagSlug)) {
    input.operations.push({
      kind: "contact-profile-global",
      status: "unchanged",
      target,
      message: "Contact already has the global permission profile tag.",
    });
    return;
  }
  if (input.apply) {
    // Contact scoped grants live in src/permissions/apply-grant.ts: the CLI and
    // an approved `ravi permissions request` must not grow two versions of this rule.
    const result = grantContactProfile({
      contactId: input.contact.id,
      profile: input.tagSlug,
      scope: { type: "global" },
      createdBy: "permissions.allow",
      policyActor: resolveContactPolicyActor(),
    });
    input.operations.push({
      kind: "contact-profile-global",
      status: result.status,
      target,
      message: result.message,
    });
    return;
  }
  input.operations.push({
    kind: "contact-profile-global",
    status: "planned",
    target,
    message: "Would attach global permission profile tag through contact policy (--force).",
  });
}

function planContactProfileRevokeOperation(input: {
  contact: Contact;
  tagSlug: string;
  operations: PermissionAllowOperation[];
  apply: boolean;
}): void {
  const target = `contact:${input.contact.id}`;
  if (!input.contact.tags.includes(input.tagSlug)) {
    input.operations.push({
      kind: "contact-profile-global",
      status: "unchanged",
      target,
      message: "Contact does not have the global permission profile tag.",
    });
    return;
  }
  if (input.apply) {
    removeContactTag(input.contact.id, input.tagSlug, resolveContactPolicyActor());
    const revoked = revokeLiveRuntimeContextsForContactGrant(input.contact.id, `${input.tagSlug}@global`);
    input.operations.push({
      kind: "contact-profile-global",
      status: "applied",
      target,
      message: `Removed global permission profile tag from contact policy (--force).${liveContextsRevokedSuffix(revoked.length)}`,
    });
    return;
  }
  input.operations.push({
    kind: "contact-profile-global",
    status: "planned",
    target,
    message: "Would remove global permission profile tag from contact policy (--force).",
  });
}

function planContactChatGrantOperation(input: {
  contact: Contact;
  tagSlug: string;
  scope: Exclude<ResolvedContactScope, { type: "global" }>;
  operations: PermissionAllowOperation[];
  apply: boolean;
}): void {
  const key = contactChatGrantKey(input.contact, input.tagSlug, input.scope);
  const target = `contact:${input.contact.id}@${input.scope.label}`;
  if (dbGetContactChatGrant(key)) {
    input.operations.push({
      kind: "contact-chat-grant",
      status: "unchanged",
      target,
      message: `Contact already has the permission profile in ${input.scope.label}.`,
    });
    return;
  }
  if (input.apply) {
    const result = grantContactProfile({
      contactId: input.contact.id,
      profile: input.tagSlug,
      scope: contactGrantScopeRef(input.scope),
      createdBy: "permissions.allow",
    });
    input.operations.push({
      kind: "contact-chat-grant",
      status: result.status,
      target,
      message: result.message,
    });
    return;
  }
  input.operations.push({
    kind: "contact-chat-grant",
    status: "planned",
    target,
    message: `Would grant the permission profile to the contact only in ${input.scope.label}.`,
  });
}

function contactGrantScopeRef(
  scope: Exclude<ResolvedContactScope, { type: "global" }>,
): { type: "chat"; chatId: string } | { type: "chat_tag"; chatTag: string } {
  return scope.type === "chat" ? { type: "chat", chatId: scope.chatId } : { type: "chat_tag", chatTag: scope.chatTag };
}

function planContactChatGrantRevokeOperation(input: {
  contact: Contact;
  tagSlug: string;
  scope: Exclude<ResolvedContactScope, { type: "global" }>;
  operations: PermissionAllowOperation[];
  apply: boolean;
}): void {
  const key = contactChatGrantKey(input.contact, input.tagSlug, input.scope);
  const target = `contact:${input.contact.id}@${input.scope.label}`;
  if (!dbGetContactChatGrant(key)) {
    input.operations.push({
      kind: "contact-chat-grant",
      status: "unchanged",
      target,
      message: `Contact has no ${input.tagSlug} grant stored on ${input.scope.label}.`,
    });
    return;
  }
  if (input.apply) {
    dbDeleteContactChatGrant(key);
    const revoked = revokeLiveRuntimeContextsForContactGrant(input.contact.id, `${input.tagSlug}@${input.scope.label}`);
    input.operations.push({
      kind: "contact-chat-grant",
      status: "applied",
      target,
      message: `Revoked the permission profile from the contact in ${input.scope.label}.${liveContextsRevokedSuffix(revoked.length)}`,
    });
    return;
  }
  input.operations.push({
    kind: "contact-chat-grant",
    status: "planned",
    target,
    message: `Would revoke the permission profile from the contact in ${input.scope.label}.`,
  });
}

function liveContextsRevokedSuffix(count: number): string {
  return count > 0 ? ` Revoked ${count} live turn context(s) that used this grant.` : "";
}

function contactChatGrantKey(
  contact: Contact,
  profileSlug: string,
  scope: Exclude<ResolvedContactScope, { type: "global" }>,
): { contactId: string; profileSlug: string; scopeType: ContactChatGrantScopeType; scopeId: string } {
  return {
    contactId: contact.id,
    profileSlug,
    scopeType: scope.type,
    scopeId: scope.type === "chat" ? scope.chatId : scope.chatTag,
  };
}

function planAgentCapabilityOperation(input: {
  agentId: string;
  capability: AuthorizationCapability;
  operations: PermissionAllowOperation[];
  apply: boolean;
  kind?: string;
  /** Preview only: what earlier items of this plan would write, per agent. */
  plannedCeilings: Map<string, AuthorizationCapability[]>;
  /** Preview only: count earlier items of the plan (false for a batch `--apply` refuses, which writes nothing). */
  simulatePlan: boolean;
}): void {
  const capability = formatCanonicalCapability(input.capability);
  if (input.apply) {
    const result = ensureAgentCeilingCapability({
      agentId: input.agentId,
      capability: input.capability,
    });
    input.operations.push({
      kind: input.kind ?? "agent-profile",
      status: result.changed ? "applied" : "unchanged",
      target: result.target,
      capability: result.capability,
      message: result.message,
    });
    return;
  }
  // The preview asks the same ensure without writing, against the ceiling the apply will see at this item, so it
  // reports the same status and message as the apply will.
  const planned = input.simulatePlan ? (input.plannedCeilings.get(input.agentId) ?? []) : [];
  // The agent exists: the plan checked every agent before planning.
  const preview = ensureAgentCeilingCapability({
    agentId: input.agentId,
    capability: input.capability,
    dryRun: true,
    plannedCapabilities: planned,
  });
  if (input.simulatePlan && preview.effect === "write") {
    input.plannedCeilings.set(input.agentId, [...planned, input.capability]);
  }
  input.operations.push({
    kind: input.kind ?? "agent-profile",
    status: preview.effect === "write" ? "planned" : "unchanged",
    target: `agent:${input.agentId}`,
    capability,
    message: preview.message,
  });
}

function printPermissionAllowPlan(payload: PermissionAllowPlan): void {
  console.log(payload.dryRun ? "permission allow plan" : "permission allow applied");
  console.log(`profile: ${payload.tagSlug}`);
  console.log(`capabilities: ${payload.capabilities.map(formatCanonicalCapability).join(", ") || "(none)"}`);
  if (payload.targets.length > 0) {
    console.log(`targets: ${payload.targets.map((target) => `${target.type}:${target.id}`).join(", ")}`);
  }
  if (payload.agentCeilings.length > 0) {
    console.log(`agent ceilings: ${payload.agentCeilings.map((agentId) => `agent:${agentId}`).join(", ")}`);
  }
  printScopedMutationTail(payload);
}

function printPermissionDenyPlan(payload: PermissionDenyPlan): void {
  console.log(payload.dryRun ? "permission deny plan" : "permission deny applied");
  console.log(`profile: ${payload.tagSlug}`);
  console.log(`targets: ${payload.targets.map((target) => `${target.type}:${target.id}`).join(", ")}`);
  printScopedMutationTail(payload);
}

function printScopedMutationTail(payload: {
  scopes: Array<{ label: string }>;
  operations: PermissionAllowOperation[];
  confirmation: PermissionConfirmation;
  hints: string[];
  nextCommand?: string;
}): void {
  if (payload.scopes.length > 0) {
    console.log(`scope: ${payload.scopes.map((scope) => scope.label).join(", ")}`);
  }
  for (const operation of payload.operations) {
    const target = operation.target ? ` ${operation.target}` : "";
    const capability = operation.capability ? ` ${operation.capability}` : "";
    console.log(`- ${operation.status} ${operation.kind}${target}${capability}: ${operation.message}`);
  }
  console.log(`confirmation: ${payload.confirmation.message}`);
  for (const hint of payload.hints) {
    console.log(`hint: ${hint}`);
  }
  if (payload.nextCommand) {
    console.log(`apply: ${payload.nextCommand}`);
  }
}

function printPermissionListResult(payload: PermissionListResult): void {
  console.log(
    payload.everyScope
      ? `scope: every scope (${payload.scopes.map((scope) => scope.label).join(", ") || "none"})`
      : `scope: ${payload.scopes.map((scope) => scope.label).join(", ")}`,
  );
  if (payload.grants.length === 0) {
    console.log("no contact grants");
  }
  for (const grant of payload.grants) {
    console.log(
      `- ${grant.contact} ${grant.profile} @ ${grant.scope}: ${grant.capabilities.join(", ") || "(no caps)"}`,
    );
  }
  for (const overlay of payload.overlays) {
    console.log(
      `overlay ${overlay.contact} @ ${overlay.chat}: ${overlay.governed ? "governed" : "not governed"}; contact_chat_caps=${overlay.capabilities.join(", ") || "(none)"}`,
    );
  }
  console.log(`confirmation: ${payload.confirmation.message}`);
  for (const hint of payload.hints) {
    console.log(`hint: ${hint}`);
  }
}

function normalizePermissionTagSlug(profile: string): string {
  return normalizePermissionProfileSlug(profile);
}

function parseCapabilityList(value: string | undefined): AuthorizationCapability[] | undefined {
  if (value === undefined) return undefined;
  const capabilities = value
    .split(",")
    .map((item) => normalizeAuthorizationCapabilityInput(item))
    .filter((item): item is AuthorizationCapability => item !== null);
  if (capabilities.length === 0) {
    throw new Error("No valid capabilities found. Use <permission>:<objectType>:<objectId>.");
  }
  return dedupeCapabilities(capabilities);
}

function parseSubjectRefs(value: string | undefined): AuthorizationSubject[] {
  return dedupeSubjects(
    parseCsv(value).map((ref) => {
      const parsed = parseSubjectRef(ref);
      if (!parsed) {
        throw new Error(`Invalid subject reference: ${ref}. Use <type>:<id>.`);
      }
      return parsed;
    }),
  );
}

function parseSubjectRef(ref: string | undefined | null): AuthorizationSubject | null {
  const normalized = ref?.trim();
  if (!normalized) return null;
  const sep = normalized.indexOf(":");
  if (sep <= 0 || sep === normalized.length - 1) return null;
  return {
    type: normalized.slice(0, sep),
    id: normalized.slice(sep + 1),
  };
}

function ensureSupportedTargets(targets: AuthorizationSubject[]): void {
  const unsupported = targets.find((target) => !["agent", "contact"].includes(target.type));
  if (unsupported) {
    throw new Error(
      `Unsupported permission target ${unsupported.type}:${unsupported.id}. This command currently supports contact:<id> and agent:<id>.`,
    );
  }
}

function parseCsv(value: string | undefined): string[] {
  return dedupeStrings(
    (value ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  );
}

function dedupeCapabilities(capabilities: AuthorizationCapability[]): AuthorizationCapability[] {
  const seen = new Set<string>();
  const result: AuthorizationCapability[] = [];
  for (const capability of capabilities) {
    const key = formatCanonicalCapability(capability);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(capability);
  }
  return result;
}

function dedupeSubjects(subjects: AuthorizationSubject[]): AuthorizationSubject[] {
  const seen = new Set<string>();
  const result: AuthorizationSubject[] = [];
  for (const subject of subjects) {
    const key = `${subject.type}:${subject.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(subject);
  }
  return result;
}

function dedupeStrings(values: string[]): string[] {
  return [...new Set(values)];
}

function deriveProfileName(capability: AuthorizationCapability): string {
  return derivePermissionProfileSlugForCapability(capability);
}

function buildAllowApplyCommand(input: PermissionAllowInput): string {
  return [...buildAllowCommandParts(input), ...scopeFlagsFor(input), "--apply"].join(" ");
}

function buildAllowCommandParts(input: PermissionAllowInput): string[] {
  const parts = ["ravi", "permissions", "allow", shellArg(input.profile)];
  if (input.subjects?.trim()) parts.push("--to", shellArg(input.subjects.trim()));
  if (input.agentIds?.trim()) parts.push("--agent", shellArg(input.agentIds.trim()));
  if (input.capabilities?.trim()) parts.push("--capabilities", shellArg(input.capabilities.trim()));
  if (input.label?.trim()) parts.push("--label", shellArg(input.label.trim()));
  if (input.description?.trim()) parts.push("--description", shellArg(input.description.trim()));
  return parts;
}

function shellArg(value: string): string {
  return /^[A-Za-z0-9_./:@,-]+$/.test(value) ? value : JSON.stringify(value);
}

function requirePermissionDenial(value: string): PermissionDenial {
  const id = Number.parseInt(value, 10);
  if (!Number.isFinite(id) || id <= 0) {
    throw new Error(`Invalid denial id: ${value}`);
  }
  const denial = getPermissionDenial(id);
  if (!denial) {
    throw new Error(`Permission denial not found: ${id}`);
  }
  return denial;
}

function inferResolutionTargets(denial: PermissionDenial): { subjects?: string; agentIds?: string; chat?: string } {
  const context = isRecord(denial.detail?.context) ? denial.detail.context : undefined;
  const executorAgentId = cleanString(context?.executorAgentId) ?? cleanString(denial.agentId);
  const isAgentIdentityContext =
    cleanString(context?.authorityMode) === "agent-identity" || Boolean(cleanString(context?.agentIdentityPrincipal));
  const overlayActor = parseSubjectRef(cleanString(context?.actorPrincipal));
  const overlayChat = cleanString(context?.userOverlayChat)?.replace(/^chat:/, "");

  if (
    cleanString(context?.actorAuthorizationMode) === "user-overlay" &&
    overlayActor?.type === "contact" &&
    overlayChat
  ) {
    return {
      subjects: `contact:${overlayActor.id}`,
      ...(executorAgentId ? { agentIds: executorAgentId } : {}),
      chat: overlayChat,
    };
  }

  // A person's turn in an ungoverned chat was refused break-glass the agent
  // holds: the fix is a grant for that person in that chat, not the agent.
  const surfaceChat = parseSubjectRef(cleanString(context?.surfacePrincipal));
  if (
    Array.isArray(context?.actorBreakGlassWithheld) &&
    context.actorBreakGlassWithheld.length > 0 &&
    overlayActor?.type === "contact" &&
    surfaceChat?.type === "chat"
  ) {
    return {
      subjects: `contact:${overlayActor.id}`,
      ...(executorAgentId ? { agentIds: executorAgentId } : {}),
      chat: surfaceChat.id,
    };
  }

  if (executorAgentId && (isAgentIdentityContext || denial.subjectType === "agent")) {
    return {
      subjects: `agent:${executorAgentId}`,
    };
  }

  const actorPrincipal = parseSubjectRef(cleanString(context?.actorPrincipal));
  const subjects = dedupeSubjects([
    ...(actorPrincipal && actorPrincipal.type === "contact" ? [actorPrincipal] : []),
    ...(denial.subjectType === "contact" ? [{ type: denial.subjectType, id: denial.subjectId }] : []),
  ]);
  const agentIds = dedupeStrings([...(executorAgentId ? [executorAgentId] : [])]);
  return {
    ...(subjects.length > 0 ? { subjects: subjects.map((subject) => `${subject.type}:${subject.id}`).join(",") } : {}),
    ...(agentIds.length > 0 ? { agentIds: agentIds.join(",") } : {}),
  };
}

function cleanString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized || null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function requiredOption(value: string | undefined, name: string): string {
  const normalized = value?.trim();
  if (!normalized) {
    throw new Error(`Missing required option ${name}`);
  }
  return normalized;
}

type PermissionInventoryResult = { data: PermissionDataInventory; code: PermissionCodeInventory | null };

function buildPermissionShow(input: {
  contactRef: string;
  chat?: string;
  agent?: string;
  asJson?: boolean;
}): PermissionShowResult {
  const op = "permissions show";
  const chatRef = cleanString(input.chat);
  if (!chatRef) {
    contractFail(op, "USAGE_ERROR", "--chat is required: a permission is always asked in one chat.", {
      asJson: input.asJson,
      exitCode: CONTRACT_EXIT_USAGE,
      details: { suggestedAction: "Pass --chat <chat-id>, or 'current' inside a chat turn." },
      diagnostic: errorDiagnostic("--chat is required.", { operation: op }),
    });
  }
  const agentId = cleanString(input.agent);
  if (!agentId) {
    contractFail(op, "AGENT_REQUIRED", "--agent is required: the agent sets the ceiling of what a person gets.", {
      asJson: input.asJson,
      exitCode: CONTRACT_EXIT_USAGE,
      details: { suggestedAction: "Pass --agent <agent-id>; list them with `ravi agents list`." },
      diagnostic: errorDiagnostic("--agent is required.", { operation: op }),
    });
  }
  if (!dbGetAgent(agentId!)) {
    contractFail(op, "AGENT_NOT_FOUND", `Agent not found: ${agentId}`, {
      asJson: input.asJson,
      exitCode: CONTRACT_EXIT_USAGE,
      details: { suggestedAction: "List agents with `ravi agents list`." },
      diagnostic: errorDiagnostic(`Agent not found: ${agentId}`, { operation: op }),
    });
  }
  const found = getContactDetails(input.contactRef);
  // Only the canonical contact id: a phone or an identity ref would let this command confirm that a person exists.
  const details = found && found.contact.id === input.contactRef.trim() ? found : null;
  if (!details) {
    contractFail(op, "CONTACT_NOT_FOUND", `Contact not found: ${input.contactRef} (pass the contact id)`, {
      asJson: input.asJson,
      exitCode: CONTRACT_EXIT_USAGE,
      details: { suggestedAction: "Pass the contact id; find it with `ravi contacts find <text>`." },
      diagnostic: errorDiagnostic(`Contact not found: ${input.contactRef}`, { operation: op }),
    });
  }
  const scope = resolveChatScope(op, chatRef, { requireKnownChat: true, asJson: input.asJson });
  if (scope.type !== "chat") {
    contractFail(op, "USAGE_ERROR", "--chat must name one chat.", {
      asJson: input.asJson,
      exitCode: CONTRACT_EXIT_USAGE,
      details: { suggestedAction: "Pass --chat <chat-id>." },
      diagnostic: errorDiagnostic("--chat must name one chat.", { operation: op }),
    });
  }
  const chatId = scope.chatId;
  const chatLabel = scope.title ? `${scope.title} (${chatId})` : chatId;
  try {
    const decision = getLocalPermissionSource().decide({
      kind: "person-turn",
      agentId: agentId!,
      contactId: details!.contact.id,
      chatId,
    });
    return describePermissionDecision({
      contactId: details!.contact.id,
      contactName: details!.contact.displayName ?? null,
      chatId,
      chatLabel,
      agentId: agentId!,
      decision,
    });
  } catch (error) {
    if (error instanceof PermissionSourceError) {
      contractFail(op, error.code, error.message, {
        asJson: input.asJson,
        details: { suggestedAction: "Retry; if it repeats, run `ravi doctor`.", retryable: error.retryable },
        diagnostic: errorDiagnostic(error, { operation: op }),
      });
    }
    throw error;
  }
}

function findSourceTreeRoot(start: string): string | null {
  let dir = resolvePath(start);
  for (;;) {
    if (existsSync(join(dir, "src", "permissions", "source"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function buildPermissionInventory(input: {
  code: boolean;
  root?: string;
  asJson?: boolean;
}): PermissionInventoryResult {
  const op = "permissions inventory";
  let root: string | null = null;
  if (input.code) {
    if (callerIsAgentOrRemote()) {
      contractFail(
        op,
        "CODE_INVENTORY_OPERATOR_ONLY",
        "--code reads the source tree of the machine it runs on; it is for the operator's terminal.",
        {
          asJson: input.asJson,
          exitCode: CONTRACT_EXIT_POLICY,
          details: {
            suggestedAction:
              "Run `ravi permissions inventory --code` from the operator terminal, inside the repository.",
          },
          diagnostic: errorDiagnostic("--code is operator-only.", { operation: op }),
        },
      );
    }
    root = input.root ? resolvePath(input.root) : findSourceTreeRoot(process.cwd());
    if (!root || !existsSync(join(root, "src", "permissions", "source"))) {
      contractFail(
        op,
        "SOURCE_TREE_REQUIRED",
        "--code needs a source checkout of Ravi (a directory with src/permissions/source/).",
        {
          asJson: input.asJson,
          exitCode: CONTRACT_EXIT_USAGE,
          details: { suggestedAction: "Run it from the repository, or pass --root <repository-dir>." },
          diagnostic: errorDiagnostic("--code needs a source checkout.", { operation: op }),
        },
      );
    }
  }
  return {
    data: buildPermissionDataInventory(),
    code: input.code ? scanPermissionCode(root!) : null,
  };
}

function printPermissionInventory(payload: PermissionInventoryResult): void {
  const { data } = payload;
  console.log("[owners]");
  console.log(`  contacts with permission-owner: ${data.owners.withOwnerTag} (0 = a shared DM is open to everyone)`);
  console.log(`  owner tag on a contact that is not allowed (does nothing): ${data.owners.inertOwnerTag}`);
  console.log("[agents]");
  console.log(`  total: ${data.agents.total}; with contactSandbox set: ${data.agents.withContactSandbox}`);
  for (const row of data.agents.byProfile) console.log(`  ${row.profile}: ${row.count}`);
  console.log("[chat grants]");
  console.log(
    `  total: ${data.chatGrants.total}; orphaned: ${data.chatGrants.orphaned}; blocked or opted out: ${data.chatGrants.onBlockedOrOptedOut}`,
  );
  for (const row of data.chatGrants.byProfileAndScope) console.log(`  ${row.profile} / ${row.scope}: ${row.count}`);
  console.log("[contacts]");
  for (const row of data.contacts.byStatus) console.log(`  ${row.status}: ${row.count}`);
  if (!payload.code) return;
  console.log(`[code] ${payload.code.scannedFiles} production files under ${payload.code.root}`);
  console.log(`  counts: ${payload.code.method}`);
  for (const family of payload.code.families) {
    console.log(`  ${family.label}: ${family.files} files, ${family.lines} lines`);
  }
}

function buildPermissionDiff(input: { replay: boolean; days?: string; asJson?: boolean }): ReplayReport {
  const op = "permissions diff";
  if (!input.replay) {
    contractFail(op, "USAGE_ERROR", "Pass --replay: it is the only comparison this command makes today.", {
      asJson: input.asJson,
      exitCode: CONTRACT_EXIT_USAGE,
      details: { suggestedAction: "Run `ravi permissions diff --replay [--days 30]`." },
      diagnostic: errorDiagnostic("--replay is required.", { operation: op }),
    });
  }
  const raw = cleanString(input.days);
  const days = raw === null ? 30 : Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > 90) {
    contractFail(op, "USAGE_ERROR", `--days must be a whole number from 1 to 90, got ${raw}.`, {
      asJson: input.asJson,
      exitCode: CONTRACT_EXIT_USAGE,
      details: { suggestedAction: "Pass --days <1-90>." },
      diagnostic: errorDiagnostic("--days out of range.", { operation: op }),
    });
  }
  return replayPermissionDecisions({ source: getLocalPermissionSource(), days });
}

const MISSING_REASON_TEXT: Record<ReplayMissingReason, string> = {
  no_decision: "none was recorded",
  decision_without_hash: "the recorded decision has no hash",
  decision_unreadable: "the recorded decision could not be read",
  request_unreadable: "the turn's request could not be read, so its origin is unknown",
};

export function printPermissionDiff(report: ReplayReport): void {
  console.log(
    `replay of ${report.days} day(s): ${report.compared} person turn(s) compared, ${report.same} same, ` +
      `${report.different.length} different, ${report.unavailable.length} unavailable, ${report.missingDecision.length} with no decision recorded${report.truncated ? " (window truncated: more events than the scan reads)" : ""}`,
  );
  for (const row of report.different.slice(0, 20)) {
    console.log(
      `  DIFFERENT agent ${row.agentId} person ${row.contactId} chat ${row.chatId}: ${row.recordedHash.slice(0, 12)} -> ${row.currentHash.slice(0, 12)}`,
    );
  }
  for (const row of report.unavailable.slice(0, 20)) {
    console.log(`  UNAVAILABLE agent ${row.agentId} person ${row.contactId} chat ${row.chatId}: ${row.code}`);
  }
  for (const row of report.missingDecision.slice(0, 20)) {
    console.log(
      `  NO USABLE DECISION (${MISSING_REASON_TEXT[row.reason]}) turn ${row.turnId} agent ${row.agentId} person ${row.contactId} chat ${row.chatId}`,
    );
  }
  if (report.excludedTaskSelf > 0) {
    console.log(
      `  ${report.excludedTaskSelf} turn(s) with a task barrier left out of the comparison: part of their authority comes from the task session, which the replay cannot rebuild from ids (by design, not a difference).`,
    );
  }
  if (report.recordingStartedAt === null) {
    console.log(
      "  nothing is recorded in this window yet: no turn left a decision, so there is nothing to compare. The criterion to move an area is NOT met.",
    );
  } else if (!report.windowCovered) {
    console.log(
      `  the recording covers ${report.coveredDays} of ${report.days} day(s): too short to move an area; run it again when it covers the window.`,
    );
  }
  if (report.compared === 0 && report.recordingStartedAt !== null) {
    console.log(
      `  nothing compared${report.excludedTaskSelf > 0 ? ` (${report.excludedTaskSelf} turn(s) left out by a task barrier)` : ""}: the criterion to move an area is NOT met, a window with no turn compared proves nothing.`,
    );
  }
  if (report.readyToMove) {
    console.log("  zero difference: the source decides what these turns ran with.");
  }
}
