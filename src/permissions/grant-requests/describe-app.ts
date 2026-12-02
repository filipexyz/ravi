/**
 * The words an approver reads for an app plan, in the core so every channel
 * says the same thing. Plain text: adapters add their own escaping.
 *
 * Everything shown comes from the stored plan, but some of it was chosen by the
 * asker (the folder path) or by the app's manifest (version, grants, operation
 * ids). Channels render text as markup, so every such value goes through
 * `shown()`: one line, no control characters, no markup characters, a length
 * cap. A value the agent typed is also labelled as given by the agent, so a
 * crafted path can never pass for a line the core wrote.
 */
import { safeId } from "./labels.js";
import type { AppAllowGrantPlan, AppInstallGrantPlan, AppTrustGrantPlan } from "./types.js";

export type GrantPlanLanguage = "en" | "pt";

export interface AppPlanDescription {
  readonly title: string;
  /** One line per fact the approver must see before deciding. */
  readonly lines: readonly string[];
  readonly scope: string;
  /** What changed, said after an approval that applied. */
  readonly applied: string;
}

const MAX_LISTED = 12;
const MAX_VALUE = 120;

/**
 * A value from the asker or the manifest, as the approver may see it: control
 * characters and line breaks become spaces, characters any channel reads as
 * markup (`*`, `_`, `~`, backtick, `<`, `>`, `|`, `[`, `]`, `#`) become `?`,
 * whitespace collapses, and the result is capped.
 */
export function shown(value: string, max = MAX_VALUE): string {
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
    .replace(/[*_~`<>|[\]#\\]/g, "?")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= max) return cleaned || "?";
  return `${cleaned.slice(0, max - 1)}…`;
}

function list(items: readonly string[], none: string): string {
  if (items.length === 0) return none;
  const shownItems = items.slice(0, MAX_LISTED).map((item) => shown(item, 60));
  const joined = shownItems.join(", ");
  return items.length > MAX_LISTED ? `${joined} (+${items.length - MAX_LISTED})` : joined;
}

function short(hash: string): string {
  return safeId(hash).slice(0, 12);
}

function operationsLine(plan: AppTrustGrantPlan | AppAllowGrantPlan, pt: boolean): string {
  const operations = plan.operations ?? [];
  if (operations.length === 0) {
    return pt ? "Operações liberadas: nenhuma declarada." : "Operations allowed: none declared.";
  }
  const items = operations.map((operation) =>
    operation.mutating ? `${operation.id} ${pt ? "(muda estado)" : "(changes state)"}` : operation.id,
  );
  return pt ? `Operações liberadas: ${list(items, "nenhuma")}.` : `Operations allowed: ${list(items, "none")}.`;
}

export function describeAppPlan(
  plan: AppTrustGrantPlan | AppInstallGrantPlan | AppAllowGrantPlan,
  asker: string | undefined,
  language: GrantPlanLanguage,
): AppPlanDescription {
  const pt = language === "pt";
  const agent = asker ? safeId(asker) : "";
  const who = agent ? (pt ? `O agente ${agent}` : `Agent ${agent}`) : pt ? "Um agente" : "An agent";
  const appId = safeId(plan.appId);
  if (plan.profile === "app-allow") {
    const target = safeId(plan.agentId);
    const version = shown(plan.version, 40);
    const code = plan.appClass === "code";
    const context = list(plan.contextAllow, pt ? "nenhum" : "none");
    return pt
      ? {
          title: "Pedido para liberar um app a um agente",
          lines: [
            `${who} pede para o agente ${target} ver e usar o app ${plan.appLabel} (app:${appId}) ${version} (árvore ${short(plan.treeHash)}).`,
            operationsLine(plan, true),
            `Comandos do Ravi que o app pode chamar: ${context}.`,
            ...(code ? ["Atenção: este app roda comandos próprios (não só ravi), com a autoridade do operador."] : []),
            "Só este agente passa a vê-lo. Se o app instalado mudar antes da aprovação, nada é aplicado.",
          ],
          scope: `Escopo: app ${appId}, agente ${target}`,
          applied: `O agente ${target} agora vê o app ${plan.appLabel} ${version}.`,
        }
      : {
          title: "App access requested for an agent",
          lines: [
            `${who} asks for agent ${target} to see and use app ${plan.appLabel} (app:${appId}) ${version} (tree ${short(plan.treeHash)}).`,
            operationsLine(plan, false),
            `Ravi commands the app may call: ${context}.`,
            ...(code
              ? ["Warning: this app runs its own commands (not only ravi), with the operator's authority."]
              : []),
            "Only this agent starts seeing it. If the installed app changes before you approve, nothing is applied.",
          ],
          scope: `Scope: app ${appId}, agent ${target}`,
          applied: `Agent ${target} now sees app ${plan.appLabel} ${version}.`,
        };
  }
  if (plan.profile === "app-trust") {
    const manifest = shown(plan.manifestPath);
    return pt
      ? {
          title: "Pedido para confiar num app",
          lines: [
            `${who} pede para confiar no app ${plan.appLabel} (app:${appId}) em turnos restritos (DMs de contatos).`,
            `Manifesto: ${manifest} (sha256 ${short(plan.manifestSha256)}).`,
            operationsLine(plan, true),
            plan.trustedBeforeSha256
              ? `Hoje ele confia em outra versão do manifesto (sha256 ${short(plan.trustedBeforeSha256)}).`
              : "Hoje ele não é confiável em turnos restritos.",
            "Contatos com turno restrito passam a poder chamar essas operações. Se o manifesto mudar antes da aprovação, nada é aplicado.",
          ],
          scope: `Escopo: app ${appId}, este manifesto`,
          applied: `O app ${plan.appLabel} agora é confiável em turnos restritos.`,
        }
      : {
          title: "App trust requested",
          lines: [
            `${who} asks to trust app ${plan.appLabel} (app:${appId}) in restricted turns (contacts' DMs).`,
            `Manifest: ${manifest} (sha256 ${short(plan.manifestSha256)}).`,
            operationsLine(plan, false),
            plan.trustedBeforeSha256
              ? `Today another manifest is trusted (sha256 ${short(plan.trustedBeforeSha256)}).`
              : "Today it is not trusted in restricted turns.",
            "Contacts whose turns run restricted can then call these operations. If the manifest changes before you approve, nothing is applied.",
          ],
          scope: `Scope: app ${appId}, this manifest`,
          applied: `App ${plan.appLabel} is now trusted in restricted turns.`,
        };
  }
  const from = plan.from;
  const code = plan.appClass === "code";
  const version = shown(plan.version, 40);
  const fromVersion = from ? shown(from.version, 40) : "";
  const folder = shown(plan.sourceDir);
  const allowAgents = plan.allowAgents.map((entry) => safeId(entry));
  return pt
    ? {
        title: from ? "Pedido para atualizar um app" : "Pedido para instalar um app",
        lines: [
          `${who} pede para ${from ? "atualizar" : "instalar"} o app ${plan.appLabel} (app:${appId}) ${version}${from ? ` (hoje ${fromVersion})` : ""}.`,
          `Pasta (informada pelo agente): ${folder} (árvore ${short(plan.treeHash)}).`,
          `Passa a poder: ${list(plan.grantsAdded, "nada novo")}. Deixa de poder: ${list(plan.grantsRemoved, "nada")}.`,
          ...(code ? ["Atenção: este app roda comandos próprios (não só ravi), com a autoridade do operador."] : []),
          allowAgents.length > 0
            ? `Fica visível para: ${allowAgents.join(", ")}.`
            : "Nenhum agente novo passa a vê-lo.",
          ...(plan.trust ? ["Também passa a ser confiável em turnos restritos (DMs de contatos)."] : []),
          "Se a pasta ou o app instalado mudar antes da aprovação, nada é aplicado.",
        ],
        scope: `Escopo: app ${appId}`,
        applied: `O app ${plan.appLabel} ${version} está instalado${plan.trust ? " e é confiável em turnos restritos" : ""}.`,
      }
    : {
        title: from ? "App update requested" : "App install requested",
        lines: [
          `${who} asks to ${from ? "update" : "install"} app ${plan.appLabel} (app:${appId}) ${version}${from ? ` (today ${fromVersion})` : ""}.`,
          `Folder (given by the agent): ${folder} (tree ${short(plan.treeHash)}).`,
          `Gains: ${list(plan.grantsAdded, "nothing new")}. Loses: ${list(plan.grantsRemoved, "nothing")}.`,
          ...(code ? ["Warning: this app runs its own commands (not only ravi), with the operator's authority."] : []),
          allowAgents.length > 0 ? `Visible to: ${allowAgents.join(", ")}.` : "No new agent sees it.",
          ...(plan.trust ? ["It is also trusted in restricted turns (contacts' DMs)."] : []),
          "If the folder or the installed app changes before you approve, nothing is applied.",
        ],
        scope: `Scope: app ${appId}`,
        applied: `App ${plan.appLabel} ${version} is installed${plan.trust ? " and trusted in restricted turns" : ""}.`,
      };
}
