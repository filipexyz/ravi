import type { ContextCapability } from "../router/router-db.js";
import { BREAK_GLASS_CAPABILITIES } from "./break-glass.js";
import { canWithCapabilities, materializeSubjectCapabilities } from "./provider-runtime.js";

/**
 * The shell tool. A person's turn runs on the agent's operating-system user, so a shell there reaches every file that
 * user reaches. The shell is a permission like any other: a person keeps it when their own capabilities hold it (or
 * break-glass), and each command still needs its executable (`execute:executable:<name>`). Without it the shell is
 * withheld, and its deny marks the turn as held below the agent, so the file tools of that turn stay in the session
 * workspace (spec permissions/agent-identity).
 */
export const SHELL_TOOL_CAPABILITY = { permission: "use", objectType: "tool", objectId: "Bash" } as const;

/**
 * The mark of a person's turn held below the agent when nothing else marks it: a person who holds the shell but no
 * break-glass keeps the shell, and their turn stays held (file tools in the session workspace, no automation). A deny of
 * an object no check ever asks for, so it withholds nothing; carried in the capabilities so derived contexts keep it.
 */
export const HELD_TURN_MARK = { permission: "use", objectType: "turn", objectId: "below-agent" } as const;

/** The break-glass set of permissions/break-glass and the shell tool, as targets to withhold. */
const BREAK_GLASS_TARGETS: ReadonlyArray<Pick<ContextCapability, "permission" | "objectType" | "objectId">> = [
  ...BREAK_GLASS_CAPABILITIES.map((value) => {
    const [permission = "", objectType = "", objectId = ""] = value.split(":");
    return { permission, objectType, objectId };
  }),
  SHELL_TOOL_CAPABILITY,
];

/**
 * A turn a person triggered in a chat with no contact grants acts through the
 * agent identity as "everything of the agent except break-glass and the shell":
 * for each break-glass power (and the shell tool) the agent holds and the
 * contact does not, the turn carries a `deny_<permission>` entry. The snapshot matcher and the shell hook honor
 * it, so the admin shortcut keeps every ordinary capability (images, web, ...)
 * while system admin and arbitrary commands stay closed. The contact's own
 * capabilities still count in full.
 */
export function breakGlassDeniesForContact(
  agentCapabilities: ContextCapability[],
  contactId: string,
  contactCapabilities: ContextCapability[] = materializeSubjectCapabilities("contact", contactId),
): ContextCapability[] {
  // Everyone with the shell permission keeps the shell (Luis, 28/12: "todo mundo precisa ter shell se tiver permissão
  // de shell"); break-glass keeps it too. Each command still needs its executable.
  const holds = (target: Pick<ContextCapability, "permission" | "objectType" | "objectId">) =>
    canWithCapabilities(contactCapabilities, target.permission, target.objectType, target.objectId);
  const holdsBreakGlass = BREAK_GLASS_TARGETS.some((other) => other !== SHELL_TOOL_CAPABILITY && holds(other));
  const contactHolds = (target: Pick<ContextCapability, "permission" | "objectType" | "objectId">) =>
    target === SHELL_TOOL_CAPABILITY ? holdsBreakGlass || holds(target) : holds(target);
  // The shell is withheld from a person without it whether or not the agent holds it: its deny is what marks the turn
  // as held, so a contact in an agent without a shell is confined to the session workspace too.
  const denies = BREAK_GLASS_TARGETS.filter(
    (target) =>
      (target === SHELL_TOOL_CAPABILITY ||
        canWithCapabilities(agentCapabilities, target.permission, target.objectType, target.objectId)) &&
      !contactHolds(target),
  );
  // A person who keeps the shell without break-glass is still held below the agent: the mark says so when no
  // withheld power does.
  const marked = !holdsBreakGlass && !denies.includes(SHELL_TOOL_CAPABILITY) ? [...denies, HELD_TURN_MARK] : denies;
  return marked.map((target) => ({
    permission: `deny_${target.permission}`,
    objectType: target.objectType,
    objectId: target.objectId,
    source: ACTOR_BREAK_GLASS_SOURCE,
  }));
}

/**
 * A person's turn: the capabilities minus what is withheld, plus the denies. An explicit capability for the exact
 * object (`use:tool:Bash` in a profile) would outrank its deny in the matcher, so the withheld entry itself is dropped
 * too; a wildcard stays and the deny withholds it.
 */
export function withholdFromTurn(capabilities: ContextCapability[], denies: ContextCapability[]): ContextCapability[] {
  if (denies.length === 0) return capabilities;
  const withheld = new Set(
    denies.map((deny) => `${deny.permission.slice("deny_".length)}:${deny.objectType}:${deny.objectId}`),
  );
  return [
    ...capabilities.filter(
      (capability) =>
        capability.objectId === "*" ||
        !withheld.has(`${capability.permission}:${capability.objectType}:${capability.objectId}`),
    ),
    ...denies,
  ];
}

export const ACTOR_BREAK_GLASS_SOURCE = "actor-break-glass";

/**
 * A `deny_*` entry for a break-glass target (what this module adds to a
 * person's turn). Matched by shape, not by `source`, so it survives storage.
 */
export function isActorBreakGlassDeny(capability: ContextCapability): boolean {
  if (!capability.permission.startsWith("deny_")) return false;
  const permission = capability.permission.slice("deny_".length);
  // MUTANT (evidence for #1565, DO NOT MERGE): the held mark dropped from the deny shape.
  return [...BREAK_GLASS_TARGETS].some(
    (target) =>
      target.permission === permission &&
      target.objectType === capability.objectType &&
      target.objectId === capability.objectId,
  );
}

export function dedupeBreakGlassDenies(denies: ContextCapability[]): ContextCapability[] {
  const seen = new Set<string>();
  return denies.filter((deny) => {
    const key = `${deny.permission}:${deny.objectType}:${deny.objectId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
