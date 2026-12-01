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
      "CONFIRMATION_REQUIRED",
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

  it("an answer that is already final needs no polling", async () => {
    const { deps } = harness({ startResult: { state: "paired", seq: 0, jid: "5511999990000@s.whatsapp.net" } });
    const outcome = await runWhatsAppPair({ account: "main" }, deps);
    expect(outcome.jid).toBe("5511999990000@s.whatsapp.net");
  });
});
