// Library agent version -> the provider-neutral definition a cloud provider
// deploys. Pure: no database, no provider, no clock (the Ravi tool families
// come from the operation registry, which is static).

import { createHash } from "node:crypto";

import { type CloudBlock, CloudDefinitionError, type CloudEffort, type CloudMemoryScope, parseCloudBlock } from "@/server/console/library/definition";
import { cloudOperationFamilies, type CloudOperationFamily } from "./families";
import type { CloudManifest } from "./types";
import { cloudError } from "./errors";

export const CLOUD_DEFAULT_MODEL = "claude-sonnet-5-5";
export const CLOUD_OUTPUTS_DIR = "/mnt/session/outputs";

const MODEL_ALIASES: Record<string, string> = {
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
};
const CLAUDE_MODEL = /^claude-[a-z0-9][a-z0-9.-]{0,100}$/;
const SKILL_REF = /^(?:([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)\/)?([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)$/;

export const CLOUD_INPUTS_DIR = "/mnt/session/inputs";
export const CLOUD_MEMORY_DIR = "/mnt/memory";

/** What the `ravi` MCP server offers a run, per operation family, in the preamble's words. */
const FAMILY_LABELS: Record<CloudOperationFamily, string> = {
  projects: "projects",
  pages: "Ravi Pages sites and pages",
  comments: "page comments",
  bases: "Bases",
  knowledge: "the project's knowledge",
  meetings: "meetings",
  mail: "the project's mail",
  delivery: "messages to people in the organization",
  cloud_agents: "cloud agents and their runs",
  actions: "external coding agents",
};

export type CloudPreambleInput = {
  raviMcp: boolean;
  /** The families the run's `ravi` server serves (`cloudOperationFamilies()`); only these are named. */
  families: readonly CloudOperationFamily[];
  outputsDir: string;
  askHuman: boolean;
  workflows: boolean;
  memory: CloudMemoryScope | null;
  /** Names of the secrets the agent declares; values never reach the definition. */
  secrets: readonly string[];
};

/**
 * The system prompt's first lines: what this run really has. A tool, path or
 * family the run cannot use is never named, so the agent does not reach for it.
 */
export function cloudPreamble(input: CloudPreambleInput): string {
  const lines = [
    "You run in a Ravi cloud run: a disposable container started for one task, on behalf of the person who started it.",
    `Write every deliverable (reports, files, exports) to ${input.outputsDir}; the person downloads them from the Ravi Console.`,
    `Files the person attached to the run, if any, are in ${CLOUD_INPUTS_DIR}/ (read-only).`,
  ];
  if (input.raviMcp && input.families.length > 0) {
    lines.push(
      `The \`ravi\` MCP server has Ravi tools for ${listOf(input.families.map((family) => FAMILY_LABELS[family]))}; there are no other Ravi tools in this run.`,
      "A person may have to approve a write you make through Ravi tools. If a write is denied or not approved, do not retry it; say what you would have done.",
    );
  }
  if (input.askHuman) {
    lines.push(
      "When you cannot go on without the person's decision or information, ask them with the `ask_human` tool and wait for the answer; never use it to ask for approval of a Ravi write.",
    );
  }
  if (input.workflows) {
    lines.push(
      "You can start a workflow of agents working in parallel. Start one only when the task splits into many independent parts; every agent in it spends from this run's budget.",
    );
  }
  if (input.memory) {
    lines.push(
      `Your memory is mounted at ${CLOUD_MEMORY_DIR}/ and is kept ${input.memory === "agent" ? "for every run of this agent" : "for the person this run acts for"}: read it first, and keep what later runs need there, short and current.`,
    );
  }
  if (input.secrets.length > 0) {
    lines.push(
      `Secrets are environment variables: ${[...input.secrets].sort().join(", ")}. Inside the container they hold a placeholder; the real value is substituted only when a request leaves for the hosts each secret allows, so pass them in those requests and never print or store them.`,
    );
  }
  return lines.join("\n");
}

function listOf(items: readonly string[]) {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** The custom tool a run asks its person through (F1); the run pauses until the answer. */
export const ASK_HUMAN_TOOL = {
  name: "ask_human",
  description:
    "Ask the person this run acts for a question and wait for the answer. Use it only when you cannot go on without their decision or information; never for approval of a Ravi write (those ask on their own).",
  inputSchema: {
    type: "object",
    properties: {
      question: { type: "string", description: "One clear question, in the person's language.", maxLength: 2000 },
      options: {
        type: "array",
        description: "Up to 6 short answers the person can pick from; leave out for a free answer.",
        items: { type: "string", maxLength: 200 },
        maxItems: 6,
      },
    },
    required: ["question"],
    additionalProperties: false,
  },
} as const;

export type CloudSourceFile = { path: string; content: string };

/** A Library skill version the agent's `skills` resolved to. */
export type CloudSkillSource = {
  ref: string;
  itemId: string;
  versionId: string;
  versionNumber: number | null;
  slug: string;
  name: string;
  description: string;
  contentHash: string;
  files: readonly CloudSourceFile[];
};

export type CompiledCloudSkill = Omit<CloudSkillSource, "files" | "description" | "name"> & { name: string };

export type CompiledCloudAgent = {
  system: string;
  model: string;
  effort: CloudEffort | null;
  budgetUsd: number;
  environment: CloudBlock["environment"];
  raviMcp: boolean;
  mcpServers: { name: string; url: string }[];
  webSearch: boolean;
  webFetch: boolean;
  web: CloudBlock["tools"]["web"];
  writes: CloudBlock["tools"]["writes"];
  office: CloudBlock["tools"]["office"];
  askHuman: boolean;
  workflows: boolean;
  repositories: CloudBlock["repositories"];
  schedule: CloudBlock["schedule"];
  secrets: string[];
  memory: CloudBlock["memory"];
  outcome: CloudBlock["outcome"];
  monthlyCapUsd: number | null;
  provider: CloudBlock["provider"];
  placement: CloudBlock["environment"]["placement"];
  heartbeat: string | null;
  skills: CompiledCloudSkill[];
  warnings: string[];
  compiledHash: string;
};

/** The skill references of `agent.json` the caller must resolve in the Library. */
export function cloudSkillRefs(files: readonly CloudSourceFile[]) {
  const manifest = readManifest(files);
  const refs: string[] = [];
  for (const ref of manifestSkills(manifest)) {
    if (SKILL_REF.exec(ref)?.[1] && !refs.includes(ref)) refs.push(ref);
  }
  return refs;
}

export function compileCloudAgent(input: {
  files: readonly CloudSourceFile[];
  skills?: ReadonlyMap<string, CloudSkillSource>;
  /** The Ravi tool families the preamble names; the registry's by default. */
  families?: readonly CloudOperationFamily[];
}): CompiledCloudAgent {
  const agents = input.files.find((file) => file.path === "AGENTS.md")?.content;
  if (!agents?.trim()) throw cloudError("cloud_agent_definition_invalid", "The agent has no AGENTS.md.");
  const heartbeat = input.files.find((file) => file.path === "HEARTBEAT.md")?.content.trim() || null;
  const manifest = readManifest(input.files);

  const provider = manifest.provider;
  if (provider !== undefined && provider !== null && provider !== "claude") {
    throw cloudError(
      "cloud_agent_provider_unsupported",
      `agent.json provider is ${JSON.stringify(provider)}; cloud agents run on Claude Managed Agents, so the provider must be claude or unset.`,
      { reason: "provider", provider },
    );
  }

  let block: CloudBlock;
  try {
    block = parseCloudBlock(manifest.cloud);
  } catch (error) {
    if (error instanceof CloudDefinitionError) throw cloudError("cloud_agent_definition_invalid", `agent.json ${error.message}`);
    throw error;
  }
  if (block.secrets.length > 0 && block.environment.placement === "installation") {
    // Secrets are substituted at the provider's egress; a self-hosted environment has its own.
    throw cloudError(
      "cloud_agent_definition_invalid",
      "agent.json cloud.secrets need environment placement cloud: a Ravi installation sends its own traffic, so the provider cannot add them at egress.",
      { reason: "secrets_placement" },
    );
  }

  const requested = block.model ?? (typeof manifest.model === "string" ? manifest.model : null);
  const model = resolveModel(requested);

  const skills: CompiledCloudSkill[] = [];
  const warnings: string[] = [];
  for (const ref of manifestSkills(manifest)) {
    if (!SKILL_REF.exec(ref)?.[1]) {
      warnings.push(`Skill ${ref} ships with the Ravi CLI and is not available in cloud runs.`);
      continue;
    }
    const skill = input.skills?.get(ref);
    if (!skill) {
      throw cloudError("cloud_agent_definition_invalid", `agent.json requires ${ref}, which has no published version visible to this project.`, {
        skill: ref,
      });
    }
    skills.push({
      ref,
      itemId: skill.itemId,
      versionId: skill.versionId,
      versionNumber: skill.versionNumber,
      slug: skill.slug,
      name: skill.name,
      contentHash: skill.contentHash,
    });
  }

  const compiled = {
    system: `${cloudPreamble({
      raviMcp: block.mcp.ravi,
      families: input.families ?? cloudOperationFamilies(),
      outputsDir: CLOUD_OUTPUTS_DIR,
      askHuman: block.tools.askHuman,
      workflows: block.tools.workflows,
      memory: block.memory,
      secrets: block.secrets,
    })}\n\n${agents.trim()}\n`,
    model,
    effort: block.effort,
    budgetUsd: block.budgetUsd,
    environment: block.environment,
    raviMcp: block.mcp.ravi,
    mcpServers: block.mcp.servers,
    webSearch: block.tools.webSearch,
    webFetch: block.tools.webFetch,
    web: block.tools.web,
    writes: block.tools.writes,
    office: block.tools.office,
    askHuman: block.tools.askHuman,
    workflows: block.tools.workflows,
    repositories: block.repositories,
    schedule: block.schedule,
    secrets: block.secrets,
    memory: block.memory,
    outcome: block.outcome,
    monthlyCapUsd: block.monthlyCapUsd,
    provider: block.provider,
    placement: block.environment.placement,
    heartbeat,
    skills,
    warnings,
  };
  return { ...compiled, compiledHash: sha256Hex(canonicalJson(compiled)) };
}

/**
 * What the agent can do, for an admin to approve (F3). `raviOps` are the Ravi
 * tool families the run token reaches; the deployer passes them in.
 */
export function cloudManifest(compiled: CompiledCloudAgent, raviOps: readonly string[]): { manifest: CloudManifest; hash: string } {
  const manifest: CloudManifest = {
    model: compiled.model,
    provider: compiled.provider,
    placement: compiled.placement,
    writes: compiled.writes,
    networking: compiled.environment.networking,
    allowedHosts: [...compiled.environment.allowedHosts].sort(),
    mcpServers: compiled.mcpServers.map((server) => server.name).sort(),
    raviOps: compiled.raviMcp ? [...raviOps].sort() : [],
    secrets: [...compiled.secrets].sort(),
    repositories: compiled.repositories.map((repository) => repository.repo.toLowerCase()).sort(),
    memory: compiled.memory,
    office: [...compiled.office].sort(),
    web: {
      search: compiled.webSearch,
      fetch: compiled.webFetch,
      allowedDomains: [...compiled.web.allowedDomains].sort(),
      blockedDomains: [...compiled.web.blockedDomains].sort(),
    },
    askHuman: compiled.askHuman,
    workflows: compiled.workflows,
  };
  return { manifest, hash: sha256Hex(canonicalJson(manifest)) };
}

/**
 * A manifest a developer may deploy without an admin: nothing beyond what
 * every agent gets (no auto writes, open network, secrets, outside MCP servers,
 * repositories with tokens are fine, daemon placement or another provider).
 */
export function isPlainManifest(manifest: CloudManifest) {
  return (
    manifest.writes === "ask" &&
    manifest.networking === "limited" &&
    manifest.secrets.length === 0 &&
    manifest.mcpServers.length === 0 &&
    manifest.placement === "cloud" &&
    manifest.provider === "anthropic"
  );
}

export function resolveModel(requested: string | null): string {
  if (!requested) return CLOUD_DEFAULT_MODEL;
  const alias = MODEL_ALIASES[requested.toLowerCase()];
  if (alias) return alias;
  if (CLAUDE_MODEL.test(requested)) return requested;
  throw cloudError(
    "cloud_agent_provider_unsupported",
    `Model ${JSON.stringify(requested)} does not run on Claude Managed Agents; use opus, sonnet, haiku or a claude-* model id.`,
    { reason: "model", model: requested },
  );
}

/** Stable JSON: object keys sorted at every depth, `undefined` dropped. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

export function sha256Hex(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function readManifest(files: readonly CloudSourceFile[]): Record<string, unknown> {
  const content = files.find((file) => file.path === "agent.json")?.content;
  if (content === undefined) return {};
  try {
    const value = JSON.parse(content);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Reported below.
  }
  throw cloudError("cloud_agent_definition_invalid", "agent.json is not a JSON object.");
}

function manifestSkills(manifest: Record<string, unknown>) {
  return Array.isArray(manifest.skills) ? manifest.skills.filter((ref): ref is string => typeof ref === "string") : [];
}
