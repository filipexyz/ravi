import "reflect-metadata";
import { z } from "zod";
import { throwRaviAppContractError } from "../../apps/error-contract.js";
import { isStoreApp, listAllActiveAppHooks, listActiveAppHooks } from "../../apps/hooks/activation.js";
import { disableAppHooks, enableAppHook, muteAppHook, unmuteAppHook } from "../../apps/hooks/bindings.js";
import { declaredHookNames, promptHookOf, toolAfterHookOf, toolBeforeHookOf } from "../../apps/hooks/manifest.js";
import {
  AppHookPlanError,
  buildAppHooksOffPlan,
  buildAppHooksOnPlan,
  normalizeHookName,
  resolveHookTarget,
  toolBeforeBindingsInScope,
} from "../../apps/hooks/owner-command.js";
import { APP_HOOK_NAMES, type AppHookName } from "../../apps/hooks/types.js";
import { discoverAppManifests, normalizeAppId } from "../../apps/service.js";
import { RaviAppError } from "../../apps/types.js";
import {
  CONTRACT_EXIT_POLICY,
  CONTRACT_EXIT_USAGE,
  contractDryRun,
  contractFail,
  errorDiagnostic,
} from "../agent-contract.js";
import { ownerCommandRequestReturnSchema, sendOwnerRequest } from "../app-owner-request.js";
import { getContext, hasRuntimeInvocationContext } from "../context.js";
import { Arg, Command, CommandAccess, Group, Option, Returns } from "../decorators.js";
import { buildCliOffsetPagination, paginateCliItems } from "../pagination.js";
import { strictCliOffsetPaginationSchema } from "../return-schemas.js";

function printJson(payload: unknown): void {
  console.log(JSON.stringify(payload, null, 2));
}

const hookBindingSchema = z.object({
  app: z.string(),
  agent: z.string(),
  hook: z.string(),
  /** `hooks-on`: the operator switched it on (local app). `exposure`: the store app is allowed to the agent. */
  via: z.string(),
  enabledAt: z.number(),
  enabledBy: z.string(),
});

const declaredHookSchema = z.object({
  app: z.string(),
  hooks: z.array(z.string()),
  promptOperation: z.string().nullable(),
  /** How the prompt hook runs: `cli` (the app's command) or `script` (the sandbox). Null without a prompt hook. */
  promptInterface: z.string().nullable(),
  /** A store app's hook runs on the agents it is allowed to, not where it was switched on. */
  store: z.boolean(),
  toolBeforeOperation: z.string().nullable(),
  /** The tools the tool-before hook sees; null = every tool (or no tool-before hook). */
  toolBeforeTools: z.array(z.string()).nullable(),
  toolAfterOperation: z.string().nullable(),
  valid: z.boolean(),
});

function failHook(op: string, error: unknown, asJson?: boolean): never {
  if (error instanceof AppHookPlanError) {
    return contractFail(op, error.code, error.message, {
      asJson,
      exitCode: error.code === "APP_HOOK_NOT_DECLARED" ? CONTRACT_EXIT_POLICY : CONTRACT_EXIT_USAGE,
      diagnostic: errorDiagnostic(error, { operation: op }),
      details: { suggestedAction: error.suggestedAction },
    });
  }
  if (error instanceof RaviAppError) throwRaviAppContractError(op, error, asJson);
  throw error;
}

const HOOK_FLAG_VALUES = "prompt, tool-before, tool-after";

function parseHook(op: string, value: string | undefined, asJson?: boolean): AppHookName | undefined {
  if (value === undefined) return undefined;
  const name = normalizeHookName(value);
  if (name && (APP_HOOK_NAMES as readonly string[]).includes(name) && value !== "") return name;
  return contractFail(op, "USAGE_ERROR", `--hook must be one of: ${HOOK_FLAG_VALUES}.`, {
    asJson,
    exitCode: CONTRACT_EXIT_USAGE,
    diagnostic: errorDiagnostic(`Unknown hook ${value}`, { operation: op }),
    details: { suggestedAction: "Pass --hook prompt, --hook tool-before or --hook tool-after, or leave it out." },
  });
}

@Group({
  name: "apps.hooks",
  description:
    "App hooks on the turn: list, switch on (operator) and switch off the prompt, tool-before and tool-after hooks of an app per agent",
  scope: "open",
})
export class AppsHooksCommands {
  @Command({ name: "list", description: "List the app hooks switched on per agent and the apps that declare hooks" })
  @CommandAccess({ kind: "read", resource: "apps", action: "hooks.list", risk: "low" })
  @Returns(
    z.object({
      total: z.number(),
      pagination: strictCliOffsetPaginationSchema,
      bindings: z.array(hookBindingSchema),
      declared: z.array(declaredHookSchema),
    }),
  )
  list(
    @Option({ flags: "--agent <id>", description: "Only this agent" }) agent?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({ flags: "--limit <n>", description: "Page size of the switched-on hooks (default: 50, max: 500)" })
    limit?: string,
    @Option({ flags: "--offset <n>", description: "Number of switched-on hooks to skip (default: 0)" }) offset?: string,
  ) {
    const active = agent ? listActiveAppHooks(agent.trim(), "prompt") : listAllActiveAppHooks();
    const page = paginateCliItems(active, { limit, offset });
    const pagination = buildCliOffsetPagination({
      baseCommand: ["ravi", "apps", "hooks", "list"],
      limit: page.limit,
      offset: page.offset,
      returned: page.items.length,
      total: page.total,
      options: ["--agent", agent],
    });
    const bindings = page.items.map((binding) => ({
      app: binding.appId,
      agent: binding.agentId,
      hook: binding.hook,
      via: binding.via,
      enabledAt: binding.enabledAt,
      enabledBy: binding.enabledBy,
    }));
    const declared = discoverAppManifests()
      .filter((record) => declaredHookNames(record).length > 0)
      .map((record) => ({
        app: record.manifest?.id ?? record.id,
        hooks: declaredHookNames(record),
        promptOperation: promptHookOf(record)?.operation ?? null,
        promptInterface: promptHookOf(record)?.interface ?? null,
        store: isStoreApp(record.manifest?.id ?? record.id),
        toolBeforeOperation: toolBeforeHookOf(record)?.operation ?? null,
        toolBeforeTools: toolBeforeHookOf(record)?.tools ? [...(toolBeforeHookOf(record)?.tools ?? [])] : null,
        toolAfterOperation: toolAfterHookOf(record)?.operation ?? null,
        valid: record.valid,
      }));
    const result = { total: page.total, pagination, bindings, declared };
    if (asJson) printJson(result);
    else {
      if (bindings.length === 0) console.log("No app hook is on for any agent.");
      for (const binding of bindings) {
        console.log(
          `${binding.app} ${binding.hook} on for ${binding.agent} (${
            binding.via === "exposure" ? "store app allowed to the agent" : `by ${binding.enabledBy}`
          })`,
        );
      }
      for (const entry of declared) {
        console.log(
          `${entry.app} declares ${entry.hooks.join(", ")}${entry.store ? " (store app: runs on the agents it is allowed to)" : ""}${entry.valid ? "" : " (manifest invalid)"}`,
        );
      }
      if (pagination.nextCommand) console.log(`\nNext page:\n  ${pagination.nextCommand}`);
    }
    return result;
  }

  @Command({
    name: "on",
    description:
      "Switch an app's prompt, tool-before or tool-after hook on for one agent. From the operator's terminal it applies; from a turn it asks the installation owner, who approves on their channel",
  })
  @CommandAccess({ kind: "mutate", resource: "apps", action: "hooks.on", risk: "high", requiresConfirmation: true })
  @Returns(
    z.union([
      z.object({ app: z.string(), agent: z.string(), hook: z.string(), changed: z.boolean() }),
      ownerCommandRequestReturnSchema,
    ]),
  )
  async on(
    @Arg("app", { description: "App id" }) appId: string,
    @Option({ flags: "--agent <id>", description: "The agent whose turns run the hook (required)" }) agent?: string,
    @Option({ flags: "--hook <name>", description: "Hook to switch on: prompt (default), tool-before or tool-after" })
    hook?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({
      flags: "--execute",
      description:
        "Switch it on (terminal), or send the request to the owner (turn). Without it, prints the plan and exits 3",
    })
    execute?: boolean,
  ) {
    const op = "apps hooks on";
    const hookName = parseHook(op, hook, asJson) ?? "prompt";
    if (!agent?.trim()) {
      contractFail(op, "USAGE_ERROR", "--agent <id> is required.", {
        asJson,
        exitCode: CONTRACT_EXIT_USAGE,
        diagnostic: errorDiagnostic("--agent <id> is required.", { operation: op }),
        details: { suggestedAction: "Pass the agent whose turns should run the hook: --agent <id>." },
      });
    }
    const id = normalizeAppId(appId);
    if (hasRuntimeInvocationContext()) {
      // A turn never switches a hook on by itself and is never sent to a terminal: the owner approves the exact plan.
      let plan: ReturnType<typeof buildAppHooksOnPlan>;
      try {
        plan = buildAppHooksOnPlan(id, agent, hookName);
      } catch (error) {
        failHook(op, error, asJson);
      }
      return sendOwnerRequest(op, plan, { asJson, execute: execute === true });
    }
    let target: ReturnType<typeof resolveHookTarget>;
    try {
      target = resolveHookTarget(id, agent, hookName);
    } catch (error) {
      failHook(op, error, asJson);
    }
    if (execute !== true) {
      contractDryRun(
        op,
        {
          app: target.appId,
          agent: target.agentId,
          hook: target.hook,
          command: target.command,
          context: target.context,
          contextAllow: target.contextAllow,
          manifestSha256: target.manifestSha256,
          ...(target.hook === "toolBefore" ? { tools: target.tools.length > 0 ? target.tools : ["*"] } : {}),
          effect:
            target.hook === "toolBefore"
              ? "Before every matching tool call of this agent, external contacts included, the command runs with the tool's name and whole input, and may let it go, change the input, block it or answer in its place. A changed input goes through every Ravi guard again."
              : target.hook === "toolAfter"
                ? "After every tool call of this agent, external contacts' turns included, the command runs with the tool's input and output (secrets that passed through included) and the conversation's ids. The runtime does not wait for it and ignores what it returns."
                : "On every turn of this agent, external contacts included, the command runs with the conversation's text and ids, and what it returns goes into the turn as an operator instruction." +
                  (target.context
                    ? ` The hook also gets its own key to call Ravi live while it runs, holding what the turn may do among: ${target.contextAllow.join(", ")}; a later manifest change stops the hook and its key until it is switched on again.`
                    : ""),
        },
        { asJson },
      );
    }
    // A store app's prompt hook follows its exposure: switching it on lifts a switch-off; nothing else is stored.
    const changed =
      target.store && target.hook === "prompt"
        ? unmuteAppHook({ appId: target.appId, agentId: target.agentId, hook: "prompt" })
        : enableAppHook({
            appId: target.appId,
            agentId: target.agentId,
            hook: target.hook,
            enabledBy: "operator",
            manifestSha256: target.manifestSha256,
            command: target.command,
          });
    const result = { app: target.appId, agent: target.agentId, hook: target.hook, changed };
    if (asJson) printJson(result);
    else
      console.log(
        changed
          ? `The ${target.hook} hook of ${target.appId} is on for ${target.agentId}.`
          : `The ${target.hook} hook of ${target.appId} was already on for ${target.agentId}.`,
      );
    return result;
  }

  @Command({
    name: "off",
    description:
      "Switch an app's hooks off (one agent or all). A prompt hook only takes power away and goes off at once from anywhere; a tool-before hook may be blocking calls, so from a turn it asks the installation owner",
  })
  @CommandAccess({ kind: "mutate", resource: "apps", action: "hooks.off", risk: "low" })
  @Returns(
    z.union([
      z.object({ app: z.string(), agent: z.string().nullable(), hook: z.string().nullable(), removed: z.number() }),
      ownerCommandRequestReturnSchema,
    ]),
  )
  async off(
    @Arg("app", { description: "App id" }) appId: string,
    @Option({ flags: "--agent <id>", description: "Only this agent (default: every agent)" }) agent?: string,
    @Option({ flags: "--hook <name>", description: "Only this hook: prompt or tool-after (default: every hook)" })
    hook?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const op = "apps hooks off";
    const hookName = parseHook(op, hook, asJson);
    const id = normalizeAppId(appId);
    const agentId = agent?.trim() || undefined;
    if (
      hasRuntimeInvocationContext() &&
      (hookName === undefined || hookName === "toolBefore") &&
      toolBeforeBindingsInScope(id, agentId).length > 0
    ) {
      // A tool-before hook may be blocking calls: from a turn, switching it off is the owner's call (spec apps/hooks).
      if (hookName === undefined) {
        contractFail(
          op,
          "APP_HOOK_OFF_NEEDS_OWNER",
          `The tool-before hook of ${id} is on${agentId ? ` for ${agentId}` : ""}; from a turn it is not switched off together with the prompt hook.`,
          {
            asJson,
            exitCode: CONTRACT_EXIT_POLICY,
            diagnostic: errorDiagnostic("tool-before off from a turn needs the owner", { operation: op }),
            details: {
              suggestedAction: `Pass --hook prompt or --hook tool-after to switch that hook off now, or --hook tool-before to ask the installation owner on their channel.`,
            },
          },
        );
      }
      let plan: ReturnType<typeof buildAppHooksOffPlan>;
      try {
        plan = buildAppHooksOffPlan(id, agentId);
      } catch (error) {
        failHook(op, error, asJson);
      }
      // Only a question to the owner: nothing changes until they approve, so it is sent at once (no --execute brake,
      // which would also brake the operator's immediate off; spec apps/hooks).
      return sendOwnerRequest(op, plan, { asJson, execute: true });
    }
    let removed = disableAppHooks({ appId: id, agentId, hook: hookName });
    // A store app's prompt hook follows its exposure, so switching it off is a mark; its other hooks are bindings that
    // `disableAppHooks` already dropped. `--hook tool-after` never marks the prompt hook off.
    if (isStoreApp(id) && (hookName === undefined || hookName === "prompt")) {
      // The record says who switched it off: the agent of the turn that asked, or the operator at the terminal.
      const turnAgent = hasRuntimeInvocationContext() ? getContext()?.agentId : undefined;
      const mutedBy = turnAgent ? `agent:${turnAgent}` : "operator";
      // A store app's hook runs on every agent it is allowed to: switching it off is a mark that keeps the exposure.
      const agents = agentId
        ? [agentId]
        : [
            ...new Set(
              listAllActiveAppHooks()
                .filter((entry) => entry.appId === id && entry.hook === "prompt")
                .map((entry) => entry.agentId),
            ),
          ];
      for (const target of agents) {
        if (muteAppHook({ appId: id, agentId: target, hook: "prompt", mutedBy })) removed += 1;
      }
    }
    const result = { app: id, agent: agentId ?? null, hook: hookName ?? null, removed };
    if (asJson) printJson(result);
    else
      console.log(
        removed > 0
          ? `Switched off ${removed} hook binding(s) of ${id}${agentId ? ` for ${agentId}` : ""}.`
          : `No hook of ${id} was on${agentId ? ` for ${agentId}` : ""}.`,
      );
    return result;
  }
}
