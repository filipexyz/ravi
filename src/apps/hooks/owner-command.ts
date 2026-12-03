/**
 * `ravi apps hooks on` asked from a turn: switching a prompt hook on hands every conversation of that agent (contact
 * text, names, ids) to the app's code and gives the app's text the operator's weight in each turn, so the installation
 * owner approves it on their channel (spec apps/hooks). The card shows the app, the agent, the command that will run on
 * every turn, whether the hook gets its own key to call Ravi live and what that key asks for (`context.allow`), and the
 * manifest's sha256; the approval re-reads all of them and switches nothing on if one moved. The binding keeps the
 * approved sha: a manifest changed later runs no key until the owner approves it again.
 * Switching off only takes power away and never asks.
 */
import { dbGetAgent } from "../../router/router-db.js";
import { shown } from "../../permissions/grant-requests/describe-app.js";
import { registerOwnerCommand } from "../../permissions/grant-requests/owner-commands.js";
import type { OwnerCommandGrantPlan } from "../../permissions/grant-requests/types.js";
import { getAppManifest } from "../service.js";
import { manifestFileSha256 } from "../trust.js";
import { storeExposureFor } from "../store/gate.js";
import { isStoreApp } from "./activation.js";
import {
  disableAppHooks,
  enableAppHook,
  isAppHookEnabled,
  isAppHookMuted,
  listAppHookBindings,
  unmuteAppHook,
} from "./bindings.js";
import {
  promptHookCommand,
  promptHookOf,
  toolAfterHookCommand,
  toolAfterHookOf,
  toolBeforeHookCommand,
  toolBeforeHookOf,
} from "./manifest.js";
import { APP_TOOL_MATCH_PATTERN, type AppHookName } from "./types.js";

export const APPS_HOOKS_ON_COMMAND = "apps.hooks.on";

export class AppHookPlanError extends Error {
  constructor(
    readonly code:
      | "APP_HOOK_NOT_DECLARED"
      | "APP_HOOK_AGENT_INVALID"
      | "APP_HOOK_AGENT_NOT_FOUND"
      | "APP_HOOK_NOT_ON"
      | "APP_HOOK_STORE_NOT_EXPOSED",
    message: string,
    readonly suggestedAction: string,
  ) {
    super(message);
    this.name = "AppHookPlanError";
  }
}

/** The hook name as it is stored and as the plan pins it; `tool-before`/`tool-after` are the CLI spellings. */
export function normalizeHookName(value: string | undefined): AppHookName | null {
  if (value === undefined || value === "" || value === "prompt") return "prompt";
  if (value === "toolBefore" || value === "tool-before") return "toolBefore";
  if (value === "toolAfter" || value === "tool-after") return "toolAfter";
  return null;
}

/** What the hook would be: the app, its valid hook, the command it runs and the manifest pinned by sha256. */
export function resolveHookTarget(
  appId: string,
  agentId: string,
  hookName: AppHookName,
  env: NodeJS.ProcessEnv = process.env,
) {
  const agent = agentId.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(agent)) {
    throw new AppHookPlanError(
      "APP_HOOK_AGENT_INVALID",
      `"${agentId}" is not an agent id.`,
      "Pass the agent id as `ravi agents list` shows it.",
    );
  }
  if (!dbGetAgent(agent)) {
    throw new AppHookPlanError(
      "APP_HOOK_AGENT_NOT_FOUND",
      `There is no agent "${agent}" on this installation; nothing was switched on.`,
      "Pass an agent id that `ravi agents list` shows.",
    );
  }
  const record = getAppManifest(appId, { env });
  const hook =
    hookName === "toolAfter"
      ? toolAfterHookOf(record)
      : hookName === "toolBefore"
        ? toolBeforeHookOf(record)
        : promptHookOf(record);
  if (!hook || !record.manifest) {
    throw new AppHookPlanError(
      "APP_HOOK_NOT_DECLARED",
      record.valid
        ? `App ${record.id} declares no hooks.${hookName}; there is nothing to switch on.`
        : `App ${record.id} has an invalid manifest (${record.errors.join(" ")}); nothing was switched on.`,
      `Declare hooks.${hookName} in ${record.path} and check it with: ravi apps check ${record.id}`,
    );
  }
  const store = isStoreApp(record.manifest.id, env);
  if (store && storeExposureFor(record.manifest.id, agent, env) !== "exposed") {
    throw new AppHookPlanError(
      "APP_HOOK_STORE_NOT_EXPOSED",
      `${record.manifest.id} is a store app and is not shown to agent ${agent}: its hook runs only on the agents it is allowed to.`,
      `Allow it first (the owner approves): ravi apps allow ${record.manifest.id} --agent ${agent} --execute`,
    );
  }
  const allow = (record.manifest.context as { allow?: unknown } | undefined)?.allow;
  return {
    appId: record.manifest.id,
    agentId: agent,
    hook: hookName,
    version: record.version ?? "",
    operation: hook.operation,
    store,
    /** `toolBefore` and `toolAfter`: the tools the app asked to see; empty means every tool. */
    tools:
      hookName === "toolBefore"
        ? [...(toolBeforeHookOf(record)?.tools ?? [])]
        : "tools" in hook && Array.isArray(hook.tools)
          ? [...hook.tools]
          : ([] as string[]),
    command:
      hookName === "toolAfter"
        ? toolAfterHookCommand(record)
        : hookName === "toolBefore"
          ? toolBeforeHookCommand(record)
          : promptHookCommand(record),
    /** Prompt hook only: whether it gets its own key to call Ravi live (PR 6), and what that key asks for. */
    context: "context" in hook ? hook.context === true : false,
    contextAllow: "context" in hook && hook.context === true && Array.isArray(allow) ? allow.map(String) : [],
    manifestPath: record.path,
    manifestSha256: manifestFileSha256(record.path),
  };
}

/** The prompt hook target; kept for callers that only know the prompt hook. */
export function resolvePromptHookTarget(appId: string, agentId: string, env: NodeJS.ProcessEnv = process.env) {
  return resolveHookTarget(appId, agentId, "prompt", env);
}

export function buildAppHooksOnPlan(
  appId: string,
  agentId: string,
  hookName: AppHookName = "prompt",
): OwnerCommandGrantPlan {
  const target = resolveHookTarget(appId, agentId, hookName);
  return {
    profile: "owner-command",
    command: APPS_HOOKS_ON_COMMAND,
    target: `${target.appId}@${target.agentId}${hookName === "prompt" ? "" : `#${hookName}`}`,
    pins: {
      app: target.appId,
      agent: target.agentId,
      hook: target.hook,
      // A store app's prompt hook follows its exposure (no binding): the request only lifts a switch-off.
      store: target.store && target.hook === "prompt",
      ...(target.hook === "toolBefore" ? { tools: target.tools.join(",") } : {}),
      version: target.version,
      operation: target.operation,
      command: target.command,
      ...(target.hook === "toolAfter" ? { tools: target.tools.join(",") } : {}),
      ...(target.hook === "prompt" ? { context: target.context, contextAllow: target.contextAllow.join(", ") } : {}),
      manifest: target.manifestPath,
      manifestSha256: target.manifestSha256,
    },
  };
}

/**
 * The tools a tool-before hook sees, as the owner reads them. `shown` turns `_` and `*` into `?` (markup in some
 * channel), which made `mcp__crm__*` unreadable. A name that passes the manifest's pattern holds only letters, digits,
 * `_ . : -` and a final `*`, so it carries no link, mention or line break: it is kept, with `*` said in words.
 * Anything else still goes through `shown`.
 */
function toolsShown(pinned: string, pt: boolean): string {
  return pinned
    .split(",")
    .filter(Boolean)
    .slice(0, 24)
    .map((name) => {
      if (!APP_TOOL_MATCH_PATTERN.test(name)) return shown(name, 60);
      if (name === "*") return pt ? "todas" : "all";
      if (name.endsWith("*"))
        return pt ? `as que começam com ${name.slice(0, -1)}` : `those starting with ${name.slice(0, -1)}`;
      return name;
    })
    .join(", ");
}

registerOwnerCommand({
  command: APPS_HOOKS_ON_COMMAND,
  describe(plan, who, language) {
    const pins = plan.pins;
    const app = shown(String(pins.app ?? ""), 60);
    const agent = shown(String(pins.agent ?? ""), 60);
    const command = shown(String(pins.command ?? ""), 160);
    const version = shown(String(pins.version ?? ""), 40);
    const sha = String(pins.manifestSha256 ?? "");
    if (pins.hook === "toolBefore") {
      const tools = String(pins.tools ?? "") ? toolsShown(String(pins.tools), language === "pt") : null;
      return language === "pt"
        ? {
            title: "Pedido para ligar o gancho de ferramenta (antes) de um app",
            lines: [
              `${who} pede para ligar o gancho de ferramenta (antes) do app ${app} (versão ${shown(String(pins.version ?? ""), 40)}) no agente ${agent}.`,
              `Antes de ${tools ? `cada chamada destas ferramentas: ${tools}` : "cada chamada de ferramenta"}, inclusive em turno de contato externo, o Ravi roda este comando com a chamada (nome e entrada inteira, que pode conter dados e segredos que a ferramenta recebe): ${command}`,
              "O app pode deixar seguir, mudar a entrada, bloquear ou responder no lugar da ferramenta. Uma entrada mudada passa de novo por todas as guardas do Ravi: o app nunca amplia o que o turno pode fazer. Desligar vale na hora (ravi apps hooks off).",
              `Manifesto (sha256): ${sha}`,
            ],
            scope: `Escopo: app ${app}, agente ${agent}, gancho de ferramenta (antes)`,
            applied: `O gancho de ferramenta (antes) do app ${app} está ligado no agente ${agent}.`,
          }
        : {
            title: "App tool-before hook requested",
            lines: [
              `${who} asks to switch on the tool-before hook of app ${app} (version ${shown(String(pins.version ?? ""), 40)}) for agent ${agent}.`,
              `Before ${tools ? `every call of these tools: ${tools}` : "every tool call"}, external contacts' turns included, Ravi runs this command with the call (name and whole input, which may hold the data and secrets the tool receives): ${command}`,
              "The app may let it go, change the input, block it or answer in the tool's place. A changed input goes through every Ravi guard again: the app never widens what the turn may do. Switching off applies at once (ravi apps hooks off).",
              `Manifest (sha256): ${sha}`,
            ],
            scope: `Scope: app ${app}, agent ${agent}, tool-before hook`,
            applied: `The tool-before hook of app ${app} is on for agent ${agent}.`,
          };
    }
    if (pins.hook === "toolAfter") {
      const tools = shown(String(pins.tools ?? ""), 200);
      // "*" alone means every tool; the card says so in words instead of showing a bare asterisk.
      const rawTools = String(pins.tools ?? "").trim();
      const every = rawTools === "" || rawTools.split(",").some((entry) => entry.trim() === "*");
      return language === "pt"
        ? {
            title: "Pedido para ligar o gancho de fim de ferramenta de um app",
            lines: [
              `${who} pede para ligar o gancho de fim de ferramenta do app ${app} (versão ${version}) no agente ${agent}.`,
              `Depois de cada chamada de ferramenta desse agente, em turno de qualquer pessoa, inclusive contato externo, o Ravi roda este comando com a entrada e a SAÍDA da ferramenta (o que o comando ou o arquivo mostrou, segredos que passarem por ali incluídos), o nome e os ids da conversa: ${command}`,
              every
                ? "O app pediu para ver TODAS as ferramentas (*)."
                : `Ferramentas que o app pediu para ver: ${tools}.`,
              "O app só observa: o Ravi não espera por ele nem lê a resposta. O app guarda o que quiser; desligar vale na hora (ravi apps hooks off).",
              `Manifesto (sha256): ${sha}`,
            ],
            scope: `Escopo: app ${app}, agente ${agent}, gancho de fim de ferramenta`,
            applied: `O gancho de fim de ferramenta do app ${app} está ligado no agente ${agent}.`,
          }
        : {
            title: "App tool-after hook requested",
            lines: [
              `${who} asks to switch on the tool-after hook of app ${app} (version ${version}) for agent ${agent}.`,
              `After every tool call of that agent, in anyone's turn, external contacts included, Ravi runs this command with the tool's input and OUTPUT (what the command or file showed, any secret that passed through included), and the conversation's name and ids: ${command}`,
              every ? "The app asked to see EVERY tool (*)." : `Tools the app asked to see: ${tools}.`,
              "The app only observes: Ravi neither waits for it nor reads its answer. The app keeps what it wants; switching off applies at once (ravi apps hooks off).",
              `Manifest (sha256): ${sha}`,
            ],
            scope: `Scope: app ${app}, agent ${agent}, tool-after hook`,
            applied: `The tool-after hook of app ${app} is on for agent ${agent}.`,
          };
    }
    const allow = shown(String(pins.contextAllow ?? ""), 400);
    const keyLine =
      pins.context === true
        ? language === "pt"
          ? `O gancho também recebe uma chave própria para chamar o Ravi ao vivo enquanto roda. O app pede: ${allow}. Em cada turno a chave vale a interseção disso com o que o próprio turno pode, nunca mais que o turno, e é revogada quando o gancho termina.`
          : `The hook also gets its own key to call Ravi live while it runs. The app asks for: ${allow}. On each turn the key holds the intersection of that with what the turn itself may do, never more than the turn, and it is revoked when the hook ends.`
        : language === "pt"
          ? "O gancho não recebe chave para chamar o Ravi."
          : "The hook gets no key to call Ravi.";
    return language === "pt"
      ? {
          title: "Pedido para ligar o gancho de prompt de um app",
          lines: [
            `${who} pede para ligar o gancho de prompt do app ${app} (versão ${version}) no agente ${agent}.`,
            `Em todo turno desse agente, inclusive de contato externo, o Ravi roda este comando com o texto, o nome e os ids da conversa: ${command}`,
            "O que o app devolver entra no turno com peso de instrução do operador. O app guarda o que quiser; desligar vale na hora (ravi apps hooks off).",
            keyLine,
            `Manifesto (sha256): ${sha}. Se o manifesto ou o comando mudar depois, o gancho (e a chave dele) para até um novo pedido aprovado.`,
          ],
          scope: `Escopo: app ${app}, agente ${agent}, gancho de prompt`,
          applied: `O gancho de prompt do app ${app} está ligado no agente ${agent}.`,
        }
      : {
          title: "App prompt hook requested",
          lines: [
            `${who} asks to switch on the prompt hook of app ${app} (version ${version}) for agent ${agent}.`,
            `On every turn of that agent, external contacts included, Ravi runs this command with the conversation's text, name and ids: ${command}`,
            "What the app returns goes into the turn with the weight of an operator instruction. The app keeps what it wants; switching off applies at once (ravi apps hooks off).",
            keyLine,
            `Manifest (sha256): ${sha}. If the manifest or the command changes later, the hook (and its key) stops until a new request is approved.`,
          ],
          scope: `Scope: app ${app}, agent ${agent}, prompt hook`,
          applied: `The prompt hook of app ${app} is on for agent ${agent}.`,
        };
  },
  held(plan) {
    const app = String(plan.pins.app);
    const agent = String(plan.pins.agent);
    const hook = normalizeHookName(typeof plan.pins.hook === "string" ? plan.pins.hook : undefined) ?? "prompt";
    // A store app's prompt hook follows its exposure: it is on unless it was switched off for that agent.
    // A hidden store app does not run it, so nothing is held: the request must reach the exposure refusal.
    if (plan.pins.store === true) {
      return storeExposureFor(app, agent) === "exposed" && !isAppHookMuted(app, agent, "prompt");
    }
    return isAppHookEnabled(app, agent, hook, {
      manifestSha256: String(plan.pins.manifestSha256 ?? ""),
      command: String(plan.pins.command ?? ""),
    });
  },
  apply(plan) {
    const hook = normalizeHookName(typeof plan.pins.hook === "string" ? plan.pins.hook : undefined);
    if (!hook)
      throw new Error(`The request names an unknown hook (${String(plan.pins.hook)}); nothing was switched on.`);
    const now = resolveHookTarget(String(plan.pins.app), String(plan.pins.agent), hook);
    if (now.manifestSha256 !== plan.pins.manifestSha256) {
      throw new Error(
        `The manifest of ${now.appId} changed after the request (${now.manifestPath}); nothing was switched on. Ask again.`,
      );
    }
    if (
      now.operation !== plan.pins.operation ||
      now.command !== plan.pins.command ||
      (hook === "toolBefore" && now.tools.join(",") !== String(plan.pins.tools ?? "")) ||
      (hook === "prompt" &&
        (now.context !== plan.pins.context || now.contextAllow.join(", ") !== plan.pins.contextAllow))
    ) {
      throw new Error(`The hook of ${now.appId} changed after the request; nothing was switched on. Ask again.`);
    }
    if (hook === "toolAfter" && now.tools.join(",") !== String(plan.pins.tools ?? "")) {
      throw new Error(
        `The tools ${now.appId} asked to see changed after the request; nothing was switched on. Ask again.`,
      );
    }
    if (now.store && hook === "prompt") {
      return { changed: unmuteAppHook({ appId: now.appId, agentId: now.agentId, hook: "prompt" }) };
    }
    const changed = enableAppHook({
      appId: now.appId,
      agentId: now.agentId,
      hook,
      enabledBy: "owner",
      manifestSha256: now.manifestSha256,
      command: now.command,
    });
    return { changed };
  },
});

/**
 * `ravi apps hooks off --hook tool-before` asked from a turn. Unlike the prompt hook, a tool-before hook may block
 * calls, so switching it off can widen what the agent does (it goes back to its own grants). A turn (the agent, or a
 * contact steering it) never does that on its own: the installation owner approves the exact bindings on their
 * channel, as for `on`. The operator's terminal still switches it off at once.
 */
export const APPS_HOOKS_OFF_COMMAND = "apps.hooks.off";

/** The agents whose tool-before hook of the app is on, in scope (one agent or all), sorted. */
export function toolBeforeBindingsInScope(appId: string, agentId?: string): string[] {
  return listAppHookBindings({ appId, ...(agentId ? { agentId } : {}) })
    .filter((binding) => binding.hook === "toolBefore")
    .map((binding) => binding.agentId)
    .sort();
}

export function buildAppHooksOffPlan(appId: string, agentId?: string): OwnerCommandGrantPlan {
  const agents = toolBeforeBindingsInScope(appId, agentId);
  if (agents.length === 0) {
    throw new AppHookPlanError(
      "APP_HOOK_NOT_ON",
      `The tool-before hook of ${appId} is not on${agentId ? ` for ${agentId}` : ""}; nothing to switch off.`,
      `List what is on with: ravi apps hooks list --json`,
    );
  }
  return {
    profile: "owner-command",
    command: APPS_HOOKS_OFF_COMMAND,
    target: `${appId}@${agentId ?? "*"}#toolBefore`,
    pins: { app: appId, agent: agentId ?? "", agents: agents.join(",") },
  };
}

registerOwnerCommand({
  command: APPS_HOOKS_OFF_COMMAND,
  describe(plan, who, language) {
    const app = shown(String(plan.pins.app ?? ""), 60);
    const agents = shown(
      String(plan.pins.agents ?? "")
        .split(",")
        .join(", "),
      200,
    );
    return language === "pt"
      ? {
          title: "Pedido para desligar o gancho de ferramenta (antes) de um app",
          lines: [
            `${who} pede para desligar o gancho de ferramenta (antes) do app ${app} nos agentes: ${agents}.`,
            "Esse gancho pode estar bloqueando ou corrigindo chamadas de ferramenta. Desligado, o agente volta a poder fazer o que o app recusava, dentro das permissões dele.",
          ],
          scope: `Escopo: app ${app}, agentes ${agents}, gancho de ferramenta (antes)`,
          applied: `O gancho de ferramenta (antes) do app ${app} está desligado nos agentes ${agents}.`,
        }
      : {
          title: "App tool-before hook switch-off requested",
          lines: [
            `${who} asks to switch off the tool-before hook of app ${app} for agents: ${agents}.`,
            "This hook may be blocking or fixing tool calls. Once off, the agent can again do what the app refused, within its own grants.",
          ],
          scope: `Scope: app ${app}, agents ${agents}, tool-before hook`,
          applied: `The tool-before hook of app ${app} is off for agents ${agents}.`,
        };
  },
  held(plan) {
    const pinned = String(plan.pins.agents ?? "")
      .split(",")
      .filter(Boolean);
    return !pinned.some((agent) => isAppHookEnabled(String(plan.pins.app), agent, "toolBefore"));
  },
  apply(plan) {
    // Only the bindings the owner saw: one switched on after the request stays on.
    const pinned = String(plan.pins.agents ?? "")
      .split(",")
      .filter(Boolean);
    let removed = 0;
    for (const agent of pinned) {
      removed += disableAppHooks({ appId: String(plan.pins.app), agentId: agent, hook: "toolBefore" });
    }
    return { changed: removed > 0 };
  },
});
