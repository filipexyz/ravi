import { errorDiagnostic } from "../utils/error-diagnostic.js";
import { CONTRACT_EXIT_ERROR, CONTRACT_EXIT_USAGE, ContractError } from "./agent-contract.js";

export const PAIR_OP = "whatsapp pair";

/** One pairing window is about 160 s on the WhatsApp side; the CLI waits a little longer and then gives up. */
export const PAIRING_CLI_DEADLINE_MS = 200_000;
const TERMINAL_STATES = new Set(["paired", "expired", "failed", "cancelled"]);

export interface WhatsAppPairDependencies {
  readonly stateDir: string;
  readonly getChannel: (name: string) => { provider: string; enabled?: boolean } | null;
  /** One control request; resolves with the runner's `result`, rejects with `ContractError`. */
  readonly request: (
    action: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  /** Asks until `isDone`; the callback also sees every intermediate answer. */
  readonly poll: (
    action: string,
    isDone: (result: Record<string, unknown>) => boolean,
    timeoutMs: number,
  ) => Promise<Record<string, unknown>>;
  readonly readSecret: (instance: string) => string | undefined;
  readonly drawQr: (value: string) => void;
  readonly say: (line: string) => void;
  /** `--relink` unlinks the phone: the operator types the account name to confirm. Resolves with what they typed. */
  readonly ask: (question: string) => Promise<string>;
  readonly isInteractive: () => boolean;
}

export interface WhatsAppPairInput {
  readonly account: string;
  readonly phone?: string;
  readonly relink?: boolean;
}

export interface WhatsAppPairOutcome {
  readonly state: "paired";
  readonly account: string;
  readonly jid?: string;
}

function fail(code: string, message: string, suggestedAction?: string, exitCode = CONTRACT_EXIT_ERROR): never {
  throw new ContractError(PAIR_OP, code, message, exitCode, {
    ...errorDiagnostic(message, { operation: PAIR_OP, code }),
    retryable: false,
    ...(suggestedAction === undefined ? {} : { suggestedAction }),
  });
}

/** Characters of an 8-character code, grouped for the operator to read aloud or type: `ABCD-EFGH`. */
function formatCode(value: string): string {
  const trimmed = value.trim();
  return /^[A-Za-z0-9]{8}$/.test(trimmed) ? `${trimmed.slice(0, 4)}-${trimmed.slice(4)}` : trimmed;
}

export async function runWhatsAppPair(
  input: WhatsAppPairInput,
  deps: WhatsAppPairDependencies,
): Promise<WhatsAppPairOutcome> {
  const channel = deps.getChannel(input.account);
  if (!channel) {
    fail(
      "CHANNEL_NOT_FOUND",
      `There is no channel named '${input.account}'.`,
      "Create the WhatsApp channel first (`ravi channels --help`), then pair it.",
    );
  }
  if (channel.provider !== "whatsapp") {
    fail(
      "CHANNEL_NOT_WHATSAPP",
      `The channel '${input.account}' is not a WhatsApp channel.`,
      undefined,
      CONTRACT_EXIT_USAGE,
    );
  }
  if (channel.enabled === false) {
    fail(
      "CHANNEL_DISABLED",
      `The channel '${input.account}' is disabled.`,
      "Enable it, restart the channel runner, and pair again.",
    );
  }
  // The QR and the code are drawn on this terminal, so a process without one (stdin or stderr not a TTY) opens nothing.
  // A heuristic, not the authority: an agent can give itself a TTY (`script -q /dev/null`). The boundary for agent turns
  // is the Bash hook, which refuses `ravi whatsapp pair` in every turn; from a turn the path is `ravi whatsapp link`.
  if (!deps.isInteractive()) {
    fail(
      "TERMINAL_REQUIRED",
      "ravi whatsapp pair draws the pairing secret on an interactive terminal, and this process has none (stdin or stderr is not a TTY); nothing was opened.",
      `Run it in the host terminal, or from an agent turn ask for ravi whatsapp link ${input.account} --phone <digits>.`,
      CONTRACT_EXIT_USAGE,
    );
  }
  if (input.relink === true) {
    const typed = await deps.ask(
      `This unlinks the phone currently paired to '${input.account}' and deletes its device data. Type the account name to continue: `,
    );
    if (typed.trim() !== input.account) fail("CANCELLED", "Not confirmed; nothing was changed.");
  }

  const started = await deps.request(
    "whatsapp.pair.start",
    {
      ...(input.phone === undefined ? {} : { phone: input.phone }),
      ...(input.relink === true ? { relink: true } : {}),
    },
    20_000,
  );
  deps.say(
    input.phone === undefined
      ? "Open WhatsApp on your phone: Settings > Linked devices > Link a device, and scan the QR code below."
      : "Open WhatsApp on your phone: Settings > Linked devices > Link a device > Link with phone number, and type the code below.",
  );

  let drawn = -1;
  const settle = (result: Record<string, unknown>): boolean => {
    const state = typeof result.state === "string" ? result.state : "";
    const seq = typeof result.seq === "number" ? result.seq : 0;
    if (state === "waiting" && seq !== drawn) {
      const secret = deps.readSecret(input.account);
      if (secret !== undefined) {
        drawn = seq;
        if (result.mode === "code") deps.say(`Pairing code: ${formatCode(secret)}`);
        else deps.drawQr(secret);
      }
    }
    return TERMINAL_STATES.has(state);
  };
  const final = settle(started) ? started : await deps.poll("whatsapp.pair.poll", settle, PAIRING_CLI_DEADLINE_MS);

  switch (final.state) {
    case "paired":
      return { state: "paired", account: input.account, ...(typeof final.jid === "string" ? { jid: final.jid } : {}) };
    case "expired":
      return fail(
        "PAIRING_EXPIRED",
        "The pairing window expired before the phone linked.",
        `Run \`ravi whatsapp pair ${input.account}\` again.`,
      );
    case "cancelled":
      return fail("PAIRING_CANCELLED", "The pairing was cancelled.");
    default:
      return fail(
        "PAIRING_FAILED",
        `The pairing failed${typeof final.reason === "string" ? ` (${final.reason})` : ""}.`,
        `Run \`ravi whatsapp pair ${input.account}\` again.`,
      );
  }
}
