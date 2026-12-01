import "reflect-metadata";
import { createInterface } from "node:readline/promises";
import qrcode from "qrcode-terminal";
import { pollChannelControl, requestChannelControl } from "../channel-control.js";
import { readPairingSecret } from "../../channels/whatsapp/pairing-secret.js";
import { dbGetChannel } from "../../router/router-db.js";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import { getRaviStateDir } from "../../utils/paths.js";
import { Arg, CliOnly, Command, CommandAccess, Group, Option } from "../decorators.js";

import {
  CONTRACT_EXIT_USAGE,
  ContractError,
  contractFail,
  renderContractError,
  wasContractErrorRendered,
} from "../agent-contract.js";
import { PAIR_OP as OP, runWhatsAppPair, type WhatsAppPairDependencies } from "../whatsapp-pair-flow.js";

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
}
