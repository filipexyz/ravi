/**
 * `ravi console control on`, end to end: the Console decides the order of control generations.
 *
 * 1. Under the control lock, the previous control is revoked locally and a new credential is prepared (not live).
 * 2. Outside the lock, the Console is asked for the current generation and then to activate the next one for this control
 *    id (compare-and-set). A lost answer is repeated once with the same request, which the Console answers idempotently.
 * 3. Under the lock again, the prepared control is published with the generation the Console assigned, unless an `off`
 *    or another `on` replaced it meanwhile; then this run ends its own activation on the Console and reports it.
 *
 * Any refusal ends the prepared credential locally: a control the Console did not activate is never live. The lock is
 * never held across the network, so `off` is never blocked by a slow Console.
 */
import {
  abandonConsoleControl,
  prepareConsoleControl,
  publishConsoleControl,
  type ConsoleControlBinding,
  type ConsoleControlState,
} from "./credential.js";
import {
  ControlSupersededError,
  HttpConsoleRelayLink,
  notifyConsoleControlOff,
  RELAY_ACTIVATE_TIMEOUT_MS,
} from "./console-link.js";

export type ActivationLink = Pick<HttpConsoleRelayLink, "state" | "activate" | "off">;

export type ActivationOutcome =
  | { ok: true; control: ConsoleControlState }
  /** Another `on` activated a newer generation first; nothing was turned on here. */
  | { ok: false; reason: "superseded" }
  /** The Console could not be reached or answered with an error; nothing was turned on here. */
  | { ok: false; reason: "unreachable"; status: number | null; code: string | null }
  /** An `off` (or another `on`) on this host replaced it while waiting for the Console; its activation was ended there. */
  | { ok: false; reason: "replaced-locally"; consoleNotified: boolean };

function linkError(error: unknown): { status: number | null; code: string | null } {
  const value = error as { status?: unknown; code?: unknown };
  return {
    status: typeof value?.status === "number" ? value.status : null,
    code: typeof value?.code === "string" ? value.code : null,
  };
}

export async function turnConsoleControlOn(input: {
  issuedBy: string;
  binding: ConsoleControlBinding;
  link?: ActivationLink;
  env?: NodeJS.ProcessEnv;
}): Promise<ActivationOutcome> {
  const env = input.env ?? process.env;
  const link = input.link ?? new HttpConsoleRelayLink();
  const prepared = prepareConsoleControl(input.issuedBy, input.binding, env);
  const ask = () => AbortSignal.timeout(RELAY_ACTIVATE_TIMEOUT_MS);
  let expected: number | null = null;
  let stateError: unknown = null;
  try {
    expected = await link.state(input.binding, ask());
  } catch (error) {
    stateError = error;
  }
  if (expected === null) {
    abandonConsoleControl(prepared, env);
    return { ok: false, reason: "unreachable", ...linkError(stateError) };
  }
  let generation: number | null = null;
  let lastError: unknown = null;
  // The same request at most twice: a lost answer of a committed activation comes back as the same generation.
  for (let attempt = 0; attempt < 2 && generation === null; attempt++) {
    try {
      generation = await link.activate(prepared.contextId, expected, input.binding, ask());
    } catch (error) {
      lastError = error;
    }
    if (lastError instanceof ControlSupersededError) break;
  }
  if (lastError instanceof ControlSupersededError) {
    abandonConsoleControl(prepared, env);
    return { ok: false, reason: "superseded" };
  }
  if (generation === null) {
    abandonConsoleControl(prepared, env);
    // If the activation committed and only its answer was lost, end exactly that generation (best effort); without it the
    // generation admits nothing anyway, because it never polls.
    await notifyConsoleControlOff(prepared.contextId, expected + 1, input.binding, link);
    return { ok: false, reason: "unreachable", ...linkError(lastError) };
  }
  const control = publishConsoleControl(prepared, generation, env);
  if (control) return { ok: true, control };
  abandonConsoleControl(prepared, env);
  const consoleNotified = await notifyConsoleControlOff(prepared.contextId, generation, input.binding, link);
  return { ok: false, reason: "replaced-locally", consoleNotified };
}
