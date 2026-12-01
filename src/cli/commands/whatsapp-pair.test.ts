import { describe, expect, it } from "bun:test";
import { ContractError } from "../agent-contract.js";
import { runWhatsAppPair, type WhatsAppPairDependencies } from "../whatsapp-pair-flow.js";

const QR_1 = "2@FIRST-QR-PAYLOAD,KEY,ONE";
const QR_2 = "2@SECOND-QR-PAYLOAD,KEY,TWO";

interface Script {
  channel?: { provider: string; enabled?: boolean } | null;
  startResult?: Record<string, unknown>;
  /** What each poll answers, in order, and the secret the file holds at that moment. */
  polls?: Array<{ result: Record<string, unknown>; secret?: string }>;
  interactive?: boolean;
  typed?: string;
}

function harness(script: Script = {}) {
  const requests: Array<{ action: string; args: Record<string, unknown> }> = [];
  const drawn: string[] = [];
  const said: string[] = [];
  const asked: string[] = [];
  let secret: string | undefined;
  const polls = [...(script.polls ?? [])];
  const deps: WhatsAppPairDependencies = {
    stateDir: "/unused",
    getChannel: () => (script.channel === undefined ? { provider: "whatsapp", enabled: true } : script.channel),
    request: async (action, args) => {
      requests.push({ action, args });
      return script.startResult ?? { state: "starting", seq: 0, mode: "qr" };
    },
    poll: async (_action, isDone) => {
      for (;;) {
        const next = polls.shift();
        if (!next) throw new Error("no more scripted polls");
        secret = next.secret;
        if (isDone(next.result)) return next.result;
      }
    },
    readSecret: () => secret,
    drawQr: (value) => drawn.push(value),
    say: (line) => said.push(line),
    ask: async (question) => {
      asked.push(question);
      return script.typed ?? "";
    },
    isInteractive: () => script.interactive ?? true,
  };
  return { deps, requests, drawn, said, asked };
}

async function failure(promise: Promise<unknown>): Promise<ContractError> {
  const caught = await promise.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(caught).toBeInstanceOf(ContractError);
  return caught as ContractError;
}

describe("ravi whatsapp pair", () => {
  it("draws each new QR once (by seq) and returns the paired JID", async () => {
    const { deps, requests, drawn } = harness({
      polls: [
        { result: { state: "waiting", seq: 1, mode: "qr" }, secret: QR_1 },
        { result: { state: "waiting", seq: 1, mode: "qr" }, secret: QR_1 },
        { result: { state: "waiting", seq: 2, mode: "qr" }, secret: QR_2 },
        { result: { state: "paired", seq: 2, jid: "5511999990000@s.whatsapp.net" } },
      ],
    });
    const outcome = await runWhatsAppPair({ account: "main" }, deps);
    expect(outcome).toEqual({ state: "paired", account: "main", jid: "5511999990000@s.whatsapp.net" });
    expect(drawn).toEqual([QR_1, QR_2]);
    expect(requests).toEqual([{ action: "whatsapp.pair.start", args: {} }]);
  });

  it("with a phone number shows the code grouped for typing instead of drawing a QR", async () => {
    const { deps, requests, drawn, said } = harness({
      startResult: { state: "starting", seq: 0, mode: "code" },
      polls: [
        { result: { state: "waiting", seq: 1, mode: "code" }, secret: "WXYZ1234" },
        { result: { state: "paired", seq: 1, jid: "5511999990000@s.whatsapp.net" } },
      ],
    });
    await runWhatsAppPair({ account: "main", phone: "5511987654321" }, deps);
    expect(drawn).toEqual([]);
    expect(said).toContain("Pairing code: WXYZ-1234");
    expect(requests[0]).toEqual({ action: "whatsapp.pair.start", args: { phone: "5511987654321" } });
  });

  it("an expired window is PAIRING_EXPIRED with the command to run again", async () => {
    const { deps } = harness({ polls: [{ result: { state: "expired", seq: 1 } }] });
    const error = await failure(runWhatsAppPair({ account: "main" }, deps));
    expect(error.code).toBe("PAIRING_EXPIRED");
  });

  it("a failed window is PAIRING_FAILED and names the stable reason only", async () => {
    const { deps } = harness({ polls: [{ result: { state: "failed", seq: 1, reason: "pairing_failed" } }] });
    const error = await failure(runWhatsAppPair({ account: "main" }, deps));
    expect(error.code).toBe("PAIRING_FAILED");
    expect(error.message).toContain("pairing_failed");
  });

  it("refuses a missing channel, a channel of another provider, and a disabled one, before asking the runner", async () => {
    for (const [channel, code] of [
      [null, "CHANNEL_NOT_FOUND"],
      [{ provider: "slack" }, "CHANNEL_NOT_WHATSAPP"],
      [{ provider: "whatsapp", enabled: false }, "CHANNEL_DISABLED"],
    ] as const) {
      const { deps, requests } = harness({ channel });
      const error = await failure(runWhatsAppPair({ account: "main" }, deps));
      expect(error.code).toBe(code);
      // A missing channel is an operational error (1), not a usage error (2).
      if (code === "CHANNEL_NOT_FOUND") expect(error.exitCode).toBe(1);
      expect(requests).toEqual([]);
    }
  });

  it("--relink needs an interactive terminal and the account name typed back; otherwise nothing is asked of the runner", async () => {
    const nonInteractive = harness({ interactive: false });
    expect((await failure(runWhatsAppPair({ account: "main", relink: true }, nonInteractive.deps))).code).toBe(
      "TERMINAL_REQUIRED",
    );
    expect(nonInteractive.requests).toEqual([]);

    const wrong = harness({ typed: "mian" });
    expect((await failure(runWhatsAppPair({ account: "main", relink: true }, wrong.deps))).code).toBe("CANCELLED");
    expect(wrong.requests).toEqual([]);
    expect(wrong.asked[0]).toContain("main");

    const right = harness({
      typed: "main",
      polls: [{ result: { state: "paired", seq: 1, jid: "5511999990000@s.whatsapp.net" } }],
    });
    await runWhatsAppPair({ account: "main", relink: true }, right.deps);
    expect(right.requests[0]).toEqual({ action: "whatsapp.pair.start", args: { relink: true } });
  });

  it("opens no window without an interactive terminal: an agent shell with its runtime variables removed has no TTY", async () => {
    const { deps, requests, drawn, said } = harness({
      interactive: false,
      polls: [{ result: { state: "waiting", seq: 1 }, secret: QR_1 }],
    });
    const error = await failure(runWhatsAppPair({ account: "main" }, deps));
    expect(error.code).toBe("TERMINAL_REQUIRED");
    expect(error.exitCode).toBe(2);
    expect(error.message).not.toContain(QR_1);
    expect(requests).toEqual([]);
    expect(drawn).toEqual([]);
    expect(said).toEqual([]);
  });

  it("an answer that is already final needs no polling", async () => {
    const { deps } = harness({ startResult: { state: "paired", seq: 0, jid: "5511999990000@s.whatsapp.net" } });
    const outcome = await runWhatsAppPair({ account: "main" }, deps);
    expect(outcome.jid).toBe("5511999990000@s.whatsapp.net");
  });
});

describe("ravi whatsapp pair: a failure is never silent", () => {
  it("prints the reason of a refusal the flow throws (missing channel), in text and as the --json envelope", async () => {
    const { Command: CommanderCommand } = await import("commander");
    const { registerCommands } = await import("../registry.js");
    const { runWithContext } = await import("../context.js");
    const { WhatsAppNativeCommands } = await import("./whatsapp-pair.js");

    async function run(argv: string[]) {
      const program = new CommanderCommand();
      program.exitOverride();
      registerCommands(program, [WhatsAppNativeCommands]);
      const saved = {
        gateway: process.env.RAVI_GATEWAY_URL,
        context: process.env.RAVI_CONTEXT_KEY,
        host: process.env.RAVI_HOST_CLI_GATEWAY,
        audit: process.env.RAVI_SUPPRESS_AUDIT_EVENTS,
      };
      const originalExit = process.exit;
      const originalError = console.error;
      const originalLog = console.log;
      const stderr: string[] = [];
      const stdout: string[] = [];
      let exitCode: number | undefined;
      delete process.env.RAVI_GATEWAY_URL;
      delete process.env.RAVI_CONTEXT_KEY;
      process.env.RAVI_HOST_CLI_GATEWAY = "0";
      process.env.RAVI_SUPPRESS_AUDIT_EVENTS = "1";
      console.error = (...args: unknown[]) => stderr.push(args.map(String).join(" "));
      console.log = (...args: unknown[]) => stdout.push(args.map(String).join(" "));
      process.exit = ((code?: number) => {
        exitCode = code;
        throw new Error("__pair_exit__");
      }) as typeof process.exit;
      try {
        await runWithContext({}, () => program.parseAsync(["node", "test", ...argv])).catch((error: unknown) => {
          if (!(error instanceof Error) || error.message !== "__pair_exit__") throw error;
        });
      } finally {
        process.exit = originalExit;
        console.error = originalError;
        console.log = originalLog;
        for (const [key, name] of [
          ["gateway", "RAVI_GATEWAY_URL"],
          ["context", "RAVI_CONTEXT_KEY"],
          ["host", "RAVI_HOST_CLI_GATEWAY"],
          ["audit", "RAVI_SUPPRESS_AUDIT_EVENTS"],
        ] as const) {
          const value = saved[key];
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
      return { exitCode, stderr: stderr.join("\n"), stdout: stdout.join("\n") };
    }

    const text = await run(["whatsapp", "pair", "no-such-channel-for-this-test"]);
    expect(text.exitCode).toBe(1);
    expect(text.stderr).toContain("There is no channel named 'no-such-channel-for-this-test'.");
    expect(text.stderr).toContain("code: CHANNEL_NOT_FOUND");
    // Shown once, not twice.
    expect(text.stderr.split("There is no channel named").length - 1).toBe(1);

    const json = await run(["whatsapp", "pair", "no-such-channel-for-this-test", "--json"]);
    expect(json.exitCode).toBe(1);
    const envelope = JSON.parse(json.stdout) as { success: boolean; error: { code: string } };
    expect(envelope.success).toBe(false);
    expect(envelope.error.code).toBe("CHANNEL_NOT_FOUND");
  });
});
