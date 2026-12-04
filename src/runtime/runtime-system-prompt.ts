import {
  buildSystemPromptSections,
  renderPromptSections,
  type PromptContextSection,
  type PromptSection,
  type SlackThreadsPlacement,
} from "../prompt-builder.js";
import type { AgentConfig } from "../router/types.js";
import type { ChannelContext } from "./message-types.js";
import { loadAgentWorkspaceInstructions } from "./agent-instructions.js";
import type { WorkspaceInstructionsSource } from "./workspace-instructions-mode.js";
import { buildStickerPromptSection } from "../stickers/prompt.js";
import { buildRaviRulesPromptSection } from "./ravi-rules.js";
import { buildRuntimeOperationalContextContent } from "./runtime-operational-context.js";
import type { ContextCapability, ContextRecord } from "../router/router-db.js";
import { buildSessionGoalPromptSection } from "./session-goals.js";
import { DECISIONS_SECTION_ID, DECISIONS_SECTION_TITLE, buildDecisionsInForceSection } from "../decisions/prompt.js";
import { listGroupSkillRules } from "../cli/skill-gates.js";
import {
  canRunSkillsShow,
  capabilityMatchesGroupRule,
  isAdminAll,
  selectGroupCaps,
} from "./skill-capability-implication.js";
import { skillNameMatchesAllowlist } from "./skill-visibility.js";
import {
  KNOWLEDGE_SECTION_ID,
  KNOWLEDGE_SECTION_PRIORITY,
  KNOWLEDGE_SECTION_TITLE,
  buildKnowledgeSystemSection,
  capabilityToString,
} from "../knowledge/prompt-section.js";

export interface RuntimeSystemPromptInput {
  agent: AgentConfig;
  ctx?: ChannelContext;
  sessionName?: string;
  sessionKey?: string;
  cwd: string;
  extraSections?: PromptSection[];
  sessionRuntimeParams?: Record<string, unknown>;
  runtimeContext?: Pick<
    ContextRecord,
    "contextId" | "kind" | "agentId" | "sessionKey" | "sessionName" | "source" | "capabilities"
  >;
  /** Skills the runtime exposes to the agent; undefined means unfiltered (every skill visible). */
  allowedSkills?: readonly string[];
  /**
   * Where the workspace instructions (AGENTS.md / CLAUDE.md and `.ravi/rules`) come from: the session's
   * own directory (default), none (`--clean-context`), or another agent's workspace (`--workspace-from`),
   * read for instructions only. The runtime's sections and the agent's own instructions always stay.
   */
  workspaceSource?: WorkspaceInstructionsSource;
}

export interface RuntimeSystemPrompt {
  text: string;
  sections: PromptContextSection[];
}

export async function buildRuntimeSystemPrompt(input: RuntimeSystemPromptInput): Promise<RuntimeSystemPrompt> {
  const sections = [
    ...buildSystemPromptSections(input.agent.id, input.ctx, undefined, input.sessionName, {
      agentMode: input.agent.mode,
      buildingSolutions: shouldMountBuildingSolutions(input),
      pagesLinks: shouldMountPagesLinks(input),
      slackThreads: resolveSlackThreadsPlacement(input),
    }),
    buildRuntimeOperationalContextSection(input),
    ...buildKnowledgePromptSections(input),
    ...buildSessionGoalPromptSections(input),
    ...buildDecisionsPromptSections(input),
    ...buildStickerPromptSectionsForRuntime(input.agent, input.ctx, input.sessionRuntimeParams),
    ...(await buildWorkspaceSourceSections(input)),
    ...buildAgentPromptSections(input.agent),
    ...buildExtraPromptSections(input.extraSections),
  ];

  return {
    text: renderPromptSections(sections),
    sections,
  };
}

const BUILDING_SOLUTIONS_SKILL = "ravi-system-solucoes";
const BUILDING_SOLUTIONS_GROUP_RULE_IDS: ReadonlySet<string> = new Set(["bases", "pages", "triggers", "cron"]);

/**
 * "Building Solutions" sends the agent to `ravi skills show solucoes` and the
 * bases, pages, triggers and cron groups: mount it only for a non-sentinel
 * agent that can see that skill, run `ravi skills show`, and run at least one
 * of those groups.
 */
function shouldMountBuildingSolutions(input: RuntimeSystemPromptInput): boolean {
  if (input.agent.mode === "sentinel") return false;
  if (input.allowedSkills && !skillNameMatchesAllowlist(BUILDING_SOLUTIONS_SKILL, input.allowedSkills)) {
    return false;
  }
  // CLI calls inside the runtime are authorized against this context's
  // snapshot alone, so no capabilities means none of these commands can run.
  const capabilities = input.runtimeContext?.capabilities ?? [];
  return canRunSkillsShow(capabilities) && canRunBuildingSolutionsGroup(capabilities);
}

function canRunBuildingSolutionsGroup(capabilities: readonly ContextCapability[]): boolean {
  // Reading Bases (in the bootstrap floor since B4) builds nothing: only a
  // capability beyond `read:bases*` counts toward this section.
  const building = capabilities.filter(
    (cap) => !(cap.permission === "read" && (cap.objectType === "bases" || cap.objectType.startsWith("bases."))),
  );
  return canRunAnyGroup(building, BUILDING_SOLUTIONS_GROUP_RULE_IDS);
}

const PAGES_GROUP_RULE_IDS: ReadonlySet<string> = new Set(["pages"]);

/**
 * "Ravi Page Links" tells the agent to read Page links with `ravi pages read`:
 * mount it only for a non-sentinel agent that can run the pages group.
 */
function shouldMountPagesLinks(input: RuntimeSystemPromptInput): boolean {
  if (input.agent.mode === "sentinel") return false;
  return canRunAnyGroup(input.runtimeContext?.capabilities ?? [], PAGES_GROUP_RULE_IDS);
}

const SESSIONS_GROUP_RULE_IDS: ReadonlySet<string> = new Set(["sessions"]);

/**
 * "Slack Threads" tells the agent to open a Slack thread with
 * `ravi sessions create-thread` for off-topic work: mount it only for a
 * non-sentinel agent that can run the sessions group. A session key with
 * `:thread:` is a thread child and gets the in-thread variant.
 */
function resolveSlackThreadsPlacement(input: RuntimeSystemPromptInput): SlackThreadsPlacement | undefined {
  if (input.agent.mode === "sentinel") return undefined;
  if (!canRunAnyGroup(input.runtimeContext?.capabilities ?? [], SESSIONS_GROUP_RULE_IDS)) return undefined;
  const sessionKey = input.sessionKey ?? input.runtimeContext?.sessionKey ?? "";
  return sessionKey.includes(":thread:") ? "thread" : "channel";
}

/**
 * "Knowledge" tells the agent how to use `ravi knowledge` on the operator's
 * own turns: mount it only for a non-sentinel agent whose context can run
 * that group (the CLI rechecks the turn on every call).
 */
function buildKnowledgePromptSections(input: RuntimeSystemPromptInput): PromptContextSection[] {
  if (input.agent.mode === "sentinel") return [];
  const content = buildKnowledgeSystemSection({
    agentId: input.agent.id,
    capabilities: (input.runtimeContext?.capabilities ?? []).map(capabilityToString),
  });
  if (!content) return [];
  return [
    {
      id: KNOWLEDGE_SECTION_ID,
      title: KNOWLEDGE_SECTION_TITLE,
      priority: KNOWLEDGE_SECTION_PRIORITY,
      source: "knowledge",
      content,
    },
  ];
}

function canRunAnyGroup(capabilities: readonly ContextCapability[], ruleIds: ReadonlySet<string>): boolean {
  if (isAdminAll(capabilities) || selectGroupCaps(capabilities).some((cap) => cap.objectId === "*")) {
    return true;
  }
  return listGroupSkillRules()
    .filter((rule) => ruleIds.has(rule.id))
    .some((rule) => capabilities.some((capability) => capabilityMatchesGroupRule(capability, rule.pattern)));
}

function buildRuntimeOperationalContextSection(input: RuntimeSystemPromptInput): PromptContextSection {
  return {
    id: "runtime.operational_context",
    title: "Ravi Operational Context",
    priority: 24,
    source: "runtime",
    content: buildRuntimeOperationalContextContent({
      agentId: input.agent.id,
      sessionName: input.sessionName,
      cwd: input.cwd,
      ctx: input.ctx,
      runtimeContext: input.runtimeContext,
    }),
  };
}

function buildStickerPromptSectionsForRuntime(
  agent: AgentConfig,
  ctx: ChannelContext | undefined,
  sessionRuntimeParams: Record<string, unknown> | undefined,
): PromptContextSection[] {
  const section = buildStickerPromptSection(agent, ctx, {
    sessionRuntimeParams,
  });
  return section ? [section] : [];
}

/** Where the instructions of an `agent` workspace source come from, for the section that explains it. */
interface ChosenWorkspaceOrigin {
  agentId: string;
  /** The session's own working directory, which a chosen workspace does not change. */
  sessionCwd: string;
}

/**
 * A model runtime that finds no AGENTS.md, CLAUDE.md or MEMORY.md of its own (Ravi turns its discovery off for a
 * chosen or clean workspace) may say they are "no longer present". Said here, so the model does not read that
 * notice as "this session has no instructions" (04/12: a reviewer child reported exactly that while the
 * reviewer's AGENTS.md was in its prompt).
 */
export const RUNTIME_DISCOVERY_NOTICE =
  "If the model runtime says AGENTS.md, CLAUDE.md or MEMORY.md are not present, that refers to its own file discovery, which Ravi turns off for this session; it does not mean this session has no instructions.";

async function buildWorkspacePromptSections(
  cwd: string,
  chosen?: ChosenWorkspaceOrigin,
): Promise<PromptContextSection[]> {
  const workspaceInstructions = await loadAgentWorkspaceInstructions(cwd);
  if (!workspaceInstructions) {
    if (!chosen) return [];
    // A chosen workspace without an instruction file: say so, instead of leaving the child with no explanation.
    return [
      {
        id: "workspace.instructions",
        title: "Workspace Instructions",
        priority: 25,
        source: cwd,
        content: [
          `This thread was opened in the workspace of agent \`${chosen.agentId}\` (${cwd}), which has no AGENTS.md or CLAUDE.md: no workspace instructions apply.`,
          `Your working directory stays ${chosen.sessionCwd}.`,
          RUNTIME_DISCOVERY_NOTICE,
        ].join("\n"),
      },
    ];
  }

  const header = chosen
    ? [
        `Workspace instructions loaded from ${workspaceInstructions.path}: the workspace of agent \`${chosen.agentId}\`, chosen when this thread was opened. Treat them as authoritative for this session.`,
        `Relative file references inside these instructions resolve from ${cwd}/. Your working directory stays ${chosen.sessionCwd}: the commands you run and the relative paths you use start there.`,
        RUNTIME_DISCOVERY_NOTICE,
      ]
    : [
        `Workspace instructions loaded from ${workspaceInstructions.path}. Treat them as authoritative for this workspace.`,
        `Resolve relative file references from ${cwd}/.`,
      ];
  return [
    {
      id: "workspace.instructions",
      title: "Workspace Instructions",
      priority: 25,
      source: workspaceInstructions.path,
      content: [...header, "", workspaceInstructions.content].join("\n"),
    },
  ];
}

async function buildWorkspaceSourceSections(input: RuntimeSystemPromptInput): Promise<PromptContextSection[]> {
  const source = input.workspaceSource ?? { mode: "load" };
  if (source.mode === "skip") return [buildCleanContextSection()];
  // `agent`: another agent's workspace, for instructions only; the session still works in its own directory.
  const instructionsCwd = source.mode === "agent" ? source.cwd : input.cwd;
  const chosen = source.mode === "agent" ? { agentId: source.agentId, sessionCwd: input.cwd } : undefined;
  return [
    ...(await buildWorkspacePromptSections(instructionsCwd, chosen)),
    ...(await buildRaviRulesPromptSections(instructionsCwd)),
  ];
}

export const CLEAN_CONTEXT_SECTION_ID = "workspace.clean_context";

/**
 * Stands in for the workspace instructions of a clean-context session, so the
 * model knows why it has none and does not go looking for them.
 */
function buildCleanContextSection(): PromptContextSection {
  return {
    id: CLEAN_CONTEXT_SECTION_ID,
    title: "Clean Context",
    priority: 25,
    source: "runtime",
    content: [
      "This session was opened with a clean context: the workspace's AGENTS.md, CLAUDE.md, MEMORY.md and `.ravi/rules` were not loaded, on purpose. The runtime's sections and the agent's own instructions still apply.",
      "Your instructions are the first message of this session and the runtime sections above. Do not read the workspace instruction files to recover a role; you are the one who does the work the first message asks for.",
      RUNTIME_DISCOVERY_NOTICE,
    ].join("\n"),
  };
}

async function buildRaviRulesPromptSections(cwd: string): Promise<PromptContextSection[]> {
  const section = await buildRaviRulesPromptSection(cwd);
  return section ? [section] : [];
}

function buildAgentPromptSections(agent: AgentConfig): PromptContextSection[] {
  const content = agent.systemPromptAppend?.trim();
  if (!content) {
    return [];
  }

  return [
    {
      id: "agent.system_prompt_append",
      title: "Agent Instructions",
      priority: 35,
      source: `agent:${agent.id}:systemPromptAppend`,
      content,
    },
  ];
}

function buildExtraPromptSections(extraSections: PromptSection[] | undefined): PromptContextSection[] {
  if (!extraSections || extraSections.length === 0) {
    return [];
  }

  return extraSections.map((section, index) => ({
    id: `extra.${section.title.toLowerCase().replace(/[^a-z0-9]+/g, ".")}`,
    title: section.title,
    content: section.content,
    priority: 100 + index,
    source: "extra",
  }));
}

function buildSessionGoalPromptSections(input: RuntimeSystemPromptInput): PromptContextSection[] {
  const sessionKey = input.sessionKey ?? input.runtimeContext?.sessionKey;
  if (!sessionKey) return [];
  const content = buildSessionGoalPromptSection(sessionKey);
  if (!content) return [];
  return [
    {
      id: "session.goal",
      title: "Session Goal",
      priority: 23,
      source: "session-goals",
      content,
    },
  ];
}

/** Answered decisions in force for this turn; sentinels carry none. */
function buildDecisionsPromptSections(input: RuntimeSystemPromptInput): PromptContextSection[] {
  if (input.agent.mode === "sentinel") return [];
  const content = buildDecisionsInForceSection({
    agentId: input.agent.id,
    sessionKey: input.sessionKey ?? input.runtimeContext?.sessionKey,
  });
  if (!content) return [];
  return [
    {
      id: DECISIONS_SECTION_ID,
      title: DECISIONS_SECTION_TITLE,
      priority: 23,
      source: "decisions",
      content,
    },
  ];
}
