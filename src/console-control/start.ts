import { createGatewayHandlerContext, handleGatewayRequest } from "../sdk/gateway/server.js";
import { HttpConsoleRelayLink } from "./console-link.js";
import { ConsoleGatewayRelay } from "./relay.js";

/** Below the daemon's 15 s shutdown budget. */
const RELAY_STOP_LIMIT_MS = 5_000;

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
      // A call in flight may hold the loop; the daemon's own shutdown budget must still reach the bot.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), RELAY_STOP_LIMIT_MS);
      });
      const outcome = await Promise.race([loop.then(() => "stopped" as const), limit]);
      clearTimeout(timer);
      if (outcome === "timeout") throw new Error("Console relay did not stop in time; a call may still be in flight");
    },
  };
}
