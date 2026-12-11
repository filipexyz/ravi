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
import { CREDENTIAL_ID_PATTERN } from "../../apps/service.js";
import { safeId } from "./labels.js";
import { ownerCommandDefinition } from "./owner-commands.js";
import type {
  AppAllowGrantPlan,
  AppInstallGrantPlan,
  AppTrustGrantPlan,
  GrantRequestRequester,
  OwnerCommandGrantPlan,
} from "./types.js";

export type GrantPlanLanguage = "en" | "pt";

export interface AppPlanDescription {
  readonly title: string;
  /** One line per fact the approver must see before deciding. */
  readonly lines: readonly string[];
  readonly scope: string;
  /** What changed, said after an approval that applied. */
  readonly applied: string;
  /** For work that runs in the background: what the owner reads right after approving. */
  readonly running?: string;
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

/** An `_` without a letter or digit on one side: Slack and WhatsApp can pair it with another into italics. */
const PAIRABLE_UNDERSCORE = /(?:^|[^a-z0-9])_|_(?:[^a-z0-9]|$)/;

/**
 * A credential provider id as the card names it. An id the broker accepts (`apps check` refuses any other) is shown
 * whole, never cut and with its `_` kept, so two providers never read the same; when one of its `_` could pair into
 * italics (`legacy_`, `a._b`), the id is shown as inline code instead. Any other value goes through `shown`.
 */
function providerShown(id: string): string {
  if (!CREDENTIAL_ID_PATTERN.test(id)) return shown(id, 60);
  return PAIRABLE_UNDERSCORE.test(id) ? `\`${id}\`` : id;
}

/**
 * What a change gains or loses: every credential provider, then the other grants through `list`. Only those are
 * capped, so no number of operations or providers hides the providers the app will ask the credential broker for.
 */
function grantsText(providers: readonly string[] | undefined, grants: readonly string[], none: string): string {
  const named = (providers ?? []).map((provider) => `credential provider ${providerShown(provider)}`);
  if (named.length === 0) return list(grants, none);
  return grants.length === 0 ? named.join(", ") : `${named.join(", ")}, ${list(grants, none)}`;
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

/**
 * The turn hooks an app runs once the agent sees it: the owner approves them knowing that the app reads every turn of
 * that agent, external contacts included, and that what it returns goes into the turn as an operator instruction.
 */
function hooksLines(plan: AppAllowGrantPlan, target: string, appId: string, pt: boolean): string[] {
  const entries = Object.entries(plan.hooks ?? {});
  if (entries.length === 0) return [];
  const items = entries.map(([name, line]) => `${shown(name, 30)}: ${shown(line, 200)}`);
  // Each line already went through `shown` (sanitized and bounded to 200): joined here, not through `list`, which would
  // cut every item to 60 characters and lose the script's sha256 (64 characters) the owner is approving.
  const hookList = items.join("; ");
  return pt
    ? [
        `Este app tem gancho no turno (${hookList}). Em todo turno do agente ${target}, inclusive de contato externo, ele recebe o texto, o nome e os ids da conversa, roda no sandbox do Ravi, e o que devolve entra no turno com peso de instrução do operador.`,
        `Desligar vale na hora: ravi apps hooks off ${appId} --agent ${target}.`,
      ]
    : [
        `This app has a turn hook (${hookList}). On every turn of agent ${target}, external contacts included, it receives the conversation's text, name and ids, runs in Ravi's sandbox, and what it returns goes into the turn with the weight of an operator instruction.`,
        `Switching off applies at once: ravi apps hooks off ${appId} --agent ${target}.`,
      ];
}

/**
 * A request with no agent behind it (a contact's turn, an automation) still
 * says where it came from, so the owner can tell who is asking.
 */
function askerWithoutAgent(requester: GrantRequestRequester, pt: boolean): string {
  const parts = [
    requester.sessionName ? `${pt ? "sessão" : "session"} ${shown(requester.sessionName, 60)}` : "",
    requester.channel ? `${pt ? "canal" : "channel"} ${shown(requester.channel, 30)}` : "",
    requester.contactId ? `${pt ? "contato" : "contact"} ${safeId(requester.contactId)}` : "",
  ].filter(Boolean);
  const origin = parts.length > 0 ? parts.join(", ") : pt ? "origem desconhecida" : "unknown origin";
  return pt ? `Um pedido sem agente (${origin})` : `A request with no agent (${origin})`;
}

/** The asker as the owner reads it: the agent, or where an agent-less request came from. */
export function whoAsks(asker: string | GrantRequestRequester | undefined, pt: boolean): string {
  const requester = typeof asker === "string" ? { agentId: asker } : (asker ?? {});
  const agent = requester.agentId ? safeId(requester.agentId) : "";
  return agent ? (pt ? `O agente ${agent}` : `Agent ${agent}`) : askerWithoutAgent(requester, pt);
}

/** The description of any owner-described plan: an app plan, or an operator command from the registry. */
export function describeOwnerPlan(
  plan: AppTrustGrantPlan | AppInstallGrantPlan | AppAllowGrantPlan | OwnerCommandGrantPlan,
  asker: string | GrantRequestRequester | undefined,
  language: GrantPlanLanguage,
): AppPlanDescription {
  if (plan.profile !== "owner-command") return describeAppPlan(plan, asker, language);
  return ownerCommandDefinition(plan.command).describe(plan, whoAsks(asker, language === "pt"), language);
}

/** What an approver reads after approving: the result, or that the work is still running. */
export function ownerOutcomeText(description: AppPlanDescription, outcome: string | null): string {
  return outcome === null && description.running ? description.running : description.applied;
}

/** The short capability text a card shows next to the description. */
export function ownerPlanCapability(
  plan: AppTrustGrantPlan | AppInstallGrantPlan | AppAllowGrantPlan | OwnerCommandGrantPlan,
): string {
  return plan.profile === "owner-command" ? `owner-command:${safeId(plan.command)}` : `${plan.profile}:${plan.appId}`;
}

export function describeAppPlan(
  plan: AppTrustGrantPlan | AppInstallGrantPlan | AppAllowGrantPlan,
  asker: string | GrantRequestRequester | undefined,
  language: GrantPlanLanguage,
): AppPlanDescription {
  const pt = language === "pt";
  const who = whoAsks(asker, pt);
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
            ...hooksLines(plan, target, appId, true),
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
            ...hooksLines(plan, target, appId, false),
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
  const origin = plan.origin ?? "folder";
  const code = plan.appClass === "code";
  const version = shown(plan.version, 40);
  const fromVersion = from ? shown(from.version, 40) : "";
  const folder = shown(plan.sourceDir);
  const allowAgents = plan.allowAgents.map((entry) => safeId(entry));
  const dropped = (plan.exposureDropped ?? []).map((entry) => safeId(entry));
  const providers = plan.credentialProviders;
  const rollback = origin === "rollback";
  const verbPt = rollback ? "voltar" : from ? "atualizar" : "instalar";
  const verbEn = rollback ? "roll back" : from ? "update" : "install";
  const sourcePt =
    origin === "official"
      ? `Origem: índice oficial assinado, baixado e conferido no pedido (árvore ${short(plan.treeHash)}).`
      : rollback
        ? `Origem: a cópia da versão anterior que a loja guardou (árvore ${short(plan.treeHash)}).`
        : `Pasta (informada pelo agente): ${folder} (árvore ${short(plan.treeHash)}).`;
  const sourceEn =
    origin === "official"
      ? `Source: the signed official index, downloaded and checked when asked (tree ${short(plan.treeHash)}).`
      : rollback
        ? `Source: the earlier version's copy the store kept (tree ${short(plan.treeHash)}).`
        : `Folder (given by the agent): ${folder} (tree ${short(plan.treeHash)}).`;
  const titlePt = rollback
    ? "Pedido para voltar um app à versão anterior"
    : from
      ? "Pedido para atualizar um app"
      : "Pedido para instalar um app";
  const titleEn = rollback ? "App rollback requested" : from ? "App update requested" : "App install requested";
  return pt
    ? {
        title: titlePt,
        lines: [
          rollback
            ? `${who} pede para voltar o app ${plan.appLabel} (app:${appId}) de ${fromVersion} para ${version}.`
            : `${who} pede para ${verbPt} o app ${plan.appLabel} (app:${appId}) ${version}${from ? ` (hoje ${fromVersion})` : ""}.`,
          sourcePt,
          `Passa a poder: ${grantsText(providers?.added, plan.grantsAdded, "nada novo")}. Deixa de poder: ${grantsText(providers?.removed, plan.grantsRemoved, "nada")}.`,
          ...(code ? ["Atenção: este app roda comandos próprios (não só ravi), com a autoridade do operador."] : []),
          ...(plan.skipCooldown ? ["Atenção: pula a espera de 24 h depois da publicação desta versão."] : []),
          ...(dropped.length > 0
            ? [
                `As permissões mudam: todo agente que vê o app deixa de vê-lo até um novo pedido (no pedido: ${dropped.join(", ")}).`,
              ]
            : []),
          allowAgents.length > 0
            ? `Fica visível para: ${allowAgents.join(", ")}.`
            : "Nenhum agente novo passa a vê-lo.",
          ...(plan.trust ? ["Também passa a ser confiável em turnos restritos (DMs de contatos)."] : []),
          origin === "folder"
            ? "Se a pasta ou o app instalado mudar antes da aprovação, nada é aplicado."
            : "Se o app instalado mudar antes da aprovação, nada é aplicado.",
        ],
        scope: `Escopo: app ${appId}`,
        applied: rollback
          ? `O app ${plan.appLabel} voltou para ${version}.`
          : `O app ${plan.appLabel} ${version} está instalado${plan.trust ? " e é confiável em turnos restritos" : ""}.`,
      }
    : {
        title: titleEn,
        lines: [
          rollback
            ? `${who} asks to roll back app ${plan.appLabel} (app:${appId}) from ${fromVersion} to ${version}.`
            : `${who} asks to ${verbEn} app ${plan.appLabel} (app:${appId}) ${version}${from ? ` (today ${fromVersion})` : ""}.`,
          sourceEn,
          `Gains: ${grantsText(providers?.added, plan.grantsAdded, "nothing new")}. Loses: ${grantsText(providers?.removed, plan.grantsRemoved, "nothing")}.`,
          ...(code ? ["Warning: this app runs its own commands (not only ravi), with the operator's authority."] : []),
          ...(plan.skipCooldown ? ["Warning: skips the 24-hour wait after this version was published."] : []),
          ...(dropped.length > 0
            ? [
                `Its grants change: every agent that sees it stops seeing it until asked again (when asked: ${dropped.join(", ")}).`,
              ]
            : []),
          allowAgents.length > 0 ? `Visible to: ${allowAgents.join(", ")}.` : "No new agent sees it.",
          ...(plan.trust ? ["It is also trusted in restricted turns (contacts' DMs)."] : []),
          origin === "folder"
            ? "If the folder or the installed app changes before you approve, nothing is applied."
            : "If the installed app changes before you approve, nothing is applied.",
        ],
        scope: `Scope: app ${appId}`,
        applied: rollback
          ? `App ${plan.appLabel} is back on ${version}.`
          : `App ${plan.appLabel} ${version} is installed${plan.trust ? " and trusted in restricted turns" : ""}.`,
      };
}
