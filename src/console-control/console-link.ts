/**
 * HTTP link to the Console for the gateway relay, signed in with this installation's own Console login (`ravi login`).
 * Calls, all outbound: wait for the next gateway call, return its answer, and tell the Console control is off. A login that expired is renewed once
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
/** How long `off` waits for the Console to hear it; it never holds the local switch. */
export const RELAY_OFF_TIMEOUT_MS = 5_000;
const LONG_POLL_SECONDS = 25;

const callSchema = z
  .object({
    id: z.string().min(1).max(200),
    controlId: z.string().min(1).max(200),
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

  async next(signal: AbortSignal, controlId: string, binding: ConsoleControlBinding): Promise<RelayCall | null> {
    const query = `wait=${LONG_POLL_SECONDS}&control=${encodeURIComponent(controlId)}`;
    const response = await this.call("GET", `${RELAY_NEXT_PATH}?${query}`, undefined, binding, signal);
    if (response.status === 204) return null;
    if (!response.ok) throw new Error(`Console relay next failed with HTTP ${response.status}`);
    return callSchema.parse(await response.json());
  }

  async answer(id: string, answer: RelayAnswer, binding: ConsoleControlBinding, signal: AbortSignal): Promise<void> {
    const response = await this.call("POST", RELAY_ANSWER_PATH, JSON.stringify({ id, ...answer }), binding, signal);
    if (!response.ok) throw new Error(`Console relay answer failed with HTTP ${response.status}`);
  }

  /** Tell the Console this control generation ended, so it stops taking calls for it now instead of after the link ages. */
  async off(controlId: string, binding: ConsoleControlBinding, signal: AbortSignal): Promise<void> {
    const response = await this.call("POST", RELAY_OFF_PATH, JSON.stringify({ control: controlId }), binding, signal);
    if (!response.ok) throw new Error(`Console relay off failed with HTTP ${response.status}`);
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
    credentials = pinned(await this.refresh(credentials));
    // The renewal took time: the login selected now must still be the consented one, not only the renewed object.
    const current = this.credentials();
    if (!current) throw new LoginRequiredError();
    pinned(current);
    return send(credentials.accessToken);
  }
}

/**
 * Best effort, after the local switch is already off: true when the Console heard it. Without the network, or under
 * another login, the Console stops on its own when the link ages (`LINK_FRESH_MS` on the Console) and every call queued
 * meanwhile ends without running.
 */
export async function notifyConsoleControlOff(
  controlId: string,
  binding: ConsoleControlBinding,
  link: Pick<HttpConsoleRelayLink, "off"> = new HttpConsoleRelayLink(),
): Promise<boolean> {
  try {
    await link.off(controlId, binding, AbortSignal.timeout(RELAY_OFF_TIMEOUT_MS));
    return true;
  } catch (error) {
    // no-cause: The local switch is already off; the Console's own deadline covers a notice that did not arrive.
    void error;
    return false;
  }
}
