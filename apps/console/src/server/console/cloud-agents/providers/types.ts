// The provider boundary of cloud agents. The core speaks only these types;
// `anthropic.ts` maps them to Claude Managed Agents and `fake.ts` keeps them
// in memory for tests. A second provider (OpenAI, self-hosted) is one more
// implementation of `CloudAgentProvider`.

import type { CloudEffort, CloudNetworking, CloudOfficeSkill, CloudPackages } from "@/server/console/library/definition";

/** `anthropic`: Claude Managed Agents. `ravi`: the Ravi runtime in an E2B sandbox (F4 prototype). */
export type CloudProviderName = "anthropic" | "ravi";

/** What a provider supports; the core and the UI read these instead of assuming Anthropic. */
export type CloudProviderCapabilities = {
  /** Tool calls pause for a person (`ask` permission) at the provider. */
  nativeApproval: boolean;
  /** The provider enforces a session budget. */
  nativeBudget: boolean;
  webhooks: boolean;
  memory: boolean;
  outcomes: boolean;
  /** Tools can run on a Ravi daemon (self-hosted environment). */
  selfHosted: boolean;
  files: boolean;
  /** Secrets substituted at egress, never visible inside the sandbox. */
  egressSecrets: boolean;
  workflows: boolean;
  officeSkills: boolean;
  /** Provider data retention: `provider` keeps sessions until deleted; `zero` keeps nothing after the run. */
  retention: "provider" | "zero";
};

/** Every provider failure, normalized. `auth` marks the organization's key invalid. */
export class CloudProviderError extends Error {
  constructor(
    /** `auth`: the key is rejected (401); `permission`: the key works but lacks access to a feature (403). */
    readonly kind: "auth" | "permission" | "not_found" | "rate_limited" | "invalid_request" | "unavailable" | "unknown",
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = "CloudProviderError";
  }
}

export type ProviderMcpServer = {
  name: string;
  url: string;
  /** `ask`: every tool waits for a person, except `allowTools`. `allow`: every tool runs, except `askTools`. */
  permission: "ask" | "allow";
  allowTools: string[];
  /** Tools that always wait for a person, even with permission `allow` (CLOUD_ALWAYS_ASK_TOOLS). */
  askTools: string[];
};

/** A tool the provider pauses on and Ravi answers (`ask_human`). */
export type ProviderCustomTool = { name: string; description: string; inputSchema: Record<string, unknown> };

export type ProviderAgentSpec = {
  name: string;
  description: string;
  system: string;
  model: string;
  effort: CloudEffort | null;
  webSearch: boolean;
  webFetch: boolean;
  /** Domain filters for web search and fetch; at most one list is non-empty. */
  web: { allowedDomains: string[]; blockedDomains: string[] };
  mcpServers: ProviderMcpServer[];
  skills: { skillId: string; version: string | null }[];
  /** Provider-prebuilt skills (Office and PDF). */
  officeSkills: CloudOfficeSkill[];
  customTools: ProviderCustomTool[];
  /** Dynamic workflows (many agents in phases). */
  workflows: boolean;
  metadata: Record<string, string>;
};

export type ProviderEnvironmentSpec = {
  name: string;
  /** `cloud`: the provider runs the container. `self_hosted`: a Ravi daemon runs the tools. */
  type: "cloud" | "self_hosted";
  networking: CloudNetworking;
  allowedHosts: string[];
  packages: CloudPackages;
  metadata: Record<string, string>;
};

/** A secret substituted at egress for `hosts` only; the sandbox never sees the value. */
export type ProviderEgressSecret = { name: string; value: string; hosts: string[] };

/** An uploaded input file mounted read-only into the session. */
export type ProviderFileResource = { fileId: string; mountPath: string };

/** A memory store mounted read-write at `/mnt/memory/<name>`. */
export type ProviderMemoryResource = { storeId: string; access: "read_write" | "read_only"; instructions?: string };

export type ProviderMcpCredential = {
  serverUrl: string;
  accessToken: string;
  accessTokenExpiresAt: Date;
  refreshToken: string;
  clientId: string;
  tokenEndpoint: string;
};

export type ProviderRepositoryResource = {
  /** `https://github.com/<owner>/<name>`. */
  url: string;
  authorizationToken: string;
  branch: string | null;
};

export type ProviderSessionStatus = "rescheduling" | "running" | "idle" | "terminated";

export type ProviderUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** List price in US$ cents, as the provider reports it; null when not reported. */
  listCostCents: number | null;
  activeSeconds: number;
};

export type ProviderSession = {
  id: string;
  status: ProviderSessionStatus;
  usage: ProviderUsage;
};

export type ProviderOutcomeResult = {
  /** `satisfied`, `needs_revision`, `max_iterations_reached`, `failed`, `interrupted` or a newer value. */
  result: string;
  iteration: number;
  feedback: string | null;
};

export type ProviderStopReason =
  | { type: "end_turn" }
  | { type: "requires_action"; eventIds: string[] }
  | { type: "budget_reached" }
  | { type: "retries_exhausted" }
  | { type: "refusal" }
  | { type: "other"; raw: string };

export type ProviderEvent = { id: string; at: Date } & (
  | { kind: "message"; role: "agent" | "user"; text: string }
  | {
      kind: "tool_use";
      tool: string;
      /** The MCP server name for MCP tools, null for built-in tools. */
      server: string | null;
      input: unknown;
      /** How the provider evaluated the tool's permission policy; `ask` pauses for a person. */
      permission: "allow" | "ask" | "deny" | null;
    }
  | { kind: "tool_result"; toolUseId: string; isError: boolean; text: string }
  | { kind: "status"; status: ProviderSessionStatus; stopReason: ProviderStopReason | null }
  | { kind: "error"; errorType: string; message: string; retrying: boolean }
  /** A custom tool call Ravi answers (`ask_human`); the session idles with `requires_action` on it. */
  | { kind: "custom_tool_use"; tool: string; input: unknown }
  | ({ kind: "outcome" } & ProviderOutcomeResult)
  /** A dynamic workflow run changed state; `open` false once it ended. */
  | { kind: "workflow"; runId: string; status: "created" | "running" | "idle" | "ended" | "error"; open: boolean; detail: string | null }
  | { kind: "other"; type: string }
);

export type ProviderEventPage = {
  events: ProviderEvent[];
  /** Opaque; pass it back to read the events after these. */
  cursor: string | null;
  hasMore: boolean;
};

export type ProviderOutput = { id: string; name: string; size: number; mimeType: string | null };

export type ProviderDownload = { body: ReadableStream<Uint8Array> | null; contentType: string; name: string; size: number | null };

export interface CloudAgentProvider {
  readonly name: CloudProviderName;
  readonly capabilities: CloudProviderCapabilities;
  /** A cheap authenticated call. Throws `CloudProviderError` (`auth` for a rejected key). */
  verifyKey(): Promise<void>;
  /** Uploads a skill, or a new version of `existingSkillId`. */
  ensureSkill(input: {
    displayTitle: string;
    directory: string;
    files: readonly { path: string; content: string }[];
    existingSkillId: string | null;
  }): Promise<{ skillId: string; version: string | null }>;
  /** Creates the agent, or updates it to a new version. */
  upsertAgent(spec: ProviderAgentSpec, existing: { agentId: string; version: number } | null): Promise<{ agentId: string; version: number }>;
  ensureEnvironment(spec: ProviderEnvironmentSpec, existingId: string | null): Promise<{ environmentId: string }>;
  createVault(input: { displayName: string; metadata: Record<string, string> }): Promise<{ vaultId: string }>;
  addMcpCredential(vaultId: string, credential: ProviderMcpCredential): Promise<{ credentialId: string }>;
  updateMcpCredential(vaultId: string, credentialId: string, credential: ProviderMcpCredential): Promise<void>;
  deleteVault(vaultId: string): Promise<void>;
  createSession(input: {
    agentId: string;
    agentVersion: number;
    environmentId: string;
    vaultIds: string[];
    budgetCents: number;
    resources: ProviderRepositoryResource[];
    files?: ProviderFileResource[];
    memoryStores?: ProviderMemoryResource[];
    title: string;
    metadata: Record<string, string>;
  }): Promise<{ sessionId: string }>;
  sendMessage(sessionId: string, text: string): Promise<void>;
  confirmTool(sessionId: string, toolUseId: string, decision: { allow: boolean; message?: string }): Promise<void>;
  interrupt(sessionId: string): Promise<void>;
  /** Null when the provider no longer has the session. */
  getSession(sessionId: string): Promise<ProviderSession | null>;
  listEvents(sessionId: string, cursor: string | null, limit: number): Promise<ProviderEventPage>;
  listOutputs(sessionId: string): Promise<ProviderOutput[]>;
  downloadOutput(sessionId: string, outputId: string): Promise<ProviderDownload>;
  deleteSession(sessionId: string): Promise<void>;

  // F1-F4 additions. A provider without a capability throws CloudProviderError("invalid_request").
  /** Uploads an input file; mounted with `createSession({ files })`. */
  uploadFile(input: { name: string; bytes: Uint8Array; mimeType: string | null }): Promise<{ fileId: string }>;
  deleteFile(fileId: string): Promise<void>;
  /** Adds a secret to a vault, substituted at egress for its hosts only. */
  addEgressSecret(vaultId: string, secret: ProviderEgressSecret): Promise<{ credentialId: string }>;
  /** Answers a custom tool call (`ask_human`). */
  answerCustomTool(sessionId: string, toolUseId: string, answer: { text: string; isError?: boolean }): Promise<void>;
  /** Asks the provider's grader to iterate until `rubric` is met (outcomes). */
  defineOutcome(sessionId: string, outcome: { description: string; rubric: string; maxIterations: number }): Promise<void>;
  createMemoryStore(input: { name: string; description: string; metadata: Record<string, string> }): Promise<{ storeId: string }>;
  archiveMemoryStore(storeId: string): Promise<void>;
  /** Verifies a webhook delivery with the organization's signing secret; throws CloudProviderError("auth") when invalid. */
  verifyWebhook(input: { rawBody: string; headers: Record<string, string>; secret: string }): Promise<{ id: string; type: string; resourceId: string | null }>;
}

/** Per-request limits: interactive calls fit in a route's duration, the tick uses shorter ones. */
export type CloudProviderLimits = { timeoutMs: number; maxRetries: number };

export type CloudProviderFactory = (input: {
  provider: CloudProviderName;
  apiKey: string;
  limits?: CloudProviderLimits;
  /** Extra credentials a provider needs (the Ravi provider: the E2B key and Console callback base). */
  extra?: Record<string, string>;
}) => CloudAgentProvider;
