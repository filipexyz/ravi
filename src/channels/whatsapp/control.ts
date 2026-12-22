import {
  NATIVE_CHANNEL_DRIVER_PROTOCOL,
  NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
  NativeChannelControlResultSchema,
  type NativeChannelControlHandler,
  type NativeChannelControlRequest,
  type NativeChannelControlResult,
} from "../native/driver.js";
import { nativeChannelControlError } from "../control.js";
import type { WhatsAppPairingSession } from "./pairing.js";
import { WhatsAppTransportError, type PairArgs, type WhatsAppTransport } from "./transport/port.js";

export const WHATSAPP_CONTROL_ACTIONS = [
  "whatsapp.pair.start",
  "whatsapp.pair.poll",
  "whatsapp.pair.cancel",
  "whatsapp.logout",
] as const;
export type WhatsAppControlAction = (typeof WHATSAPP_CONTROL_ACTIONS)[number];

const ACTIONS = new Set<string>(WHATSAPP_CONTROL_ACTIONS);

/** Codes this handler answers itself; the transport's refusals become `TRANSPORT_<CODE>`. */
export const WHATSAPP_CONTROL_ERROR_CODES = {
  alreadyPaired: "ALREADY_PAIRED",
  notPaired: "NOT_PAIRED",
  argsInvalid: "PAIRING_ARGS_INVALID",
} as const;

export interface WhatsAppControlHandlerOptions {
  readonly transport: WhatsAppTransport;
  readonly pairing: WhatsAppPairingSession;
}

/**
 * The `controls` of the native WhatsApp runtime: pairing and logout, asked by the local operator through the runner's
 * control request. Nothing here returns the pairing secret: `poll` answers the window's state and the secret is only in
 * the 0600 file the local CLI reads (`pairing-secret.ts`).
 */
export function createWhatsAppControlHandler(options: WhatsAppControlHandlerOptions): NativeChannelControlHandler {
  return {
    supports: (action) => ACTIONS.has(action),
    async handle(request) {
      try {
        switch (request.action as WhatsAppControlAction) {
          case "whatsapp.pair.start":
            return await startPairing(options, request);
          case "whatsapp.pair.poll":
            return success(request, { ...options.pairing.status() });
          case "whatsapp.pair.cancel":
            return success(request, { ...options.pairing.cancel() });
          case "whatsapp.logout":
            return await logout(options, request);
        }
      } catch (error) {
        if (error instanceof WhatsAppTransportError) return transportFailure(request, error);
        throw error;
      }
      return nativeChannelControlError(request.requestId, "CONTROL_ACTION_UNSUPPORTED");
    },
  };
}

function success(request: NativeChannelControlRequest, result: Record<string, unknown>): NativeChannelControlResult {
  return NativeChannelControlResultSchema.parse({
    protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
    schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
    requestId: request.requestId,
    ok: true,
    result,
    completedAt: new Date().toISOString(),
  });
}

/** The transport's code, upper-snake, without its free-text message (that can name a number or a path). */
function transportFailure(
  request: NativeChannelControlRequest,
  error: WhatsAppTransportError,
): NativeChannelControlResult {
  const code = `TRANSPORT_${error.code.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`.slice(0, 64).replace(/_+$/, "");
  return nativeChannelControlError(request.requestId, code, { retryable: error.retryable });
}

function parsePhone(value: unknown): string | undefined | null {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") return null;
  const digits = value.replace(/[\s+().-]/g, "");
  return /^[0-9]{6,20}$/.test(digits) ? digits : null;
}

async function startPairing(
  options: WhatsAppControlHandlerOptions,
  request: NativeChannelControlRequest,
): Promise<NativeChannelControlResult> {
  const phone = parsePhone(request.args.phone);
  const relink = request.args.relink;
  if (phone === null || (relink !== undefined && typeof relink !== "boolean")) {
    return nativeChannelControlError(request.requestId, WHATSAPP_CONTROL_ERROR_CODES.argsInvalid);
  }
  // A window already open comes back from `pairing.start` as it is (one window per invocation, one `pair` to the sidecar).
  const status = await options.transport.status();
  if (status.paired) {
    if (relink !== true) {
      return nativeChannelControlError(request.requestId, WHATSAPP_CONTROL_ERROR_CODES.alreadyPaired, {
        message: "This account is already paired. Use --relink to unlink it first.",
      });
    }
    await options.transport.logout();
    options.pairing.reset();
  }
  const args: PairArgs = phone === undefined ? { mode: "qr" } : { mode: "code", phone };
  return success(request, { ...(await options.pairing.start(args)) });
}

async function logout(
  options: WhatsAppControlHandlerOptions,
  request: NativeChannelControlRequest,
): Promise<NativeChannelControlResult> {
  const status = await options.transport.status();
  if (!status.paired) return nativeChannelControlError(request.requestId, WHATSAPP_CONTROL_ERROR_CODES.notPaired);
  await options.transport.logout();
  options.pairing.reset();
  return success(request, { state: "logged_out" });
}
