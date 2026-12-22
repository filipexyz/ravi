import "reflect-metadata";
import { z } from "zod";
import { callerIsAgentOrRemote } from "../../permissions/break-glass.js";
import {
  currentOwnerContactIds,
  issueOwnerClaimCode,
  OwnerClaimError,
  OWNER_CLAIM_TTL_MS,
} from "../../permissions/owner-claim/service.js";
import { describeTurnActingFor } from "../../runtime/turn-acting-for.js";
import { CONTRACT_EXIT_POLICY, contractDryRun, contractFail } from "../agent-contract.js";
import { getContext } from "../context.js";
import { Command, CommandAccess, Group, Option, Returns } from "../decorators.js";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";

export const ownerClaimReturnSchema = z
  .object({
    status: z.literal("issued"),
    codeId: z.string(),
    code: z.string(),
    expiresAt: z.string(),
    boundToContactId: z.string().nullable(),
    issuedBy: z.enum(["operator-terminal", "contact"]),
    hints: z.array(z.string()),
  })
  .strict();

const OP = "owner.claim";

type Issuer = { kind: "operator-terminal" } | { kind: "contact"; contactId: string };

/**
 * Who is asking. The operator at the host terminal, or the person whose own
 * verified message drove this turn (not a relay, not an automation). Anything
 * else is nobody the code could belong to.
 */
function resolveIssuer(asJson: boolean | undefined): Issuer {
  if (!callerIsAgentOrRemote()) return { kind: "operator-terminal" };
  const metadata = getContext()?.context?.metadata as Record<string, unknown> | undefined;
  const actingFor = describeTurnActingFor(metadata ?? null);
  if (actingFor?.verifiedBy === "channel_sender" && actingFor.principal.startsWith("contact:")) {
    return { kind: "contact", contactId: actingFor.principal.slice("contact:".length) };
  }
  return contractFail(
    OP,
    "OWNER_CLAIM_NEEDS_PERSON",
    "An owner code is created by the operator at the host terminal, or from a person's own message in a chat (not from a relay, an automation or a thread another agent opened).",
    {
      asJson,
      exitCode: CONTRACT_EXIT_POLICY,
      details: {
        suggestedAction:
          "Ask the person who will own this installation to send the request themselves, in a chat with the bot, or run `ravi owner claim --execute` at the host terminal.",
      },
      diagnostic: errorDiagnostic("owner claim needs a person or the operator terminal", { operation: OP }),
    },
  );
}

@Group({
  name: "owner",
  description: "The installation owner: the person who approves access requests",
  scope: "admin",
})
export class OwnerCommands {
  @Command({
    name: "claim",
    description:
      "Create a one-time code that makes whoever sends it to the bot, in a direct message, the owner of an installation that has none (10 min, single use). From a chat, only a person who already holds admin can ask, and the code is theirs alone.",
  })
  @CommandAccess({ kind: "mutate", resource: "owner", action: "claim", risk: "high", requiresConfirmation: true })
  @Returns(ownerClaimReturnSchema)
  claim(
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({ flags: "--execute", description: "Create the code. Without it, prints the plan and exits 3" })
    execute?: boolean,
  ) {
    const issuer = resolveIssuer(asJson);
    const owners = currentOwnerContactIds();
    if (owners.length > 0) {
      contractFail(OP, "OWNER_ALREADY_SET", "This installation already has an owner; there is no code to claim.", {
        asJson,
        exitCode: CONTRACT_EXIT_POLICY,
        details: {
          suggestedAction:
            "The owner gives access from the chat: an agent asks with `ravi permissions request`, and the owner approves the card.",
        },
        diagnostic: errorDiagnostic("installation already has an owner", { operation: OP }),
      });
    }
    if (execute !== true) {
      contractDryRun(
        OP,
        {
          issuer: issuer.kind,
          ...(issuer.kind === "contact" ? { boundToContactId: issuer.contactId } : {}),
          ttlMinutes: OWNER_CLAIM_TTL_MS / 60_000,
          effect:
            issuer.kind === "contact"
              ? "A one-time code is created for you alone. Send it to the bot in a direct message and you become the owner."
              : "A one-time code is created. Whoever sends it to the bot in a direct message becomes the owner.",
        },
        { asJson },
      );
    }
    let issued: ReturnType<typeof issueOwnerClaimCode>;
    try {
      issued = issueOwnerClaimCode(issuer);
    } catch (error) {
      if (error instanceof OwnerClaimError) {
        return contractFail(
          OP,
          error.code === "owner_exists" ? "OWNER_ALREADY_SET" : "OWNER_CLAIM_NOT_ADMIN",
          error.message,
          {
            asJson,
            exitCode: CONTRACT_EXIT_POLICY,
            details: {
              suggestedAction:
                error.code === "owner_exists"
                  ? "The owner gives access from the chat by approving the request card."
                  : "Ask the operator to run `ravi owner claim --execute` at the host terminal.",
            },
            diagnostic: errorDiagnostic(error, { operation: OP }),
          },
        );
      }
      throw error;
    }
    const payload = {
      status: "issued" as const,
      codeId: issued.id,
      code: issued.code,
      expiresAt: new Date(issued.expiresAt).toISOString(),
      boundToContactId: issued.boundContactId,
      issuedBy: issuer.kind,
      hints: [
        issued.boundContactId
          ? "Send this code to the bot in a direct message, yourself: it works only for you."
          : "Give this code to the person who will own this installation. They send it to the bot in a direct message.",
        "It works once, for 10 minutes. A new code cancels this one.",
      ],
    };
    if (asJson) {
      console.log(JSON.stringify(payload, null, 2));
      return payload;
    }
    console.log(`Owner code: ${issued.code}`);
    console.log(`Valid until ${payload.expiresAt}.`);
    for (const hint of payload.hints) console.log(hint);
    return payload;
  }
}
