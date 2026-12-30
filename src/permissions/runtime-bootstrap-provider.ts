import type { ContextCapability } from "../router/router-db.js";
import { suppressesRuntimeBootstrap } from "./agent-default-capabilities-provider.js";
import type {
  PermissionProvider,
  PermissionProviderCapabilityOptions,
  PermissionProviderDecision,
  PermissionProviderRequest,
} from "./provider-types.js";

const TRUSTED_BOOTSTRAP_SUBJECT_TYPES = new Set(["agent", "automation"]);

/**
 * Grupos de comando que todo agente recebe ao nascer pra OPERAR (least-privilege).
 * Dois tipos, ambos essenciais:
 *  - Kit de skill (sessions/tasks/specs/skills): espelham `BASELINE_SYSTEM_SKILL_SLUGS`
 *    (runtime/allowed-skills.ts) e também aparecem como skill no contexto.
 *  - Fabric de operação (self/doctor): introspecção e saúde. NÃO têm skill associada no
 *    mapa de gates, então habilitam rodar o comando SEM poluir o índice de skills.
 *  - identity (`ravi link`/`ravi unlink`): só age sobre o autor da mensagem do turno e o
 *    vínculo só existe depois que a própria pessoa aprova no Console.
 * Domínio/admin (cron, crm, whatsapp, db, service…) continuam opt-in por `execute:group:<grupo>`.
 */
const BASELINE_COMMAND_GROUPS = ["sessions", "tasks", "specs", "skills", "self", "doctor", "identity"] as const;

/**
 * Bases reads through views (B4): `read:<resource>:<action>` exactly as the
 * `@CommandAccess` of `bases list|show`, `bases views list|show|query` and
 * `bases charts list|show|data` ask. The Console still decides what each view
 * shows to the caller; direct reads (`bases rows`, `aggregate`) and every write
 * stay opt-in.
 */
export const BASELINE_BASES_READ_ACTIONS = [
  ["bases", "list"],
  ["bases", "show"],
  ["bases.views", "list"],
  ["bases.views", "show"],
  ["bases.views", "query"],
  ["bases.charts", "list"],
  ["bases.charts", "show"],
  ["bases.charts", "data"],
] as const;
/**
 * Executables every bootstrap agent holds for its own work. `node` sits next
 * to `bun`: both run arbitrary JavaScript, so allowing one and refusing the
 * other protects nothing. A person's turn reaches them only with the shell:
 * it is withheld unless the person holds it (`SHELL_TOOL_CAPABILITY`, spec
 * permissions/agent-identity), and granting the shell to a contact needs the
 * owner, like break-glass (`shellGrantReasons`), because with it the person
 * runs these executables. A script a contact's turn used to run (Convit,
 * 29/11) needs the owner to grant the shell.
 */
export const SAFE_EXECUTABLES: readonly string[] = [
  "bun",
  "node",
  "cat",
  "date",
  "find",
  "git",
  "head",
  "ls",
  "nl",
  "pwd",
  "ravi",
  "rg",
  "sed",
  "sort",
  "tail",
  "uniq",
  "wc",
  "xargs",
];

/**
 * The MCP CLI pair (spec mcp, CLI Pair): `ravi mcp tools` and `ravi mcp call`
 * exactly as their `@CommandAccess` asks. The command grant only opens the
 * door; every listing and call still passes `authorizeMcpUse` (a server the
 * operator attached to the agent, its audience, and
 * `use:tool:mcp__<server>__<tool>`), the same check a Claude turn passes for
 * the same tool. `ravi mcp skills read` is in the floor too (spec mcp,
 * Remote Skills): the stub of a pinned remote skill tells the model to run
 * it, and the read still needs the operator's pin of that skill to that
 * agent, the per-turn Library gate and `authorizeMcpUse` (surface `skill`).
 * `ravi mcp calls list` and `ravi mcp calls cancel` are in the floor too
 * (spec mcp, Background Calls): the handle of a detached call tells the model
 * to follow and cancel it with them. The daemon limits a turn that is not the
 * operator's own to background calls of its own agent and session whose
 * server and tool that turn may use (`authorizeMcpUse`, the same check as
 * making the call), plus, on a call's delivery turn, that one call.
 * No other `ravi mcp` command is in the floor.
 */
export const BASELINE_MCP_CLI_PAIR_ACTIONS = [
  ["read", "mcp.tools", "list"],
  ["mutate", "mcp.tools", "call"],
  ["read", "mcp.skills", "read"],
  ["read", "mcp.calls", "list"],
  ["mutate", "mcp.calls", "cancel"],
] as const;

export const BASELINE_SIGNAL_ACTIONS = [
  ["read", "signals", "list"],
  ["read", "signals", "show"],
  ["read", "signals", "explain"],
  ["read", "signals", "budget"],
  ["mutate", "signals", "raise"],
  ["mutate", "signals", "ack"],
] as const;

/**
 * Temporary explicit bootstrap materializer for the provider-runtime era.
 *
 * This provider is intentionally not relation-backed. It is a narrow executor
 * bridge while app/domain providers are introduced: actor and surface subjects
 * must get authority from real providers, not from bootstrap defaults.
 */
export const runtimeBootstrapProvider: PermissionProvider = {
  id: "runtime-bootstrap",
  version: "bootstrap/v1",
  required: true,
  supports() {
    return false;
  },
  authorize(request) {
    return notApplicableDecision(request);
  },
  materializeCapabilities(subject, options) {
    if (!isTrustedBootstrapSubject(subject.type, subject.id)) return [];
    if (shouldSuppressRuntimeBootstrap(subject.type, subject.id, options)) return [];
    return bootstrapCapabilitiesFor(subject.type);
  },
};

function isTrustedBootstrapSubject(subjectType: string, subjectId: string): boolean {
  const normalizedId = subjectId.trim().toLowerCase();
  return TRUSTED_BOOTSTRAP_SUBJECT_TYPES.has(subjectType) && normalizedId.length > 0 && normalizedId !== "unknown";
}

function shouldSuppressRuntimeBootstrap(
  subjectType: string,
  subjectId: string,
  options?: PermissionProviderCapabilityOptions,
): boolean {
  if (subjectType === "agent") return suppressesRuntimeBootstrap(subjectId);
  if (subjectType === "automation") {
    const executorAgentId = options?.executorAgentId?.trim();
    return executorAgentId ? suppressesRuntimeBootstrap(executorAgentId) : false;
  }
  return false;
}

export function bootstrapCapabilitiesFor(subjectType: string): ContextCapability[] {
  const source = `runtime-bootstrap:${subjectType}`;
  return [
    { permission: "use", objectType: "tool", objectId: "*", source },
    { permission: "use", objectType: "toolgroup", objectId: "*", source },
    // Codex invokes this read-only hook before every Bash call. Grant the exact
    // internal operation so a bootstrap agent can enforce its own executable
    // and command policy without opening the broader context command group.
    { permission: "read", objectType: "context", objectId: "codex-bash-hook", source },
    // Least-privilege default (spec: skills/scoping/per-agent-visibility, decisão RM 2026-07-03):
    // agente nasce só com BASELINE_COMMAND_GROUPS (kit de skill + fabric de operação) —
    // o suficiente pra operar (falar, trabalhar, ler regras, criar skill, introspectar, checar saúde).
    // Domínio/admin é opt-in por `execute:group:<grupo>`. Substitui o antigo `execute:group:*`,
    // que dava tudo a todo agente e deixava o filtro de skills inerte.
    ...BASELINE_COMMAND_GROUPS.map((objectId) => ({
      permission: "execute" as const,
      objectType: "group" as const,
      objectId,
      source,
    })),
    ...BASELINE_BASES_READ_ACTIONS.map(([objectType, objectId]) => ({
      permission: "read" as const,
      objectType,
      objectId,
      source,
    })),
    ...BASELINE_SIGNAL_ACTIONS.map(([permission, objectType, objectId]) => ({
      permission: permission as "read" | "mutate",
      objectType,
      objectId,
      source,
    })),
    ...BASELINE_MCP_CLI_PAIR_ACTIONS.map(([permission, objectType, objectId]) => ({
      permission: permission as "read" | "mutate",
      objectType,
      objectId,
      source,
    })),
    ...SAFE_EXECUTABLES.map((objectId) => ({
      permission: "execute",
      objectType: "executable",
      objectId,
      source,
    })),
    {
      permission: "read_own_contacts",
      objectType: "system",
      objectId: "*",
      source,
    },
  ];
}

function notApplicableDecision(request: PermissionProviderRequest): PermissionProviderDecision {
  return {
    decision: "not_applicable",
    allowed: false,
    providerId: runtimeBootstrapProvider.id,
    providerVersion: runtimeBootstrapProvider.version,
    reasonCode: "runtime_bootstrap_materializer_only",
    permission: request.permission,
    objectType: request.objectType,
    objectId: request.objectId,
    ...(request.subject ? { subject: request.subject } : {}),
  };
}
