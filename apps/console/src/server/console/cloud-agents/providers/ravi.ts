// The Ravi provider (F4 prototype, behind `RAVI_CLOUD_PROVIDER_RAVI=1`): the
// Ravi runtime in an E2B sandbox, behind `CloudAgentProvider`. Agents,
// environments, vaults and skills are Console records; a session is an E2B
// sandbox started over REST from the `ravi-cloud-worker` template running
// `ravi cloud worker session`. The sandbox reports normalized events, pulls
// messages and decisions, and uploads outputs through the callback routes
// (`ravi-callbacks.ts`) with a per-session token whose hash alone is stored.
// `listEvents` reads those events back, so sync and approvals stay unchanged.
//
// Storage: every record lives in `cloud_agent_provider_sessions`. Sessions have
// provider `ravi`; agents, environments, vaults and skills have provider
// `ravi:<kind>` and a callback hash that no token hashes to. Values that carry
// tokens or people's text (specs, vault credentials, inbox items, events) are
// sealed with the cloud codec and bound to their row.

import { createHash, randomBytes, randomUUID } from "node:crypto";

import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";

import { createR2KnowledgeRawSourceObjectStore } from "@/server/console/knowledge/raw-source-storage";
import { db, schema } from "@/server/db";
import type { JsonRecord } from "@/server/db/schema";

import { type CloudSecretCodec, cloudSecretCodec } from "../crypto";
import {
  type CloudAgentProvider,
  type CloudProviderCapabilities,
  CloudProviderError,
  type CloudProviderLimits,
  type ProviderAgentSpec,
  type ProviderEnvironmentSpec,
  type ProviderEvent,
  type ProviderEventPage,
  type ProviderMcpCredential,
  type ProviderOutput,
  type ProviderRepositoryResource,
  type ProviderSessionStatus,
  type ProviderUsage,
} from "./types";

export const RAVI_PROVIDER_FLAG = "RAVI_CLOUD_PROVIDER_RAVI";
export const RAVI_E2B_TEMPLATE = "ravi-cloud-worker";
export const RAVI_SESSION_COMMAND = "ravi cloud worker session";
export const RAVI_CALLBACK_PATH = "/api/cloud-agents/ravi-provider/sessions";
/** Largest output file a sandbox uploads. */
export const RAVI_OUTPUT_MAX_BYTES = 20 * 1024 * 1024;
/** A session whose sandbox has not called back for this long is gone (killed, timed out). */
export const RAVI_SESSION_STALE_MS = 10 * 60_000;
/** E2B sandbox lifetime; `RAVI_CLOUD_PROVIDER_RAVI_SANDBOX_SECONDS` overrides it (E2B plans cap it). */
const SANDBOX_TIMEOUT_SECONDS = 3600;
const E2B_API_URL = "https://api.e2b.app";
const E2B_DOMAIN = "e2b.app";
const ENVD_PORT = 49983;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_EVENT_TEXT = 100_000;
const ID_PREFIX = "ravi_";
const SESSION_KIND = "ravi";

export const RAVI_CAPABILITIES: CloudProviderCapabilities = {
  nativeApproval: true,
  nativeBudget: false,
  webhooks: false,
  memory: false,
  outcomes: false,
  selfHosted: false,
  files: false,
  egressSecrets: false,
  workflows: false,
  officeSkills: false,
  // The model provider keeps nothing (ZDR key); the Console keeps the sealed events until the run's retention ends.
  retention: "zero",
};

/** The prototype is on only with `RAVI_CLOUD_PROVIDER_RAVI=1`. */
export function raviProviderEnabled(env: NodeJS.ProcessEnv) {
  return env[RAVI_PROVIDER_FLAG]?.trim() === "1";
}

type ObjectKind = "agent" | "environment" | "vault" | "skill";
const OBJECT_PREFIX: Record<ObjectKind | "session" | "credential", string> = {
  agent: "ravi_agent_",
  environment: "ravi_env_",
  vault: "ravi_vault_",
  skill: "ravi_skill_",
  session: "ravi_sesn_",
  credential: "ravi_vcrd_",
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A Ravi provider id: every agent, environment, vault, skill and session id starts with `ravi_`. */
export function isRaviProviderId(id: string | null | undefined): id is string {
  return typeof id === "string" && id.startsWith(ID_PREFIX);
}

/** The row id behind a Ravi provider id of `kind`, or null. */
export function raviRowId(id: string, kind: ObjectKind | "session"): string | null {
  const prefix = OBJECT_PREFIX[kind];
  if (!id.startsWith(prefix)) return null;
  const rowId = id.slice(prefix.length);
  return UUID.test(rowId) ? rowId : null;
}

export function raviSessionId(rowId: string) {
  return `${OBJECT_PREFIX.session}${rowId}`;
}

export function callbackTokenHash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

/** Where outputs go: R2 under `cloud-outputs/` (the Pages bucket's credentials). */
export type RaviOutputStore = {
  getObject(key: string): Promise<ArrayBuffer | null>;
  putObject(input: { body: ArrayBuffer; contentType: string; key: string; sha256: string; sizeBytes: number }): Promise<void>;
};

export function raviOutputStoreFromEnv(env: NodeJS.ProcessEnv): RaviOutputStore | null {
  const bucket = env.RAVI_PAGES_R2_BUCKET?.trim();
  const accessKeyId = env.RAVI_PAGES_R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.RAVI_PAGES_R2_SECRET_ACCESS_KEY?.trim();
  const configured = env.RAVI_PAGES_R2_ENDPOINT?.trim();
  const accountId = env.RAVI_PAGES_R2_ACCOUNT_ID?.trim();
  const endpoint = configured ? new URL(configured) : accountId ? new URL(`https://${accountId}.r2.cloudflarestorage.com`) : null;
  if (!bucket || !accessKeyId || !secretAccessKey || !endpoint) return null;
  return createR2KnowledgeRawSourceObjectStore({ accessKeyId, bucket, endpoint, region: env.RAVI_PAGES_R2_REGION?.trim() || "auto", secretAccessKey });
}

export function raviOutputKey(organizationId: string, sessionRowId: string, outputId: string) {
  return `cloud-outputs/${organizationId}/${sessionRowId}/${outputId}`;
}

/** The sealed spec a session runs: what the sandbox reads from its inbox with `?spec=1`. */
export type RaviSessionSpec = {
  agentId: string;
  agentVersion: number;
  agent: ProviderAgentSpec;
  environment: ProviderEnvironmentSpec;
  skills: { skillId: string; version: string | null; directory: string; displayTitle: string; files: { path: string; content: string }[] }[];
  vaultIds: string[];
  budgetCents: number;
  resources: ProviderRepositoryResource[];
  title: string;
  metadata: Record<string, string>;
};

/** One message or decision waiting for the sandbox to pull. */
export type RaviInboxItem =
  | { type: "message"; text: string }
  | { type: "confirmation"; toolUseId: string; allow: boolean; message?: string }
  | { type: "custom_tool_result"; toolUseId: string; text: string; isError: boolean }
  | { type: "interrupt" }
  /** A vault credential changed (a takeover): read the spec again. */
  | { type: "vault_updated" };

type StoredEvent = DistributiveOmit<ProviderEvent, "id" | "at">;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type VaultValue = { displayName: string; metadata: Record<string, string>; credentials: Record<string, SealedCredential> };
type SealedCredential = Omit<ProviderMcpCredential, "accessTokenExpiresAt"> & { accessTokenExpiresAt: string };
type SkillValue = { displayTitle: string; directory: string; files: { path: string; content: string }[]; version: string };
type Row = typeof schema.cloudAgentProviderSessions.$inferSelect;
type Executor = Pick<typeof db, "select" | "insert" | "update" | "delete">;

export type RaviProviderInput = {
  organizationId: string;
  /** The organization's model key, given to the sandbox's runtime. */
  modelApiKey: string;
  /** Empty when the organization has no E2B key: Console-only calls still work. */
  e2bApiKey: string;
  /** The Console origin the sandbox calls back (`https://console.ravi.bot`). */
  callbackBaseUrl: string;
  codec: CloudSecretCodec;
  outputStore?: RaviOutputStore | null;
  fetch?: typeof fetch;
  limits?: CloudProviderLimits;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
};

/** The default factory's Ravi provider: `extra` carries `organizationId`, `e2bApiKey` and `callbackBaseUrl`. */
export function raviCloudProviderFromFactory(
  input: { apiKey: string; limits?: CloudProviderLimits; extra?: Record<string, string> },
  env: NodeJS.ProcessEnv,
): CloudAgentProvider {
  return raviCloudProvider({
    organizationId: input.extra?.organizationId ?? "",
    modelApiKey: input.apiKey,
    e2bApiKey: input.extra?.e2bApiKey ?? "",
    callbackBaseUrl: input.extra?.callbackBaseUrl ?? "",
    codec: cloudSecretCodec(env),
    outputStore: raviOutputStoreFromEnv(env),
    limits: input.limits,
    env,
  });
}

export function raviCloudProvider(input: RaviProviderInput): CloudAgentProvider {
  const organizationId = input.organizationId;
  const codec = input.codec;
  const now = input.now ?? (() => new Date());
  const e2b = e2bClient({
    apiKey: input.e2bApiKey,
    fetch: input.fetch ?? fetch,
    timeoutMs: input.limits?.timeoutMs ?? REQUEST_TIMEOUT_MS,
    apiUrl: input.env?.E2B_API_URL?.trim() || E2B_API_URL,
  });
  const objects = objectStore(organizationId, codec);
  const unsupported = (what: string): never => {
    throw new CloudProviderError("invalid_request", `The Ravi provider does not support ${what} yet.`);
  };

  async function liveSession(sessionId: string, tx: Executor = db) {
    const rowId = raviRowId(sessionId, "session");
    if (!rowId) throw new CloudProviderError("not_found", "session not found", 404);
    const [row] = await tx
      .select()
      .from(schema.cloudAgentProviderSessions)
      .where(sessionWhere(organizationId, rowId))
      .limit(1);
    if (!row) throw new CloudProviderError("not_found", "session not found", 404);
    return row;
  }

  /** Queues items for the sandbox and records the Console's side of the turn, in one locked step. */
  async function enqueue(sessionId: string, items: RaviInboxItem[], events: StoredEvent[]) {
    const rowId = raviRowId(sessionId, "session");
    if (!rowId) throw new CloudProviderError("not_found", "session not found", 404);
    await db.transaction(async (tx) => {
      const [row] = await tx.select().from(schema.cloudAgentProviderSessions).where(sessionWhere(organizationId, rowId)).for("update").limit(1);
      if (!row) throw new CloudProviderError("not_found", "session not found", 404);
      if (row.status === "terminated") throw new CloudProviderError("invalid_request", "The session has ended.", 409);
      const sealed = items.map((item) => sealInboxItem(codec, row, item, now()));
      await tx
        .update(schema.cloudAgentProviderSessions)
        .set({ inboxJson: sql`${schema.cloudAgentProviderSessions.inboxJson} || ${JSON.stringify(sealed)}::jsonb`, updatedAt: now() })
        .where(eq(schema.cloudAgentProviderSessions.id, row.id));
      await appendSessionEvents(tx, codec, row, events.map((event) => ({ id: `rvc_${randomUUID()}`, at: now(), event })));
    });
  }

  return {
    name: "ravi",
    capabilities: RAVI_CAPABILITIES,

    verifyKey: () => e2b.verify(),

    ensureSkill: async (skill) => {
      const version = randomUUID();
      const value: SkillValue = { displayTitle: skill.displayTitle, directory: skill.directory, files: [...skill.files], version };
      const existing = skill.existingSkillId ? raviRowId(skill.existingSkillId, "skill") : null;
      const rowId = await objects.put("skill", existing && (await objects.get("skill", existing)) ? existing : null, value);
      return { skillId: `${OBJECT_PREFIX.skill}${rowId}`, version };
    },

    upsertAgent: async (spec, existing) => {
      const rowId = existing ? raviRowId(existing.agentId, "agent") : null;
      const current = rowId ? await objects.get<{ spec: ProviderAgentSpec; version: number }>("agent", rowId) : null;
      if (rowId && current) {
        const version = current.version + 1;
        await objects.put("agent", rowId, { spec, version });
        return { agentId: existing!.agentId, version };
      }
      const created = await objects.put("agent", null, { spec, version: 1 });
      return { agentId: `${OBJECT_PREFIX.agent}${created}`, version: 1 };
    },

    ensureEnvironment: async (spec, existingId) => {
      if (spec.type === "self_hosted") unsupported("placement installation (it runs in an E2B sandbox; use the anthropic provider)");
      const rowId = existingId ? raviRowId(existingId, "environment") : null;
      const keep = rowId && (await objects.get("environment", rowId)) ? rowId : null;
      const saved = await objects.put("environment", keep, { spec });
      return { environmentId: `${OBJECT_PREFIX.environment}${saved}` };
    },

    createVault: async (vault) => {
      const value: VaultValue = { displayName: vault.displayName, metadata: vault.metadata, credentials: {} };
      return { vaultId: `${OBJECT_PREFIX.vault}${await objects.put("vault", null, value)}` };
    },

    addMcpCredential: async (vaultId, credential) => {
      const rowId = raviRowId(vaultId, "vault");
      const vault = rowId ? await objects.get<VaultValue>("vault", rowId) : null;
      if (!rowId || !vault) throw new CloudProviderError("not_found", "vault not found", 404);
      const credentialId = `${OBJECT_PREFIX.credential}${randomUUID()}`;
      vault.credentials[credentialId] = sealedCredential(credential);
      await objects.put("vault", rowId, vault);
      return { credentialId };
    },

    updateMcpCredential: async (vaultId, credentialId, credential) => {
      const rowId = raviRowId(vaultId, "vault");
      const vault = rowId ? await objects.get<VaultValue>("vault", rowId) : null;
      if (!rowId || !vault?.credentials[credentialId]) throw new CloudProviderError("not_found", "credential not found", 404);
      vault.credentials[credentialId] = sealedCredential(credential);
      await objects.put("vault", rowId, vault);
      // Sessions that mount this vault read the spec again on their next pull.
      const sessions = await db
        .select({ id: schema.cloudAgentProviderSessions.id })
        .from(schema.cloudAgentProviderSessions)
        .where(
          and(
            eq(schema.cloudAgentProviderSessions.organizationId, organizationId),
            eq(schema.cloudAgentProviderSessions.provider, SESSION_KIND),
            isNull(schema.cloudAgentProviderSessions.deletedAt),
            sql`${schema.cloudAgentProviderSessions.status} <> 'terminated'`,
            sql`jsonb_exists(${schema.cloudAgentProviderSessions.usageJson} -> 'vaultIds', ${vaultId})`,
          ),
        );
      for (const session of sessions) await enqueue(raviSessionId(session.id), [{ type: "vault_updated" }], []);
    },

    deleteVault: async (vaultId) => {
      const rowId = raviRowId(vaultId, "vault");
      if (rowId) await objects.remove("vault", rowId);
    },

    createSession: async (session) => {
      if ((session.files?.length ?? 0) > 0) unsupported("input files");
      if ((session.memoryStores?.length ?? 0) > 0) unsupported("memory stores");
      if (!input.e2bApiKey) throw new CloudProviderError("invalid_request", "Set the organization's E2B key first (providers/e2b).");
      if (!input.modelApiKey) throw new CloudProviderError("invalid_request", "The Ravi provider needs the organization's model key.");
      const agentRow = raviRowId(session.agentId, "agent");
      const agent = agentRow ? await objects.get<{ spec: ProviderAgentSpec; version: number }>("agent", agentRow) : null;
      if (!agent) throw new CloudProviderError("not_found", "agent not found", 404);
      const environmentRow = raviRowId(session.environmentId, "environment");
      const environment = environmentRow ? await objects.get<{ spec: ProviderEnvironmentSpec }>("environment", environmentRow) : null;
      if (!environment) throw new CloudProviderError("not_found", "environment not found", 404);
      for (const vaultId of session.vaultIds) {
        const rowId = raviRowId(vaultId, "vault");
        if (!rowId || !(await objects.get("vault", rowId))) throw new CloudProviderError("not_found", "vault not found", 404);
      }
      const skills: RaviSessionSpec["skills"] = [];
      for (const ref of agent.spec.skills) {
        const rowId = raviRowId(ref.skillId, "skill");
        const skill = rowId ? await objects.get<SkillValue>("skill", rowId) : null;
        if (!skill) throw new CloudProviderError("not_found", `skill ${ref.skillId} not found`, 404);
        skills.push({ skillId: ref.skillId, version: skill.version, directory: skill.directory, displayTitle: skill.displayTitle, files: skill.files });
      }
      const spec: RaviSessionSpec = {
        agentId: session.agentId,
        agentVersion: session.agentVersion,
        agent: agent.spec,
        environment: environment.spec,
        skills,
        vaultIds: session.vaultIds,
        budgetCents: session.budgetCents,
        resources: session.resources,
        title: session.title,
        metadata: session.metadata,
      };

      const rowId = randomUUID();
      const token = randomBytes(32).toString("base64url");
      await db.insert(schema.cloudAgentProviderSessions).values({
        id: rowId,
        organizationId,
        provider: SESSION_KIND,
        callbackTokenHash: callbackTokenHash(token),
        specJson: { sealed: codec.encrypt(JSON.stringify(spec), scope(organizationId, rowId)) },
        status: "rescheduling",
        usageJson: { ...emptyUsage(), vaultIds: session.vaultIds } as unknown as JsonRecord,
      });
      try {
        const sandbox = await e2b.create({
          template: RAVI_E2B_TEMPLATE,
          timeoutSeconds: sandboxTimeoutSeconds(input.env),
          metadata: { ravi_session: rowId, ravi_organization: organizationId, ...stringRecord(session.metadata) },
        });
        await db
          .update(schema.cloudAgentProviderSessions)
          .set({ sandboxId: sandbox.sandboxId, updatedAt: now() })
          .where(eq(schema.cloudAgentProviderSessions.id, rowId));
        try {
          await e2b.start(sandbox, RAVI_SESSION_COMMAND, {
            RAVI_SESSION_CALLBACK_URL: `${input.callbackBaseUrl.replace(/\/+$/, "")}${RAVI_CALLBACK_PATH}/${rowId}`,
            RAVI_SESSION_TOKEN: token,
            ANTHROPIC_API_KEY: input.modelApiKey,
          });
        } catch (error) {
          await e2b.kill(sandbox.sandboxId).catch(() => undefined);
          throw error;
        }
      } catch (error) {
        await db.delete(schema.cloudAgentProviderSessions).where(eq(schema.cloudAgentProviderSessions.id, rowId));
        throw error;
      }
      return { sessionId: raviSessionId(rowId) };
    },

    sendMessage: (sessionId, text) =>
      enqueue(sessionId, [{ type: "message", text }], [
        { kind: "message", role: "user", text },
        { kind: "status", status: "running", stopReason: null },
      ]),

    confirmTool: (sessionId, toolUseId, decision) =>
      enqueue(
        sessionId,
        [{ type: "confirmation", toolUseId, allow: decision.allow, ...(decision.message ? { message: decision.message } : {}) }],
        [{ kind: "status", status: "running", stopReason: null }],
      ),

    interrupt: (sessionId) => enqueue(sessionId, [{ type: "interrupt" }], []),

    answerCustomTool: (sessionId, toolUseId, answer) =>
      enqueue(sessionId, [{ type: "custom_tool_result", toolUseId, text: answer.text, isError: answer.isError ?? false }], [
        { kind: "status", status: "running", stopReason: null },
      ]),

    getSession: async (sessionId) => {
      const rowId = raviRowId(sessionId, "session");
      if (!rowId) return null;
      const [row] = await db.select().from(schema.cloudAgentProviderSessions).where(sessionWhere(organizationId, rowId)).limit(1);
      if (!row) return null;
      let status = sessionStatus(row.status);
      const seen = (row.lastSeenAt ?? row.createdAt).getTime();
      if (status !== "terminated" && now().getTime() - seen > RAVI_SESSION_STALE_MS) {
        // The sandbox stopped calling back: E2B killed it or it timed out.
        status = "terminated";
        await db.transaction(async (tx) => {
          const [locked] = await tx.select().from(schema.cloudAgentProviderSessions).where(sessionWhere(organizationId, rowId)).for("update").limit(1);
          if (!locked || locked.status === "terminated") return;
          await appendSessionEvents(tx, codec, locked, [
            { id: `rvc_${randomUUID()}`, at: now(), event: { kind: "error", errorType: "sandbox_lost", message: "The sandbox stopped answering.", retrying: false } },
            { id: `rvc_${randomUUID()}`, at: now(), event: { kind: "status", status: "terminated", stopReason: null } },
          ]);
        });
      }
      return { id: sessionId, status, usage: readUsage(row.usageJson) };
    },

    listEvents: async (sessionId, cursor, limit) => {
      const row = await liveSession(sessionId);
      return listSessionEvents(codec, row, cursor, limit);
    },

    listOutputs: async (sessionId) => {
      const row = await liveSession(sessionId);
      return readOutputs(row).map(({ id, name, size, mimeType }) => ({ id, name, size, mimeType }));
    },

    downloadOutput: async (sessionId, outputId) => {
      const row = await liveSession(sessionId);
      const output = readOutputs(row).find((candidate) => candidate.id === outputId);
      if (!output) throw new CloudProviderError("not_found", "file not found", 404);
      if (!input.outputStore) throw new CloudProviderError("unavailable", "Output storage is not configured.", 503);
      const bytes = await input.outputStore.getObject(output.key);
      if (!bytes) throw new CloudProviderError("not_found", "file not found", 404);
      return { body: new Response(bytes).body, contentType: output.mimeType ?? "application/octet-stream", name: output.name, size: bytes.byteLength };
    },

    deleteSession: async (sessionId) => {
      const rowId = raviRowId(sessionId, "session");
      if (!rowId) return;
      const [row] = await db.select().from(schema.cloudAgentProviderSessions).where(sessionWhere(organizationId, rowId)).limit(1);
      if (!row) return;
      if (row.sandboxId && input.e2bApiKey) await e2b.kill(row.sandboxId);
      await db.transaction(async (tx) => {
        await tx.delete(schema.cloudAgentProviderEvents).where(eq(schema.cloudAgentProviderEvents.sessionId, row.id));
        await tx
          .update(schema.cloudAgentProviderSessions)
          .set({ status: "terminated", deletedAt: now(), inboxJson: [], specJson: {}, updatedAt: now() })
          .where(eq(schema.cloudAgentProviderSessions.id, row.id));
      });
    },

    uploadFile: async () => unsupported("input files"),
    // Nothing was uploaded, so there is nothing to delete.
    deleteFile: async () => undefined,
    addEgressSecret: async () => unsupported("secrets substituted at egress"),
    defineOutcome: async () => unsupported("outcomes"),
    createMemoryStore: async () => unsupported("memory stores"),
    archiveMemoryStore: async () => undefined,
    verifyWebhook: async () => unsupported("webhooks"),
  };
}

/**
 * The organization's provider with Ravi ids routed to the Ravi provider:
 * calls that name a session, vault, agent, environment or skill starting with
 * `ravi_` go to `ravi()`, everything else to `primary`. Lets every reader that
 * only knows the organization (sync, approvals, questions, stop, the tick)
 * reach a Ravi session unchanged.
 */
export function routeRaviIds(primary: CloudAgentProvider, ravi: () => Promise<CloudAgentProvider>): CloudAgentProvider {
  let pending: Promise<CloudAgentProvider> | null = null;
  const pick = (id: string | null | undefined) => (isRaviProviderId(id) ? (pending ??= ravi()) : Promise.resolve(primary));
  return {
    name: primary.name,
    capabilities: primary.capabilities,
    verifyKey: () => primary.verifyKey(),
    ensureSkill: async (skill) => (await pick(skill.existingSkillId)).ensureSkill(skill),
    upsertAgent: async (spec, existing) => (await pick(existing?.agentId)).upsertAgent(spec, existing),
    ensureEnvironment: async (spec, existingId) => (await pick(existingId)).ensureEnvironment(spec, existingId),
    createVault: (vault) => primary.createVault(vault),
    addMcpCredential: async (vaultId, credential) => (await pick(vaultId)).addMcpCredential(vaultId, credential),
    updateMcpCredential: async (vaultId, credentialId, credential) => (await pick(vaultId)).updateMcpCredential(vaultId, credentialId, credential),
    deleteVault: async (vaultId) => (await pick(vaultId)).deleteVault(vaultId),
    createSession: async (session) => (await pick(session.agentId)).createSession(session),
    sendMessage: async (sessionId, text) => (await pick(sessionId)).sendMessage(sessionId, text),
    confirmTool: async (sessionId, toolUseId, decision) => (await pick(sessionId)).confirmTool(sessionId, toolUseId, decision),
    interrupt: async (sessionId) => (await pick(sessionId)).interrupt(sessionId),
    getSession: async (sessionId) => (await pick(sessionId)).getSession(sessionId),
    listEvents: async (sessionId, cursor, limit) => (await pick(sessionId)).listEvents(sessionId, cursor, limit),
    listOutputs: async (sessionId) => (await pick(sessionId)).listOutputs(sessionId),
    downloadOutput: async (sessionId, outputId) => (await pick(sessionId)).downloadOutput(sessionId, outputId),
    deleteSession: async (sessionId) => (await pick(sessionId)).deleteSession(sessionId),
    uploadFile: (file) => primary.uploadFile(file),
    deleteFile: async (fileId) => (await pick(fileId)).deleteFile(fileId),
    addEgressSecret: async (vaultId, secret) => (await pick(vaultId)).addEgressSecret(vaultId, secret),
    answerCustomTool: async (sessionId, toolUseId, answer) => (await pick(sessionId)).answerCustomTool(sessionId, toolUseId, answer),
    defineOutcome: async (sessionId, outcome) => (await pick(sessionId)).defineOutcome(sessionId, outcome),
    createMemoryStore: (store) => primary.createMemoryStore(store),
    archiveMemoryStore: async (storeId) => (await pick(storeId)).archiveMemoryStore(storeId),
    verifyWebhook: (delivery) => primary.verifyWebhook(delivery),
  };
}

// ---------------------------------------------------------------------------
// Sessions and events, shared with the callback routes

export function sessionWhere(organizationId: string | null, rowId: string) {
  return and(
    eq(schema.cloudAgentProviderSessions.id, rowId),
    eq(schema.cloudAgentProviderSessions.provider, SESSION_KIND),
    isNull(schema.cloudAgentProviderSessions.deletedAt),
    organizationId ? eq(schema.cloudAgentProviderSessions.organizationId, organizationId) : undefined,
  );
}

/** The sealed spec of a session (for the sandbox). */
export function readSessionSpec(codec: CloudSecretCodec, row: Row): RaviSessionSpec {
  const sealed = (row.specJson as { sealed?: unknown }).sealed;
  if (typeof sealed !== "string") throw new CloudProviderError("not_found", "session spec not found", 404);
  return JSON.parse(codec.decrypt(sealed, scope(row.organizationId, row.id))) as RaviSessionSpec;
}

/** The vaults' MCP credentials, as the sandbox's runtime connects with them. */
export async function readSessionCredentials(codec: CloudSecretCodec, row: Row, vaultIds: readonly string[]) {
  const objects = objectStore(row.organizationId, codec);
  const credentials: (SealedCredential & { vaultId: string; credentialId: string })[] = [];
  for (const vaultId of vaultIds) {
    const rowId = raviRowId(vaultId, "vault");
    const vault = rowId ? await objects.get<VaultValue>("vault", rowId) : null;
    if (!vault) continue;
    for (const [credentialId, credential] of Object.entries(vault.credentials)) credentials.push({ ...credential, vaultId, credentialId });
  }
  return credentials;
}

export type RaviStoredInboxItem = { id: string; at: string; sealed: string };

function sealInboxItem(codec: CloudSecretCodec, row: Row, item: RaviInboxItem, at: Date): RaviStoredInboxItem {
  return { id: `rvi_${randomUUID()}`, at: at.toISOString(), sealed: codec.encrypt(JSON.stringify(item), scope(row.organizationId, row.id)) };
}

export function openInboxItem(codec: CloudSecretCodec, row: Row, item: RaviStoredInboxItem): { id: string; at: string } & RaviInboxItem {
  return { id: item.id, at: item.at, ...(JSON.parse(codec.decrypt(item.sealed, scope(row.organizationId, row.id))) as RaviInboxItem) };
}

/**
 * Appends events to a session (sealed), skipping ids it already has, with
 * sequences from the session's own counter; moves the session's status with
 * the last status event. The caller holds the session row (`FOR UPDATE`).
 */
export async function appendSessionEvents(
  tx: Executor,
  codec: CloudSecretCodec,
  row: Row,
  events: { id: string; at: Date; event: StoredEvent }[],
): Promise<number> {
  if (events.length === 0) return 0;
  const ids = [...new Set(events.map((entry) => entry.id))];
  const known = new Set(
    (
      await tx
        .select({ id: schema.cloudAgentProviderEvents.sourceEventId })
        .from(schema.cloudAgentProviderEvents)
        .where(and(eq(schema.cloudAgentProviderEvents.sessionId, row.id), inArray(schema.cloudAgentProviderEvents.sourceEventId, ids)))
    ).map((entry) => entry.id),
  );
  const fresh = events.filter((entry, index) => !known.has(entry.id) && events.findIndex((other) => other.id === entry.id) === index);
  if (fresh.length === 0) return 0;
  const [counter] = await tx
    .update(schema.cloudAgentProviderSessions)
    .set({ eventCount: sql`${schema.cloudAgentProviderSessions.eventCount} + ${fresh.length}` })
    .where(eq(schema.cloudAgentProviderSessions.id, row.id))
    .returning({ eventCount: schema.cloudAgentProviderSessions.eventCount });
  const first = (counter?.eventCount ?? fresh.length) - fresh.length + 1;
  await tx.insert(schema.cloudAgentProviderEvents).values(
    fresh.map((entry, index) => ({
      sessionId: row.id,
      sequence: first + index,
      sourceEventId: entry.id,
      eventJson: { sealed: codec.encrypt(JSON.stringify(entry.event), scope(row.organizationId, row.id)) },
      occurredAt: entry.at,
    })),
  );
  const lastStatus = [...fresh].reverse().find((entry) => entry.event.kind === "status")?.event;
  if (lastStatus?.kind === "status") {
    await tx
      .update(schema.cloudAgentProviderSessions)
      .set({ status: lastStatus.status, updatedAt: new Date() })
      .where(eq(schema.cloudAgentProviderSessions.id, row.id));
  }
  return fresh.length;
}

export async function listSessionEvents(codec: CloudSecretCodec, row: Row, cursor: string | null, limit: number): Promise<ProviderEventPage> {
  const after = cursor && /^\d+$/.test(cursor) ? Number(cursor) : 0;
  const rows = await db
    .select()
    .from(schema.cloudAgentProviderEvents)
    .where(and(eq(schema.cloudAgentProviderEvents.sessionId, row.id), gt(schema.cloudAgentProviderEvents.sequence, after)))
    .orderBy(asc(schema.cloudAgentProviderEvents.sequence))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const events: ProviderEvent[] = [];
  for (const entry of page) {
    const sealed = (entry.eventJson as { sealed?: unknown }).sealed;
    if (typeof sealed !== "string") continue;
    const event = JSON.parse(codec.decrypt(sealed, scope(row.organizationId, row.id))) as StoredEvent;
    events.push({ ...event, id: entry.sourceEventId, at: entry.occurredAt } as ProviderEvent);
  }
  const last = page.at(-1);
  return { events, cursor: last ? String(last.sequence) : (cursor ?? String(after)), hasMore: rows.length > limit };
}

export type RaviStoredOutput = ProviderOutput & { key: string; sha256: string; at: string };

export function readOutputs(row: Pick<Row, "outputsJson">): RaviStoredOutput[] {
  return (row.outputsJson ?? []).filter(
    (entry): entry is RaviStoredOutput & JsonRecord => typeof entry.id === "string" && typeof entry.key === "string" && typeof entry.name === "string",
  );
}

export function readUsage(raw: JsonRecord | null | undefined): ProviderUsage {
  const value = (raw ?? {}) as Record<string, unknown>;
  const count = (key: string) => (typeof value[key] === "number" && Number.isFinite(value[key]) ? Math.max(0, Math.round(value[key] as number)) : 0);
  return {
    inputTokens: count("inputTokens"),
    outputTokens: count("outputTokens"),
    cacheReadTokens: count("cacheReadTokens"),
    cacheWriteTokens: count("cacheWriteTokens"),
    listCostCents: typeof value.listCostCents === "number" && Number.isFinite(value.listCostCents) ? Math.max(0, value.listCostCents) : null,
    activeSeconds: count("activeSeconds"),
  };
}

export function eventTextLimit(text: string) {
  return text.length > MAX_EVENT_TEXT ? `${text.slice(0, MAX_EVENT_TEXT - 1)}…` : text;
}

function emptyUsage(): ProviderUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, listCostCents: 0, activeSeconds: 0 };
}

function sessionStatus(value: string): ProviderSessionStatus {
  return value === "running" || value === "idle" || value === "terminated" ? value : "rescheduling";
}

function sealedCredential(credential: ProviderMcpCredential): SealedCredential {
  return { ...credential, accessTokenExpiresAt: credential.accessTokenExpiresAt.toISOString() };
}

function scope(organizationId: string, recordId: string) {
  // The cloud codec has no purpose of its own for provider records yet; `credential` binds them to their row.
  return { organizationId, purpose: "credential" as const, recordId };
}

function stringRecord(value: Record<string, string>) {
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value).slice(0, 20)) if (typeof item === "string") out[key.slice(0, 64)] = item.slice(0, 200);
  return out;
}

function sandboxTimeoutSeconds(env: NodeJS.ProcessEnv | undefined) {
  const raw = Number(env?.RAVI_CLOUD_PROVIDER_RAVI_SANDBOX_SECONDS);
  return Number.isInteger(raw) && raw >= 300 && raw <= 86_400 ? raw : SANDBOX_TIMEOUT_SECONDS;
}

/** Agents, environments, vaults and skills as sealed rows (see the header). */
function objectStore(organizationId: string, codec: CloudSecretCodec) {
  const where = (kind: ObjectKind, rowId: string) =>
    and(
      eq(schema.cloudAgentProviderSessions.id, rowId),
      eq(schema.cloudAgentProviderSessions.organizationId, organizationId),
      eq(schema.cloudAgentProviderSessions.provider, `ravi:${kind}`),
      isNull(schema.cloudAgentProviderSessions.deletedAt),
    );
  return {
    async get<T>(kind: ObjectKind, rowId: string): Promise<T | null> {
      const [row] = await db
        .select({ specJson: schema.cloudAgentProviderSessions.specJson })
        .from(schema.cloudAgentProviderSessions)
        .where(where(kind, rowId))
        .limit(1);
      const sealed = (row?.specJson as { sealed?: unknown } | undefined)?.sealed;
      return typeof sealed === "string" ? (JSON.parse(codec.decrypt(sealed, scope(organizationId, rowId))) as T) : null;
    },
    async put(kind: ObjectKind, rowId: string | null, value: unknown): Promise<string> {
      const id = rowId ?? randomUUID();
      const specJson = { sealed: codec.encrypt(JSON.stringify(value), scope(organizationId, id)) };
      if (rowId) {
        await db
          .update(schema.cloudAgentProviderSessions)
          .set({ specJson, updatedAt: new Date() })
          .where(where(kind, rowId));
        return rowId;
      }
      await db.insert(schema.cloudAgentProviderSessions).values({
        id,
        organizationId,
        provider: `ravi:${kind}`,
        // Never a token's hash: records never authenticate a callback.
        callbackTokenHash: `record:${id}`,
        specJson,
        status: "idle",
      });
      return id;
    },
    async remove(kind: ObjectKind, rowId: string) {
      await db.delete(schema.cloudAgentProviderSessions).where(where(kind, rowId));
    },
  };
}

// ---------------------------------------------------------------------------
// E2B over REST (the Console has no E2B SDK): the sandboxes API with the
// organization's key, and envd's Connect `process.Process/Start` to run the
// session command in the background.

type E2bSandbox = { sandboxId: string; domain: string; envdAccessToken: string | null };

function e2bClient(input: { apiKey: string; fetch: typeof fetch; timeoutMs: number; apiUrl: string }) {
  const api = input.apiUrl.replace(/\/+$/, "");
  const request = async (path: string, init: RequestInit) => {
    let response: Response;
    try {
      response = await input.fetch(`${api}${path}`, {
        ...init,
        headers: { "x-api-key": input.apiKey, "content-type": "application/json", ...(init.headers ?? {}) },
        signal: AbortSignal.timeout(input.timeoutMs),
      });
    } catch (error) {
      throw new CloudProviderError("unavailable", `E2B did not answer: ${error instanceof Error ? error.message : "network error"}`.slice(0, 300), null);
    }
    return response;
  };

  return {
    async verify() {
      const response = await request("/sandboxes", { method: "GET" });
      if (response.status === 401 || response.status === 403) throw new CloudProviderError("auth", "E2B rejected the key.", response.status);
      if (!response.ok) throw await e2bFailure(response);
    },

    async create(sandbox: { template: string; timeoutSeconds: number; metadata: Record<string, string> }): Promise<E2bSandbox> {
      const response = await request("/sandboxes", {
        method: "POST",
        body: JSON.stringify({ templateID: sandbox.template, timeout: sandbox.timeoutSeconds, metadata: sandbox.metadata, autoPause: false }),
      });
      if (!response.ok) throw await e2bFailure(response);
      const body = (await response.json().catch(() => ({}))) as { sandboxID?: unknown; domain?: unknown; envdAccessToken?: unknown };
      if (typeof body.sandboxID !== "string" || !body.sandboxID) throw new CloudProviderError("unknown", "E2B returned no sandbox id.");
      return {
        sandboxId: body.sandboxID,
        domain: typeof body.domain === "string" && body.domain ? body.domain : E2B_DOMAIN,
        envdAccessToken: typeof body.envdAccessToken === "string" && body.envdAccessToken ? body.envdAccessToken : null,
      };
    },

    /** Starts `command` in the background and returns once envd reports its pid; the command keeps running. */
    async start(sandbox: E2bSandbox, command: string, envs: Record<string, string>) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), input.timeoutMs);
      try {
        const response = await input.fetch(`https://${ENVD_PORT}-${sandbox.sandboxId}.${sandbox.domain}/process.Process/Start`, {
          method: "POST",
          headers: {
            "content-type": "application/connect+json",
            "connect-protocol-version": "1",
            authorization: `Basic ${Buffer.from("user:").toString("base64")}`,
            ...(sandbox.envdAccessToken ? { "x-access-token": sandbox.envdAccessToken } : {}),
          },
          body: connectEnvelope({ process: { cmd: "/bin/bash", args: ["-l", "-c", command], envs }, tag: "ravi-session" }),
          signal: controller.signal,
        });
        if (!response.ok || !response.body) throw await e2bFailure(response);
        const reader = response.body.getReader();
        const buffered = { bytes: new Uint8Array(0) };
        try {
          for (let index = 0; index < 4; index += 1) {
            const message = await readConnectMessage(reader, buffered);
            if (!message) break;
            if (message.end) {
              const error = (message.json as { error?: { message?: unknown } }).error;
              throw new CloudProviderError("unavailable", `E2B could not start the session: ${typeof error?.message === "string" ? error.message : "stream ended"}`.slice(0, 300));
            }
            const event = (message.json as { event?: { start?: { pid?: unknown } } }).event;
            if (event?.start) return;
          }
          throw new CloudProviderError("unavailable", "E2B did not report the session command as started.");
        } finally {
          await reader.cancel().catch(() => undefined);
        }
      } catch (error) {
        if (error instanceof CloudProviderError) throw error;
        throw new CloudProviderError("unavailable", `E2B could not start the session: ${error instanceof Error ? error.message : "unknown"}`.slice(0, 300));
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    },

    async kill(sandboxId: string) {
      const response = await request(`/sandboxes/${encodeURIComponent(sandboxId)}`, { method: "DELETE" });
      if (response.status === 404 || response.ok) return;
      throw await e2bFailure(response);
    },
  };
}

async function e2bFailure(response: Response) {
  const body = (await response.json().catch(() => null)) as { message?: unknown } | null;
  const detail = typeof body?.message === "string" ? `: ${body.message.slice(0, 200)}` : "";
  // 401 here is the E2B key, never the organization's model key (`auth` would mark that one invalid).
  const kind =
    response.status === 404
      ? "not_found"
      : response.status === 429
        ? "rate_limited"
        : response.status >= 500
          ? "unavailable"
          : "invalid_request";
  const what = response.status === 401 || response.status === 403 ? "E2B rejected the organization's E2B key; an owner or admin sets a new one" : `E2B answered ${response.status}`;
  return new CloudProviderError(kind, `${what}${detail}`, response.status);
}

/** One Connect stream message: flags (0x02 ends the stream), a 4-byte big-endian length, then JSON. */
export function connectEnvelope(message: unknown, flags = 0) {
  const json = new TextEncoder().encode(JSON.stringify(message));
  const out = new Uint8Array(5 + json.byteLength);
  out[0] = flags;
  new DataView(out.buffer).setUint32(1, json.byteLength, false);
  out.set(json, 5);
  return out;
}

async function readConnectMessage(reader: ReadableStreamDefaultReader<Uint8Array>, buffered: { bytes: Uint8Array }) {
  const need = async (size: number) => {
    while (buffered.bytes.byteLength < size) {
      const { value, done } = await reader.read();
      if (done) return false;
      const next = new Uint8Array(buffered.bytes.byteLength + value.byteLength);
      next.set(buffered.bytes);
      next.set(value, buffered.bytes.byteLength);
      buffered.bytes = next;
    }
    return true;
  };
  if (!(await need(5))) return null;
  const flags = buffered.bytes[0]!;
  const length = new DataView(buffered.bytes.buffer, buffered.bytes.byteOffset).getUint32(1, false);
  if (length > 1024 * 1024 || !(await need(5 + length))) return null;
  const json = JSON.parse(new TextDecoder().decode(buffered.bytes.slice(5, 5 + length)) || "{}") as unknown;
  buffered.bytes = buffered.bytes.slice(5 + length);
  return { end: (flags & 0x02) !== 0, json };
}
