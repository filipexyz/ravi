/**
 * HTTP link to the Console for the gateway relay, signed in with this installation's own Console login (`ravi login`).
 * Calls, all outbound: read the current generation and activate the next one (`on`), wait for the next gateway call of the
 * generation held, return its answer, and tell the Console that generation is off. A login that expired is renewed once
 * through the shared refresh path (the same one the inbox uses).
 */
import { z } from "zod";
import { ConsoleApiClient, refreshCredentialsForStore } from "../cloud-auth/client.js";
import { deleteCloudCredentials, readCloudCredentials, writeCloudCredentials } from "../cloud-auth/storage.js";
import type { CloudCredentials } from "../cloud-auth/types.js";
import { loginBinding, sameBinding, type ConsoleControlBinding } from "./credential.js";
import type { ConsoleRelayLink, RelayAnswer, RelayCall } from "./relay.js";

export const RELAY_NEXT_PATH = "/api/cli/installations/gateway/next";
export const RELAY_ANSWER_PATH = "/api/cli/installations/gateway/answer";
export const RELAY_OFF_PATH = "/api/cli/installations/gateway/off";
export const RELAY_STATE_PATH = "/api/cli/installations/gateway/state";
export const RELAY_ACTIVATE_PATH = "/api/cli/installations/gateway/activate";
/** How long `on` waits for each of its two Console calls (read the generation, activate the next). */
export const RELAY_ACTIVATE_TIMEOUT_MS = 15_000;
/** How long `off` waits for the Console to hear it; it never holds the local switch. */
export const RELAY_OFF_TIMEOUT_MS = 5_000;
const LONG_POLL_SECONDS = 25;

const callSchema = z
  .object({
    id: z.string().min(1).max(200),
    controlId: z.string().min(1).max(200),
    generation: z.number().int().positive(),
    createdAt: z.number(),
    method: z.enum(["GET", "POST"]),
    path: z.string().min(1).max(4096),
    body: z.string().optional(),
    member: z.string().max(200).optional(),
  })
  .strip();

export class LoginRequiredError extends Error {
  constructor() {
    super("No Console login on this installation (`ravi login`)");
    this.name = "LoginRequiredError";
  }
}

/** The Console says this control generation was replaced or ended (410): the relay stops it and never asks again. */
export class ControlEndedError extends Error {
  constructor() {
    super("The Console ended this Console control generation");
    this.name = "ControlEndedError";
  }
}

/** Another `on` activated a newer generation first (409 `CONTROL_SUPERSEDED`): nothing was turned on. */
export class ControlSupersededError extends Error {
  constructor() {
    super("Console control for this installation changed since it was read");
    this.name = "ControlSupersededError";
  }
}

/** The Console answered with an error the caller must not read as success; its code only, never its text. */
export class ConsoleLinkHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
  ) {
    super(`Console relay call failed with HTTP ${status}${code ? ` ${code}` : ""}`);
    this.name = "ConsoleLinkHttpError";
  }
}

async function errorCode(response: Response): Promise<string | null> {
  try {
    const parsed = (await response.json()) as { error?: { code?: unknown } };
    const code = parsed?.error?.code;
    return typeof code === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(code) ? code : null;
  } catch {
    // no-cause: An error body that is not JSON carries no code; the status is what the caller reports.
    return null;
  }
}

/** The current Console login is not the one the owner consented to: nothing is sent. */
export class LoginChangedError extends Error {
  constructor() {
    super("The Console login changed since Console control was turned on");
    this.name = "LoginChangedError";
  }
}

export interface HttpConsoleRelayLinkOptions {
  credentials?: () => CloudCredentials | null;
  fetch?: typeof fetch;
  refresh?: (credentials: CloudCredentials) => Promise<CloudCredentials>;
}

export class HttpConsoleRelayLink implements ConsoleRelayLink {
  private readonly credentials: () => CloudCredentials | null;
  private readonly fetchImpl: typeof fetch;
  private readonly refresh: (credentials: CloudCredentials) => Promise<CloudCredentials>;

  constructor(options: HttpConsoleRelayLinkOptions = {}) {
    this.credentials = options.credentials ?? (() => readCloudCredentials());
    this.fetchImpl = options.fetch ?? fetch;
    this.refresh =
      options.refresh ??
      ((credentials) =>
        refreshCredentialsForStore({
          client: new ConsoleApiClient({ consoleUrl: credentials.consoleUrl }),
          credentials,
          write: writeCloudCredentials,
          delete: deleteCloudCredentials,
        }));
  }

  async next(
    signal: AbortSignal,
    controlId: string,
    generation: number,
    binding: ConsoleControlBinding,
  ): Promise<RelayCall | null> {
    const query = `wait=${LONG_POLL_SECONDS}&control=${encodeURIComponent(controlId)}&generation=${generation}`;
    const response = await this.call("GET", `${RELAY_NEXT_PATH}?${query}`, undefined, binding, signal);
    if (response.status === 204) return null;
    if (response.status === 410) throw new ControlEndedError();
    if (!response.ok) throw new ConsoleLinkHttpError(response.status, await errorCode(response));
    return callSchema.parse(await response.json());
  }

  /** The installation's current generation on the Console (0 when never activated). */
  async state(binding: ConsoleControlBinding, signal: AbortSignal): Promise<number> {
    const response = await this.call("GET", RELAY_STATE_PATH, undefined, binding, signal);
    if (!response.ok) throw new ConsoleLinkHttpError(response.status, await errorCode(response));
    const { generation } = z
      .object({ generation: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) })
      .strip()
      .parse(await response.json());
    return generation;
  }

  /** Activate the next generation from `expected` for this control id. Throws `ControlSupersededError` on 409. */
  async activate(
    controlId: string,
    expected: number,
    binding: ConsoleControlBinding,
    signal: AbortSignal,
  ): Promise<number> {
    const response = await this.call(
      "POST",
      RELAY_ACTIVATE_PATH,
      JSON.stringify({ control: controlId, expected }),
      binding,
      signal,
    );
    if (response.status === 409) {
      const code = await errorCode(response);
      if (code === "CONTROL_SUPERSEDED") throw new ControlSupersededError();
      throw new ConsoleLinkHttpError(409, code);
    }
    if (!response.ok) throw new ConsoleLinkHttpError(response.status, await errorCode(response));
    const { generation } = z
      .object({ generation: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER) })
      .strip()
      .parse(await response.json());
    if (generation !== expected + 1) throw new Error("The Console activated an unexpected generation");
    return generation;
  }

  async answer(id: string, answer: RelayAnswer, binding: ConsoleControlBinding, signal: AbortSignal): Promise<void> {
    const response = await this.call("POST", RELAY_ANSWER_PATH, JSON.stringify({ id, ...answer }), binding, signal);
    if (!response.ok) throw new Error(`Console relay answer failed with HTTP ${response.status}`);
  }

  /** Tell the Console this exact generation ended, so it stops taking calls for it now instead of after the link ages. */
  async off(controlId: string, generation: number, binding: ConsoleControlBinding, signal: AbortSignal): Promise<void> {
    const response = await this.call(
      "POST",
      RELAY_OFF_PATH,
      JSON.stringify({ control: controlId, generation }),
      binding,
      signal,
    );
    if (!response.ok) throw new ConsoleLinkHttpError(response.status, await errorCode(response));
  }

  private async call(
    method: string,
    path: string,
    body: string | undefined,
    binding: ConsoleControlBinding,
    signal: AbortSignal,
  ): Promise<Response> {
    let credentials = this.credentials();
    if (!credentials) throw new LoginRequiredError();
    // Never send under another login (another account, organization, installation or Console), not even a renewal of it.
    const pinned = (current: CloudCredentials): CloudCredentials => {
      if (!sameBinding(loginBinding(current), binding)) throw new LoginChangedError();
      return current;
    };
    pinned(credentials);
    const send = (token: string) =>
      this.fetchImpl(`${credentials!.consoleUrl.replace(/\/+$/, "")}${path}`, {
        method,
        headers: {
          accept: "application/json",
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body,
        signal: AbortSignal.any([signal, AbortSignal.timeout((LONG_POLL_SECONDS + 10) * 1000)]),
        redirect: "error",
      });
    const first = await send(credentials.accessToken);
    if (first.status !== 401) return first;
    // The renewal is shared and may wait on its lock; the caller stops waiting at its own deadline, while the renewal
    // runs on and stores any rotated token for the next caller.
    credentials = pinned(await untilAborted(this.refresh(credentials), signal));
    // The renewal took time: the login selected now must still be the consented one, not only the renewed object.
    const current = this.credentials();
    if (!current) throw new LoginRequiredError();
    pinned(current);
    return send(credentials.accessToken);
  }
}

/** Waits for `work` until `signal` aborts; the work itself is not cancelled and settles on its own. */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  // The caller stopped waiting; the shared work still settles, and its outcome belongs to whoever waits on it next.
  const settleUnwatched = () =>
    work.catch((error: unknown) => {
      // no-cause: Nobody waits on this outcome any more; the renewal records its own result in the login store.
      void error;
    });
  if (signal.aborted) {
    settleUnwatched();
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      settleUnwatched();
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Best effort, after the local switch is already off: true when the Console heard it. Without the network, or under
 * another login, the Console stops on its own when the link ages (`LINK_FRESH_MS` on the Console) and every call queued
 * meanwhile ends without running.
 */
export async function notifyConsoleControlOff(
  controlId: string,
  generation: number,
  binding: ConsoleControlBinding,
  link: Pick<HttpConsoleRelayLink, "off"> = new HttpConsoleRelayLink(),
): Promise<boolean> {
  try {
    await link.off(controlId, generation, binding, AbortSignal.timeout(RELAY_OFF_TIMEOUT_MS));
    return true;
  } catch (error) {
    // no-cause: The local switch is already off; the Console's own deadline covers a notice that did not arrive.
    void error;
    return false;
  }
}
