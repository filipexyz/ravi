import { z } from "zod";
import type { ZodTypeAny } from "zod";
import { Returns } from "../decorators.js";
import { jsonObjectSchema, jsonValueSchema, strictCliOffsetPaginationSchema } from "../return-schemas.js";
import { RUNTIME_EFFORT_LEVELS } from "../../runtime/effort.js";
import { TAG_ASSET_TYPES } from "../../tags/types.js";

export const looseObjectSchema = z.object({}).passthrough();
export const looseObjectOrNullSchema = looseObjectSchema.nullable();
export const unknownArraySchema = z.array(z.unknown());
export const commandTargetSchema = z.object({ type: z.string() }).passthrough();

export function declareCommandReturns(target: Function, schemas: Record<string, ZodTypeAny>): void {
  for (const [method, schema] of Object.entries(schemas)) {
    const descriptor = Object.getOwnPropertyDescriptor(target.prototype, method);
    if (!descriptor) {
      throw new Error(`Cannot declare return schema for ${target.name}.${method}: method not found`);
    }
    Returns(schema)(target.prototype, method, descriptor);
  }
}

export const offsetPaginationReturnSchema = z
  .object({
    limit: z.number(),
    offset: z.number(),
    returned: z.number(),
    total: z.number(),
    hasMore: z.boolean(),
    nextOffset: z.number().nullable(),
    nextCommand: z.string().nullable(),
  })
  .passthrough();

export const pagedItemsReturnSchema = z
  .object({
    total: z.number(),
    pagination: offsetPaginationReturnSchema,
    items: z.array(looseObjectSchema),
  })
  .passthrough();

export const changedEntityReturnSchema = z
  .object({
    status: z.string(),
    changedCount: z.number(),
  })
  .passthrough();

export const commandEnvelopeReturnSchema = looseObjectSchema;

export const platformIdentityLinkReturnSchema = z
  .object({
    status: z.literal("linked"),
    agent: z.string(),
    identity: z
      .object({
        id: z.string(),
        channel: z.string(),
        instanceId: z.string(),
        platformUserId: z.string(),
        ownerType: z.string().nullable(),
        ownerId: z.string().nullable(),
      })
      .strict(),
  })
  .strict();

export const platformIdentityUnlinkAgentReturnSchema = z
  .object({
    status: z.literal("unlinked"),
    agent: z.string(),
    reason: z.string(),
    identity: z
      .object({
        id: z.string(),
        channel: z.string(),
        instanceId: z.string(),
        platformUserId: z.string(),
        ownerType: z.string().nullable(),
        ownerId: z.string().nullable(),
        linkReason: z.string().nullable(),
      })
      .strict(),
    changedCount: z.number(),
  })
  .strict();

const contextCapabilityReturnSchema = z
  .object({
    permission: z.string(),
    objectType: z.string(),
    objectId: z.string(),
    source: z.string().optional(),
  })
  .strict();

export const contextSourceReturnSchema = z
  .object({
    channel: z.string(),
    accountId: z.string(),
    chatId: z.string(),
    threadId: z.string().optional(),
    instanceId: z.string().optional(),
    canonicalChatId: z.string().optional(),
  })
  .strict();

const contextLineageSummaryReturnSchema = z
  .object({
    parentContextId: z.string().nullable(),
    parentContextKind: z.string().nullable(),
    issuedFor: z.string().nullable(),
    issuedAt: z.number().nullable(),
    issuanceMode: z.string().nullable(),
    approvalSource: jsonValueSchema.nullable(),
  })
  .strict();

const contextSummaryReturnSchema = z
  .object({
    contextId: z.string(),
    kind: z.string(),
    status: z.enum(["active", "expired", "revoked"]),
    agentId: z.string().nullable(),
    sessionKey: z.string().nullable(),
    sessionName: z.string().nullable(),
    createdAt: z.number(),
    expiresAt: z.number().nullable(),
    lastUsedAt: z.number().nullable(),
    revokedAt: z.number().nullable(),
    capabilitiesCount: z.number(),
    parentContextId: z.string().nullable(),
    issuedFor: z.string().nullable(),
    issuanceMode: z.string().nullable(),
  })
  .strict();

const contextDetailReturnSchema = contextSummaryReturnSchema
  .extend({
    source: contextSourceReturnSchema.nullable(),
    metadata: jsonObjectSchema.nullable(),
    capabilities: z.array(contextCapabilityReturnSchema),
    lineage: contextLineageSummaryReturnSchema,
  })
  .strict();

const contextPaginationReturnSchema = z
  .object({
    limit: z.number(),
    offset: z.number(),
    returned: z.number(),
    total: z.number(),
    hasMore: z.boolean(),
    nextOffset: z.number().nullable(),
    nextCommand: z.string().nullable(),
  })
  .strict();

export const contextListReturnSchema = z
  .object({
    count: z.number(),
    total: z.number(),
    pagination: contextPaginationReturnSchema,
    items: z.array(contextSummaryReturnSchema),
    contexts: z.array(contextSummaryReturnSchema),
  })
  .strict();

export const contextInfoReturnSchema = z.union([
  contextDetailReturnSchema,
  z
    .object({
      originMessage: z
        .object({
          id: z.number().int().positive(),
          text: z.string(),
          role: z.literal("user"),
          source: z
            .object({
              agentId: z.string(),
              channel: z.string(),
              accountId: z.string(),
              chatId: z.string(),
              sourceMessageId: z.string(),
            })
            .strict(),
        })
        .strict(),
    })
    .strict(),
]);

export const contextWhoamiReturnSchema = contextDetailReturnSchema;

export const contextCapabilitiesReturnSchema = z
  .object({
    contextId: z.string(),
    kind: z.string(),
    agentId: z.string().nullable(),
    sessionKey: z.string().nullable(),
    sessionName: z.string().nullable(),
    capabilities: z.array(contextCapabilityReturnSchema),
  })
  .strict();

export const contextCheckReturnSchema = z
  .object({
    contextId: z.string(),
    agentId: z.string().nullable(),
    permission: z.string(),
    objectType: z.string(),
    objectId: z.string(),
    allowed: z.boolean(),
    capabilitiesCount: z.number(),
  })
  .strict();

export const contextAuthorizeReturnSchema = contextCheckReturnSchema
  .extend({
    approved: z.boolean(),
    inherited: z.boolean(),
    reason: z.string().nullable(),
  })
  .strict();

export const contextIssueReturnSchema = z
  .object({
    contextId: z.string(),
    contextKey: z.string(),
    kind: z.string(),
    cliName: z.string(),
    agentId: z.string().nullable(),
    sessionKey: z.string().nullable(),
    sessionName: z.string().nullable(),
    parentContextId: z.string(),
    createdAt: z.number(),
    expiresAt: z.number().nullable(),
    capabilities: z.array(contextCapabilityReturnSchema),
    capabilitiesCount: z.number(),
    source: contextSourceReturnSchema.nullable(),
    metadata: jsonObjectSchema.nullable(),
    env: z.record(z.string(), z.string()),
    warnings: z.array(z.string()).optional(),
  })
  .strict();

export const contextRevokeReturnSchema = z
  .object({
    context: contextDetailReturnSchema,
    cascaded: z.array(contextSummaryReturnSchema),
    revokedAt: z.number(),
  })
  .strict();

export const contextCleanupAgentRuntimeReturnSchema = z
  .object({
    dryRun: z.boolean(),
    reason: z.string().nullable(),
    olderThan: z.string(),
    olderThanMs: z.number(),
    cutoffAt: z.number(),
    scanned: z
      .object({
        kind: z.literal("agent-runtime"),
        agentId: z.string().nullable(),
        sessionKey: z.string().nullable(),
      })
      .strict(),
    candidatesCount: z.number(),
    revokedCount: z.number(),
    candidates: z.array(
      z
        .object({
          context: contextSummaryReturnSchema,
          lastSeenAt: z.number(),
          sessionExists: z.boolean(),
        })
        .strict(),
    ),
    revoked: z.array(
      z
        .object({
          context: contextDetailReturnSchema,
          cascaded: z.array(contextSummaryReturnSchema),
          revokedAt: z.number(),
        })
        .strict(),
    ),
  })
  .strict();

export const contextPruneReturnSchema = z
  .object({
    status: z.enum(["pruned", "planned"]),
    dryRun: z.boolean(),
    olderThan: z.string(),
    matchedCount: z.number(),
    changedCount: z.number(),
  })
  .strict();

export const contextLineageReturnSchema = z
  .object({
    context: contextDetailReturnSchema,
    ancestors: z.array(contextSummaryReturnSchema),
    descendants: z.array(contextSummaryReturnSchema),
  })
  .strict();

export const contextCodexBashHookReturnSchema = z
  .object({
    hookSpecificOutput: z
      .object({
        hookEventName: z.literal("PreToolUse"),
        permissionDecision: z.enum(["deny"]),
        permissionDecisionReason: z.string(),
      })
      .strict()
      .optional(),
  })
  .strict();

/**
 * Mirrors `RuntimeSkillVisibilityEvidence` in `src/runtime/types.ts`.
 * The runtime persists these diagnostic fields on every evidence row; a
 * narrower `.strict()` object here is what produced RETURN_SHAPE_ERROR on
 * `context visibility --json`.
 */
export const contextSkillVisibilityEvidenceReturnSchema = z
  .object({
    kind: z.string(),
    observedAt: z.number().optional(),
    path: z.string().optional(),
    eventType: z.string().optional(),
    eventId: z.string().optional(),
    turnId: z.string().optional(),
    itemId: z.string().optional(),
    detail: z.string().optional(),
  })
  .strict();

export const contextVisibilityReturnSchema = z
  .object({
    sessionKey: z.string(),
    agentId: z.string(),
    provider: z.string().nullable(),
    tokens: z
      .object({
        used: z.number().nullable(),
        limit: z.number().nullable(),
        remaining: z.number().nullable(),
      })
      .strict(),
    compact: z
      .object({
        threshold: z.number().nullable(),
        willCompactAt: z.number().nullable(),
        lastCompactedAt: z.number().nullable(),
        count: z.number(),
      })
      .strict(),
    skills: z.array(
      z
        .object({
          id: z.string(),
          provider: z.string(),
          state: z.string(),
          confidence: z.string(),
          source: z.string().optional(),
          evidence: z.array(contextSkillVisibilityEvidenceReturnSchema).optional(),
          loadedAt: z.number().nullable().optional(),
          lastSeenAt: z.number(),
        })
        .strict(),
    ),
    loadedSkills: z.array(z.string()),
    lastUpdatedAt: z.number(),
  })
  .strict();

export const contextCredentialsListReturnSchema = z
  .object({
    path: z.string(),
    exists: z.boolean(),
    default: z.string().nullable(),
    total: z.number(),
    pagination: contextPaginationReturnSchema,
    items: z.array(
      z
        .object({
          contextKey: z.string(),
          contextId: z.string(),
          agentId: z.string().nullable(),
          label: z.string().nullable(),
          kind: z.string().nullable(),
          issuedAt: z.number(),
          expiresAt: z.number().nullable(),
          isDefault: z.boolean(),
        })
        .strict(),
    ),
    entries: z.array(
      z
        .object({
          contextKey: z.string(),
          contextId: z.string(),
          agentId: z.string().nullable(),
          label: z.string().nullable(),
          kind: z.string().nullable(),
          issuedAt: z.number(),
          expiresAt: z.number().nullable(),
          isDefault: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict();

export const contextCredentialsAddReturnSchema = z
  .object({
    path: z.string(),
    default: z.string().nullable(),
    added: z.string(),
  })
  .strict();

export const contextCredentialsRemoveReturnSchema = z
  .object({
    path: z.string(),
    default: z.string().nullable(),
    removed: z.string(),
  })
  .strict();

export const contextCredentialsSetDefaultReturnSchema = z
  .object({
    path: z.string(),
    default: z.string().nullable(),
  })
  .strict();

export const runtimeControlReturnSchema = z
  .object({
    ok: z.boolean(),
    operation: z.string().optional(),
    data: z.unknown().optional(),
    error: z.string().optional(),
  })
  .passthrough();

export const crmProfileReturnSchema = z
  .object({
    target: z.string(),
    crm: looseObjectSchema,
  })
  .passthrough();

export const crmOpportunityReturnSchema = z
  .object({
    target: z.string(),
    opportunity: looseObjectSchema,
  })
  .passthrough();

export const crmBoardReturnSchema = z
  .object({
    total: z.number(),
    opportunities: z.array(looseObjectSchema),
    stages: z.array(looseObjectSchema).optional(),
  })
  .passthrough();

export const crmPipelineDetailsReturnSchema = looseObjectSchema;
export const crmPipelineStageDetailsReturnSchema = looseObjectSchema;

const crmPipelineValidationIssueReturnSchema = z
  .object({
    path: z.string(),
    message: z.string(),
    severity: z.enum(["warning", "error"]),
    code: z.string().optional(),
  })
  .strict();

export const crmPipelineValidationReturnSchema = z
  .object({
    pipelineId: z.string(),
    ok: z.boolean(),
    errors: z.array(crmPipelineValidationIssueReturnSchema),
    warnings: z.array(crmPipelineValidationIssueReturnSchema),
    schema: jsonObjectSchema.optional(),
  })
  .strict();

const crmPipelineReviewFieldReturnSchema = z
  .object({
    group: z.enum(["identidade", "estrutura", "politicas", "tags", "comunicacao", "integracoes"]),
    field: z.string(),
    present: z.enum(["present", "absent", "partial"]),
    detail: z.string(),
    suggestion: z.string().optional(),
  })
  .strict();

export const crmPipelineReviewReturnSchema = z
  .object({
    pipelineId: z.string(),
    pipelineName: z.string(),
    highSeverityGaps: z.number(),
    totalGaps: z.number(),
    fields: z.array(crmPipelineReviewFieldReturnSchema),
  })
  .strict();

export const crmPipelineSendWindowCheckReturnSchema = z
  .object({
    pipelineId: z.string(),
    ok: z.boolean(),
    errors: z.array(crmPipelineValidationIssueReturnSchema),
    warnings: z.array(crmPipelineValidationIssueReturnSchema),
    decision: z
      .object({
        allowed: z.boolean(),
        reason: z.string(),
        releaseAtIso: z.string().optional(),
        evaluatedAtIso: z.string(),
        timezone: z.string(),
      })
      .strict(),
  })
  .strict();

export const crmPipelineHitlCheckReturnSchema = z
  .object({
    pipelineId: z.string(),
    ok: z.boolean(),
    errors: z.array(crmPipelineValidationIssueReturnSchema),
    warnings: z.array(crmPipelineValidationIssueReturnSchema),
    decision: z
      .object({
        hitlRequired: z.boolean(),
        matchedConditions: z.number(),
        reasons: z.array(z.string()),
      })
      .strict(),
  })
  .strict();

export const crmOpportunityContactsReturnSchema = z
  .object({
    total: z.number(),
    contacts: z.array(looseObjectSchema),
  })
  .passthrough();

export const crmTaskReturnSchema = z
  .object({
    target: z.string(),
    task: looseObjectSchema,
  })
  .passthrough();

export const inboxItemEnvelopeReturnSchema = z
  .object({
    item: looseObjectSchema,
  })
  .passthrough();

export const inboxReadReturnSchema = z
  .object({
    item: looseObjectSchema,
    events: z.array(looseObjectSchema),
  })
  .passthrough();

export const inboxSourcesReturnSchema = z
  .object({
    sources: z.array(looseObjectSchema),
  })
  .passthrough();

export const inboxStatusReturnSchema = looseObjectSchema;

export const inboxToggleReturnSchema = z
  .object({
    enabled: z.boolean(),
    changed: z.boolean(),
  })
  .passthrough();

export const inboxPollReturnSchema = z
  .object({
    ok: z.literal(true),
    snapshot: looseObjectSchema,
  })
  .passthrough();

export const inboxItemsReturnSchema = z
  .object({
    total: z.number(),
    items: z.array(looseObjectSchema),
  })
  .passthrough();

export const inboxReplayReturnSchema = z
  .object({
    ok: z.literal(true),
    itemId: z.string(),
    sequence: z.number(),
    subject: z.string(),
    replayedAt: z.string(),
  })
  .passthrough();

export const proxRecordReturnSchema = looseObjectSchema;

export const proxProfileConfigureReturnSchema = z
  .object({
    profile: looseObjectSchema,
    provider_sync: z.unknown().nullable(),
  })
  .passthrough();

export const proxRulesReturnSchema = z.union([
  looseObjectSchema,
  z
    .object({
      rules: z.null(),
      message: z.string(),
    })
    .passthrough(),
]);

export const proxCallRequestReturnSchema = z
  .object({
    request: looseObjectSchema,
    blocked: z.boolean(),
    block_reason: z.string().nullable().optional(),
    provider_mode: z.enum(["stub", "live"]),
    hint: z.string(),
  })
  .passthrough();

export const proxCallShowReturnSchema = z
  .object({
    request: looseObjectSchema,
    runs: z.array(looseObjectSchema),
    result: looseObjectOrNullSchema,
  })
  .passthrough();

export const proxEventsReturnSchema = z
  .object({
    request_id: z.string(),
    total: z.number(),
    events: z.array(looseObjectSchema),
  })
  .passthrough();

export const proxTranscriptReturnSchema = z
  .object({
    request_id: z.string(),
    outcome: z.string(),
    summary: z.string().nullable().optional(),
    transcript: z.string(),
  })
  .passthrough();

export const proxCancelReturnSchema = z
  .object({
    success: z.boolean(),
    message: z.string(),
    request_id: z.string(),
  })
  .passthrough();

export const proxUnbindReturnSchema = z
  .object({
    success: z.literal(true),
    tool_id: z.string(),
  })
  .passthrough();

export const proxVoiceAgentSyncReturnSchema = z
  .object({
    voice_agent_id: z.string(),
    provider: z.string(),
    provider_agent_id: z.string().nullable().optional(),
    dry_run: z.boolean(),
    intended_changes: looseObjectSchema,
    provider_sync: z.string(),
  })
  .passthrough();

export const proxToolRunsReturnSchema = z
  .object({
    request_id: z.string(),
    total: z.number(),
    tool_runs: z.array(looseObjectSchema),
  })
  .passthrough();

export const proxToolRunReturnSchema = z
  .object({
    ok: z.boolean(),
  })
  .passthrough();

export const artifactRecordReturnSchema = looseObjectSchema;
export const artifactVersionReturnSchema = looseObjectSchema;

export const artifactMutationReturnSchema = z
  .object({
    success: z.literal(true),
  })
  .passthrough();

export const artifactCreateReturnSchema = z
  .object({
    success: z.literal(true),
    artifact: looseObjectSchema,
    version: artifactVersionReturnSchema.optional(),
    package: looseObjectSchema.optional(),
  })
  .passthrough();

export const artifactListReturnSchema = z.union([
  pagedItemsReturnSchema.extend({
    artifacts: z.array(looseObjectSchema),
  }),
  z
    .object({
      ok: z.literal(true),
      generatedAt: z.number(),
      query: looseObjectSchema,
      pagination: offsetPaginationReturnSchema,
      stats: looseObjectSchema,
      items: z.array(looseObjectSchema),
    })
    .passthrough(),
]);

export const artifactDetailsReturnSchema = z
  .object({
    artifact: looseObjectSchema,
    links: z.array(looseObjectSchema),
    events: z.array(looseObjectSchema),
    versions: z.array(looseObjectSchema),
  })
  .passthrough();

export const artifactSnapshotReturnSchema = z
  .object({
    success: z.literal(true),
    version: artifactVersionReturnSchema,
  })
  .passthrough();

export const artifactVersionsReturnSchema = z
  .object({
    artifactId: z.string(),
    total: z.number(),
    versions: z.array(artifactVersionReturnSchema),
  })
  .passthrough();

export const artifactVersionShowReturnSchema = z
  .object({
    artifactId: z.string(),
    version: artifactVersionReturnSchema,
  })
  .passthrough();

export const artifactRestoreReturnSchema = z
  .object({
    success: z.literal(true),
    artifact: artifactRecordReturnSchema,
    restoredFrom: artifactVersionReturnSchema,
    restoreVersion: artifactVersionReturnSchema,
  })
  .passthrough();

export const artifactEventReturnSchema = z
  .object({
    success: z.literal(true),
    event: looseObjectSchema,
    artifact: artifactRecordReturnSchema.optional(),
  })
  .passthrough();

export const artifactEventsReturnSchema = z
  .object({
    artifactId: z.string(),
    total: z.number(),
    events: z.array(looseObjectSchema),
  })
  .passthrough();

export const artifactPublishReturnSchema = z
  .object({
    success: z.literal(true),
    consoleUrl: z.string(),
    authenticated: z.literal(true),
    uploadSession: jsonObjectSchema.nullable(),
    upload: z.object({
      attempted: z.number(),
      skipped: z.number(),
    }),
    artifact: jsonValueSchema,
    artifactVersion: jsonValueSchema,
    site: jsonValueSchema,
    publish: jsonValueSchema,
    release: jsonValueSchema,
    routes: z.array(jsonObjectSchema),
    url: z.string().nullable(),
    localSync: z.union([
      z.object({
        status: z.literal("skipped"),
        reason: z.literal("package_source"),
      }),
      z.object({
        status: z.literal("recorded"),
        artifactId: z.string(),
        versionId: z.string(),
        versionNumber: z.number(),
        eventType: z.literal("published"),
      }),
      z.object({
        status: z.literal("failed"),
        artifactId: z.string(),
        versionId: z.string(),
        versionNumber: z.number(),
        error: z.string(),
      }),
    ]),
  })
  .strict();

export const artifactReleaseActivateReturnSchema = z
  .object({
    release: z.unknown(),
    site: z.unknown(),
    routes: unknownArraySchema,
    url: z.string().nullable(),
    localSync: looseObjectSchema.optional(),
  })
  .passthrough();

export const mediaDeliveryReturnSchema = z
  .object({
    transport: z.string(),
    channel: z.string().optional(),
    accountId: z.string(),
    instanceId: z.string(),
    chatId: z.string(),
    threadId: z.string().optional(),
    filename: z.string(),
    caption: z.string(),
    messageId: z.string().optional(),
    status: z.string().optional(),
  })
  .passthrough();

export const audioGenerateReturnSchema = z
  .object({
    success: z.literal(true),
    audio: z
      .object({
        filePath: z.string(),
        mimeType: z.string(),
        text: z.string(),
        sendCommand: z.string(),
      })
      .passthrough(),
    options: looseObjectSchema,
    sent: mediaDeliveryReturnSchema.extend({ voiceNote: z.literal(true) }).optional(),
  })
  .passthrough();

const ttsJsonObjectSchema = z.record(z.string(), jsonValueSchema);

const ttsTargetSchema = z.object({
  channel: z.string().optional(),
  accountId: z.string().optional(),
  instanceId: z.string().optional(),
  chatId: z.string().optional(),
  threadId: z.string().optional(),
  canonicalChatId: z.string().optional(),
});

const ttsVoiceSettingsSchema = z.object({
  stability: z.number().optional(),
  similarityBoost: z.number().optional(),
  style: z.number().optional(),
  useSpeakerBoost: z.boolean().optional(),
  speed: z.number().optional(),
});

const ttsElevenLabsOptionsSchema = z.object({
  enableLogging: z.boolean().optional(),
  optimizeStreamingLatency: z.number().optional(),
  pronunciationDictionaryLocators: z.array(jsonValueSchema).optional(),
  seed: z.number().optional(),
  previousText: z.string().optional(),
  nextText: z.string().optional(),
  previousRequestIds: z.array(z.string()).optional(),
  nextRequestIds: z.array(z.string()).optional(),
  usePvcAsIvc: z.boolean().optional(),
  applyTextNormalization: z.enum(["auto", "on", "off"]).optional(),
  applyLanguageTextNormalization: z.boolean().optional(),
});

const ttsVoiceConfigSchema = z.object({
  provider: z.literal("elevenlabs"),
  voiceId: z.string().optional(),
  modelId: z.string(),
  lang: z.string(),
  outputFormat: z.string(),
  voiceSettings: ttsVoiceSettingsSchema.optional(),
  elevenlabs: ttsElevenLabsOptionsSchema.optional(),
});

const ttsPlaybackSchema = z.object({
  target: z.enum(["extension", "channel", "none"]),
  autoplay: z.boolean(),
  clientId: z.string().optional(),
});

const ttsRequestSchema = z.object({
  id: z.string().optional(),
  requestId: z.string().optional(),
  text: z.string(),
  agentId: z.string().optional(),
  sessionName: z.string().optional(),
  sessionKey: z.string().optional(),
  emitId: z.string().optional(),
  target: ttsTargetSchema.optional(),
  playback: ttsPlaybackSchema.optional(),
  voice: ttsVoiceConfigSchema.optional(),
  metadata: ttsJsonObjectSchema.optional(),
  createdAt: z.number().optional(),
  source: ttsJsonObjectSchema.optional(),
});

const ttsPlaybackItemSchema = z.object({
  id: z.string(),
  requestId: z.string(),
  status: z.enum(["ready", "failed"]),
  createdAt: z.number(),
  readyAt: z.number().optional(),
  failedAt: z.number().optional(),
  text: z.string(),
  textPreview: z.string(),
  agentId: z.string().optional(),
  sessionName: z.string().optional(),
  sessionKey: z.string().optional(),
  emitId: z.string().optional(),
  target: ttsTargetSchema.optional(),
  playback: ttsPlaybackSchema,
  voice: ttsVoiceConfigSchema,
  audio: z
    .object({
      id: z.string(),
      filePath: z.string(),
      filename: z.string(),
      mimeType: z.string(),
      sizeBytes: z.number(),
      provider: z.literal("elevenlabs"),
      voiceId: z.string(),
      modelId: z.string(),
      outputFormat: z.string(),
    })
    .optional(),
  error: z.string().optional(),
  metadata: ttsJsonObjectSchema.optional(),
});

export const audioTtsReturnSchema = z.object({
  ok: z.literal(true),
  topic: z.literal("ravi.tts"),
  request: ttsRequestSchema,
});

export const audioPendingReturnSchema = z.object({
  ok: z.literal(true),
  generatedAt: z.number(),
  items: z.array(ttsPlaybackItemSchema),
});

export const audioVoicesReturnSchema = z.object({
  ok: z.literal(true),
  provider: z.literal("elevenlabs"),
  generatedAt: z.number(),
  hasMore: z.boolean(),
  totalCount: z.number().optional(),
  nextPageToken: z.string().optional(),
  voices: z.array(
    z.object({
      voiceId: z.string(),
      name: z.string(),
      category: z.string().optional(),
      description: z.string().optional(),
      previewUrl: z.string().optional(),
      labels: z.record(z.string(), z.string()).optional(),
      isOwner: z.boolean().optional(),
      isLegacy: z.boolean().optional(),
      highQualityBaseModelIds: z.array(z.string()).optional(),
      verifiedLanguages: z
        .array(
          z.object({
            language: z.string().optional(),
            locale: z.string().optional(),
            accent: z.string().optional(),
            previewUrl: z.string().optional(),
          }),
        )
        .optional(),
    }),
  ),
});

export const imageGenerateReturnSchema = z.union([
  z
    .object({
      success: z.literal(true),
      artifact_id: z.string(),
      artifactId: z.string(),
      status: z.string(),
      hint: z.string(),
      autoSend: z.boolean(),
      delivery: looseObjectSchema.optional(),
      events: z.string(),
      workerPid: z.number().optional(),
      warnings: z.array(z.string()).optional(),
    })
    .passthrough(),
  z
    .object({
      success: z.literal(true),
      images: z.array(
        z
          .object({
            filePath: z.string(),
            mimeType: z.string(),
            prompt: z.string(),
            provider: z.string(),
            model: z.string(),
            artifactId: z.string(),
            sendCommand: z.string(),
          })
          .passthrough(),
      ),
      options: looseObjectSchema,
      warnings: z.array(z.string()).optional(),
      sent: z.array(mediaDeliveryReturnSchema),
    })
    .passthrough(),
]);

export const imageAtlasSplitReturnSchema = z
  .object({
    success: z.literal(true),
    artifactId: z.string(),
    artifact_id: z.string(),
    manifestPath: z.string(),
    outputDir: z.string(),
    parentArtifactId: z.string().nullable(),
    crops: z.array(looseObjectSchema),
    sent: z.array(looseObjectSchema),
  })
  .passthrough();

export const videoAnalyzeReturnSchema = z
  .object({
    success: z.literal(true),
    artifact: looseObjectSchema,
    video: z
      .object({
        source: z.string(),
        strategy: z.enum(["gemini", "subtitles"]),
        title: z.string(),
        duration: z.string(),
        summary: z.string(),
        topics: z.array(z.string()),
        transcript: z.string(),
        visualDescription: z.string(),
        subtitleLanguage: z.string().nullable().optional(),
        chapters: z.array(looseObjectSchema).optional(),
      })
      .passthrough(),
    options: looseObjectSchema,
  })
  .passthrough();

export const cliTargetReturnSchema = z
  .object({
    type: z.string(),
    id: z.string(),
  })
  .passthrough();

export const commandIssueReturnSchema = z
  .object({
    level: z.string(),
    code: z.string(),
    message: z.string(),
    id: z.string().nullable(),
    scope: z.string().nullable(),
    path: z.string().nullable(),
  })
  .passthrough();

export const commandRecordReturnSchema = z
  .object({
    id: z.string(),
    token: z.string(),
    title: z.string().nullable(),
    description: z.string().nullable(),
    argumentHint: z.string().nullable(),
    arguments: z.array(z.unknown()),
    disabled: z.boolean(),
    scope: z.string(),
    path: z.string(),
    relativePath: z.string(),
    shadowedBy: z.string().nullable(),
    shadows: z.array(z.string()),
    issues: z.array(commandIssueReturnSchema),
  })
  .passthrough();

export const commandsListReturnSchema = pagedItemsReturnSchema
  .extend({
    agent: looseObjectSchema,
    locations: looseObjectSchema,
    commands: z.array(commandRecordReturnSchema),
    issues: z.array(commandIssueReturnSchema),
  })
  .passthrough();

export const commandShowReturnSchema = z
  .object({
    agent: looseObjectSchema,
    command: commandRecordReturnSchema,
  })
  .passthrough();

export const commandValidateReturnSchema = z
  .object({
    valid: z.boolean(),
    agent: looseObjectSchema,
    total: z.number(),
    effectiveTotal: z.number(),
    errors: z.array(commandIssueReturnSchema),
    warnings: z.array(commandIssueReturnSchema),
  })
  .passthrough();

export const commandRunReturnSchema = z
  .object({
    agent: looseObjectSchema,
    command: commandRecordReturnSchema,
    metadata: looseObjectSchema,
    positionalArguments: z.array(z.unknown()),
    prompt: z.string(),
  })
  .passthrough();

export const skillRecordReturnSchema = z
  .object({
    name: z.string(),
    description: z.string().nullable(),
    path: z.string(),
    skillFilePath: z.string(),
    source: z.string(),
    pluginName: z.string().nullable(),
  })
  .passthrough();

export const skillsListReturnSchema = pagedItemsReturnSchema
  .extend({
    source: z.string(),
    skills: z.array(skillRecordReturnSchema),
  })
  .passthrough();

export const skillShowReturnSchema = z
  .object({
    skill: skillRecordReturnSchema.extend({
      content: z.string(),
    }),
    files: z.array(z.string()),
    file: z.object({ path: z.string(), content: z.string() }).optional(),
  })
  .passthrough();

export const skillsSearchReturnSchema = z
  .object({
    query: z.string(),
    total: z.number(),
    stale: z.boolean(),
    library: z
      .object({
        status: z.enum(["ok", "stale", "skipped", "error"]),
        project: z.string().nullable(),
        hint: z.string().optional(),
        error: z.object({ code: z.string(), message: z.string() }).strict().optional(),
      })
      .strict(),
    items: z.array(
      z
        .object({
          ref: z.string(),
          source: z.enum(["system", "installed", "library"]),
          scope: z.enum(["org", "project"]).nullable(),
          project: z.string().nullable(),
          name: z.string(),
          description: z.string().nullable(),
          version: z.number().nullable(),
          externalAllowed: z.boolean().optional(),
          authorized: z.boolean().optional(),
          next: z.string(),
          score: z.number(),
        })
        .strict(),
    ),
  })
  .strict();

export const libraryItemReturnSchema = z
  .object({
    ref: z.string(),
    kind: z.string(),
    scope: z.enum(["org", "project"]),
    project: z.object({ id: z.string(), slug: z.string(), name: z.string().nullable().optional() }).strict().nullable(),
    slug: z.string(),
    name: z.string(),
    description: z.string(),
    externalAllowed: z.boolean(),
    version: z.number(),
    contentHash: z.string(),
    publishedAt: z.string().nullable(),
    publishedBy: z.object({ name: z.string().nullable().optional() }).strict().nullable(),
    archived: z.boolean(),
    updatedAt: z.string().nullable(),
  })
  .strict();

export const skillsPublishReturnSchema = z
  .object({
    success: z.literal(true),
    ref: z.string(),
    version: z.number(),
    contentHash: z.string(),
    unchanged: z.boolean(),
    item: libraryItemReturnSchema,
  })
  .strict();

const libraryAuthorReturnSchema = z
  .object({ name: z.string().nullable(), agentId: z.string().nullable(), self: z.boolean() })
  .strict();

/** A Library item from the proposal routes: `version` is null while nothing is published. */
const libraryProposalItemReturnSchema = libraryItemReturnSchema.extend({
  version: z.number().nullable(),
  contentHash: z.string().nullable(),
});

export const libraryProposalReturnSchema = z
  .object({
    ref: z.string(),
    number: z.number(),
    status: z.enum(["draft", "proposed", "published", "superseded", "rejected", "withdrawn"]),
    round: z.number(),
    baseVersion: z.number(),
    currentVersion: z.number(),
    stale: z.boolean(),
    publishedVersion: z.number().nullable(),
    name: z.string(),
    description: z.string(),
    externalAllowed: z.boolean(),
    note: z.string().nullable(),
    contentHash: z.string(),
    fileCount: z.number(),
    totalBytes: z.number(),
    author: libraryAuthorReturnSchema,
    createdAt: z.string().nullable(),
    updatedAt: z.string().nullable(),
    proposedAt: z.string().nullable(),
    decidedAt: z.string().nullable(),
    decidedBy: z.object({ name: z.string().nullable() }).strict().nullable(),
    decisionReason: z.string().nullable(),
    openComments: z.number(),
    reviewUrl: z.string().nullable(),
    can: z
      .object({
        edit: z.boolean(),
        submit: z.boolean(),
        withdraw: z.boolean(),
        publish: z.boolean(),
        reject: z.boolean(),
      })
      .strict(),
  })
  .strict();

export const skillsProposeReturnSchema = z
  .object({
    success: z.literal(true),
    ref: z.string(),
    number: z.number(),
    status: libraryProposalReturnSchema.shape.status,
    round: z.number(),
    baseVersion: z.number(),
    currentVersion: z.number(),
    stale: z.boolean(),
    created: z.boolean(),
    next: z.string(),
    proposal: libraryProposalReturnSchema,
  })
  .strict();

export const skillsProposalsReturnSchema = z
  .object({
    ref: z.string().nullable(),
    project: z.string().nullable(),
    state: z.enum(["open", "closed", "all"]),
    mine: z.boolean(),
    total: z.number(),
    item: libraryProposalItemReturnSchema.nullable(),
    proposals: z.array(libraryProposalReturnSchema.extend({ next: z.string() })),
  })
  .strict();

const libraryProposalFileReturnSchema = z.object({ path: z.string(), bytes: z.number(), sha256: z.string() }).strict();

export const skillsProposalReturnSchema = z
  .object({
    ref: z.string(),
    number: z.number(),
    item: libraryProposalItemReturnSchema,
    proposal: libraryProposalReturnSchema,
    files: z.array(libraryProposalFileReturnSchema.extend({ content: z.string().optional() })),
    base: z
      .object({ number: z.number(), files: z.array(libraryProposalFileReturnSchema) })
      .strict()
      .nullable(),
    comments: z.array(
      z
        .object({
          id: z.string(),
          parentId: z.string().nullable(),
          path: z.string().nullable(),
          line: z.number().nullable(),
          round: z.number(),
          outdated: z.boolean(),
          body: z.string(),
          author: libraryAuthorReturnSchema,
          createdAt: z.string().nullable(),
          resolvedAt: z.string().nullable(),
          resolvedBy: z.object({ name: z.string().nullable() }).strict().nullable(),
          can: z.object({ resolve: z.boolean() }).strict(),
        })
        .strict(),
    ),
    contentsVisible: z.boolean(),
  })
  .strict();

const libraryItemPinReturnSchema = z
  .object({
    id: z.string(),
    installation: z.object({ id: z.string(), name: z.string().nullable() }).strict(),
    agent: z
      .object({ id: z.string(), name: z.string().nullable(), project: z.string().nullable(), reported: z.boolean() })
      .strict(),
    pinnedBy: z.object({ name: z.string().nullable() }).strict().nullable(),
    createdAt: z.string().nullable(),
  })
  .strict();

export const skillsPinReturnSchema = z
  .object({
    success: z.literal(true),
    ref: z.string(),
    agent: z.string(),
    created: z.boolean(),
    pin: libraryItemPinReturnSchema,
    local: z
      .object({
        pinned: z.boolean(),
        refreshed: z.boolean(),
        revision: z.string().nullable(),
        skill: z.string().nullable(),
      })
      .strict(),
  })
  .strict();

export const skillsUnpinReturnSchema = z
  .object({
    success: z.literal(true),
    ref: z.string(),
    agent: z.string(),
    removed: z.boolean(),
    local: z.object({ pinned: z.boolean(), refreshed: z.boolean(), revision: z.string().nullable() }).strict(),
  })
  .strict();

const libraryPinUnavailableReturnSchema = z.object({ agentId: z.string(), ref: z.string(), code: z.string() }).strict();

/** `ravi skills pins` (this installation's pins) or `ravi skills pins <ref>` (where an item is pinned). */
export const skillsPinsReturnSchema = z.union([
  z
    .object({
      installation: z.object({ id: z.string().nullable(), name: z.string().nullable() }).strict(),
      revision: z.string().nullable(),
      syncedAt: z.string().nullable(),
      stale: z.boolean(),
      hint: z.string().optional(),
      error: z.object({ code: z.string(), message: z.string() }).strict().optional(),
      agent: z.string().nullable(),
      total: z.number(),
      pins: z.array(
        z
          .object({
            agent: z.string(),
            ref: z.string(),
            id: z.string(),
            skill: z.string(),
            name: z.string(),
            description: z.string(),
            version: z.number(),
            externalAllowed: z.boolean(),
          })
          .strict(),
      ),
      unavailable: z.array(libraryPinUnavailableReturnSchema),
    })
    .strict(),
  z
    .object({
      ref: z.string(),
      installationId: z.string(),
      pins: z.array(libraryItemPinReturnSchema),
      can: z.object({ pin: z.boolean() }).strict(),
    })
    .strict(),
]);

export const skillsInstallReturnSchema = z
  .object({
    success: z.literal(true),
    source: z.string(),
    installed: z.array(skillRecordReturnSchema),
    codexSynced: z.array(z.string()),
  })
  .passthrough();

export const skillsSyncReturnSchema = z
  .object({
    success: z.literal(true),
    codexSynced: z.array(z.string()),
    total: z.number(),
  })
  .passthrough();

export const skillGrantRecordReturnSchema = z
  .object({
    agentId: z.string(),
    skillName: z.string(),
    note: z.string().optional(),
    grantedAt: z.number(),
  })
  .strict();

export const skillGrantMutationReturnSchema = z
  .object({
    success: z.boolean(),
    agentId: z.string(),
    skillName: z.string(),
    grant: skillGrantRecordReturnSchema.optional(),
  })
  .strict();

export const skillGrantWhoReturnSchema = z
  .object({
    // Filled with the positional skill argument; omitted for --agent / no-filter scopes.
    skillName: z.string().optional(),
    total: z.number(),
    grants: z.array(skillGrantRecordReturnSchema),
  })
  .strict();

export const skillGrantBatchReturnSchema = z
  .object({
    op: z.enum(["grant", "revoke"]),
    dryRun: z.boolean(),
    agentsTargeted: z.number(),
    skillsTargeted: z.number(),
    pairsAffected: z.number(),
    pairsSkipped: z.number(),
    errors: z.array(z.object({ agentId: z.string(), skillName: z.string(), error: z.string() }).strict()),
    sampleAgents: z.array(z.string()),
    sampleSkills: z.array(z.string()),
  })
  .strict();

export const skillInspectReturnSchema = z
  .object({
    agentId: z.string(),
    hasConfiguration: z.boolean(),
    allowlist: z.array(z.string()),
    libraryGrants: z.array(z.string()).optional().default([]),
    provenance: z
      .object({
        baseline: z.array(z.string()),
        fromCapabilities: z.array(z.string()),
        fromGrants: z.array(z.string()),
        // Skills pinned on the agent; the resolver always returns the list (empty when none).
        fromPins: z.array(z.string()),
      })
      .strict(),
  })
  .strict();

export const specsListReturnSchema = pagedItemsReturnSchema
  .extend({
    specs: z.array(looseObjectSchema),
  })
  .passthrough();

export const specContextReturnSchema = z
  .object({
    context: looseObjectSchema,
  })
  .passthrough();

export const specCreateReturnSchema = z
  .object({
    status: z.literal("created"),
    spec: looseObjectSchema,
    createdFiles: z.array(z.string()),
    missingAncestors: z.array(looseObjectSchema),
  })
  .passthrough();

export const specsSyncReturnSchema = z
  .object({
    status: z.literal("synced"),
    total: z.number(),
    rootPath: z.string(),
  })
  .passthrough();

export const taskRecordReturnSchema = looseObjectSchema;
export const taskEventReturnSchema = looseObjectSchema;
export const taskProfileReturnSchema = looseObjectSchema;
export const taskAutomationReturnSchema = looseObjectSchema;

export const taskCreateReturnSchema = z
  .object({
    task: taskRecordReturnSchema,
    taskProfile: taskProfileReturnSchema,
    event: taskEventReturnSchema,
    relatedEvents: z.array(taskEventReturnSchema),
    parentTaskId: z.string().nullable(),
    readiness: looseObjectSchema,
    dependencies: z.array(looseObjectSchema),
    dependents: z.array(looseObjectSchema),
    launchPlan: looseObjectOrNullSchema,
  })
  .passthrough();

export const taskListReturnSchema = z
  .object({
    total: z.number(),
    archiveMode: z.string(),
    limit: z.number().nullable(),
    page: looseObjectSchema,
    filters: looseObjectSchema,
    items: z.array(taskRecordReturnSchema),
    tasks: z.array(taskRecordReturnSchema),
  })
  .passthrough();

export const taskShowReturnSchema = z
  .object({
    task: taskRecordReturnSchema,
    events: z.array(taskEventReturnSchema),
    comments: z.array(looseObjectSchema),
    historyLimit: z.number().nullable(),
    readiness: looseObjectSchema,
    dependencies: z.array(looseObjectSchema),
    dependents: z.array(looseObjectSchema),
    launchPlan: looseObjectOrNullSchema,
  })
  .passthrough();

export const taskMutationReturnSchema = z
  .object({
    task: taskRecordReturnSchema,
    event: taskEventReturnSchema,
  })
  .passthrough();

export const taskCommentReturnSchema = taskMutationReturnSchema
  .extend({
    comment: looseObjectSchema,
  })
  .passthrough();

const taskDecisionAttentionItemReturnSchema = z.object({
  id: z.string(),
  key: z.string(),
  ask: z.string(),
  ownerType: z.enum(["human", "agent", "unassigned"]),
  ownerId: z.string().nullable(),
  askedBy: z.string().nullable(),
  askedAt: z.number(),
  blocks: z.boolean(),
  ageSeconds: z.number(),
});

const taskDecisionAttentionEntryReturnSchema = z.object({
  taskId: z.string(),
  taskTitle: z.string(),
  taskStatus: z.string(),
  taskPriority: z.string(),
  assigneeAgentId: z.string().nullable(),
  assigneeSessionName: z.string().nullable(),
  parked: z.boolean(),
  waitingFor: z.enum(["human", "agent", "unassigned"]),
  ageSeconds: z.number(),
  decisionCount: z.number(),
  decisions: z.array(taskDecisionAttentionItemReturnSchema),
});

export const taskDecisionAttentionReturnSchema = z.object({
  kind: z.literal("task.decision.attention"),
  generatedAt: z.number(),
  total: z.number(),
  parkedCount: z.number(),
  decisionCount: z.number(),
  filters: z.object({
    agentId: z.string().optional(),
    ownerType: z.enum(["human", "agent", "unassigned"]).optional(),
    taskId: z.string().optional(),
  }),
  entries: z.array(taskDecisionAttentionEntryReturnSchema),
});

export const taskDispatchReturnSchema = z
  .object({
    mode: z.string(),
    task: taskRecordReturnSchema,
    event: taskEventReturnSchema,
    readiness: looseObjectSchema.optional(),
  })
  .passthrough();

export const taskDependencyListReturnSchema = z
  .object({
    taskId: z.string(),
    total: z.number(),
    pagination: offsetPaginationReturnSchema,
    readiness: looseObjectSchema,
    launchPlan: looseObjectOrNullSchema,
    items: z.array(looseObjectSchema),
    dependencies: z.array(looseObjectSchema),
    dependents: z.array(looseObjectSchema),
  })
  .passthrough();

export const taskProfilesListReturnSchema = pagedItemsReturnSchema
  .extend({
    profiles: z.array(taskProfileReturnSchema),
  })
  .passthrough();

export const taskProfilePreviewReturnSchema = z
  .object({
    profile: taskProfileReturnSchema,
    rendered: looseObjectSchema,
  })
  .passthrough();

export const taskProfilesValidateReturnSchema = z
  .object({
    valid: z.boolean(),
    results: z.array(looseObjectSchema),
  })
  .passthrough();

export const taskProfileInitReturnSchema = z
  .object({
    sourceKind: z.string(),
    profileDir: z.string(),
    manifestPath: z.string(),
  })
  .passthrough();

export const meetingProfileReturnSchema = z
  .object({
    id: z.string(),
    version: z.string(),
    label: z.string(),
    sourceKind: z.string(),
    source: z.string(),
    provider: z.string(),
    chrome: z
      .object({
        profileDir: z.string().nullable(),
        browserChannel: z.string().nullable(),
      })
      .strict(),
    voice: z
      .object({
        runtime: z.string(),
      })
      .strict(),
    live: z
      .object({
        enabled: z.boolean(),
        agentId: z.string().nullable(),
        contextChars: z.number(),
        includeSessionContext: z.boolean(),
        initialPromptChars: z.number(),
        initialPromptDelay: z.string().nullable(),
        tools: z.array(z.string()),
      })
      .strict(),
    defaults: z
      .object({
        name: z.string().optional(),
        out: z.string().optional(),
        duration: z.string().optional(),
        maxDuration: z.string().optional(),
        emptyGrace: z.string().optional(),
        capture: z.string().optional(),
      })
      .strict(),
  })
  .strict();

const meetingOffsetPaginationReturnSchema = z
  .object({
    limit: z.number(),
    offset: z.number(),
    returned: z.number(),
    total: z.number(),
    hasMore: z.boolean(),
    nextOffset: z.number().nullable(),
    nextCommand: z.string().nullable(),
  })
  .strict();

export const meetingProfilesListReturnSchema = z
  .object({
    total: z.number(),
    pagination: meetingOffsetPaginationReturnSchema,
    items: z.array(meetingProfileReturnSchema),
    profiles: z.array(meetingProfileReturnSchema),
  })
  .strict();

export const meetingProfileInitReturnSchema = z
  .object({
    sourceKind: z.string(),
    profileDir: z.string(),
    profilePath: z.string(),
  })
  .strict();

export const meetingProfilesValidateReturnSchema = z
  .object({
    valid: z.boolean(),
    results: z.array(
      z
        .object({
          id: z.string(),
          sourceKind: z.string(),
          source: z.string(),
          valid: z.boolean(),
          error: z.string().optional(),
        })
        .strict(),
    ),
  })
  .strict();

export const meetingVoiceRuntimeCandidateReturnSchema = z
  .object({
    id: z.string(),
    label: z.string(),
    availability: z.string(),
    kind: z.string(),
    defaultModel: z.string().optional(),
    providerRuntime: z.string().optional(),
    docsUrl: z.string(),
    strengths: z.array(z.string()),
    constraints: z.array(z.string()),
  })
  .strict();

export const meetingVoiceRuntimesReturnSchema = z
  .object({
    defaultRuntimeId: z.string(),
    recommendation: z.string(),
    candidates: z.array(meetingVoiceRuntimeCandidateReturnSchema),
  })
  .strict();

export const taskAutomationsListReturnSchema = pagedItemsReturnSchema
  .extend({
    filters: looseObjectSchema,
    automations: z.array(taskAutomationReturnSchema),
  })
  .passthrough();

export const taskAutomationShowReturnSchema = z
  .object({
    automation: taskAutomationReturnSchema,
    runs: z.array(looseObjectSchema),
  })
  .passthrough();

export const taskAutomationMutationReturnSchema = changedEntityReturnSchema
  .extend({
    target: cliTargetReturnSchema,
    automation: taskAutomationReturnSchema,
  })
  .passthrough();

export const threadReturnSchema = looseObjectSchema;

export const threadActionReturnSchema = z
  .object({
    action: z.string(),
    thread: threadReturnSchema,
  })
  .passthrough();

export const threadListReturnSchema = z
  .object({
    action: z.literal("list"),
    items: z.array(threadReturnSchema),
    pagination: offsetPaginationReturnSchema,
  })
  .passthrough();

export const threadShowReturnSchema = threadActionReturnSchema
  .extend({
    entries: z.array(looseObjectSchema),
    links: z.array(looseObjectSchema),
  })
  .passthrough();

export const threadEntryReturnSchema = threadActionReturnSchema
  .extend({
    entry: looseObjectSchema,
  })
  .passthrough();

export const threadLinkReturnSchema = threadActionReturnSchema
  .extend({
    link: looseObjectSchema,
  })
  .passthrough();

export const threadEntriesReturnSchema = threadActionReturnSchema
  .extend({
    entries: z.array(looseObjectSchema),
  })
  .passthrough();

export const threadBriefReturnSchema = threadActionReturnSchema
  .extend({
    brief: looseObjectSchema,
  })
  .passthrough();

export const workflowSpecReturnSchema = looseObjectSchema;
export const workflowRunDetailsReturnSchema = looseObjectSchema;

export const workflowSpecsListReturnSchema = pagedItemsReturnSchema
  .extend({
    specs: z.array(workflowSpecReturnSchema),
  })
  .passthrough();

export const workflowRunsListReturnSchema = pagedItemsReturnSchema
  .extend({
    runs: z.array(looseObjectSchema),
  })
  .passthrough();

export const workflowRunMutationReturnSchema = z
  .object({
    details: workflowRunDetailsReturnSchema,
  })
  .passthrough();

export const workflowTaskCreateReturnSchema = z
  .object({
    task: taskRecordReturnSchema,
    workflow: looseObjectOrNullSchema,
  })
  .passthrough();

export const projectDetailsReturnSchema = looseObjectSchema;
export const projectResourceReturnSchema = looseObjectSchema;

export const projectInitReturnSchema = z
  .object({
    details: projectDetailsReturnSchema,
    workflows: z.array(looseObjectSchema),
  })
  .passthrough();

export const projectsListReturnSchema = pagedItemsReturnSchema
  .extend({
    filters: looseObjectSchema,
    projects: z.array(looseObjectSchema),
  })
  .passthrough();

export const projectsNextReturnSchema = z
  .object({
    total: z.number(),
    filters: looseObjectSchema,
    projects: z.array(looseObjectSchema),
  })
  .passthrough();

export const projectWorkflowOperationReturnSchema = z
  .object({
    details: projectDetailsReturnSchema,
    workflow: looseObjectSchema,
  })
  .passthrough();

export const projectTaskOperationReturnSchema = z
  .object({
    details: projectDetailsReturnSchema,
    workflow: looseObjectSchema,
    defaults: looseObjectSchema,
  })
  .passthrough();

export const projectResourcesListReturnSchema = pagedItemsReturnSchema
  .extend({
    resources: z.array(projectResourceReturnSchema),
  })
  .passthrough();

export const projectResourcesImportReturnSchema = z
  .object({
    total: z.number(),
    resources: z.array(projectResourceReturnSchema),
  })
  .passthrough();

export const projectFixturesSeedReturnSchema = z
  .object({
    total: z.number(),
    fixtures: z.array(looseObjectSchema),
  })
  .passthrough();

export const managedRuntimeMemberReturnSchema = z
  .object({
    name: z.string(),
    managed: z.boolean(),
    online: z.boolean(),
    status: z.string(),
    pid: z.number().nullable(),
    bundlePath: z.string().nullable(),
    cwd: z.string().nullable(),
    runningVersion: z.string().nullable(),
    diskVersion: z.string().nullable(),
    startedAt: z.number().nullable(),
    stale: z.boolean(),
    codeStale: z.boolean(),
    envStale: z.boolean(),
    identityVerified: z.boolean(),
    warnings: z.array(z.string()),
    matchesCli: z.boolean().nullable(),
  })
  .strict();

export const managedRuntimeIdentityReturnSchema = z
  .object({
    alignment: z.enum(["aligned", "drifted", "unknown", "not_running"]),
    cli: z
      .object({
        bundlePath: z.string().nullable(),
        cwd: z.string().nullable(),
        version: z.string().nullable(),
      })
      .strict(),
    daemon: managedRuntimeMemberReturnSchema,
    channels: managedRuntimeMemberReturnSchema,
  })
  .strict();

export const daemonStatusReturnSchema = z
  .object({
    pm2Available: z.boolean(),
    processName: z.string(),
    ravi: looseObjectSchema,
    infrastructure: looseObjectSchema,
    runtime: managedRuntimeIdentityReturnSchema,
    warnings: z.array(z.string()),
    processes: z.array(looseObjectSchema),
  })
  .passthrough();

export const daemonMutationReturnSchema = z
  .object({
    action: z.string(),
    changed: z.boolean(),
  })
  .passthrough();

export const daemonUpdateReturnSchema = z
  .object({
    action: z.literal("update"),
    changed: z.literal(true),
    success: z.literal(true),
    mode: z.literal("handoff"),
    package: z.string(),
    requested: z.string(),
    runId: z.string(),
    logPath: z.string(),
    resultPath: z.string(),
    message: z.string(),
    origin: z.object({ sessionName: z.string() }),
  })
  .strict();

export const daemonLogsReturnSchema = z
  .object({
    action: z.string(),
  })
  .passthrough();

export const daemonEnvReturnSchema = z
  .object({
    action: z.literal("env"),
    path: z.string(),
    existedBefore: z.boolean(),
    created: z.boolean(),
    openedEditor: z.boolean(),
  })
  .passthrough();

export const daemonInitAdminKeyReturnSchema = z
  .object({
    action: z.literal("init-admin-key"),
    changed: z.boolean(),
  })
  .passthrough();

export const runtimeCredentialsListReturnSchema = z
  .object({
    total: z.number(),
    pagination: offsetPaginationReturnSchema,
    credentials: z.array(looseObjectSchema),
    providerHealth: z.array(looseObjectSchema),
  })
  .passthrough();

export const runtimeCredentialEnvelopeReturnSchema = z
  .object({
    credential: looseObjectSchema,
  })
  .passthrough();

const runtimeCredentialRenamedBindingSchema = z
  .object({
    id: z.string(),
    sourceKind: z.string(),
    targetKind: z.string(),
    targetName: z.string(),
    secretRef: z.string(),
    sourceHint: z.string().nullable(),
    sensitive: z.boolean(),
    remoteForward: z.boolean(),
  })
  .strict();

const runtimeCredentialRenamedCredentialSchema = z
  .object({
    id: z.string(),
    label: z.string(),
    runtimeProvider: z.string(),
    upstreamProvider: z.string().nullable(),
    modelAllowlist: z.array(z.string()),
    modelDenylist: z.array(z.string()),
    agentAllowlist: z.array(z.string()),
    taskProfileAllowlist: z.array(z.string()),
    priority: z.number(),
    weight: z.number().nullable(),
    enabled: z.boolean(),
    status: z.string(),
    authMethod: z.string().nullable(),
    sourceKind: z.string().nullable(),
    strategyHint: z.string().nullable(),
    sessionCompatibilityKey: z.string().nullable(),
    authProfileRef: z.string().nullable(),
    fingerprint: z.string(),
    sensitiveEnvKeys: z.array(z.string()),
    remoteForwardEnvKeys: z.array(z.string()),
    lastErrorCode: z.string().nullable(),
    lastErrorReason: z.string().nullable(),
    lastErrorMessageRedacted: z.string().nullable(),
    resetAt: z.number().nullable(),
    notes: z.string().nullable(),
    createdAt: z.number(),
    updatedAt: z.number(),
    bindings: z.array(runtimeCredentialRenamedBindingSchema),
  })
  .strict();

export const runtimeCredentialRenameReturnSchema = z
  .object({
    executed: z.boolean(),
    rename: z
      .object({
        credentialId: z.string(),
        runtimeProvider: z.string(),
        previousLabel: z.string(),
        label: z.string(),
        changed: z.boolean(),
      })
      .strict(),
    notices: z.array(z.string()),
    credential: runtimeCredentialRenamedCredentialSchema,
  })
  .strict();

export const runtimeCredentialStatusReturnSchema = z
  .object({
    credential: looseObjectSchema,
    health: looseObjectOrNullSchema,
  })
  .passthrough();

// One credential's account as the provider reports it (runtime credentials usage).
// A probe that could not read the provider, or got an answer it does not know,
// carries `error`, never zero usage.
export const runtimeCredentialLiveStatusReturnSchema = z
  .object({
    credentialId: z.string(),
    label: z.string(),
    provider: z.string(),
    source: z.literal("provider-live"),
    checkedAt: z.number(),
    account: z.object({ type: z.string().nullable(), email: z.string().nullable() }).strict().nullable(),
    plan: z.string().nullable(),
    windows: z.array(
      z
        .object({
          name: z.string(),
          usedPercent: z.number().nullable(),
          windowMinutes: z.number().nullable(),
          resetAt: z.number().nullable(),
        })
        .strict(),
    ),
    usageAllowed: z.boolean().nullable(),
    limitReached: z.string().nullable(),
    credits: z
      .object({ hasCredits: z.boolean(), unlimited: z.boolean(), balance: z.string().nullable() })
      .strict()
      .nullable(),
    error: z
      .object({
        code: z.enum([
          "unsupported",
          "disabled",
          "secret_unavailable",
          "provider_rate_limited",
          "provider_auth_rejected",
          "provider_error",
          "unknown_shape",
          "timeout",
        ]),
        message: z.string(),
        retryable: z.boolean(),
        retryAfterMs: z.number().nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict();

// status without an id returns the pool listing, while status <id> returns
// one credential and its health. reset-health retains the single-item schema.
export const runtimeCredentialsStatusReturnSchema = runtimeCredentialStatusReturnSchema
  .partial()
  .extend(runtimeCredentialsListReturnSchema.partial().shape)
  .refine(
    (value) =>
      runtimeCredentialStatusReturnSchema.safeParse(value).success ||
      runtimeCredentialsListReturnSchema.safeParse(value).success,
    "Expected a credential with health or a complete credential-pool listing",
  );

// runtime credentials usage: one entry per credential read (disabled ones as
// `disabled`, without a provider call); `truncated` when the pool has more
// credentials than one call reads.
export const runtimeCredentialsUsageReturnSchema = z
  .object({
    total: z.number(),
    truncated: z.boolean(),
    usage: z.array(runtimeCredentialLiveStatusReturnSchema),
  })
  .strict();

export const runtimeCredentialRefreshReturnSchema = z
  .object({
    refreshed: z.array(looseObjectSchema),
  })
  .passthrough();

export const runtimeCredentialSelectReturnSchema = z
  .object({
    selected: looseObjectOrNullSchema,
    candidates: z.array(looseObjectSchema),
    rejected: z.array(looseObjectSchema),
  })
  .passthrough();

export const runtimeCredentialClassifyReturnSchema = z
  .object({
    signal: looseObjectSchema,
    pressure: looseObjectSchema,
  })
  .passthrough();

export const runtimeEnvEntryReturnSchema = z
  .object({
    key: z.string(),
    present: z.boolean(),
    processPresent: z.boolean(),
    origin: z.enum(["file", "process", "file+process", "absent"]),
    secret: z.boolean(),
    redacted: z.boolean(),
    value: z.string().nullable(),
    path: z.string(),
  })
  .strict();

export const runtimeEnvMutationReturnSchema = runtimeEnvEntryReturnSchema
  .extend({
    action: z.enum(["set", "unset"]),
    daemonReloadRequired: z.boolean(),
    warnings: z.array(z.string()).optional(),
  })
  .strict();

const runtimeProviderLoginObjectSchema = z
  .object({
    id: z.string(),
    provider: z.enum(["codex", "grok"]),
    status: z.enum(["pending", "authorized", "failed", "cancelled"]),
    verificationUrl: z.string().nullable(),
    userCode: z.string().nullable(),
    home: z.string(),
    pid: z.number().nullable(),
    command: z.string(),
    startedAt: z.string(),
    updatedAt: z.string(),
    expiresAt: z.string(),
    replacedLoginId: z.string().optional(),
    error: z.string().optional(),
  })
  .strict();

const runtimeProviderCredentialBindingSchema = z
  .object({
    id: z.string(),
    sourceKind: z.string(),
    targetKind: z.string(),
    targetName: z.string(),
    secretRef: z.string(),
    sourceHint: z.string().nullable(),
    sensitive: z.boolean(),
    remoteForward: z.boolean(),
  })
  .strict();

const runtimeProviderCredentialSchema = z
  .object({
    id: z.string(),
    label: z.string(),
    runtimeProvider: z.string(),
    upstreamProvider: z.string().nullable(),
    modelAllowlist: z.array(z.string()),
    modelDenylist: z.array(z.string()),
    agentAllowlist: z.array(z.string()),
    taskProfileAllowlist: z.array(z.string()),
    priority: z.number(),
    weight: z.number().nullable(),
    enabled: z.boolean(),
    status: z.string(),
    authMethod: z.string().nullable(),
    sourceKind: z.string().nullable(),
    strategyHint: z.string().nullable(),
    sessionCompatibilityKey: z.string().nullable(),
    authProfileRef: z.string().nullable(),
    fingerprint: z.string(),
    sensitiveEnvKeys: z.array(z.string()),
    remoteForwardEnvKeys: z.array(z.string()),
    lastErrorCode: z.string().nullable(),
    lastErrorReason: z.string().nullable(),
    lastErrorMessageRedacted: z.string().nullable(),
    resetAt: z.number().nullable(),
    notes: z.string().nullable(),
    createdAt: z.number(),
    updatedAt: z.number(),
    bindings: z.array(runtimeProviderCredentialBindingSchema),
  })
  .strict();

const runtimeProviderAgentResultSchema = z
  .object({
    id: z.string(),
    provider: z.string(),
    changed: z.boolean(),
  })
  .strict();

export const runtimeProviderLoginReturnSchema = z
  .object({
    login: runtimeProviderLoginObjectSchema,
  })
  .strict();

export const runtimeProviderConfigureReturnSchema = z
  .object({
    env: runtimeEnvMutationReturnSchema,
    credential: runtimeProviderCredentialSchema,
    credentialCreated: z.boolean(),
    agents: z.array(runtimeProviderAgentResultSchema),
  })
  .strict();

export const runtimeProviderLoginCompleteReturnSchema = z
  .object({
    login: runtimeProviderLoginObjectSchema,
    credential: runtimeProviderCredentialSchema,
    credentialCreated: z.boolean(),
    agents: z.array(runtimeProviderAgentResultSchema),
  })
  .strict();

export const triggerTopicsReturnSchema = z
  .object({
    topics: z.array(looseObjectSchema),
  })
  .passthrough();

export const triggerListReturnSchema = pagedItemsReturnSchema.extend({
  triggers: z.array(looseObjectSchema),
});

export const triggerShowReturnSchema = z
  .object({
    trigger: looseObjectSchema,
  })
  .passthrough();

export const triggerMutationReturnSchema = z
  .object({
    status: z.string(),
    target: commandTargetSchema,
    changedCount: z.number(),
    trigger: looseObjectOrNullSchema,
  })
  .passthrough();

export const cronListReturnSchema = pagedItemsReturnSchema.extend({
  jobs: z.array(looseObjectSchema),
});

export const cronShowReturnSchema = z
  .object({
    job: looseObjectSchema,
  })
  .passthrough();

export const cronMutationReturnSchema = z
  .object({
    status: z.string(),
    target: commandTargetSchema,
    changedCount: z.number(),
    job: looseObjectOrNullSchema,
    warnings: z.array(z.string()).optional(),
  })
  .passthrough();

export const cronFailureAckReturnSchema = z.object({
  status: z.literal("acknowledged"),
  target: z.object({ type: z.literal("cron"), id: z.string() }),
  changedCount: z.number(),
  pending: z.number(),
  denied: z.number(),
  jobs: z.array(
    z.object({
      jobId: z.string(),
      name: z.string().nullable(),
      ownerAgentId: z.string().nullable(),
      runs: z.number(),
      oldestAt: z.string(),
      newestAt: z.string(),
    }),
  ),
});

export const watchConnectorsReturnSchema = z
  .object({
    total: z.number(),
    connectors: z.array(looseObjectSchema),
    items: z.array(looseObjectSchema),
  })
  .passthrough();

export const watchCreateReturnSchema = z
  .object({
    status: z.string(),
    watch: looseObjectSchema,
    capabilities: looseObjectSchema,
    next: looseObjectSchema,
  })
  .passthrough();

export const watchListReturnSchema = pagedItemsReturnSchema.extend({
  watches: z.array(looseObjectSchema),
});

export const watchShowReturnSchema = z
  .object({
    watch: looseObjectSchema,
  })
  .passthrough();

export const watchMutationReturnSchema = z
  .object({
    status: z.string(),
    watch: looseObjectSchema,
  })
  .passthrough();

export const watchRemoveReturnSchema = z
  .object({
    deleted: z.boolean(),
    id: z.string(),
  })
  .passthrough();

export const watchEventsReturnSchema = z
  .object({
    watchId: z.string(),
    eventTypes: z.array(z.string()),
    subjects: z.array(z.string()),
  })
  .passthrough();

export const watchTriggerReturnSchema = z
  .object({
    status: z.string(),
    watch: looseObjectSchema,
    trigger: looseObjectSchema,
  })
  .passthrough();

export const hookListReturnSchema = pagedItemsReturnSchema.extend({
  hooks: z.array(looseObjectSchema),
});

export const hookShowReturnSchema = z
  .object({
    hook: looseObjectSchema,
  })
  .passthrough();

export const hookMutationReturnSchema = z
  .object({
    status: z.string(),
    target: commandTargetSchema,
    changedCount: z.number(),
    hook: looseObjectSchema,
  })
  .passthrough();

export const hookTestReturnSchema = looseObjectSchema;

export const agentRecordReturnSchema = looseObjectSchema;

const runtimeCapabilityReturnSchema = z.object({
  permission: z.string().optional(),
  objectType: z.string().optional(),
  objectId: z.string().optional(),
  source: z.string().optional(),
});

const agentRuntimePermissionsConfigReturnSchema = z
  .object({
    profile: z.enum(["bootstrap", "chat-only", "explicit-only", "full-access"]).optional(),
    capabilities: z.array(z.union([z.string(), runtimeCapabilityReturnSchema])).optional(),
  })
  .nullable();

const agentHeartbeatReturnSchema = z
  .object({
    enabled: z.boolean(),
    intervalMs: z.number(),
    model: z.string().optional(),
    accountId: z.string().optional(),
    activeStart: z.string().optional(),
    activeEnd: z.string().optional(),
    lastRunAt: z.number().optional(),
  })
  .strict();

const agentTagBindingReturnSchema = z
  .object({
    id: z.string(),
    tagId: z.string(),
    tagSlug: z.string(),
    assetType: z.enum(TAG_ASSET_TYPES),
    assetId: z.string(),
    metadata: jsonObjectSchema.optional(),
    source: z.string(),
    createdBy: z.string().optional(),
    updatedBy: z.string().optional(),
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .strict();

export const agentJsonSummaryReturnSchema = z
  .object({
    id: z.string(),
    name: z.string().optional(),
    cwd: z.string(),
    model: z.string().optional(),
    effort: z.enum(RUNTIME_EFFORT_LEVELS).optional(),
    provider: z.string().optional(),
    modelPresetId: z.string().nullable(),
    dmScope: z.enum(["main", "per-peer", "per-channel-peer", "per-account-channel-peer"]).optional(),
    systemPromptAppend: z.string().optional(),
    debounceMs: z.number().optional(),
    groupDebounceMs: z.number().optional(),
    matrixAccount: z.string().optional(),
    heartbeat: agentHeartbeatReturnSchema.optional(),
    settingSources: z.array(z.enum(["user", "project"])).optional(),
    memoryModel: z.string().optional(),
    specMode: z.boolean().optional(),
    contactScope: z.string().optional(),
    allowedSessions: z.array(z.string()).optional(),
    mode: z.enum(["active", "sentinel"]).optional(),
    remote: z.string().optional(),
    remoteUser: z.string().optional(),
    defaults: jsonObjectSchema.nullable().optional(),
    isDefault: z.boolean(),
    effectiveProvider: z.string(),
    providerSource: z.string(),
    effectiveModel: z.string().nullable(),
    modelSource: z
      .enum(["agent_preset", "agent_default", "global_default", "env_fallback", "runtime_default"])
      .nullable(),
    modelPresetVersion: z.number().nullable(),
    modelError: z.string().nullable(),
    tags: z.array(agentTagBindingReturnSchema),
  })
  .strict();

export const agentsListReturnSchema = z
  .object({
    total: z.number(),
    pagination: strictCliOffsetPaginationSchema.strict(),
    defaultAgent: z.string(),
    filters: z
      .object({
        tag: z.string().nullable(),
      })
      .strict(),
    items: z.array(agentJsonSummaryReturnSchema),
    agents: z.array(agentJsonSummaryReturnSchema),
  })
  .strict();

/** What the Library side knows of a local agent: its directory listing and description, requests, and origin. */
const agentLibraryStateReturnSchema = z
  .object({
    description: z.string().nullable(),
    listed: z.boolean(),
    acceptsRequests: z.boolean(),
    origin: z.object({ ref: z.string(), version: z.number(), installedAt: z.number().nullable() }).strict().nullable(),
  })
  .strict();

const agentLocalShowReturnSchema = z
  .object({
    agent: agentJsonSummaryReturnSchema,
    runtimePermissions: agentRuntimePermissionsConfigReturnSchema,
    permissionsCommand: z.string(),
    library: agentLibraryStateReturnSchema.optional(),
  })
  .strict();

export const agentCreateReturnSchema = z
  .object({
    action: z.literal("create"),
    changed: z.boolean(),
    agent: agentRecordReturnSchema,
    runtimeTarget: looseObjectSchema,
    permissions: looseObjectSchema,
  })
  .passthrough();

export const agentInstructionSyncReturnSchema = z
  .object({
    total: z.number(),
    migrated: z.number(),
    alreadyCanonical: z.number(),
    missing: z.number(),
    manualReview: z.number(),
    incomplete: z.number(),
    results: z.array(looseObjectSchema),
  })
  .passthrough();

export const agentDeleteReturnSchema = z
  .object({
    action: z.literal("delete"),
    changed: z.boolean(),
    agentId: z.string(),
    before: agentRecordReturnSchema.optional(),
  })
  .passthrough();

const agentSessionOverrideReasonSchema = z.enum([
  "provider_override",
  "model_override",
  "effort_override",
  "thinking_override",
]);

const agentSessionOverrideReportSchema = z
  .object({
    sessionName: z.string(),
    reasons: z.array(agentSessionOverrideReasonSchema),
    provider: z.string().optional(),
    model: z.string().optional(),
    effort: z.enum(RUNTIME_EFFORT_LEVELS).optional(),
    thinking: z.enum(["off", "normal", "verbose"]).optional(),
  })
  .strict();

export const agentSessionRematerializeReportSchema = z
  .object({
    sessionName: z.string(),
    sessionKey: z.string(),
    reasons: z.array(z.literal("stale_runtime_provider")),
    previousRuntimeProvider: z.string().nullable(),
    runtimeProvider: z.string().nullable(),
    clearedProviderSession: z.boolean(),
  })
  .strict();

export const agentSetReturnSchema = z
  .object({
    action: z.literal("set"),
    changed: z.boolean(),
    agentId: z.string(),
    key: z.string(),
    value: z.unknown(),
    agent: agentRecordReturnSchema.optional(),
    sessionOverrides: z.array(agentSessionOverrideReportSchema),
    rematerializedSessions: z.array(agentSessionRematerializeReportSchema),
    forcedClearedOverrides: z.array(agentSessionOverrideReportSchema),
  })
  .passthrough();

export const agentPermissionsReturnSchema = z.object({
  action: z.literal("permissions"),
  changed: z.boolean(),
  agentId: z.string(),
  profile: z.string().optional(),
  runtimePermissions: agentRuntimePermissionsConfigReturnSchema.optional(),
  before: agentRuntimePermissionsConfigReturnSchema.optional(),
  after: agentRuntimePermissionsConfigReturnSchema.optional(),
  defaults: jsonObjectSchema.nullable().optional(),
  command: z.string().optional(),
  inspectCommand: z.string().optional(),
  recurringAccessCommand: z.string().optional(),
  leastPrivilegeExample: z.string().optional(),
  chatOnlyCommand: z.string().optional(),
  resetToBootstrapCommand: z.string().optional(),
  breakGlassCommand: z.string().optional(),
  authorityLayer: z.string().optional(),
  effectiveOn: z.string().optional(),
  agent: agentJsonSummaryReturnSchema.optional(),
});

export const agentModelBrokerReturnSchema = z.object({
  action: z.literal("model-broker"),
  changed: z.boolean(),
  agentId: z.string(),
  modelBroker: z
    .object({
      brokerId: z.string(),
      profileRef: z.string(),
      required: z.boolean().optional(),
    })
    .nullable(),
  defaults: jsonObjectSchema.nullable().optional(),
  agent: agentJsonSummaryReturnSchema.optional(),
});

export const agentDebounceReturnSchema = z
  .object({
    action: z.string().optional(),
    changed: z.boolean().optional(),
    agentId: z.string(),
    debounceMs: z.number().nullable(),
    enabled: z.boolean(),
  })
  .passthrough();

export const agentSpecModeReturnSchema = z
  .object({
    action: z.string().optional(),
    changed: z.boolean().optional(),
    agentId: z.string(),
    specMode: z.boolean(),
  })
  .passthrough();

export const agentSessionReturnSchema = z
  .object({
    agent: agentRecordReturnSchema,
    total: z.number(),
    sessions: z.array(looseObjectSchema),
  })
  .passthrough();

export const agentResetReturnSchema = z
  .object({
    action: z.literal("reset"),
    changed: z.boolean(),
    agentId: z.string(),
    target: z.string(),
    resetSessions: z.array(looseObjectSchema).optional(),
    count: z.number().optional(),
    session: looseObjectSchema.optional(),
    reason: z.string().optional(),
    availableSessions: z.array(z.string()).optional(),
  })
  .passthrough();

export const agentDebugReturnSchema = z.union([
  z
    .object({
      error: z.string(),
      agentId: z.string(),
      availableSessions: z.array(z.string()),
    })
    .passthrough(),
  z
    .object({
      session: looseObjectSchema,
      transcript: looseObjectSchema,
      entries: z.array(z.unknown()),
    })
    .passthrough(),
]);

export const devinSessionSummaryReturnSchema = z
  .object({
    devinId: z.string(),
    title: z.string().nullable(),
    status: z.string(),
    statusDetail: z.string().nullable(),
    url: z.string(),
    tags: z.array(z.string()),
    updatedAt: z.number(),
    id: z.string().optional(),
    originType: z.string().nullable().optional(),
    originId: z.string().nullable().optional(),
    taskId: z.string().nullable().optional(),
    projectId: z.string().nullable().optional(),
    proxRunId: z.string().nullable().optional(),
    lastSyncedAt: z.number().nullable().optional(),
    devinMode: z.string().nullable().optional(),
    platform: z.string().nullable().optional(),
    resumable: z.boolean().nullable().optional(),
    maxAcuLimit: z.number().nullable().optional(),
    maxAcuLimitSource: z.string().nullable().optional(),
    userId: z.string().nullable().optional(),
    serviceUserId: z.string().nullable().optional(),
    effectiveCreateAsUserId: z.string().nullable().optional(),
    isArchived: z.boolean().optional(),
    acusConsumed: z.number().optional(),
    origin: z.string().nullable().optional(),
  })
  .passthrough();

export const devinAuthCheckReturnSchema = z
  .object({
    ok: z.boolean(),
    baseUrl: z.string(),
    configuredOrgId: z.string().optional(),
    self: z
      .object({
        principal_type: z.string().optional(),
        service_user_id: z.string().optional(),
        service_user_name: z.string().optional(),
        org_id: z.string().optional(),
      })
      .passthrough(),
  })
  .passthrough();

export const devinSessionCreateReturnSchema = z
  .object({
    status: z.literal("created"),
    maxAcuLimitSource: z.string(),
    maxAcuLimit: z.number().nullable(),
    devinMode: z.string().nullable().optional(),
    platform: z.string().nullable().optional(),
    resumable: z.boolean().nullable().optional(),
    session: devinSessionSummaryReturnSchema,
  })
  .passthrough();

export const devinSessionsListReturnSchema = pagedItemsReturnSchema
  .extend({
    source: z.string(),
    hasNextPage: z.boolean().optional(),
    sessions: z.array(devinSessionSummaryReturnSchema),
  })
  .passthrough();

export const devinSessionShowReturnSchema = z
  .object({
    session: devinSessionSummaryReturnSchema,
  })
  .passthrough();

export const devinSessionMessagesReturnSchema = z
  .object({
    devinId: z.string(),
    total: z.number(),
    messages: z.array(
      z
        .object({
          eventId: z.string(),
          createdAt: z.number(),
          source: z.string(),
          message: z.string(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

export const devinSessionSendReturnSchema = z
  .object({
    status: z.literal("sent"),
    session: devinSessionSummaryReturnSchema,
  })
  .passthrough();

export const devinSessionAttachmentsReturnSchema = z
  .object({
    devinId: z.string(),
    total: z.number(),
    attachments: z.array(
      z
        .object({
          attachmentId: z.string(),
          name: z.string(),
          source: z.string(),
          url: z.string(),
          contentType: z.string().nullable().optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

export const devinSessionInsightsReturnSchema = z
  .object({
    session: devinSessionSummaryReturnSchema,
    summary: z.object({}).passthrough().nullable(),
    insights: z
      .object({
        numUserMessages: z.number().optional(),
        numDevinMessages: z.number().optional(),
        sessionSize: z.string().nullable().optional(),
        analysis: z.object({}).passthrough().nullable().optional(),
      })
      .passthrough(),
  })
  .passthrough();

export const devinSessionSyncReturnSchema = z
  .object({
    session: devinSessionSummaryReturnSchema,
    messages: z.number(),
    attachments: z.number(),
    insights: z.object({}).passthrough().nullable(),
    artifacts: z.array(z.string()),
  })
  .passthrough();

export const devinSessionTerminateReturnSchema = z
  .object({
    status: z.literal("terminated"),
    archive: z.boolean(),
    session: devinSessionSummaryReturnSchema,
  })
  .passthrough();

export const devinSessionArchiveReturnSchema = z
  .object({
    status: z.literal("archived"),
    session: devinSessionSummaryReturnSchema,
  })
  .passthrough();

export const insightCreateReturnSchema = z
  .object({
    success: z.literal(true),
    insight: looseObjectSchema,
    comment: looseObjectSchema.optional(),
    tags: z.array(z.string()),
  })
  .passthrough();

const overlayInsightsReturnSchema = z
  .object({
    ok: z.literal(true),
    generatedAt: z.number(),
    query: looseObjectSchema,
    stats: looseObjectSchema,
    items: z.array(looseObjectSchema),
  })
  .passthrough();

const insightsListPlainReturnSchema = z
  .object({
    count: z.number(),
    total: z.number(),
    pagination: offsetPaginationReturnSchema,
    query: looseObjectSchema,
    items: z.array(looseObjectSchema),
    insights: z.array(looseObjectSchema),
  })
  .passthrough();

export const insightsListReturnSchema = z.union([insightsListPlainReturnSchema, overlayInsightsReturnSchema]);

export const insightShowReturnSchema = z
  .object({
    insight: looseObjectSchema,
    tags: z.array(z.string()),
  })
  .passthrough();

export const insightsSearchReturnSchema = z
  .object({
    count: z.number(),
    query: looseObjectSchema,
    insights: z.array(looseObjectSchema),
  })
  .passthrough();

export const observerBindingReturnSchema = looseObjectSchema;
export const observerRuleReturnSchema = looseObjectSchema;
export const observerProfileReturnSchema = looseObjectSchema;

export const observerBindingsListReturnSchema = pagedItemsReturnSchema
  .extend({
    bindings: z.array(observerBindingReturnSchema),
  })
  .passthrough();

export const observerBindingShowReturnSchema = z
  .object({
    binding: observerBindingReturnSchema,
  })
  .passthrough();

export const observerRefreshReturnSchema = z
  .object({
    source: looseObjectSchema.nullable(),
    mode: z.enum(["attach-missing", "detach-disabled", "refresh-profile", "full-reconcile"]),
    total: z.number(),
    created: z.array(observerBindingReturnSchema),
    disabled: z.array(observerBindingReturnSchema),
    refreshedProfiles: z.array(observerBindingReturnSchema),
    bindings: z.array(observerBindingReturnSchema),
    skipped: z.array(looseObjectSchema),
  })
  .passthrough();

export const observerRulesListReturnSchema = pagedItemsReturnSchema
  .extend({
    rules: z.array(observerRuleReturnSchema),
  })
  .passthrough();

export const observerRuleShowReturnSchema = z
  .object({
    rule: observerRuleReturnSchema,
  })
  .passthrough();

export const observerRuleMutationReturnSchema = z
  .object({
    success: z.literal(true),
    rule: observerRuleReturnSchema,
  })
  .passthrough();

export const observerRuleRemoveReturnSchema = z
  .object({
    success: z.literal(true),
    deleted: z.unknown(),
  })
  .passthrough();

export const observerRulesValidateReturnSchema = z
  .object({
    ok: z.boolean(),
    errors: z.array(looseObjectSchema),
  })
  .passthrough();

export const observerRuleExplainReturnSchema = z
  .object({
    source: looseObjectSchema,
    rules: z.array(looseObjectSchema),
    bindings: z.array(observerBindingReturnSchema),
  })
  .passthrough();

export const observerProfilesListReturnSchema = pagedItemsReturnSchema
  .extend({
    profiles: z.array(observerProfileReturnSchema),
  })
  .passthrough();

export const observerProfileShowReturnSchema = z
  .object({
    profile: observerProfileReturnSchema,
    body: z.string(),
  })
  .passthrough();

export const observerProfilePreviewReturnSchema = z
  .object({
    profile: observerProfileReturnSchema,
    eventType: z.string(),
    eventMarkdown: z.string(),
    prompt: z.string(),
  })
  .passthrough();

export const observerProfilesValidateReturnSchema = z
  .object({
    ok: z.boolean(),
    profiles: z.array(looseObjectSchema),
    errors: z.array(looseObjectSchema),
  })
  .passthrough();

export const observerProfileInitReturnSchema = z
  .object({
    sourceKind: z.string(),
    profileDir: z.string(),
    profilePath: z.string(),
  })
  .passthrough();

const selfSectionReturnSchema = z
  .object({
    status: z.enum(["ok", "partial", "missing", "unavailable"]),
    reason: z.string().optional(),
    data: z.unknown().optional(),
  })
  .passthrough();

export const selfWhoamiReturnSchema = z
  .object({
    generatedAt: z.number(),
    identity: looseObjectSchema,
    actor: selfSectionReturnSchema,
    session: selfSectionReturnSchema,
    chat: selfSectionReturnSchema,
    route: selfSectionReturnSchema,
    nextReads: z.array(z.string()),
  })
  .passthrough();

export const selfContextReturnSchema = z
  .object({
    generatedAt: z.number(),
    depth: z.string(),
    limit: z.number(),
    identity: looseObjectSchema,
    actor: selfSectionReturnSchema,
    session: selfSectionReturnSchema,
    chat: selfSectionReturnSchema,
    route: selfSectionReturnSchema,
    recent: selfSectionReturnSchema,
    permissions: selfSectionReturnSchema,
    knowledge: selfSectionReturnSchema,
    explain: z.array(looseObjectSchema),
    nextReads: z.array(z.string()),
  })
  .passthrough();

export const selfSectionOnlyReturnSchema = selfSectionReturnSchema;

export const selfExplainReturnSchema = z
  .object({
    generatedAt: z.number(),
    explain: z.array(looseObjectSchema),
    nextReads: z.array(z.string()),
  })
  .passthrough();

const tagPageReturnSchema = z
  .object({
    limit: z.number(),
    count: z.number(),
    hasMore: z.boolean(),
    nextCursor: z.string().nullable(),
    nextCommand: z.string().nullable(),
    sort: z.string(),
    order: z.string(),
  })
  .passthrough();

export const tagMutationReturnSchema = z
  .object({
    status: z.string(),
    target: looseObjectSchema,
    changedCount: z.number(),
    tag: looseObjectSchema.optional(),
    binding: looseObjectSchema.optional(),
    behaviorConsumers: z.array(looseObjectSchema).optional(),
  })
  .passthrough();

export const tagsListReturnSchema = z
  .object({
    total: z.number(),
    page: tagPageReturnSchema,
    filters: looseObjectSchema,
    items: z.array(looseObjectSchema),
    tags: z.array(looseObjectSchema),
  })
  .passthrough();

export const tagsDoctorReturnSchema = z
  .object({
    generatedAt: z.number(),
    summary: z
      .object({
        definitions: z.number(),
        bindings: z.number(),
        unboundDefinitions: z.number(),
        orphanBindings: z.number(),
        boundTagsWithoutConsumer: z.number(),
        contactsWithCapabilities: z.number().nullable(),
        contactsWithBreakGlass: z.number().nullable(),
        // Optional here and on `power`/`chatGrantPower`: gateways from before #1044 do not send them.
        chatGrantsWithCapabilities: z.number().nullable().optional(),
        chatGrantsWithBreakGlass: z.number().nullable().optional(),
        legacyMirrorBindings: z.number(),
      })
      .strict(),
    power: z.enum(["included", "withheld"]).optional(),
    bindingsByAssetType: z.array(
      z.object({ assetType: z.string(), bindings: z.number(), assets: z.number(), tags: z.number() }).strict(),
    ),
    unboundDefinitions: z.array(
      z.object({ slug: z.string(), kind: z.string(), source: z.string(), createdAt: z.number() }).strict(),
    ),
    orphanBindings: z
      .object({
        checked: z.array(
          z
            .object({
              assetType: z.string(),
              bindings: z.number(),
              orphans: z.number(),
              sampleAssetIds: z.array(z.string()),
            })
            .strict(),
        ),
        uncheckedAssetTypes: z.array(z.string()),
      })
      .strict(),
    consumers: z.array(
      z
        .object({
          slug: z.string(),
          kinds: z.array(z.enum(["observer_rule", "tag_rule", "permission_provider"])),
          enabled: z.boolean(),
        })
        .strict(),
    ),
    tagsWithoutConsumer: z.array(
      z.object({ slug: z.string(), bindings: z.number(), assetTypes: z.array(z.string()) }).strict(),
    ),
    powerTags: z.array(
      z
        .object({
          contactId: z.string(),
          capabilities: z.array(z.string()),
          breakGlass: z.array(z.string()),
          sources: z.array(z.string()),
        })
        .strict(),
    ),
    chatGrantPower: z
      .array(
        z
          .object({
            contactId: z.string(),
            profile: z.string(),
            scope: z.string(),
            capabilities: z.array(z.string()),
            breakGlass: z.array(z.string()),
          })
          .strict(),
      )
      .optional(),
    legacyMirrors: z.array(z.object({ source: z.string(), bindings: z.number(), rewrites: z.number() }).strict()),
    tagRuleErrors: z.array(z.object({ source: z.string(), error: z.string() }).strict()),
    limit: z.number(),
  })
  .strict();

export const tagShowReturnSchema = z
  .object({
    tag: looseObjectSchema,
    bindings: z.array(looseObjectSchema),
    behaviorConsumers: z.array(looseObjectSchema),
  })
  .passthrough();

export const tagDetachReturnSchema = z
  .object({
    status: z.literal("detached"),
    target: looseObjectSchema,
    changedCount: z.number(),
  })
  .passthrough();

export const tagsSearchReturnSchema = z
  .object({
    total: z.number(),
    page: tagPageReturnSchema,
    filters: looseObjectSchema,
    items: z.array(looseObjectSchema),
    bindings: z.array(looseObjectSchema),
    behaviorConsumers: z.array(looseObjectSchema),
  })
  .passthrough();

export const tagRulesListReturnSchema = z
  .object({
    rules: z.array(looseObjectSchema),
    errors: z.array(looseObjectSchema),
    pagination: z
      .object({
        total: z.number(),
        limit: z.number(),
        offset: z.number(),
        returned: z.number().optional(),
      })
      .passthrough(),
  })
  .passthrough();

export const tagRuleShowReturnSchema = z
  .object({
    rule: looseObjectSchema,
    source: z.string().optional(),
  })
  .passthrough();

export const tagRulesValidateReturnSchema = z
  .object({
    status: z.enum(["ok", "error"]),
    ruleCount: z.number(),
    errors: z.array(looseObjectSchema),
  })
  .passthrough();

export const tagRulesExplainReturnSchema = z
  .object({
    target: looseObjectSchema,
    rules: looseObjectSchema,
    loaded: looseObjectSchema,
    outcomes: z.array(looseObjectSchema),
  })
  .passthrough();

export const tagRulesTickReturnSchema = z
  .object({
    rulesLoaded: z.number(),
    loadErrors: z.array(looseObjectSchema),
    contactsProcessed: z.number(),
    matched: z.number(),
    appliedActions: z.number(),
    contacts: z.array(looseObjectSchema),
  })
  .passthrough();

export const tagRulesEvaluateReturnSchema = z
  .object({
    ruleId: z.string(),
    target: looseObjectSchema,
    apply: z.boolean(),
    outcomes: z.array(looseObjectSchema),
    traces: z.array(looseObjectSchema),
  })
  .passthrough();

export const toolsListReturnSchema = pagedItemsReturnSchema
  .extend({
    groups: z.array(
      z
        .object({
          name: z.string(),
          tools: z.array(looseObjectSchema),
        })
        .passthrough(),
    ),
    tools: z.array(looseObjectSchema),
  })
  .passthrough();

export const toolShowReturnSchema = z
  .object({
    tool: looseObjectSchema,
  })
  .passthrough();

export const toolsManifestReturnSchema = z
  .object({
    total: z.number(),
    tools: z.array(looseObjectSchema),
  })
  .passthrough();

export const toolsSchemaReturnSchema = z
  .object({
    schema: looseObjectSchema,
  })
  .passthrough();

const toolAccessSchema = z
  .object({
    kind: z.string(),
    resource: z.string(),
    action: z.string(),
    risk: z.string(),
  })
  .strict();

const toolSkillGateSchema = z
  .object({
    skill: z.string(),
    source: z.string(),
    ruleId: z.string().optional(),
  })
  .strict();

const toolMetadataSchema = z
  .object({
    group: z.string(),
    command: z.string(),
    method: z.string(),
    args: z.array(jsonObjectSchema),
    options: z.array(jsonObjectSchema),
    scope: z.string().optional(),
    skillGate: toolSkillGateSchema.optional(),
    access: toolAccessSchema.optional(),
  })
  .strict();

const toolSummarySchema = z
  .object({
    name: z.string(),
    description: z.string(),
    metadata: toolMetadataSchema,
  })
  .strict();

const toolResultContentItemSchema = z
  .object({
    type: z.literal("text"),
    text: z.string(),
  })
  .strict();

export const toolTestReturnSchema = z
  .object({
    mode: z.literal("dry_run"),
    executed: z.literal(false),
    tool: toolSummarySchema,
    args: z.record(z.string(), jsonValueSchema),
    schema: jsonObjectSchema.nullable(),
    access: toolAccessSchema.nullable(),
    invokeCommand: z.string(),
  })
  .strict();

const toolsSearchItemReturnSchema = z
  .object({
    rank: z.number(),
    score: z.number(),
    name: z.string(),
    description: z.string(),
    group: z.string(),
    command: z.string(),
    matchedFields: z.array(z.string()),
  })
  .strict();

export const toolsSearchReturnSchema = z
  .object({
    query: z.string(),
    limit: z.number(),
    total: z.number(),
    returned: z.number(),
    items: z.array(toolsSearchItemReturnSchema),
  })
  .strict();

export const toolInvokeReturnSchema = z
  .object({
    mode: z.literal("executed"),
    executed: z.literal(true),
    tool: toolSummarySchema,
    args: z.record(z.string(), jsonValueSchema),
    result: z
      .object({
        isError: z.boolean(),
        content: z.array(toolResultContentItemSchema),
      })
      .strict(),
  })
  .strict();

export const routesListReturnSchema = pagedItemsReturnSchema
  .extend({
    instance: z.string().nullable(),
    filter: looseObjectSchema,
    routes: z.array(looseObjectSchema),
  })
  .passthrough();

export const routeShowReturnSchema = z
  .object({
    instance: z.string(),
    pattern: z.string(),
    route: looseObjectSchema,
  })
  .passthrough();

export const routeExplainReturnSchema = z
  .object({
    target: looseObjectSchema,
    instance: z.string(),
    pattern: z.string().nullable(),
    channel: z.string().nullable(),
    configuredRoute: looseObjectOrNullSchema,
    liveEffect: looseObjectOrNullSchema,
  })
  .passthrough();

const sessionGoalObjectSchema = z
  .object({
    sessionKey: z.string(),
    goalId: z.string(),
    objective: z.string(),
    status: z.enum(["active", "paused", "budget_limited", "usage_limited", "blocked", "complete"]),
    tokenBudget: z.number().nullable(),
    tokensUsed: z.number(),
    timeUsedSeconds: z.number(),
    taskId: z.string().nullable(),
    projectId: z.string().nullable(),
    blockedReason: z.string().nullable(),
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .strict();

const sessionGoalSessionSummarySchema = z
  .object({
    sessionKey: z.string(),
    agentId: z.string(),
    label: z.string(),
  })
  .strict();

export const sessionGoalReturnSchema = z
  .object({
    action: z.string(),
    changed: z.boolean(),
    session: sessionGoalSessionSummarySchema,
    goal: sessionGoalObjectSchema.nullable(),
  })
  .strict();

const sessionRecapIdentitySchema = z
  .object({
    sessionKey: z.string(),
    name: z.string().nullable(),
    displayName: z.string().nullable(),
    agentId: z.string(),
    compactionCount: z.number(),
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .strict();

const sessionRecapRecentItemSchema = z
  .object({
    role: z.enum(["user", "assistant"]),
    text: z.string(),
    textTruncated: z.boolean(),
    time: z.string(),
  })
  .strict();

export const sessionRecapReturnSchema = z
  .object({
    schemaVersion: z.literal(1),
    computed: z.literal(true),
    persisted: z.literal(false),
    session: sessionRecapIdentitySchema,
    goal: sessionGoalObjectSchema.nullable(),
    summary: z.string().nullable(),
    pinned: z.array(z.string()),
    decisions: z.array(z.string()),
    openLoops: z.array(z.string()),
    recent: z
      .object({
        available: z.boolean(),
        source: z.string().nullable(),
        reason: z.string().nullable(),
        limit: z.number().int().nonnegative(),
        totalMessages: z.number().int().nonnegative(),
        truncated: z.boolean(),
        omittedTools: z.literal(true),
        items: z.array(sessionRecapRecentItemSchema),
      })
      .strict(),
    sources: z
      .object({
        sessionRow: z.literal(true),
        goal: z.boolean(),
        history: z.string().nullable(),
      })
      .strict(),
  })
  .strict();

// ============================================================================
// Runtime model presets
// ============================================================================

export const strictOffsetPaginationReturnSchema = z
  .object({
    limit: z.number(),
    offset: z.number(),
    returned: z.number(),
    total: z.number(),
    hasMore: z.boolean(),
    nextOffset: z.number().nullable(),
    nextCommand: z.string().nullable(),
  })
  .strict();

const runtimeModelPresetObjectSchema = z
  .object({
    id: z.string(),
    provider: z.string(),
    model: z.string(),
    description: z.string().nullable(),
    enabled: z.boolean(),
    version: z.number(),
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .strict();

const runtimeModelPresetImpactAgentSchema = z
  .object({
    agentId: z.string(),
    name: z.string().nullable(),
    provider: z.string(),
    effectiveModel: z.string(),
    modelSource: z.literal("agent_preset"),
    shadowingSessions: z.number(),
  })
  .strict();

const runtimeModelPresetImpactSchema = z
  .object({
    presetId: z.string(),
    version: z.number(),
    provider: z.string(),
    model: z.string(),
    enabled: z.boolean(),
    referencingAgentsTotal: z.number(),
    shadowingSessionsTotal: z.number(),
    agents: z.array(runtimeModelPresetImpactAgentSchema),
    limit: z.number(),
    offset: z.number(),
    referenced: z.boolean(),
    correctionCommand: z.string().nullable(),
    pagination: strictOffsetPaginationReturnSchema,
  })
  .strict();

export const runtimeModelPresetsListReturnSchema = z
  .object({
    total: z.number(),
    pagination: strictOffsetPaginationReturnSchema,
    presets: z.array(runtimeModelPresetObjectSchema),
  })
  .strict();

export const runtimeModelPresetShowReturnSchema = z
  .object({
    preset: runtimeModelPresetObjectSchema,
    referencingAgentsTotal: z.number(),
  })
  .strict();

export const runtimeModelPresetMutationReturnSchema = z
  .object({
    action: z.enum(["create", "set-model", "enable", "disable", "delete"]),
    changed: z.boolean(),
    dryRun: z.boolean(),
    preset: runtimeModelPresetObjectSchema,
  })
  .strict();

export const runtimeModelPresetImpactReturnSchema = runtimeModelPresetImpactSchema;

/**
 * One cloud meeting bot, exactly as `ravi meetings` reports it to a caller.
 * Fields follow `publicCloudMeeting()`: status and timestamps are whatever the
 * Console sent, so the nullable ones stay nullable.
 */
export const meetingsCloudMeetingSchema = z.object({
  id: z.string(),
  status: z.string(),
  statusSubCode: z.string().nullable(),
  meetingUrl: z.string(),
  meetingCode: z.string().nullable(),
  botName: z.string(),
  title: z.string().nullable(),
  clientRef: z.string().nullable(),
  ready: z.boolean(),
  joinAt: z.string().nullable(),
  recordingStartedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  recordingSeconds: z.number().nullable(),
  maxRecordingSeconds: z.number(),
  failureReason: z.string().nullable(),
  createdAt: z.string(),
});

/** Accounting limits the Console reports alongside a created bot. */
export const meetingsCloudLimitsSchema = z.object({
  maxConcurrentBots: z.number(),
  maxRecordingSeconds: z.number(),
  monthlyBudgetUsd: z.number(),
});

export const meetingsCloudListReturnSchema = z.object({
  project: z.string().nullable(),
  total: z.number(),
  pagination: strictCliOffsetPaginationSchema,
  items: z.array(meetingsCloudMeetingSchema),
  meetings: z.array(meetingsCloudMeetingSchema),
});

export const meetingsCloudShowReturnSchema = z.object({
  meeting: meetingsCloudMeetingSchema,
});

export const meetingsCloudLeaveReturnSchema = z.object({
  left: z.boolean(),
  meeting: meetingsCloudMeetingSchema,
});

/**
 * `join` answers one of four shapes: the cloud dry-run request, the cloud bot it
 * created, or the local recorder invocation (dry-run, foreground or async). The
 * local branch reports the invocation, so its payload differs per mode.
 */
export const meetingsCloudJoinReturnSchema = z.union([
  z.object({
    mode: z.literal("dry-run"),
    runtime: z.literal("cloud"),
    provider: z.string(),
    providerRuntime: z.string(),
    project: z.string().nullable(),
    request: z.object({
      meetingUrl: z.string(),
      botName: z.string().optional(),
      maxMinutes: z.number().optional(),
    }),
  }),
  z.object({
    success: z.literal(true),
    runtime: z.literal("cloud"),
    artifact_id: z.string(),
    artifactId: z.string(),
    kind: z.string(),
    status: z.string(),
    meeting: meetingsCloudMeetingSchema,
    limits: meetingsCloudLimitsSchema.nullable(),
    hint: z.string().optional(),
    events: z.string().optional(),
    leave: z.string().optional(),
  }),
  z.object({
    mode: z.string(),
    provider: z.string(),
    providerRuntime: z.string(),
    args: z.array(z.string()).optional(),
  }),
]);

/** `fetch` answers `pending`, `failed`, or the finalized artifact outcome. */
export const meetingsCloudFetchReturnSchema = z.union([
  z.object({ outcome: z.literal("pending"), meeting: meetingsCloudMeetingSchema }),
  z.object({
    outcome: z.literal("failed"),
    meeting: meetingsCloudMeetingSchema,
    joinArtifactId: z.string().nullable(),
    notified: z.boolean(),
  }),
  z.object({
    outcome: z.literal("finalized"),
    status: z.enum(["finalized", "already_finalized", "enriched", "in_progress"]),
    meetingId: z.string(),
    joinArtifactId: z.string().nullable(),
    rawArtifactId: z.string().nullable(),
    rawArtifactPath: z.string().nullable(),
    transcriptSegmentCount: z.number(),
    mediaRefCount: z.number(),
    downloadedMediaCount: z.number(),
    notified: z.boolean(),
  }),
]);

/** `meetings read`: one Console meeting's transcript, read for this turn only. */
export const meetingsReadReturnSchema = z.object({
  success: z.literal(true),
  consoleUrl: z.string(),
  meeting: z.object({
    id: z.string(),
    projectId: z.string().nullable(),
    platform: z.string().nullable(),
    meetingUrl: z.string().nullable(),
    meetingCode: z.string().nullable(),
    botName: z.string().nullable(),
    title: z.string().nullable(),
    language: z.string().nullable(),
    status: z.string().nullable(),
    transcriptStatus: z.string().nullable(),
    ready: z.boolean(),
    joinAt: z.string().nullable(),
    recordingStartedAt: z.string().nullable(),
    endedAt: z.string().nullable(),
    doneAt: z.string().nullable(),
    recordingSeconds: z.number().nullable(),
    createdAt: z.string().nullable(),
  }),
  organization: z.object({ id: z.string(), slug: z.string().nullable(), name: z.string().nullable() }),
  project: z.object({ id: z.string(), slug: z.string().nullable(), name: z.string().nullable() }).nullable(),
  access: z.string(),
  crossOrganization: z.boolean(),
  transcript: z.object({
    status: z.string(),
    segments: z.array(
      z.object({
        speaker: z.string().nullable(),
        speakerId: z.string().nullable(),
        isHost: z.boolean().nullable(),
        startSeconds: z.number().nullable(),
        endSeconds: z.number().nullable(),
        startedAt: z.string().nullable(),
        text: z.string(),
      }),
    ),
  }),
  participants: z.array(z.object({ id: z.string(), name: z.string().nullable(), isHost: z.boolean().nullable() })),
  chat: z.array(
    z.object({
      sender: z.string().nullable(),
      senderId: z.string().nullable(),
      atSeconds: z.number().nullable(),
      sentAt: z.string().nullable(),
      to: z.string().nullable(),
      text: z.string(),
    }),
  ),
  recordings: z.array(
    z.object({
      startedAt: z.string().nullable(),
      completedAt: z.string().nullable(),
      expiresAt: z.string().nullable(),
    }),
  ),
  note: z.string(),
  contentTrust: z.literal("untrusted"),
});

// ---------------------------------------------------------------------------
// Library agent definitions (spec skills/library, "Agents")

const libraryAgentManifestReturnSchema = z
  .object({
    provider: z.string().nullable(),
    model: z.string().nullable(),
    profile: z.string().nullable(),
    skills: z.array(z.string()),
  })
  .strict();

export const agentsSearchReturnSchema = z
  .object({
    query: z.string(),
    total: z.number(),
    stale: z.boolean(),
    library: skillsSearchReturnSchema.shape.library,
    items: z.array(
      z
        .object({
          ref: z.string(),
          scope: z.enum(["org", "project"]),
          project: z.string().nullable(),
          name: z.string(),
          description: z.string().nullable(),
          version: z.number(),
          next: z.string(),
        })
        .strict(),
    ),
  })
  .strict();

/** `ravi agents show <ref>`: a Library agent definition. */
export const agentLibraryShowReturnSchema = z
  .object({
    source: z.literal("library"),
    ref: z.string(),
    item: libraryItemReturnSchema,
    version: z.number(),
    contentHash: z.string(),
    note: z.string().nullable(),
    publishedAt: z.string().nullable(),
    stale: z.boolean(),
    manifest: libraryAgentManifestReturnSchema,
    files: z.array(z.object({ file: z.string(), bytes: z.number() }).strict()),
    instructions: z.string(),
    heartbeat: z.string().nullable(),
    next: z.string(),
  })
  .strict();

/** `ravi agents show <id>` (a local agent) or `ravi agents show <ref>` (a Library agent definition). */
export const agentShowReturnSchema = z.union([agentLocalShowReturnSchema, agentLibraryShowReturnSchema]);

const libraryAgentPlannedProfileReturnSchema = z
  .object({
    suggested: z.string().nullable(),
    apply: z.string().nullable(),
    raises: z.boolean(),
    note: z.string().optional(),
  })
  .strict();

const libraryAgentPlannedSkillReturnSchema = z
  .object({
    ref: z.string(),
    kind: z.enum(["library", "ravi"]),
    grant: z.string().nullable(),
    status: z.enum(["grant", "granted", "missing"]),
    reason: z.string().optional(),
  })
  .strict();

const libraryAgentLocalReturnSchema = z
  .object({ id: z.string(), cwd: z.string(), provider: z.string().nullable(), model: z.string().nullable() })
  .strict();

export const agentsInstallReturnSchema = z
  .object({
    success: z.literal(true),
    ref: z.string(),
    version: z.number(),
    agent: libraryAgentLocalReturnSchema,
    profile: z.string().nullable(),
    granted: z.array(z.string()),
    skipped: z.array(z.object({ ref: z.string(), reason: z.string() }).strict()),
    next: z.array(z.string()),
  })
  .strict();

export const agentsUpdateReturnSchema = z
  .object({
    success: z.literal(true),
    agent: z.string(),
    ref: z.string(),
    version: z.number(),
    previousVersion: z.number(),
    upToDate: z.boolean(),
    written: z.array(z.string()),
    kept: z.array(z.string()),
    profile: z.string().nullable(),
    granted: z.array(z.string()),
    plan: z
      .object({
        files: z.array(
          z
            .object({
              file: z.string(),
              editedLocally: z.boolean(),
              changedInLibrary: z.boolean(),
              action: z.enum(["write", "keep", "unchanged", "remove"]),
              diff: z.string().optional(),
            })
            .strict(),
        ),
        profile: libraryAgentPlannedProfileReturnSchema,
        skills: z.array(libraryAgentPlannedSkillReturnSchema),
      })
      .strict(),
  })
  .strict();

/** The `cloud` block of `agent.json`, as `ravi agents publish` reports it. */
const cloudAgentBlockReturnSchema = z
  .object({
    model: z.string().optional(),
    effort: z.string().optional(),
    budgetUsd: z.number().optional(),
    environment: z
      .object({
        networking: z.string().optional(),
        allowedHosts: z.array(z.string()).optional(),
        packages: z
          .object({
            apt: z.array(z.string()).optional(),
            pip: z.array(z.string()).optional(),
            npm: z.array(z.string()).optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    mcp: z
      .object({
        ravi: z.boolean().optional(),
        servers: z.array(z.object({ name: z.string(), url: z.string() }).strict()).optional(),
      })
      .strict()
      .optional(),
    tools: z.object({ webSearch: z.boolean().optional(), writes: z.string().optional() }).strict().optional(),
    repositories: z.array(z.object({ repo: z.string(), branch: z.string().optional() }).strict()).optional(),
    schedule: z.object({ cron: z.string(), timezone: z.string().optional() }).strict().optional(),
  })
  .strict();

export const agentsPublishReturnSchema = z
  .object({
    success: z.literal(true),
    ref: z.string(),
    agent: z.string(),
    version: z.number().nullable(),
    contentHash: z.string(),
    unchanged: z.boolean(),
    item: libraryItemReturnSchema.nullable(),
    proposal: libraryProposalReturnSchema.nullable(),
    manifest: libraryAgentManifestReturnSchema,
    cloud: cloudAgentBlockReturnSchema.nullable(),
    leftOut: z.array(z.object({ skill: z.string(), reason: z.string() }).strict()),
    next: z.string().nullable(),
  })
  .strict();

// ---------------------------------------------------------------------------
// Library directory and requests between agents

const libraryInstallationRefReturnSchema = z.object({ id: z.string(), name: z.string().nullable() }).strict();
const libraryRequestProjectReturnSchema = z
  .object({ id: z.string(), slug: z.string(), name: z.string().nullable() })
  .strict();

export const libraryAgentRequestReturnSchema = z
  .object({
    id: z.string(),
    status: z.enum(["pending", "delivered", "answered", "failed", "expired", "cancelled"]),
    direction: z.enum(["sent", "received"]),
    from: z
      .object({
        installation: libraryInstallationRefReturnSchema.nullable(),
        agentId: z.string().nullable(),
        user: z.object({ id: z.string(), name: z.string().nullable() }).strict().nullable(),
      })
      .strict(),
    to: z.object({ installation: libraryInstallationRefReturnSchema, agentId: z.string() }).strict(),
    project: libraryRequestProjectReturnSchema.nullable(),
    message: z.string(),
    reply: z.string().nullable(),
    failureReason: z.string().nullable(),
    createdAt: z.string().nullable(),
    deliveredAt: z.string().nullable(),
    answeredAt: z.string().nullable(),
    expiresAt: z.string().nullable(),
  })
  .strict();

export const agentsDirectoryReturnSchema = z
  .object({
    query: z.string(),
    project: z.string().nullable(),
    total: z.number(),
    can: z.object({ ask: z.boolean() }).strict(),
    agents: z.array(
      z
        .object({
          target: z.string(),
          installation: libraryInstallationRefReturnSchema,
          agent: z
            .object({
              id: z.string(),
              name: z.string(),
              description: z.string().nullable(),
              provider: z.string().nullable(),
              model: z.string().nullable(),
              project: libraryRequestProjectReturnSchema.nullable(),
            })
            .strict(),
          online: z.boolean(),
          acceptsRequests: z.boolean(),
          reportedAt: z.string().nullable(),
          self: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict();

export const agentsAskReturnSchema = z
  .object({
    success: z.literal(true),
    target: z.string(),
    request: libraryAgentRequestReturnSchema,
    session: z.string().nullable(),
    next: z.string(),
  })
  .strict();

export const agentsRequestsToggleReturnSchema = z
  .object({
    agent: z.string(),
    listed: z.boolean(),
    acceptsRequests: z.boolean(),
    changed: z.boolean(),
    reported: z.boolean(),
    hint: z.string().optional(),
  })
  .strict();

export const agentsListingReturnSchema = z
  .object({
    agent: z.string(),
    listed: z.boolean(),
    acceptsRequests: z.boolean(),
    changed: z.boolean(),
    reported: z.boolean(),
    hint: z.string().optional(),
  })
  .strict();

const localAgentRequestReturnSchema = z
  .object({
    requestId: z.string(),
    direction: z.enum(["sent", "received"]),
    agentId: z.string().nullable(),
    peer: z.string().nullable(),
    sessionKey: z.string().nullable(),
    sessionName: z.string().nullable(),
    status: z.string(),
    error: z.string().nullable(),
    reply: z.string().nullable(),
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .strict();

export const agentsRequestsListReturnSchema = z
  .object({
    box: z.enum(["sent", "received"]),
    state: z.enum(["open", "all"]),
    stale: z.boolean(),
    hint: z.string().optional(),
    installation: libraryInstallationRefReturnSchema.nullable(),
    total: z.number(),
    requests: z.array(libraryAgentRequestReturnSchema.extend({ session: z.string().nullable() })),
    local: z.array(localAgentRequestReturnSchema).optional(),
    pagination: strictCliOffsetPaginationSchema,
  })
  .strict();

export const agentsRequestsCancelReturnSchema = z
  .object({ success: z.literal(true), request: libraryAgentRequestReturnSchema })
  .strict();

const profileShareEntrySchema = z.object({ name: z.string(), samples: z.number(), share: z.number() }).strict();
const profileFrameEntrySchema = z
  .object({
    at: z.string(),
    // Kept, always false in this version: frames are not attributed to source files. A later resolver may set it.
    resolved: z.literal(false).describe("Always false in this version: the frame is reported as sampled."),
    samples: z.number(),
    share: z.number(),
  })
  .strict();
const profileStatementSchema = z
  .object({
    sql: z.string(),
    calls: z.number(),
    totalMs: z.number(),
    maxMs: z.number(),
    callers: z.array(z.object({ at: z.string(), ms: z.number() }).strict()),
  })
  .strict();

export const daemonProfileReturnSchema = z
  .object({
    forMs: z.number(),
    requestedSeconds: z.number().optional(),
    loop: z.object({ maxLagMs: z.number(), lateTicks: z.number(), probes: z.number() }).strict(),
    cpuShare: z.number().nullable(),
    sql: z
      .object({
        recording: z.boolean(),
        windowMs: z.number(),
        totalMs: z.number(),
        top: z.array(profileStatementSchema),
      })
      .strict(),
    js: z
      .object({
        samples: z.number(),
        samplerActiveSince: z.number().nullable(),
        note: z.string(),
        native: z.array(profileShareEntrySchema),
        frames: z.array(profileFrameEntrySchema),
      })
      .strict(),
  })
  .strict();
