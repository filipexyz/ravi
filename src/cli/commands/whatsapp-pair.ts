import "reflect-metadata";
import { createInterface } from "node:readline/promises";
import qrcode from "qrcode-terminal";
import { pollChannelControl, requestChannelControl } from "../channel-control.js";
import { readPairingSecret } from "../../channels/whatsapp/pairing-secret.js";
import { dbGetChannel } from "../../router/router-db.js";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import { getRaviStateDir } from "../../utils/paths.js";
import { z } from "zod";
import { Arg, CliOnly, Command, CommandAccess, Group, Option, Returns } from "../decorators.js";

import {
  CONTRACT_EXIT_ERROR,
  CONTRACT_EXIT_USAGE,
  ContractError,
  contractFail,
  renderContractError,
  wasContractErrorRendered,
} from "../agent-contract.js";
import { PAIR_OP as OP, runWhatsAppPair, type WhatsAppPairDependencies } from "../whatsapp-pair-flow.js";
import { getContext, hasRuntimeInvocationContext } from "../context.js";
import { requestNativeChannelControl } from "../../channels/control.js";
import { slackPrivateNotice } from "../../channels/slack/private-notice.js";
import {
  LINK_OP,
  LinkRefusal,
  type LinkFromTurnDependencies,
  type PrivateNoticeResolver,
  startLinkFromTurn,
} from "../../channels/whatsapp/link-from-turn.js";
import { authorizeLinkFromTurn } from "../../channels/whatsapp/link-from-turn-authority.js";
import { ensureConnected } from "../../nats.js";
import { publishSessionPrompt } from "../../omni/session-stream.js";
import { logger } from "../../utils/logger.js";

const linkLog = logger.child("whatsapp:link");

export const whatsappLinkReturnSchema = z
  .object({
    state: z.literal("waiting"),
    account: z.string(),
    mode: z.literal("code"),
    deliveredBy: z.string(),
    session: z.string(),
    expiresInSeconds: z.number(),
  })
  .strict();

/** Private notices by channel. The core asks; a channel without one refuses the link. */
const resolvePrivateNotice: PrivateNoticeResolver = (target) => {
  const channel = target.source.channel?.trim().toLowerCase();
  if (channel === "slack") return slackPrivateNotice(target);
  return null;
};

function linkDependencies(): LinkFromTurnDependencies {
  const stateDir = getRaviStateDir(process.env);
  return {
    authorize: () => authorizeLinkFromTurn(),
    caller: () => {
      const context = getContext();
      return {
        ...(context?.sessionName ? { sessionName: context.sessionName } : {}),
        ...(context?.context?.source ? { source: context.context.source } : {}),
      };
    },
    resolveNotice: resolvePrivateNotice,
    getChannel: (name) => dbGetChannel(name),
    // The daemon asks the runner on the host's bus; the operator check above is this command's own.
    control: async (channel, action, args, timeoutMs) =>
      requestNativeChannelControl(
        { channel, action, args },
        { connection: await ensureConnected({ quiet: true }), timeoutMs },
      ),
    readSecret: (account) => readPairingSecret(stateDir, account),
    informSession: (sessionName, prompt) =>
      publishSessionPrompt(sessionName, {
        prompt,
        deliveryBarrier: "after_response",
        deliveryBarrierSource: "default",
      }),
    log: linkLog,
  };
}

function productionDependencies(account: string): WhatsAppPairDependencies {
  const stateDir = getRaviStateDir(process.env);
  return {
    stateDir,
    getChannel: (name) => dbGetChannel(name),
    request: (action, args, timeoutMs) =>
      requestChannelControl(
        { channel: account, action, args, ...(timeoutMs === undefined ? {} : { timeoutMs }) },
        { op: OP },
      ),
    poll: (action, isDone, timeoutMs) =>
      pollChannelControl({ channel: account, action }, { op: OP, isDone, timeoutMs }),
    readSecret: (instance) => readPairingSecret(stateDir, instance),
    // The QR is drawn on stderr so `--json` keeps stdout parseable.
    drawQr: (value) => qrcode.generate(value, { small: true }, (drawing: string) => console.error(drawing)),
    say: (line) => console.error(line),
    ask: async (question) => {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
    isInteractive: () => Boolean(process.stdin.isTTY),
  };
}

@Group({
  name: "whatsapp",
  description: "Native WhatsApp channel",
  scope: "open",
})
export class WhatsAppNativeCommands {
  @Command({
    name: "pair",
    description: "Pair a native WhatsApp account with this machine (QR code or phone-number code in the terminal)",
    helpAfter:
      "Runs only in a terminal on the machine that runs the channel runner. The QR code is drawn here and never sent over the network; one window (about 160 s) per run.",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "whatsapp.pair",
    action: "pair",
    risk: "high",
    localOperator: true,
    redactions: ["phone"],
  })
  @CliOnly()
  async pair(
    @Arg("account", { description: "Channel name of the native WhatsApp account" }) account: string,
    @Option({
      flags: "--phone <number>",
      description: "Pair with a code typed on the phone instead of a QR (digits, with country code)",
    })
    phone?: string,
    @Option({ flags: "--relink", description: "Unlink the phone currently paired first (asks for confirmation)" })
    relink?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    if (phone !== undefined && !/^[0-9]{6,20}$/.test(phone.replace(/[\s+().-]/g, ""))) {
      contractFail(
        OP,
        "VALIDATION_ERROR",
        "--phone takes the digits of the number with country code (6 to 20 digits).",
        {
          asJson,
          exitCode: CONTRACT_EXIT_USAGE,
          diagnostic: errorDiagnostic("invalid --phone", { operation: OP }),
        },
      );
    }
    const deps = productionDependencies(account);
    const interrupt = () => {
      // Best effort: close the window and remove the secret before leaving.
      void deps.request("whatsapp.pair.cancel", {}).finally(() => process.exit(130));
    };
    process.once("SIGINT", interrupt);
    try {
      const outcome = await runWhatsAppPair(
        { account, ...(phone === undefined ? {} : { phone }), ...(relink === true ? { relink: true } : {}) },
        deps,
      );
      if (asJson) console.log(JSON.stringify(outcome, null, 2));
      else console.log(`Paired '${account}'${outcome.jid ? ` as ${outcome.jid}` : ""}.`);
      return outcome;
    } catch (error) {
      // The flow and the channel control throw their refusals without showing them; the registry only shows what was
      // never a ContractError. Show it here, once, so a failed pairing never exits with empty output.
      if (error instanceof ContractError && !wasContractErrorRendered(error)) renderContractError(error, asJson);
      throw error;
    } finally {
      process.off("SIGINT", interrupt);
    }
  }

  @Command({
    name: "link",
    description:
      "Link a native WhatsApp account from the operator's own turn: opens a phone-code pairing window and shows the code only to the operator",
    helpAfter:
      "From a turn only. The 8-character code goes to a private notice for the operator in this chat (never to the conversation, the logs or the session); the outcome comes back to this session. The QR stays in the host terminal: ravi whatsapp pair.",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "whatsapp.pair",
    action: "link",
    risk: "high",
    redactions: ["phone"],
  })
  @Returns(whatsappLinkReturnSchema)
  async link(
    @Arg("account", { description: "Channel name of the native WhatsApp account" }) account: string,
    @Option({
      flags: "--phone <number>",
      description: "Digits of the account's number, with country code (the code is typed on that phone)",
    })
    phone?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    if (!hasRuntimeInvocationContext()) {
      contractFail(
        LINK_OP,
        "USAGE_ERROR",
        "From a terminal, run ravi whatsapp pair (ravi whatsapp link is the entry for turns).",
        {
          asJson,
          exitCode: CONTRACT_EXIT_USAGE,
          details: { suggestedAction: `Run ravi whatsapp pair ${account} in the host terminal.` },
          diagnostic: errorDiagnostic("ravi whatsapp link called outside a turn", { operation: LINK_OP }),
        },
      );
    }
    try {
      const started = await startLinkFromTurn(
        { account, ...(phone === undefined ? {} : { phone }) },
        linkDependencies(),
      );
      if (asJson) console.log(JSON.stringify(started, null, 2));
      else
        console.log(
          `Pairing window open for '${account}': the code went to the operator in a ${started.deliveredBy}. The outcome comes back to session ${started.session}.`,
        );
      return started;
    } catch (error) {
      if (!(error instanceof LinkRefusal)) throw error;
      const refusal = new ContractError(
        LINK_OP,
        error.code,
        error.message,
        error.usage ? CONTRACT_EXIT_USAGE : CONTRACT_EXIT_ERROR,
        {
          ...errorDiagnostic(error.message, { operation: LINK_OP, code: error.code }),
          retryable: false,
          ...(error.suggestedAction ? { suggestedAction: error.suggestedAction } : {}),
        },
      );
      // Shown once here: the registry shows only what was never a ContractError.
      renderContractError(refusal, asJson);
      throw refusal;
    }
  }
}
