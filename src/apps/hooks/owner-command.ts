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
import { appHookApprovedSha256, enableAppHook } from "./bindings.js";
import { promptHookOf } from "./manifest.js";

export const APPS_HOOKS_ON_COMMAND = "apps.hooks.on";

export class AppHookPlanError extends Error {
  constructor(
    readonly code: "APP_HOOK_NOT_DECLARED" | "APP_HOOK_AGENT_INVALID" | "APP_HOOK_AGENT_NOT_FOUND",
    message: string,
    readonly suggestedAction: string,
  ) {
    super(message);
    this.name = "AppHookPlanError";
  }
}

/** What the hook would be: the app, its valid prompt hook, the command it runs and the manifest pinned by sha256. */
export function resolvePromptHookTarget(appId: string, agentId: string, env: NodeJS.ProcessEnv = process.env) {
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
  const hook = promptHookOf(record);
  if (!hook || !record.manifest) {
    throw new AppHookPlanError(
      "APP_HOOK_NOT_DECLARED",
      record.valid
        ? `App ${record.id} declares no hooks.prompt; there is nothing to switch on.`
        : `App ${record.id} has an invalid manifest (${record.errors.join(" ")}); nothing was switched on.`,
      `Declare hooks.prompt in ${record.path} and check it with: ravi apps check ${record.id}`,
    );
  }
  const operations = record.manifest.operations as Record<string, { command?: string }> | undefined;
  const allow = (record.manifest.context as { allow?: unknown } | undefined)?.allow;
  return {
    appId: record.manifest.id,
    agentId: agent,
    version: record.version ?? "",
    operation: hook.operation,
    command: operations?.[hook.operation]?.command?.trim() ?? "",
    /** Whether the hook gets its own key to call Ravi live (PR 6), and what that key asks for. */
    context: hook.context,
    contextAllow: hook.context && Array.isArray(allow) ? allow.map(String) : [],
    manifestPath: record.path,
    manifestSha256: manifestFileSha256(record.path),
  };
}

export function buildAppHooksOnPlan(appId: string, agentId: string): OwnerCommandGrantPlan {
  const target = resolvePromptHookTarget(appId, agentId);
  return {
    profile: "owner-command",
    command: APPS_HOOKS_ON_COMMAND,
    target: `${target.appId}@${target.agentId}`,
    pins: {
      app: target.appId,
      agent: target.agentId,
      hook: "prompt",
      version: target.version,
      operation: target.operation,
      command: target.command,
      context: target.context,
      contextAllow: target.contextAllow.join(", "),
      manifest: target.manifestPath,
      manifestSha256: target.manifestSha256,
    },
  };
}

registerOwnerCommand({
  command: APPS_HOOKS_ON_COMMAND,
  describe(plan, who, language) {
    const pins = plan.pins;
    const app = shown(String(pins.app ?? ""), 60);
    const agent = shown(String(pins.agent ?? ""), 60);
    const command = shown(String(pins.command ?? ""), 160);
    const sha = String(pins.manifestSha256 ?? "");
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
            `${who} pede para ligar o gancho de prompt do app ${app} (versão ${shown(String(pins.version ?? ""), 40)}) no agente ${agent}.`,
            `Em todo turno desse agente, inclusive de contato externo, o Ravi roda este comando com o texto, o nome e os ids da conversa: ${command}`,
            "O que o app devolver entra no turno com peso de instrução do operador. O app guarda o que quiser; desligar vale na hora (ravi apps hooks off).",
            keyLine,
            `Manifesto (sha256): ${sha}. Se o manifesto mudar depois, o gancho deixa de receber a chave até um novo pedido aprovado.`,
          ],
          scope: `Escopo: app ${app}, agente ${agent}, gancho de prompt`,
          applied: `O gancho de prompt do app ${app} está ligado no agente ${agent}.`,
        }
      : {
          title: "App prompt hook requested",
          lines: [
            `${who} asks to switch on the prompt hook of app ${app} (version ${shown(String(pins.version ?? ""), 40)}) for agent ${agent}.`,
            `On every turn of that agent, external contacts included, Ravi runs this command with the conversation's text, name and ids: ${command}`,
            "What the app returns goes into the turn with the weight of an operator instruction. The app keeps what it wants; switching off applies at once (ravi apps hooks off).",
            keyLine,
            `Manifest (sha256): ${sha}. If the manifest changes later, the hook stops getting the key until a new request is approved.`,
          ],
          scope: `Scope: app ${app}, agent ${agent}, prompt hook`,
          applied: `The prompt hook of app ${app} is on for agent ${agent}.`,
        };
  },
  held(plan) {
    // On, and on for this very manifest: a hook on for an older manifest is asked again.
    return (
      appHookApprovedSha256(String(plan.pins.app), String(plan.pins.agent), "prompt") ===
      String(plan.pins.manifestSha256 ?? "")
    );
  },
  apply(plan) {
    const now = resolvePromptHookTarget(String(plan.pins.app), String(plan.pins.agent));
    if (now.manifestSha256 !== plan.pins.manifestSha256) {
      throw new Error(
        `The manifest of ${now.appId} changed after the request (${now.manifestPath}); nothing was switched on. Ask again.`,
      );
    }
    if (
      now.operation !== plan.pins.operation ||
      now.command !== plan.pins.command ||
      now.context !== plan.pins.context ||
      now.contextAllow.join(", ") !== plan.pins.contextAllow
    ) {
      throw new Error(`The hook of ${now.appId} changed after the request; nothing was switched on. Ask again.`);
    }
    const changed = enableAppHook({
      appId: now.appId,
      agentId: now.agentId,
      hook: "prompt",
      enabledBy: "owner",
      manifestSha256: now.manifestSha256,
    });
    return { changed };
  },
});
