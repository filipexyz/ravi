import { type Handoff, getHandoff } from "./store.js";

/** The id every handoff line carries (`describeHandoff`): `[hof_<uuid>]`. */
const HANDOFF_ID_PATTERN = /\[(hof_[0-9a-f-]{8,64})\]/g;

/** At most this many handoffs are looked up per turn: a pasted log must not turn into a scan. */
const MAX_CITED_HANDOFFS = 20;

/**
 * A reminder or a report names handoffs when it is written; it is read when the session gets to it, which
 * can be many minutes later (the session was busy). By then a wait may already be closed: the parent then
 * acts on, or is asked about, something done (30/11: a reminder listed three waits acked 5 min earlier; a
 * "review ready" report arrived 30 min after its PR merged).
 *
 * Returns a block stating, as read now, which of the handoffs cited in this turn's input are no longer
 * open. Null when every cited handoff is still open (nothing changed) or none is cited. Only handoffs this
 * session is the parent or the child of are reported, so text from elsewhere cannot read other waits.
 */
export function closedHandoffsBlock(
  promptText: string,
  sessionKey: string | null | undefined,
  read: (id: string) => Handoff | null = getHandoff,
): string | null {
  if (!sessionKey || !promptText.includes("[hof_")) return null;
  const ids = new Set<string>();
  for (const match of promptText.matchAll(HANDOFF_ID_PATTERN)) {
    ids.add(match[1]!);
    if (ids.size >= MAX_CITED_HANDOFFS) break;
  }
  const lines: string[] = [];
  for (const id of ids) {
    const handoff = read(id);
    if (!handoff || handoff.status === "open") continue;
    if (handoff.parentSessionKey !== sessionKey && handoff.childSessionKey !== sessionKey) continue;
    // A wait recorded already closed (a review the runtime dispatched, a PR that had ended) is described as
    // closed by the message itself: it did not change while the message waited.
    if (handoff.acknowledgedAt === handoff.createdAt) continue;
    const at = handoff.acknowledgedAt ? ` às ${new Date(handoff.acknowledgedAt).toISOString().slice(11, 16)}Z` : "";
    const reason = handoff.ackReason ? `: ${handoff.ackReason}` : "";
    lines.push(`- ${id} já fechou${at}${reason}`);
  }
  if (lines.length === 0) return null;
  return [
    "[System] Estado lido agora: a mensagem abaixo esperou na fila e cita handoffs que já fecharam. Não aja sobre eles; se nada mais nela pede ação, não há o que fazer.",
    ...lines,
  ].join("\n");
}
