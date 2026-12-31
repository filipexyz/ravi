/**
 * `ravi console control on`, end to end: the Console decides the order of control generations.
 *
 * 1. One `on` at a time per installation (its own lock, held for the whole run; `off` never takes it and stays free to
 *    cancel). Under the control lock, the previous control is revoked locally and a new credential is prepared (not live).
 * 2. Outside the control lock, the Console is asked for the current generation. Then, under the control lock again, this
 *    attempt checks that its prepared control still stands (an `off` may have cancelled it while the Console answered);
 *    only then does it ask the Console to activate the next generation from the one it read (compare-and-set). A lost
 *    answer is repeated once with the same request, which the Console answers idempotently.
 * 3. Under the control lock, the prepared control is published with the generation the Console assigned, unless an `off`
 *    replaced it meanwhile; then this run ends its own activation on the Console and reports it.
 *
 * Any refusal ends the prepared credential locally: the root is revoked first, without the lock, so the key stops serving
 * even when the file cannot be cleaned up. A control the Console did not activate is never live, and a failure after the
 * activation (the publish could not be written) ends that exact generation on the Console, best effort.
 */
import {
  abandonConsoleControl,
  acquireConsoleControlOnLock,
  prepareConsoleControl,
  preparedConsoleControlStands,
  publishConsoleControl,
  type ConsoleControlBinding,
  type ConsoleControlState,
  type PreparedConsoleControl,
} from "./credential.js";
import {
  ControlSupersededError,
  HttpConsoleRelayLink,
  notifyConsoleControlOff,
  RELAY_ACTIVATE_TIMEOUT_MS,
} from "./console-link.js";

export type ActivationLink = Pick<HttpConsoleRelayLink, "state" | "activate" | "off">;

/**
 * Every failure carries `cleanupError`: null when the prepared credential was ended here, or the error that kept it from
 * being revoked (the key may then still be valid until `ravi console control off` or its expiry).
 */
type ActivationFailure =
  /** Another `on` activated a newer generation first; nothing was turned on here. */
  | { ok: false; reason: "superseded" }
  /** The Console could not be reached or answered with an error; nothing was turned on here. */
  | { ok: false; reason: "unreachable"; status: number | null; code: string | null; cause: unknown }
  /** An `off` (or another `on`) on this host replaced it before or while it waited; any activation it made was ended. */
  | { ok: false; reason: "replaced-locally"; consoleNotified: boolean | null }
  /**
   * A local step failed (the publish could not be written, or the check before activating could not be read). Nothing is
   * live here; `consoleNotified` is null when no generation was activated, else whether the Console heard its end.
   */
  | { ok: false; reason: "local-error"; consoleNotified: boolean | null; cause: unknown };

export type ActivationOutcome =
  | { ok: true; control: ConsoleControlState }
  | (ActivationFailure & { cleanupError: unknown });

function linkError(error: unknown): { status: number | null; code: string | null } {
  const value = error as { status?: unknown; code?: unknown };
  return {
    status: typeof value?.status === "number" ? value.status : null,
    code: typeof value?.code === "string" ? value.code : null,
  };
}

/** End the prepared control locally; returns the failure (null when none) instead of throwing, so the caller reports it. */
function endPrepared(prepared: PreparedConsoleControl, env: NodeJS.ProcessEnv): unknown {
  let failure: unknown = null;
  try {
    abandonConsoleControl(prepared, env);
  } catch (error) {
    failure = error;
  }
  return failure;
}

export async function turnConsoleControlOn(input: {
  issuedBy: string;
  binding: ConsoleControlBinding;
  link?: ActivationLink;
  env?: NodeJS.ProcessEnv;
}): Promise<ActivationOutcome> {
  const env = input.env ?? process.env;
  const link = input.link ?? new HttpConsoleRelayLink();
  const onLock = acquireConsoleControlOnLock(env);
  try {
    return await activate(input.issuedBy, input.binding, link, env);
  } finally {
    onLock.release();
  }
}

async function activate(
  issuedBy: string,
  binding: ConsoleControlBinding,
  link: ActivationLink,
  env: NodeJS.ProcessEnv,
): Promise<ActivationOutcome> {
  const prepared = prepareConsoleControl(issuedBy, binding, env);
  const ask = () => AbortSignal.timeout(RELAY_ACTIVATE_TIMEOUT_MS);
  let expected: number | null = null;
  let stateError: unknown = null;
  try {
    expected = await link.state(binding, ask());
  } catch (error) {
    stateError = error;
  }
  if (expected === null) {
    const cleanupError = endPrepared(prepared, env);
    return { ok: false, reason: "unreachable", ...linkError(stateError), cause: stateError, cleanupError };
  }
  // The generation read belongs to this attempt only while its prepared control still stands: an `off` that landed while
  // the Console answered cancels it here, before any activation (a newer control would otherwise be replaced).
  let stands = false;
  let checkError: unknown = null;
  try {
    stands = preparedConsoleControlStands(prepared, env);
  } catch (error) {
    checkError = error;
  }
  if (checkError !== null) {
    // The check could not be read (the control lock stayed busy): nothing was activated; end the prepared control.
    const cleanupError = endPrepared(prepared, env);
    return { ok: false, reason: "local-error", consoleNotified: null, cause: checkError, cleanupError };
  }
  if (!stands) {
    const cleanupError = endPrepared(prepared, env);
    return { ok: false, reason: "replaced-locally", consoleNotified: null, cleanupError };
  }
  let generation: number | null = null;
  let lastError: unknown = null;
  // The same request at most twice: a lost answer of a committed activation comes back as the same generation.
  for (let attempt = 0; attempt < 2 && generation === null; attempt++) {
    try {
      generation = await link.activate(prepared.contextId, expected, binding, ask());
    } catch (error) {
      lastError = error;
    }
    if (lastError instanceof ControlSupersededError) break;
  }
  if (lastError instanceof ControlSupersededError) {
    const cleanupError = endPrepared(prepared, env);
    return { ok: false, reason: "superseded", cleanupError };
  }
  if (generation === null) {
    const cleanupError = endPrepared(prepared, env);
    // If the activation committed and only its answer was lost, end exactly that generation (best effort); without it the
    // generation admits nothing anyway, because it never polls.
    await notifyConsoleControlOff(prepared.contextId, expected + 1, binding, link);
    return { ok: false, reason: "unreachable", ...linkError(lastError), cause: lastError, cleanupError };
  }
  let control: ConsoleControlState | null = null;
  let publishError: unknown = null;
  try {
    control = publishConsoleControl(prepared, generation, env);
  } catch (error) {
    publishError = error;
  }
  if (control) return { ok: true, control };
  const cleanupError = endPrepared(prepared, env);
  const consoleNotified = await notifyConsoleControlOff(prepared.contextId, generation, binding, link);
  if (publishError !== null)
    return { ok: false, reason: "local-error", consoleNotified, cause: publishError, cleanupError };
  return { ok: false, reason: "replaced-locally", consoleNotified, cleanupError };
}
