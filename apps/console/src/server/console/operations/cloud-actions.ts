// External agents as actions (F4): launch a Cursor background agent or a
// Devin session with the organization's own key, from a project the person may
// write. Writes, always asked (`CLOUD_ALWAYS_ASK_TOOLS`), project-bound: a
// cloud run may call them in its own project after a person approves. The keys
// are the organization's secrets `CURSOR_API_KEY` and `DEVIN_API_KEY`
// (`cloud_agent_secrets`, a project's own secret first); they never leave the
// server except in the call to that service. Each returns the external URL.
// See `.ravi/specs/console/operations/SPEC.md`.

import { z } from "zod";

import type { ConsoleFeatureKey } from "@/features/console/types";
import { ConsoleApiError } from "@/server/console/api-error";
import type { CloudSecretCodec } from "@/server/console/cloud-agents/crypto";
import type { JsonSchemaObject } from "@/server/console/pages/connectors/catalog";
import type { findAccessibleProjectRecord } from "@/server/console/project-access";
import type { JsonRecord } from "@/server/db/schema";

import { consoleFeatureEnabled, operationForbidden, PROJECT_PROPERTY, previewText, resolveOperationProject, withOperationErrors } from "./context";
import type { OperationActor, OperationChangeLine, OperationDefinition, OperationHandler, OperationPreflightNeed } from "./types";
import { roleAllows } from "@/server/console/authorization";

export const CURSOR_LAUNCH_OPERATION_ID = "ravi.actions.cursor.launch";
export const DEVIN_START_OPERATION_ID = "ravi.actions.devin.start";
export const CURSOR_API_KEY_SECRET = "CURSOR_API_KEY";
export const DEVIN_API_KEY_SECRET = "DEVIN_API_KEY";

const CURSOR_AGENTS_URL = "https://api.cursor.com/v0/agents";
const DEVIN_SESSIONS_URL = "https://api.devin.ai/v1/sessions";
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_PROMPT_CHARS = 20_000;
const CLOUD_AGENTS_FEATURE: ConsoleFeatureKey = "console.cloud_agents";

/** Reads an organization secret by name (`readOrgSecretValue` in `cloud-agents/secrets.ts`). */
export type ActionSecretReader = (
  organizationId: string,
  projectId: string,
  name: string,
  options?: { codec?: CloudSecretCodec; now?: () => Date },
) => Promise<string | null>;

/** Whether an organization secret is set for a project, without its value (`orgSecretExists` in `cloud-agents/secrets.ts`). */
export type ActionSecretPresence = (organizationId: string, projectId: string, name: string) => Promise<boolean>;

export type ActionsOperationDeps = {
  fetch?: typeof fetch;
  /** The organization's secret value (a project's own first), or null. */
  readSecret?: ActionSecretReader;
  /** Whether the secret is set (a project's own or the organization's), without reading its value; for the preflight. */
  secretExists?: ActionSecretPresence;
  findProject?: typeof findAccessibleProjectRecord;
  featureEnabled?: (actor: OperationActor, key: ConsoleFeatureKey) => Promise<boolean>;
  /** Audit of a launch; defaults to `recordCloudAudit`. */
  audit?: (input: { actor: OperationActor; projectId: string; action: string; targetId: string; after: Record<string, unknown> }) => Promise<void>;
};

// ---------------------------------------------------------------------------
// Inputs

const projectSchema = z.string().trim().min(1).max(200);
const promptSchema = z.string().trim().min(1).max(MAX_PROMPT_CHARS);
const repositorySchema = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .transform((value, ctx) => {
    const url = githubRepositoryUrl(value);
    if (!url) ctx.addIssue({ code: "custom", message: "repository is owner/name or https://github.com/owner/name." });
    return url ?? value;
  });

export const cursorLaunchInputSchema = z
  .object({
    project: projectSchema,
    repository: repositorySchema,
    prompt: promptSchema,
    ref: z.string().trim().min(1).max(200).optional(),
    branchName: z.string().trim().min(1).max(200).optional(),
    autoCreatePr: z.boolean().optional(),
    model: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

export const devinStartInputSchema = z
  .object({
    project: projectSchema,
    prompt: promptSchema,
    title: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

function objectSchema(properties: JsonSchemaObject["properties"], required: string[]): JsonSchemaObject {
  return { type: "object", additionalProperties: false, properties, required };
}

// ---------------------------------------------------------------------------
// Handlers

export function actionsOperations(deps: ActionsOperationDeps = {}): OperationHandler[] {
  const cursorLaunch: OperationHandler = {
    definition: writeDefinition({
      id: CURSOR_LAUNCH_OPERATION_ID,
      title: "Launch a Cursor background agent",
      description: `Start a Cursor background agent on a GitHub repository with the organization's Cursor key (the secret ${CURSOR_API_KEY_SECRET}), as this person, from a project they can write. The agent works on its own branch (and opens a pull request with autoCreatePr). Returns the agent's id, status and its Cursor URL. Always waits for a person's approval.`,
      inputSchema: () =>
        objectSchema(
          {
            project: PROJECT_PROPERTY,
            repository: { type: "string", minLength: 1, maxLength: 300, description: "The GitHub repository: owner/name or https://github.com/owner/name." },
            prompt: { type: "string", minLength: 1, maxLength: MAX_PROMPT_CHARS, description: "What the Cursor agent should do." },
            ref: { type: "string", minLength: 1, maxLength: 200, description: "Branch, tag or commit to start from. Defaults to the default branch." },
            branchName: { type: "string", minLength: 1, maxLength: 200, description: "The branch the agent pushes to. Cursor names one by default." },
            autoCreatePr: { type: "boolean", description: "Open a pull request when the agent finishes (default false)." },
            model: { type: "string", minLength: 1, maxLength: 100, description: "A Cursor model name. Cursor picks one by default." },
          },
          ["project", "repository", "prompt"],
        ),
      validateInput: (input) => {
        cursorLaunchInputSchema.parse(input);
      },
      preflight: async (actor, input) =>
        secretPreflight(actor, cursorLaunchInputSchema.parse(input).project, CURSOR_API_KEY_SECRET, "Cursor", deps),
    }),
    projectBound: true,
    run: ({ actor, input }) =>
      withOperationErrors(async () => {
        const parsed = cursorLaunchInputSchema.parse(input);
        const project = await requireActionProject(actor, parsed.project, deps);
        const key = await requireSecret(actor, project.id, CURSOR_API_KEY_SECRET, "Cursor", deps);
        const body = {
          prompt: { text: parsed.prompt },
          source: { repository: parsed.repository, ...(parsed.ref ? { ref: parsed.ref } : {}) },
          ...(parsed.branchName || parsed.autoCreatePr !== undefined
            ? { target: { ...(parsed.branchName ? { branchName: parsed.branchName } : {}), ...(parsed.autoCreatePr !== undefined ? { autoCreatePr: parsed.autoCreatePr } : {}) } }
            : {}),
          ...(parsed.model ? { model: parsed.model } : {}),
        };
        const result = (await callExternal("Cursor", CURSOR_AGENTS_URL, key, body, deps)) as {
          id?: unknown;
          status?: unknown;
          target?: { url?: unknown; branchName?: unknown; prUrl?: unknown };
        };
        if (typeof result.id !== "string" || !result.id) throw externalFailure("Cursor returned no agent id.");
        const url = typeof result.target?.url === "string" && result.target.url ? result.target.url : `https://cursor.com/agents?id=${encodeURIComponent(result.id)}`;
        const output = {
          provider: "cursor" as const,
          id: result.id,
          status: typeof result.status === "string" ? result.status : null,
          url,
          repository: parsed.repository,
          branchName: typeof result.target?.branchName === "string" ? result.target.branchName : null,
        };
        await audit(deps, { actor, projectId: project.id, action: "cloud_agents.action.cursor_launched", targetId: result.id, after: { repository: parsed.repository, url } });
        return output;
      }),
    describeChange: (input) => {
      const lines: OperationChangeLine[] = [{ label: "ação", value: "iniciar um agente do Cursor com a chave da organização" }];
      if (typeof input.project === "string") lines.push({ label: "projeto", value: input.project });
      if (typeof input.repository === "string") lines.push({ label: "repositório", value: input.repository });
      if (typeof input.ref === "string") lines.push({ label: "a partir de", value: input.ref });
      if (typeof input.prompt === "string") lines.push({ label: "pedido", value: previewText(input.prompt) });
      if (input.autoCreatePr === true) lines.push({ label: "pull request", value: "abre um PR ao terminar" });
      return lines;
    },
  };

  const devinStart: OperationHandler = {
    definition: writeDefinition({
      id: DEVIN_START_OPERATION_ID,
      title: "Start a Devin session",
      description: `Start a Devin session with the organization's Devin key (the secret ${DEVIN_API_KEY_SECRET}), as this person, from a project they can write. Returns the session id and its Devin URL. Always waits for a person's approval.`,
      inputSchema: () =>
        objectSchema(
          {
            project: PROJECT_PROPERTY,
            prompt: { type: "string", minLength: 1, maxLength: MAX_PROMPT_CHARS, description: "What Devin should do." },
            title: { type: "string", minLength: 1, maxLength: 200, description: "The session's title in Devin." },
          },
          ["project", "prompt"],
        ),
      validateInput: (input) => {
        devinStartInputSchema.parse(input);
      },
      preflight: async (actor, input) =>
        secretPreflight(actor, devinStartInputSchema.parse(input).project, DEVIN_API_KEY_SECRET, "Devin", deps),
    }),
    projectBound: true,
    run: ({ actor, input }) =>
      withOperationErrors(async () => {
        const parsed = devinStartInputSchema.parse(input);
        const project = await requireActionProject(actor, parsed.project, deps);
        const key = await requireSecret(actor, project.id, DEVIN_API_KEY_SECRET, "Devin", deps);
        const result = (await callExternal("Devin", DEVIN_SESSIONS_URL, key, { prompt: parsed.prompt, ...(parsed.title ? { title: parsed.title } : {}) }, deps)) as {
          session_id?: unknown;
          url?: unknown;
        };
        if (typeof result.session_id !== "string" || !result.session_id) throw externalFailure("Devin returned no session id.");
        const url = typeof result.url === "string" && result.url ? result.url : `https://app.devin.ai/sessions/${encodeURIComponent(result.session_id)}`;
        await audit(deps, { actor, projectId: project.id, action: "cloud_agents.action.devin_started", targetId: result.session_id, after: { url } });
        return { provider: "devin" as const, id: result.session_id, url };
      }),
    describeChange: (input) => {
      const lines: OperationChangeLine[] = [{ label: "ação", value: "iniciar uma sessão do Devin com a chave da organização" }];
      if (typeof input.project === "string") lines.push({ label: "projeto", value: input.project });
      if (typeof input.title === "string") lines.push({ label: "título", value: previewText(input.title) });
      if (typeof input.prompt === "string") lines.push({ label: "pedido", value: previewText(input.prompt) });
      return lines;
    },
  };

  return [cursorLaunch, devinStart];
}

export const ACTIONS_OPERATIONS: readonly OperationHandler[] = actionsOperations();

// ---------------------------------------------------------------------------

type DefinitionInput = Omit<OperationDefinition, "class" | "needsConfirmation" | "surfaces" | "guests">;

function writeDefinition(input: DefinitionInput): OperationDefinition {
  return { ...input, class: "write", needsConfirmation: true, surfaces: ["mcp"], guests: false };
}

/** An org member who deploys and runs cloud agents, with the feature on, in a project they can write. */
async function requireActionProject(actor: OperationActor, projectRef: string, deps: ActionsOperationDeps) {
  const role = actor.kind === "member" ? actor.orgRole : null;
  if (!role || !roleAllows(role, "organization.cloud_agents.write")) throw operationForbidden("Only organization owners, admins and developers launch external agents.");
  if (!(await (deps.featureEnabled ?? consoleFeatureEnabled)(actor, CLOUD_AGENTS_FEATURE))) {
    throw operationForbidden("Cloud agents (console.cloud_agents) are not enabled for this organization or role.");
  }
  return resolveOperationProject(actor, projectRef, { access: "write", findProject: deps.findProject });
}

async function requireSecret(actor: OperationActor, projectId: string, name: string, service: string, deps: ActionsOperationDeps) {
  const value = await (deps.readSecret ?? readActionSecret)(actor.organizationId, projectId, name);
  if (!value) throw new ConsoleApiError(409, secretMissing(service, name));
  return value;
}

function secretMissing(service: string, name: string) {
  return {
    error: "cloud_secret_missing",
    reason: `${service} needs the organization secret ${name}: an owner or admin sets it with \`ravi cloud secrets set ${name}\` (or in the Console).`,
  };
}

/**
 * The preflight of a launch (MCP, a client that can open a link): the same role, feature and project checks as the run, then
 * whether the key is set. Missing, an owner or admin is sent to the project's secrets page in the Console, where the key is
 * typed; nothing about the key travels in the link. Anyone else cannot set it, so the call ends here with
 * `cloud_secret_missing`, as the run would.
 */
async function secretPreflight(
  actor: OperationActor,
  projectRef: string,
  name: string,
  service: string,
  deps: ActionsOperationDeps,
): Promise<OperationPreflightNeed | null> {
  const project = await requireActionProject(actor, projectRef, deps);
  if (await (deps.secretExists ?? actionSecretExists)(actor.organizationId, project.id, name)) return null;
  const refusal = secretMissing(service, name);
  const role = actor.kind === "member" ? actor.orgRole : null;
  if (!role || !roleAllows(role, "organization.cloud_agents.manage")) throw new ConsoleApiError(409, refusal);
  return {
    message: `${service} needs the organization's ${service} key (the secret ${name}), and it is not set. Open the Ravi Console to add it to this project or the organization, then come back and continue. Nothing has changed yet.`,
    path: `/p/${project.id}/cloud/secrets`,
    refusal,
  };
}

async function callExternal(service: string, url: string, key: string, body: unknown, deps: ActionsOperationDeps): Promise<unknown> {
  let response: Response;
  try {
    response = await (deps.fetch ?? fetch)(url, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw externalFailure(`${service} did not answer.`);
  }
  const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok) {
    const message = [payload?.message, payload?.error, payload?.detail].find((value): value is string => typeof value === "string");
    const why =
      response.status === 401 || response.status === 403
        ? `${service} rejected the organization's key (${response.status}); an owner or admin sets a new one.`
        : `${service} answered ${response.status}${message ? `: ${message.slice(0, 300)}` : "."}`;
    throw externalFailure(why, response.status === 429 ? 429 : 502);
  }
  return payload ?? {};
}

function externalFailure(reason: string, status = 502) {
  return new ConsoleApiError(status, { error: "action_failed", reason });
}

async function audit(deps: ActionsOperationDeps, input: Parameters<NonNullable<ActionsOperationDeps["audit"]>>[0]) {
  if (deps.audit) return deps.audit(input);
  const { recordCloudAudit } = await import("@/server/console/cloud-agents/records");
  await recordCloudAudit({
    organizationId: input.actor.organizationId,
    projectId: input.projectId,
    actorType: "user",
    actorId: input.actor.userId,
    action: input.action,
    targetType: "external_agent",
    targetId: input.targetId,
    requestId: input.actor.requestId,
    after: input.after as JsonRecord,
  });
}

/**
 * The organization's secret value, the project's own first: `readOrgSecretValue`
 * in `cloud-agents/secret-values.ts`, imported lazily to keep this module out of the
 * services' graph. The leaf module, never `secrets.ts`: loading `secrets.ts` first
 * enters the cloud agents import cycle and throws before anything runs.
 */
export const readActionSecret: ActionSecretReader = async (organizationId, projectId, name, options = {}) => {
  const { readOrgSecretValue } = await import("@/server/console/cloud-agents/secret-values");
  return readOrgSecretValue(organizationId, projectId, name, { codec: options.codec, now: options.now?.() });
};

/** `orgSecretExists` in `cloud-agents/secret-values.ts`, imported lazily like `readActionSecret`. */
export const actionSecretExists: ActionSecretPresence = async (organizationId, projectId, name) => {
  const { orgSecretExists } = await import("@/server/console/cloud-agents/secret-values");
  return orgSecretExists(organizationId, projectId, name);
};

function githubRepositoryUrl(value: string) {
  const match = /^(?:https:\/\/github\.com\/)?([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100}?)(?:\.git)?\/?$/.exec(value.trim());
  return match ? `https://github.com/${match[1]}/${match[2]}` : null;
}
