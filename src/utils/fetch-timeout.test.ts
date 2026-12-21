import { afterEach, describe, expect, it } from "bun:test";
import { serve } from "bun";
import { FetchTimeoutError, fetchWithTimeout, isFetchTimeoutError } from "./paths.js";

const servers: Array<{ stop: (force?: boolean) => unknown }> = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true);
});

function slowServer(delayMs: number): string {
  const server = serve({
    port: 0,
    async fetch() {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return new Response("late");
    },
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}/`;
}

describe("fetchWithTimeout", () => {
  it("rejects with a FetchTimeoutError that names the local deadline when the server is slower", async () => {
    const error = await fetchWithTimeout(slowServer(400), {}, 100).then(
      () => null,
      (e: unknown) => e,
    );

    expect(isFetchTimeoutError(error)).toBe(true);
    expect(error).toBeInstanceOf(FetchTimeoutError);
    expect((error as FetchTimeoutError).timeoutMs).toBe(100);
    expect((error as Error).name).toBe("TimeoutError");
  });

  it("returns the response when the server answers inside the deadline", async () => {
    const response = await fetchWithTimeout(slowServer(0), {}, 2_000);

    expect(await response.text()).toBe("late");
  });

  it("passes a caller abort through as an abort, never as a timeout", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);

    const error = await fetchWithTimeout(slowServer(400), { signal: controller.signal }, 5_000).then(
      () => null,
      (e: unknown) => e,
    );

    expect(isFetchTimeoutError(error)).toBe(false);
    expect((error as Error).name).toBe("AbortError");
  });

  it("does not send a request when the caller signal is already aborted", async () => {
    let hits = 0;
    const server = serve({
      port: 0,
      fetch() {
        hits += 1;
        return new Response("x");
      },
    });
    servers.push(server);
    const controller = new AbortController();
    controller.abort();

    const error = await fetchWithTimeout(`http://127.0.0.1:${server.port}/`, { signal: controller.signal }, 1_000).then(
      () => null,
      (e: unknown) => e,
    );

    expect(isFetchTimeoutError(error)).toBe(false);
    expect(hits).toBe(0);
  });
});
