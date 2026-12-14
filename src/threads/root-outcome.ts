/** A publication acknowledgement is not proof of delivery. Time alone never permits another send. */
export const ROOT_ISSUES = ["refused", "suppressed", "unconfirmed", "retrying", "conflict"] as const;
export type RootIssue = (typeof ROOT_ISSUES)[number];

export function describeRootIssue(issue: RootIssue): string {
  return {
    refused: "envio da raiz recusado",
    suppressed: "envio da raiz suprimido",
    unconfirmed: "raiz sem confirmação, confira o canal antes de repetir",
    retrying: "envio da raiz pendente, nova tentativa automática",
    conflict: "comprovantes da raiz divergentes, confira o canal antes de repetir",
  }[issue];
}

export type RootOutcome =
  | { state: "delivered"; messageId: string; canonicalId?: string }
  | { state: "failed"; issue: "refused" | "suppressed" }
  | { state: "waiting"; issue?: RootIssue };

export function decideRootOutcome(input: {
  ageMs: number;
  pending: boolean;
  refused: boolean;
  suppressed: boolean;
  conflict: boolean;
  delivery?: { messageId: string; canonicalId?: string };
}): RootOutcome {
  if (input.conflict || (input.delivery && (input.refused || input.suppressed))) {
    return { state: "waiting", issue: "conflict" };
  }
  if (input.delivery) return { state: "delivered", ...input.delivery };
  if (input.refused || input.suppressed) return { state: "failed", issue: input.refused ? "refused" : "suppressed" };
  if (input.ageMs < 5 * 60_000) return { state: "waiting" };
  return { state: "waiting", issue: input.pending ? "retrying" : "unconfirmed" };
}
