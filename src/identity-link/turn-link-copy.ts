/**
 * Agent-facing copy for a Console write refused because the person of the
 * turn has no `ravi link` (`ACTOR_NOT_LINKED`). The refusal already started
 * the link (`turn-link.ts`); the copy says what the agent tells the person.
 * Local text only: transports relay the `linkFlow` value, never remote text.
 */

/** What the refusal set in motion. */
export type TurnLinkFlow = "awaiting_dm" | "dm_sent" | "already_linked" | "unavailable" | "routine";

const TURN_LINK_FLOWS: ReadonlySet<string> = new Set<TurnLinkFlow>([
  "awaiting_dm",
  "dm_sent",
  "already_linked",
  "unavailable",
  "routine",
]);

export function parseTurnLinkFlow(value: unknown): TurnLinkFlow | null {
  return typeof value === "string" && TURN_LINK_FLOWS.has(value) ? (value as TurnLinkFlow) : null;
}

export interface TurnLinkCopy {
  message: string;
  suggestedAction: string;
  /** What to say to the person, in PT-BR, in the chat where they asked. */
  chatLinePt?: string;
}

const NOT_LINKED = "The person asking has not linked their Ravi Console account, so Ravi did not do this.";
/** Codes and internals stay with the agent: the chat, often shared, gets only the line. */
const CHAT_ONLY = "In the chat, say only chatLinePt: no error codes, command names or technical detail.";

export function turnLinkCopy(flow: TurnLinkFlow): TurnLinkCopy {
  switch (flow) {
    case "awaiting_dm":
      return {
        message: `${NOT_LINKED} On WhatsApp Ravi never starts a private chat, so ask them to message you in private: Ravi answers that message with their approval link, and once they approve they can ask again. ${CHAT_ONLY}`,
        suggestedAction:
          "say only chatLinePt in the chat (no error codes or technical detail); do not run ravi link or retry until they ask again",
        chatLinePt:
          "Pra eu fazer isso no seu nome, você precisa vincular sua conta do Ravi. Me chama na DM que eu te mando o link.",
      };
    case "dm_sent":
      return {
        message: `${NOT_LINKED} Ravi sent them, and only them, the approval link with the explanation; once they approve, they can ask again. ${CHAT_ONLY}`,
        suggestedAction:
          "say only chatLinePt in the chat (no error codes or technical detail; the link and the explanation already reached the person privately); retry when they ask again",
        chatLinePt: "Te mandei os próximos passos só pra você. Depois de concluir, me pede de novo.",
      };
    case "already_linked":
      return {
        message: "The person asking has just linked their Ravi Console account. Retry the same command once.",
        suggestedAction: "retry the same command once",
      };
    case "routine":
      return {
        message:
          "This run acts as the person who created the cron job or trigger behind it, and that person has not linked their Ravi Console account, so Ravi did not do this. Nobody is asking in this run, so Ravi did not message them.",
        suggestedAction:
          "do not retry from this run and do not disable the cron job or trigger; report to the operator that its creator must link their Ravi Console account (they message the agent in private and approve the link) before it can use the Console",
      };
    case "unavailable":
      return {
        message: `${NOT_LINKED} Ravi could not reach them privately from here, so ask them to message you in private to link it. ${CHAT_ONLY}`,
        suggestedAction:
          "say only chatLinePt in the chat (no error codes or technical detail), then run ravi link in the private chat they open; never in the shared chat",
        chatLinePt:
          "Pra eu fazer isso no seu nome, preciso que você libere o acesso. Me manda uma mensagem no privado que eu te explico.",
      };
  }
}

/** The refusal's public message and details for a `linkFlow` value, or null when it names none. */
export function turnLinkContract(
  value: unknown,
): { message: string; details: { linkFlow: TurnLinkFlow; suggestedAction: string; chatLinePt?: string } } | null {
  const flow = parseTurnLinkFlow(value);
  if (!flow) return null;
  const copy = turnLinkCopy(flow);
  return {
    message: copy.message,
    details: {
      linkFlow: flow,
      suggestedAction: copy.suggestedAction,
      ...(copy.chatLinePt ? { chatLinePt: copy.chatLinePt } : {}),
    },
  };
}
