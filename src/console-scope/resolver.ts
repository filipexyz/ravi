import { homedir } from "node:os";
import { resolve as resolvePath } from "node:path";
import { ConsoleApiClient, normalizeConsoleUrl } from "../cloud-auth/client.js";
import { CloudAuthError, isCloudAuthError } from "../cloud-auth/errors.js";
import { deleteCloudCredentials, readCloudCredentials, writeCloudCredentials } from "../cloud-auth/storage.js";
import { DEFAULT_CONSOLE_URL, type CloudCredentials } from "../cloud-auth/types.js";
import { listCloudProjects, type CloudProjectListResult, type CloudProjectPayload } from "../cloud-projects/client.js";
import { authenticatedSessionWorkspace, parseCallerCwd } from "../cli/caller-cwd.js";
import { getContext, type ToolContext } from "../cli/context.js";
import {
  getConsoleScopeDefault,
  listConsoleScopeDefaultsForTargets,
  normalizeConsoleScopeTarget,
  normalizeWorkspaceScopeKey,
  upsertConsoleScopeDefault,
  deleteConsoleScopeDefault,
  type UpsertConsoleScopeDefaultInput,
} from "./store.js";
import {
  type ConsoleScopeCandidate,
  type ConsoleScopeDefault,
  type ConsoleScopeExplanation,
  type ConsoleScopeKind,
  type ConsoleScopeOrganization,
  type ConsoleScopeProject,
  type ConsoleScopeSource,
  type ConsoleScopeTarget,
  type ResolvedConsoleScope,
} from "./types.js";

export interface ConsoleScopeResolverDeps {
  client?: ConsoleApiClient;
  readCredentials?: typeof readCloudCredentials;
  writeCredentials?: typeof writeCloudCredentials;
  deleteCredentials?: typeof deleteCloudCredentials;
  listProjects?: typeof listCloudProjects;
  lookupLocalAgent?: (id: string) => { id: string } | null;
  /** The configured cwd of a local agent (its workspace), or null. Default: the agent config. */
  lookupAgentCwd?: (agentId: string) => string | null;
  getContext?: typeof getContext;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

export interface ResolveConsoleScopeInput {
  consoleUrl?: string;
  explicitProject?: string | null;
  requireProject?: boolean;
}

export interface SaveConsoleScopeDefaultInput extends Omit<UpsertConsoleScopeDefaultInput, "consoleUrl"> {
  consoleUrl?: string;
}

export async function resolveConsoleScope(
  input: ResolveConsoleScopeInput = {},
  deps: ConsoleScopeResolverDeps = {},
): Promise<ResolvedConsoleScope> {
  const explanation = await explainConsoleScope(input, deps);
  if (input.requireProject && !explanation.resolved?.project?.ref) {
    throw missingProjectError(explanation);
  }
  if (explanation.resolved) return explanation.resolved;

  return {
    consoleUrl: explanation.consoleUrl,
    organization: explanation.organization,
    project: null,
    source: "cloud_credentials",
  };
}

export async function resolveConsoleProjectRef(
  input: ResolveConsoleScopeInput = {},
  deps: ConsoleScopeResolverDeps = {},
): Promise<{ projectRef: string; scope: ResolvedConsoleScope }> {
  const scope = await resolveConsoleScope({ ...input, requireProject: true }, deps);
  const projectRef = scope.project?.ref;
  if (!projectRef) throw missingProjectError(await explainConsoleScope(input, deps));
  return { projectRef, scope };
}

export async function explainConsoleScope(
  input: ResolveConsoleScopeInput = {},
  deps: ConsoleScopeResolverDeps = {},
): Promise<ConsoleScopeExplanation> {
  const env = deps.env ?? process.env;
  const context = (deps.getContext ?? getContext)();
  const credentials = readCredentialsForConsole(input.consoleUrl, deps);
  const consoleUrl = normalizeConsoleUrl(
    input.consoleUrl ?? credentials?.consoleUrl ?? env.RAVI_CONSOLE_URL ?? DEFAULT_CONSOLE_URL,
  );
  const organization = organizationFromCredentials(credentials, env);
  const candidates: ConsoleScopeCandidate[] = [];

  const explicitProject = text(input.explicitProject);
  if (explicitProject) {
    const resolved = scopeFromProject({
      consoleUrl,
      organization,
      project: projectFromRef(explicitProject),
      source: "explicit",
    });
    candidates.push(candidateFromScope(resolved, "Explicit CLI project", true));
    return {
      success: true,
      consoleUrl,
      organization,
      resolved,
      candidates,
      missingProjectCommand: null,
    };
  }
  candidates.push({
    source: "explicit",
    label: "Explicit CLI project",
    selected: false,
    available: false,
    reason: "No --project or project argument was provided.",
  });

  const runtimeScope = scopeFromRuntimeContext(context, consoleUrl, organization);
  if (runtimeScope?.project?.ref) {
    candidates.push(candidateFromScope(runtimeScope, "Runtime context metadata", true));
    return explanationFromResolved(consoleUrl, organization, runtimeScope, candidates);
  }
  candidates.push({
    source: "runtime_context",
    label: "Runtime context metadata",
    selected: false,
    available: false,
    reason: "No metadata.consoleScope project was found in RAVI_CONTEXT_KEY.",
  });

  const envScope = scopeFromProjectedEnv(env, consoleUrl, organization);
  if (envScope?.project?.ref) {
    candidates.push(candidateFromScope(envScope, "Runtime env projection", true));
    return explanationFromResolved(consoleUrl, organization, envScope, candidates);
  }
  candidates.push({
    source: "env_compat",
    label: "Runtime env projection",
    selected: false,
    available: false,
    reason: "No RAVI_CONSOLE_PROJECT_REF or RAVI_CONSOLE_PROJECT_ID was provided.",
  });

  candidates.push({
    source: "local_project_mapping",
    label: "Local Project Console mapping",
    selected: false,
    available: false,
    reason: "Local Projects were removed; this source is never selected.",
  });

  for (const target of scopeTargets(context, deps)) {
    const saved = getConsoleScopeDefault(target, consoleUrl, { env, organization });
    const source = sourceForTarget(target.scopeKind);
    if (!saved?.project?.ref) {
      candidates.push({
        source,
        label: labelForTarget(target),
        scopeKind: target.scopeKind,
        scopeKey: target.scopeKey,
        selected: false,
        available: false,
        reason: "No saved default for this scope.",
      });
      continue;
    }
    const resolved = scopeFromProject({
      consoleUrl,
      organization: saved.organization ?? organization,
      project: saved.project,
      source,
    });
    candidates.push({
      ...candidateFromScope(resolved, labelForTarget(target), true),
      scopeKind: target.scopeKind,
      scopeKey: target.scopeKey,
    });
    return explanationFromResolved(consoleUrl, organization, resolved, candidates);
  }

  const raviProject = text(env.RAVI_PROJECT);
  if (raviProject) {
    const resolved = scopeFromProject({
      consoleUrl,
      organization,
      project: projectFromRef(raviProject),
      source: "env_compat",
    });
    candidates.push(candidateFromScope(resolved, "RAVI_PROJECT compatibility", true));
    return explanationFromResolved(consoleUrl, organization, resolved, candidates);
  }
  candidates.push({
    source: "env_compat",
    label: "RAVI_PROJECT compatibility",
    selected: false,
    available: false,
    reason: "RAVI_PROJECT is not set.",
  });

  if (credentials) {
    candidates.push({
      source: "cloud_credentials",
      label: "Cloud credentials organization",
      consoleUrl,
      organization,
      selected: false,
      available: true,
      reason: "Credentials select organization only; no project default is stored.",
    });
  } else {
    candidates.push({
      source: "cloud_credentials",
      label: "Cloud credentials organization",
      consoleUrl,
      selected: false,
      available: false,
      reason: "No Ravi Cloud credentials are stored locally.",
    });
  }

  const remoteProjects = await visibleRemoteProjects(credentials, input.consoleUrl, deps);
  if (remoteProjects.length === 1) {
    const resolved = scopeFromProject({
      consoleUrl,
      organization,
      project: remoteProjects[0],
      source: "single_remote_project",
    });
    candidates.push(candidateFromScope(resolved, "Single visible Console project", true));
    return explanationFromResolved(consoleUrl, organization, resolved, candidates);
  }
  if (remoteProjects.length > 1) {
    candidates.push({
      source: "single_remote_project",
      label: "Single visible Console project",
      consoleUrl,
      organization,
      selected: false,
      available: false,
      reason: `Multiple visible Console projects; set one explicitly. Visible refs: ${remoteProjects
        .map((project) => project.ref)
        .join(", ")}.`,
    });
  }

  return {
    success: true,
    consoleUrl,
    organization,
    resolved: credentials
      ? {
          consoleUrl,
          organization,
          project: null,
          source: "cloud_credentials",
        }
      : null,
    candidates,
    missingProjectCommand: missingProjectCommand(context, deps),
  };
}

export async function saveConsoleScopeDefault(
  input: SaveConsoleScopeDefaultInput,
  deps: ConsoleScopeResolverDeps = {},
): Promise<ConsoleScopeDefault> {
  const env = deps.env ?? process.env;
  const credentials = readCredentialsForConsole(input.consoleUrl, deps);
  if (!credentials) {
    throw new CloudAuthError("AUTH_REQUIRED", "No Ravi Cloud CLI credentials found. Run `ravi login`.");
  }
  const consoleUrl = normalizeConsoleUrl(input.consoleUrl ?? credentials.consoleUrl);
  const organization = input.organization ?? credentials.organization ?? null;
  const project = await validateProjectRef(input.project?.ref, consoleUrl, deps);
  const saved = upsertConsoleScopeDefault(
    {
      ...input,
      consoleUrl,
      organization,
      project,
    },
    { env, organization },
  );
  // First explicit project choice becomes the install default so later agents
  // inherit it. Never overwrite an existing --global default.
  if (saved.scopeKind !== "global") {
    seedInstallConsoleScopeDefaultIfAbsent(
      {
        consoleUrl,
        organization,
        project,
        sourceNote: "seeded from first cloud scope set",
      },
      deps,
    );
  }
  return saved;
}

export function seedInstallConsoleScopeDefaultIfAbsent(
  input: {
    consoleUrl: string;
    organization?: ConsoleScopeOrganization | null;
    project?: ConsoleScopeProject | null;
    sourceNote?: string | null;
  },
  deps: ConsoleScopeResolverDeps = {},
): ConsoleScopeDefault | null {
  const project = input.project;
  if (!project?.ref) return null;
  const env = deps.env ?? process.env;
  const organization = input.organization ?? null;
  const consoleUrl = normalizeConsoleUrl(input.consoleUrl);
  const existing = getConsoleScopeDefault({ scopeKind: "global", scopeKey: "default" }, consoleUrl, {
    env,
    organization,
  });
  if (existing?.project?.ref) return existing;
  return upsertConsoleScopeDefault(
    {
      scopeKind: "global",
      scopeKey: "default",
      consoleUrl,
      organization,
      project,
      sourceNote: input.sourceNote ?? "seeded install default",
    },
    { env, organization },
  );
}

export async function seedInstallConsoleScopeDefaultFromVisibleProjects(
  input: { consoleUrl?: string; credentials?: CloudCredentials | null } = {},
  deps: ConsoleScopeResolverDeps = {},
): Promise<ConsoleScopeDefault | null> {
  try {
    const env = deps.env ?? process.env;
    const credentials = input.credentials ?? readCredentialsForConsoleQuiet(input.consoleUrl, deps);
    if (!credentials) return null;
    const organization = credentials.organization ?? organizationFromCredentials(credentials, env);
    if (!text(organization?.id) && !text(organization?.slug)) return null;
    const consoleUrl = normalizeConsoleUrl(input.consoleUrl ?? credentials.consoleUrl);
    const existing = getConsoleScopeDefault({ scopeKind: "global", scopeKey: "default" }, consoleUrl, {
      env,
      organization,
    });
    if (existing?.project?.ref) return existing;
    const remoteProjects = await visibleRemoteProjects(credentials, consoleUrl, deps);
    if (remoteProjects.length !== 1) return null;
    return seedInstallConsoleScopeDefaultIfAbsent(
      {
        consoleUrl,
        organization,
        project: remoteProjects[0],
        sourceNote: "login unique visible project",
      },
      deps,
    );
  } catch {
    return null;
  }
}

export function clearConsoleScopeDefault(
  target: ConsoleScopeTarget,
  consoleUrl: string | undefined,
  deps: ConsoleScopeResolverDeps = {},
): boolean {
  const env = deps.env ?? process.env;
  const credentials = readCredentialsForConsole(consoleUrl, deps);
  const normalizedConsole = normalizeConsoleUrl(
    consoleUrl ?? credentials?.consoleUrl ?? env.RAVI_CONSOLE_URL ?? DEFAULT_CONSOLE_URL,
  );
  return deleteConsoleScopeDefault(normalizeConsoleScopeTarget(target), normalizedConsole, {
    env,
    organization: credentials?.organization ?? organizationFromCredentials(credentials, env),
  });
}

export async function validateProjectRef(
  projectRef: string | null | undefined,
  consoleUrl: string | undefined,
  deps: ConsoleScopeResolverDeps = {},
): Promise<ConsoleScopeProject> {
  const ref = text(projectRef);
  if (!ref) throw new CloudAuthError("PAYLOAD_INVALID", "Missing --project.");
  const projects = await (deps.listProjects ?? listCloudProjects)(
    { console: consoleUrl },
    {
      client: deps.client,
      readCredentials: deps.readCredentials,
      writeCredentials: deps.writeCredentials,
      deleteCredentials: deps.deleteCredentials,
    },
  );
  const visible = projects.projects.map(projectFromPayload);
  const match = visible.find((project) => projectMatchesRef(project, ref));
  if (!match) {
    throw unknownProjectRefError(ref, visible, deps);
  }
  return match;
}

export function scopeTargets(
  context: ToolContext | undefined,
  deps: ConsoleScopeResolverDeps = {},
): ConsoleScopeTarget[] {
  const cwd = normalizeWorkspaceScopeKey(scopeCwd(deps).cwd);
  const targets: ConsoleScopeTarget[] = [];
  const sessionKey = text(context?.sessionKey);
  const sessionName = text(context?.sessionName);
  const agentId = text(context?.agentId);
  if (sessionKey) targets.push({ scopeKind: "session", scopeKey: sessionKey });
  if (sessionName && sessionName !== sessionKey) targets.push({ scopeKind: "session", scopeKey: sessionName });
  if (agentId) targets.push({ scopeKind: "agent", scopeKey: agentId });
  // An agent's workspace is its configured cwd, the one the pin sync reports
  // to the Console. A command the daemon gateway runs for the agent has the
  // daemon's process cwd, so that cwd alone would miss the agent's default
  // and fall through to the install default.
  const agentCwd = agentId ? lookupAgentWorkspace(agentId, deps) : null;
  if (agentCwd && agentCwd !== cwd) targets.push({ scopeKind: "workspace", scopeKey: agentCwd });
  targets.push({ scopeKind: "workspace", scopeKey: cwd });
  targets.push({ scopeKind: "global", scopeKey: "default" });
  return targets;
}

/**
 * The working directory a workspace default is read and written against, the
 * same for every command that resolves a scope (set, clear, show, explain and
 * the commands that apply the project).
 *
 * - An agent turn (a gateway call that carries an agent or a session) uses the
 *   AUTHENTICATED workspace of its session, never the cwd it declares: the
 *   caller chooses `x-ravi-cwd` (a `cd` moves it), and the scope decides which
 *   project the agent's own view is (Library boundary). An unknown session
 *   workspace is `known: false`; reads then keep the process cwd, as before.
 * - The operator's CLI or SDK (no agent, no session) uses the cwd it declares
 *   (`x-ravi-cwd`), never the daemon's directory.
 * - Anything outside the gateway uses the process cwd.
 *
 * `known: false` makes a write refuse instead of using the daemon's directory.
 */
export function scopeCwd(deps: ConsoleScopeResolverDeps): { cwd: string; known: boolean } {
  if (deps.cwd) return { cwd: deps.cwd, known: true };
  const context = getContext({ localOnly: true });
  if (context?.transport !== "gateway") return { cwd: process.cwd(), known: true };
  if (context.sessionKey || context.agentId) {
    const workspace = authenticatedSessionWorkspace(context);
    return workspace ? { cwd: workspace, known: true } : { cwd: process.cwd(), known: false };
  }
  const parsed = parseCallerCwd(context.cwd);
  if (parsed.ok && parsed.cwd) return { cwd: parsed.cwd, known: true };
  return { cwd: process.cwd(), known: false };
}

export function defaultScopeTarget(
  input: Partial<Record<ConsoleScopeKind, string | boolean | undefined>>,
  deps: ConsoleScopeResolverDeps = {},
): ConsoleScopeTarget {
  const provided = Object.entries(input).filter(([, value]) => value !== undefined && value !== false);
  if (provided.length > 1) {
    throw new CloudAuthError(
      "PAYLOAD_INVALID",
      "Choose only one scope target: --session, --agent, --workspace, or --global.",
    );
  }
  if (input.session !== undefined && input.session !== false) {
    return { scopeKind: "session", scopeKey: optionValueOrDefault(input.session, currentSessionKey(deps)) };
  }
  if (input.agent !== undefined && input.agent !== false) {
    return { scopeKind: "agent", scopeKey: optionValueOrDefault(input.agent, currentContext(deps)?.agentId ?? null) };
  }
  if (input.workspace !== undefined && input.workspace !== false) {
    return {
      scopeKind: "workspace",
      scopeKey: normalizeWorkspaceScopeKey(optionValueOrDefault(input.workspace, scopeCwd(deps).cwd)),
    };
  }
  if (input.global !== undefined && input.global !== false) {
    return { scopeKind: "global", scopeKey: "default" };
  }

  const context = currentContext(deps);
  const session = currentSessionKey(deps);
  if (session) return { scopeKind: "session", scopeKey: session };
  if (context?.agentId) return { scopeKind: "agent", scopeKey: context.agentId };
  return { scopeKind: "workspace", scopeKey: normalizeWorkspaceScopeKey(scopeCwd(deps).cwd) };
}

export function savedDefaultsForCurrentContext(
  consoleUrl: string | undefined,
  deps: ConsoleScopeResolverDeps = {},
): ConsoleScopeDefault[] {
  const credentials = readCredentialsForConsole(consoleUrl, deps);
  const normalizedConsole = normalizeConsoleUrl(consoleUrl ?? credentials?.consoleUrl ?? DEFAULT_CONSOLE_URL);
  const organization = organizationFromCredentials(credentials, deps.env ?? process.env);
  return listConsoleScopeDefaultsForTargets(scopeTargets(currentContext(deps), deps), normalizedConsole, {
    env: deps.env ?? process.env,
    organization,
  });
}

function readCredentialsForConsole(
  consoleUrl: string | undefined,
  deps: ConsoleScopeResolverDeps,
): CloudCredentials | null {
  const credentials = (deps.readCredentials ?? readCloudCredentials)(deps.env ?? process.env);
  if (!credentials) return null;
  if (consoleUrl && normalizeConsoleUrl(consoleUrl) !== credentials.consoleUrl) {
    throw new CloudAuthError(
      "AUTH_REQUIRED",
      `No Ravi Cloud CLI credentials found for ${normalizeConsoleUrl(consoleUrl)}. Run \`ravi login --console ${normalizeConsoleUrl(
        consoleUrl,
      )}\`.`,
    );
  }
  return credentials;
}

function readCredentialsForConsoleQuiet(
  consoleUrl: string | undefined,
  deps: ConsoleScopeResolverDeps,
): CloudCredentials | null {
  try {
    return readCredentialsForConsole(consoleUrl, deps);
  } catch (error) {
    if (isCloudAuthError(error) && error.code === "AUTH_REQUIRED") return null;
    throw error;
  }
}

function currentContext(deps: ConsoleScopeResolverDeps): ToolContext | undefined {
  return (deps.getContext ?? getContext)();
}

function currentSessionKey(deps: ConsoleScopeResolverDeps): string | null {
  const context = currentContext(deps);
  return text(context?.sessionKey) ?? text(context?.sessionName);
}

function organizationFromCredentials(
  credentials: CloudCredentials | null,
  env: NodeJS.ProcessEnv,
): ConsoleScopeOrganization | null {
  const organization = credentials?.organization;
  if (organization) return organization;
  if (text(env.RAVI_CONSOLE_ORG_ID) || text(env.RAVI_CONSOLE_ORG_SLUG)) {
    return {
      id: text(env.RAVI_CONSOLE_ORG_ID),
      slug: text(env.RAVI_CONSOLE_ORG_SLUG),
      name: null,
    };
  }
  return null;
}

function scopeFromRuntimeContext(
  context: ToolContext | undefined,
  consoleUrl: string,
  fallbackOrganization: ConsoleScopeOrganization | null,
): ResolvedConsoleScope | null {
  const metadata = context?.context?.metadata;
  const rawScope = objectValue(metadata?.consoleScope);
  if (!rawScope) return null;
  const project = projectFromUnknown(rawScope.project);
  const organization = organizationFromUnknown(rawScope.organization) ?? fallbackOrganization;
  const rawConsole = text(rawScope.consoleUrl) ?? consoleUrl;
  if (!project?.ref) return null;
  return scopeFromProject({
    consoleUrl: normalizeConsoleUrl(rawConsole),
    organization,
    project,
    source: "runtime_context",
  });
}

function scopeFromProjectedEnv(
  env: NodeJS.ProcessEnv,
  consoleUrl: string,
  organization: ConsoleScopeOrganization | null,
): ResolvedConsoleScope | null {
  const projectRef = text(env.RAVI_CONSOLE_PROJECT_REF) ?? text(env.RAVI_CONSOLE_PROJECT_ID);
  if (!projectRef) return null;
  return scopeFromProject({
    consoleUrl,
    organization,
    project: {
      id: text(env.RAVI_CONSOLE_PROJECT_ID),
      slug: text(env.RAVI_CONSOLE_PROJECT_REF),
      name: null,
      ref: projectRef,
    },
    source: "env_compat",
  });
}

async function visibleRemoteProjects(
  credentials: CloudCredentials | null,
  consoleUrl: string | undefined,
  deps: ConsoleScopeResolverDeps,
): Promise<ConsoleScopeProject[]> {
  if (!credentials) return [];
  let result: CloudProjectListResult;
  try {
    result = await (deps.listProjects ?? listCloudProjects)(
      { console: consoleUrl },
      {
        client: deps.client,
        readCredentials: deps.readCredentials,
        writeCredentials: deps.writeCredentials,
        deleteCredentials: deps.deleteCredentials,
      },
    );
  } catch {
    return [];
  }
  return result.projects.map(projectFromPayload);
}

function explanationFromResolved(
  consoleUrl: string,
  organization: ConsoleScopeOrganization | null,
  resolved: ResolvedConsoleScope,
  candidates: ConsoleScopeCandidate[],
): ConsoleScopeExplanation {
  return {
    success: true,
    consoleUrl,
    organization,
    resolved,
    candidates,
    missingProjectCommand: null,
  };
}

function missingProjectError(explanation: ConsoleScopeExplanation): CloudAuthError {
  const visibleProjects = explanation.candidates
    .filter((candidate) => candidate.source === "single_remote_project" && candidate.project?.ref)
    .map((candidate) => candidate.project?.ref)
    .filter(Boolean)
    .join(", ");
  const next = explanation.missingProjectCommand ?? "ravi cloud scope set --project <project-ref>";
  const remoteProjectReason = explanation.candidates.find(
    (candidate) => candidate.source === "single_remote_project",
  )?.reason;
  return new CloudAuthError(
    "PAYLOAD_INVALID",
    `Missing Console project. No project is selected in this scope (Project: not selected). Set one with:\n  ${next}\nor:\n  ravi cloud scope set --project <project-ref> --global\nor pass --project <project-ref>.${
      visibleProjects ? `\nVisible project refs: ${visibleProjects}.` : ""
    }${remoteProjectReason ? `\n${remoteProjectReason}` : ""}`,
  );
}

function unknownProjectRefError(
  ref: string,
  visible: ConsoleScopeProject[],
  deps: ConsoleScopeResolverDeps,
): CloudAuthError {
  const knownRefs = visible.map((project) => project.ref).filter(Boolean);
  const agentId = lookupLocalAgentId(ref, deps);
  const agentLine = agentId
    ? ` "${ref}" matches local agent id "${agentId}"; agent refs are not Console projects.`
    : "";
  const visibleLine = knownRefs.length
    ? `Visible project refs: ${knownRefs.join(", ")}.`
    : "No visible Console projects were returned. Run `ravi projects list`.";
  return new CloudAuthError(
    "PAYLOAD_INVALID",
    `Console project "${ref}" was not found.${agentLine} Use an existing Console project ref or set one with:\n  ravi cloud scope set --project <project-ref>\n${visibleLine}`,
  );
}

function lookupLocalAgentId(ref: string, deps: ConsoleScopeResolverDeps): string | null {
  try {
    const lookup = deps.lookupLocalAgent ?? defaultLookupLocalAgent;
    return text(lookup(ref)?.id);
  } catch {
    return null;
  }
}

function lookupAgentWorkspace(agentId: string, deps: ConsoleScopeResolverDeps): string | null {
  try {
    const cwd = text((deps.lookupAgentCwd ?? defaultLookupAgentCwd)(agentId));
    return cwd ? normalizeWorkspaceScopeKey(cwd.replace(/^~(?=$|\/)/, homedir())) : null;
  } catch {
    return null;
  }
}

function defaultLookupAgentCwd(agentId: string): string | null {
  const { getAgent } = require("../router/config.js") as typeof import("../router/config.js");
  return getAgent(agentId)?.cwd ?? null;
}

function defaultLookupLocalAgent(id: string): { id: string } | null {
  const { getAgent } = require("../router/config.js") as typeof import("../router/config.js");
  const agent = getAgent(id);
  return agent ? { id: agent.id } : null;
}

function missingProjectCommand(context: ToolContext | undefined, deps: ConsoleScopeResolverDeps): string {
  const session = text(context?.sessionName) ?? text(context?.sessionKey);
  if (session) return `ravi cloud scope set --project <project-ref> --session ${shellWord(session)}`;
  return `ravi cloud scope set --project <project-ref> --workspace ${shellWord(resolvePath(scopeCwd(deps).cwd))}`;
}

function scopeFromProject(input: {
  consoleUrl: string;
  organization: ConsoleScopeOrganization | null;
  project: ConsoleScopeProject;
  source: ConsoleScopeSource;
}): ResolvedConsoleScope {
  return {
    consoleUrl: input.consoleUrl,
    organization: input.organization,
    project: input.project,
    source: input.source,
  };
}

function candidateFromScope(scope: ResolvedConsoleScope, label: string, selected: boolean): ConsoleScopeCandidate {
  return {
    source: scope.source,
    label,
    consoleUrl: scope.consoleUrl,
    organization: scope.organization,
    project: scope.project,
    selected,
    available: !!scope.project?.ref || scope.source === "cloud_credentials",
  };
}

function sourceForTarget(kind: ConsoleScopeKind): ConsoleScopeSource {
  switch (kind) {
    case "session":
      return "session_default";
    case "agent":
      return "agent_default";
    case "workspace":
      return "workspace_default";
    case "global":
      return "global_default";
  }
}

function labelForTarget(target: ConsoleScopeTarget): string {
  switch (target.scopeKind) {
    case "session":
      return `Session default (${target.scopeKey})`;
    case "agent":
      return `Agent default (${target.scopeKey})`;
    case "workspace":
      return `Workspace default (${target.scopeKey})`;
    case "global":
      return "Global default";
  }
}

function projectFromRef(ref: string): ConsoleScopeProject {
  return {
    id: null,
    slug: ref,
    name: null,
    ref,
  };
}

function projectFromPayload(payload: CloudProjectPayload): ConsoleScopeProject {
  const id = text(payload.id);
  const slug = text(payload.slug);
  const name = text(payload.name);
  return {
    id,
    slug,
    name,
    ref: slug ?? id ?? name ?? "project",
  };
}

function projectFromUnknown(value: unknown): ConsoleScopeProject | null {
  const record = objectValue(value);
  if (!record) return null;
  const ref = text(record.ref) ?? text(record.slug) ?? text(record.id) ?? text(record.name);
  if (!ref) return null;
  return {
    id: text(record.id),
    slug: text(record.slug),
    name: text(record.name),
    ref,
  };
}

function organizationFromUnknown(value: unknown): ConsoleScopeOrganization | null {
  const record = objectValue(value);
  if (!record) return null;
  if (!text(record.id) && !text(record.slug) && !text(record.name)) return null;
  return {
    id: text(record.id),
    slug: text(record.slug),
    name: text(record.name),
  };
}

function projectMatchesRef(project: ConsoleScopeProject, ref: string): boolean {
  return project.ref === ref || project.id === ref || project.slug === ref;
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function optionValueOrDefault(value: string | boolean | undefined, fallback: string | null): string {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (value === true && fallback) return fallback;
  if (value === undefined && fallback) return fallback;
  return "";
}

function shellWord(value: string): string {
  if (/^[a-zA-Z0-9_./:@-]+$/.test(value)) return value;
  return JSON.stringify(value);
}
