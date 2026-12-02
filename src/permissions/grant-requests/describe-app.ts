/**
 * The words an approver reads for an app plan, in the core so every channel
 * says the same thing. Plain text: adapters add their own emphasis and escaping.
 * Labels and ids come from the stored plan, never from what the asker typed.
 */
import type { AppInstallGrantPlan, AppTrustGrantPlan } from "./types.js";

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

function list(items: readonly string[], none: string): string {
  if (items.length === 0) return none;
  const shown = items.slice(0, MAX_LISTED).join(", ");
  return items.length > MAX_LISTED ? `${shown} (+${items.length - MAX_LISTED})` : shown;
}

function short(hash: string): string {
  return hash.slice(0, 12);
}

export function describeAppPlan(
  plan: AppTrustGrantPlan | AppInstallGrantPlan,
  asker: string | undefined,
  language: GrantPlanLanguage,
): AppPlanDescription {
  const pt = language === "pt";
  const who = asker ? (pt ? `O agente ${asker}` : `Agent ${asker}`) : pt ? "Um agente" : "An agent";
  if (plan.profile === "app-trust") {
    return pt
      ? {
          title: "Pedido para confiar num app",
          lines: [
            `${who} pede para confiar no app ${plan.appLabel} (app:${plan.appId}) em turnos restritos (DMs de contatos).`,
            `Manifesto: ${plan.manifestPath} (sha256 ${short(plan.manifestSha256)}).`,
            plan.trustedBeforeSha256
              ? `Hoje ele confia em outra versão do manifesto (sha256 ${short(plan.trustedBeforeSha256)}).`
              : "Hoje ele não é confiável em turnos restritos.",
            "Contatos com turno restrito passam a poder chamar as operações desse app. Se o manifesto mudar antes da aprovação, nada é aplicado.",
          ],
          scope: `Escopo: app ${plan.appId}, este manifesto`,
          applied: `O app ${plan.appLabel} agora é confiável em turnos restritos.`,
        }
      : {
          title: "App trust requested",
          lines: [
            `${who} asks to trust app ${plan.appLabel} (app:${plan.appId}) in restricted turns (contacts' DMs).`,
            `Manifest: ${plan.manifestPath} (sha256 ${short(plan.manifestSha256)}).`,
            plan.trustedBeforeSha256
              ? `Today another manifest is trusted (sha256 ${short(plan.trustedBeforeSha256)}).`
              : "Today it is not trusted in restricted turns.",
            "Contacts whose turns run restricted can then call this app's operations. If the manifest changes before you approve, nothing is applied.",
          ],
          scope: `Scope: app ${plan.appId}, this manifest`,
          applied: `App ${plan.appLabel} is now trusted in restricted turns.`,
        };
  }
  const from = plan.from;
  const code = plan.appClass === "code";
  return pt
    ? {
        title: from ? "Pedido para atualizar um app" : "Pedido para instalar um app",
        lines: [
          `${who} pede para ${from ? "atualizar" : "instalar"} o app ${plan.appLabel} (app:${plan.appId}) ${plan.version}${from ? ` (hoje ${from.version})` : ""} da pasta ${plan.sourceDir} (árvore ${short(plan.treeHash)}).`,
          `Passa a poder: ${list(plan.grantsAdded, "nada novo")}. Deixa de poder: ${list(plan.grantsRemoved, "nada")}.`,
          ...(code ? ["Atenção: este app roda comandos próprios (não só ravi), com a autoridade do operador."] : []),
          plan.allowAgents.length > 0
            ? `Fica visível para: ${plan.allowAgents.join(", ")}.`
            : "Nenhum agente novo passa a vê-lo.",
          ...(plan.trust ? ["Também passa a ser confiável em turnos restritos (DMs de contatos)."] : []),
          "Se a pasta ou o app instalado mudar antes da aprovação, nada é aplicado.",
        ],
        scope: `Escopo: app ${plan.appId}`,
        applied: `O app ${plan.appLabel} ${plan.version} está instalado${plan.trust ? " e é confiável em turnos restritos" : ""}.`,
      }
    : {
        title: from ? "App update requested" : "App install requested",
        lines: [
          `${who} asks to ${from ? "update" : "install"} app ${plan.appLabel} (app:${plan.appId}) ${plan.version}${from ? ` (today ${from.version})` : ""} from folder ${plan.sourceDir} (tree ${short(plan.treeHash)}).`,
          `Gains: ${list(plan.grantsAdded, "nothing new")}. Loses: ${list(plan.grantsRemoved, "nothing")}.`,
          ...(code ? ["Warning: this app runs its own commands (not only ravi), with the operator's authority."] : []),
          plan.allowAgents.length > 0 ? `Visible to: ${plan.allowAgents.join(", ")}.` : "No new agent sees it.",
          ...(plan.trust ? ["It is also trusted in restricted turns (contacts' DMs)."] : []),
          "If the folder or the installed app changes before you approve, nothing is applied.",
        ],
        scope: `Scope: app ${plan.appId}`,
        applied: `App ${plan.appLabel} ${plan.version} is installed${plan.trust ? " and trusted in restricted turns" : ""}.`,
      };
}
