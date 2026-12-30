import { createGatewayHandlerContext, handleGatewayRequest } from "../sdk/gateway/server.js";
import { HttpConsoleRelayLink } from "./console-link.js";
import { ConsoleGatewayRelay } from "./relay.js";

/** Start the outbound relay in the daemon. It stays idle (and never contacts the Console) while control is off. */
export function startConsoleRelay(log: (event: string, data: Record<string, unknown>) => void): {
  stop(): Promise<void>;
} {
  const gateway = createGatewayHandlerContext();
  const relay = new ConsoleGatewayRelay(
    new HttpConsoleRelayLink(),
    async (request) =>
      (await handleGatewayRequest(request, gateway)) ??
      new Response(JSON.stringify({ success: false, error: { code: "NOT_FOUND" } }), { status: 404 }),
    (pathname) => gateway.table.byPath.get(pathname),
    undefined,
    log,
  );
  const abort = new AbortController();
  const loop = relay.runForever(abort.signal);
  return {
    async stop() {
      abort.abort();
      await loop;
    },
  };
}
