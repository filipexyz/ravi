/**
 * Outbound relay from the Console to this installation's gateway.
 *
 * The gateway listens only locally. When Console control is on, the installation opens the connection (it asks the
 * Console for the next call), dispatches each call in the local gateway with the control credential, and returns the
 * answer. No port is opened to the internet, and the Console never holds the credential. Without control on the relay
 * does nothing: it does not even ask the Console.
 */
import type { CommandRegistryEntry } from "../cli/registry-snapshot.js";
import {
  endConsoleControlGeneration,
  liveConsoleControl,
  type ConsoleControlBinding,
  type ConsoleControlState,
} from "./credential.js";
import { ControlEndedError } from "./console-link.js";
import { consoleControlRefusal } from "./eligibility.js";
import { readErrorBody } from "./reads.js";

/** One gateway call queued in the Console for this installation. */
export interface RelayCall {
  id: string;
  /** The control credential this call was sent for (its context id, not a secret). A call for an earlier one is stale. */
  controlId: string;
  /** The generation the Console tied this call to; a call of another generation is stale. */
  generation: number;
  /** When the Console queued it (ms). An old call never runs. */
  createdAt: number;
  method: "GET" | "POST";
  /** Gateway path, `/api/v1/...`, with an optional query string. */
  path: string;
  body?: string;
  /** Who asked in the Console. A record for the audit log, never authority. */
  member?: string;
}

export interface RelayAnswer {
  status: number;
  body: string;
}

/**
 * The Console side of the connection. The relay only ever calls out. Each call names the Console login the owner
 * consented to (`binding`): the link sends nothing when the current login is another one, before and after a renewal.
 */
export interface ConsoleRelayLink {
  /**
   * The next call of the generation held, waiting up to the link's own long-poll limit; null when none arrived. Throws
   * `ControlEndedError` when the Console replaced or ended that generation.
   */
  next(
    signal: AbortSignal,
    controlId: string,
    generation: number,
    binding: ConsoleControlBinding,
  ): Promise<RelayCall | null>;
  answer(id: string, answer: RelayAnswer, binding: ConsoleControlBinding, signal: AbortSignal): Promise<void>;
}

export type GatewayDispatch = (request: Request) => Promise<Response>;
/** The gateway command a path names, from the same route table the dispatcher uses. */
export type GatewayLookup = (pathname: string) => CommandRegistryEntry | undefined;

export const RELAY_MAX_BODY = 65_536;
/** The largest answer body the Console takes, measured as it travels (JSON-escaped inside the envelope). */
export const RELAY_MAX_ANSWER = 8 * 1024 * 1024;
/** The largest gateway answer the relay reads before cutting it to the contract. */
export const RELAY_MAX_GATEWAY_ANSWER = 32 * 1024 * 1024;

/** A call older than this never runs: it was queued for a moment that has passed. */
export const RELAY_CALL_MAX_AGE_MS = 120_000;

export type RelayStep = "off" | "idle" | "answered" | "cut";

/** How often the relay checks that control is still the one it is waiting for. */
export const RELAY_CONTROL_CHECK_MS = 1_000;
/** How long the relay waits for the Console to take an answer. */
export const RELAY_ANSWER_TIMEOUT_MS = 30_000;

/** A refusal as the Console gets it: the status and the code, never text. */
function refusal(code: string, status = 403): RelayAnswer {
  return { status, body: readErrorBody(code) };
}

/** Why a call cannot go to the gateway, or null when it may. Checked before anything is dispatched. */
export function refuseRelayCall(call: RelayCall, lookup: GatewayLookup): RelayAnswer | null {
  // Gateway commands are POST; anything else never reaches the gateway.
  if (call.method !== "POST") return refusal("INVALID_REQUEST", 405);
  // The body carries the input; a path with a query string, or that is not a plain gateway path, is not relayed.
  if (
    typeof call.path !== "string" ||
    !call.path.startsWith("/api/v1/") ||
    /[\r\n#\\?]|\/\/|\/\.\.?(\/|$)/.test(call.path)
  )
    return refusal("INVALID_REQUEST", 400);
  if (call.body !== undefined && (typeof call.body !== "string" || Buffer.byteLength(call.body) > RELAY_MAX_BODY))
    return refusal("PAYLOAD_TOO_LARGE", 413);
  // The same eligibility rule the Console's catalog uses (`eligibility.ts`), on the command the path names.
  const cmd = lookup(call.path);
  if (!cmd) return refusal("NOT_FOUND", 404);
  if (consoleControlRefusal(cmd)) return refusal("CONSOLE_CONTROL_REFUSED");
  // The read's input and output contract is the gateway's, for every holder of the key (`gateway-boundary.ts`).
  return null;
}

/** Why this call does not belong to the control credential in use now, or null when it does. */
export function staleRelayCall(call: RelayCall, control: ConsoleControlState, now = Date.now()): RelayAnswer | null {
  if (call.controlId !== control.contextId || call.generation !== control.generation)
    return refusal("CONSOLE_CONTROL_STALE", 409);
  if (!Number.isFinite(call.createdAt) || call.createdAt < now - RELAY_CALL_MAX_AGE_MS || call.createdAt > now + 30_000)
    return refusal("CALL_EXPIRED", 410);
  return null;
}

export class ConsoleGatewayRelay {
  constructor(
    private readonly link: ConsoleRelayLink,
    private readonly dispatch: GatewayDispatch,
    private readonly lookup: GatewayLookup,
    private readonly control: () => ConsoleControlState | null = () => liveConsoleControl(),
    private readonly log: (event: string, data: Record<string, unknown>) => void = () => {},
    /**
     * The Console ended this generation (410): end it here too, only if the file still names it, so a newer control on
     * this host is never touched and the relay stops asking for the ended one.
     */
    private readonly ended: (contextId: string) => void = (contextId) =>
      endConsoleControlGeneration(contextId, "console-control-ended-by-console"),
  ) {}

  /**
   * One round: off (no credential, the Console is not asked), idle (no call), cut (control ended or changed while
   * waiting: the call is dropped, nothing is dispatched and nothing is sent back), or one call answered.
   */
  async step(signal: AbortSignal): Promise<RelayStep> {
    const before = this.control();
    if (!before) return "off";
    const sameControl = () => {
      try {
        return this.control()?.contextId === before.contextId;
      } catch {
        // no-cause: An unreadable login or state counts as changed: the wait is cut and the next round reads it again.
        return false;
      }
    };
    // `off`, a new `on` or another login during the long poll cuts the wait itself.
    const wait = new AbortController();
    const cut = () => wait.abort();
    signal.addEventListener("abort", cut, { once: true });
    const watcher = setInterval(() => {
      if (!sameControl()) cut();
    }, RELAY_CONTROL_CHECK_MS);
    let call: RelayCall | null;
    try {
      call = await this.link.next(wait.signal, before.contextId, before.generation, before.binding);
    } catch (error) {
      if (error instanceof ControlEndedError) {
        // Only the generation observed stops: no notice to the Console, and a newer local control is left as it is.
        this.log("console.relay.ended", { contextId: before.contextId, generation: before.generation });
        this.ended(before.contextId);
        return "cut";
      }
      if (wait.signal.aborted && !signal.aborted) return "cut";
      throw error;
    } finally {
      clearInterval(watcher);
      signal.removeEventListener("abort", cut);
    }
    if (!call) return sameControl() ? "idle" : "cut";
    // Read again after the wait: a call that arrives with `off` or another control is dropped, not answered.
    if (!sameControl()) {
      this.log("console.relay.dropped", { callId: call.id, reason: "control-changed" });
      return "cut";
    }
    const answer =
      refuseRelayCall(call, this.lookup) ?? staleRelayCall(call, before) ?? (await this.run(call, before, signal));
    this.log("console.relay.call", {
      callId: call.id,
      member: call.member ?? null,
      path: call.path.split("?")[0],
      status: answer.status,
      contextId: before.contextId,
      generation: before.generation,
    });
    // The answer goes back only under the login the call came in with; the link checks it again before sending.
    await this.link.answer(
      call.id,
      answer,
      before.binding,
      AbortSignal.any([signal, AbortSignal.timeout(RELAY_ANSWER_TIMEOUT_MS)]),
    );
    return "answered";
  }

  private async run(call: RelayCall, control: ConsoleControlState, signal?: AbortSignal): Promise<RelayAnswer> {
    // Only the credential travels with the call: no caller cwd, no forwarded headers from the Console.
    const request = new Request(`http://ravi.internal${call.path}`, {
      method: call.method,
      headers: { authorization: `Bearer ${control.contextKey}`, "content-type": "application/json" },
      body: call.body ?? "{}",
      signal,
    });
    try {
      const response = await this.dispatch(request);
      const type = response.headers.get("content-type") ?? "";
      if (type && !/^(application\/json|text\/)/i.test(type)) {
        await response.body?.cancel();
        return refusal("ANSWER_NOT_RELAYED", 502);
      }
      const raw = await response.text();
      if (Buffer.byteLength(raw) > RELAY_MAX_GATEWAY_ANSWER) return refusal("ANSWER_TOO_LARGE", 502);
      // The gateway already cut the answer to the read's contract (`gateway-boundary.ts`); the relay only carries it.
      const answer: RelayAnswer = { status: response.status, body: raw };
      // One ceiling on both sides: the answer's body as it travels, escaped inside the JSON envelope.
      if (Buffer.byteLength(JSON.stringify(answer.body)) > RELAY_MAX_ANSWER) return refusal("ANSWER_TOO_LARGE", 502);
      return answer;
    } catch {
      // no-cause: The gateway logs its own failure; the Console only learns that the command may have run, never why.
      return refusal("EXECUTION_UNKNOWN", 503);
    }
  }

  /**
   * Loop until aborted. Waits longer while off and after link errors, and never asks again sooner than `idle` after a
   * round that came back empty, so a Console that answers at once cannot turn the poll into a busy loop.
   */
  async runForever(
    signal: AbortSignal,
    waits = { off: 10_000, error: 5_000, maxError: 120_000, idle: 1_000 },
  ): Promise<void> {
    let errorWait = waits.error;
    while (!signal.aborted) {
      const started = Date.now();
      try {
        const step = await this.step(signal);
        errorWait = waits.error;
        if (step === "off") await sleep(waits.off, signal);
        else if (step !== "answered") await sleep(waits.idle - (Date.now() - started), signal);
      } catch (error) {
        if (signal.aborted) return;
        this.log("console.relay.error", { error: error instanceof Error ? error.message : String(error) });
        await sleep(errorWait, signal);
        errorWait = Math.min(errorWait * 2, waits.maxError);
      }
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || ms <= 0) return resolve();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
