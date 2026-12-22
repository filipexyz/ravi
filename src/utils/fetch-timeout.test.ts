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

  for (const status of [204, 304, 205] as const) {
    it(`returns a ${status} (a status without a body) as it came, with its headers`, async () => {
      const server = serve({
        port: 0,
        fetch: () => new Response(null, { status, headers: { etag: '"v1"' } }),
      });
      servers.push(server);

      const response = await fetchWithTimeout(`http://127.0.0.1:${server.port}/`, {}, 2_000);

      expect(response.status).toBe(status);
      expect(response.headers.get("etag")).toBe('"v1"');
      expect(await response.text()).toBe("");
    });
  }

  it("keeps the status, headers and body of an ordinary answer", async () => {
    const server = serve({
      port: 0,
      fetch: () => new Response("hello", { status: 201, statusText: "Made", headers: { "x-k": "v" } }),
    });
    servers.push(server);

    const response = await fetchWithTimeout(`http://127.0.0.1:${server.port}/`, {}, 2_000);

    expect(response.status).toBe(201);
    expect(response.headers.get("x-k")).toBe("v");
    expect(await response.text()).toBe("hello");
  });

  function trickleServer(chunks: number, gapMs: number): string {
    const server = serve({
      port: 0,
      fetch() {
        const encoder = new TextEncoder();
        return new Response(
          new ReadableStream({
            async start(controller) {
              for (let i = 0; i < chunks; i += 1) {
                controller.enqueue(encoder.encode(`chunk-${i};`));
                await new Promise((resolve) => setTimeout(resolve, gapMs));
              }
              controller.close();
            },
          }),
        );
      },
    });
    servers.push(server);
    return `http://127.0.0.1:${server.port}/`;
  }

  it("a body that keeps arriving but is slower than the deadline in total fails in the default (total) mode", async () => {
    // 8 chunks, 100 ms apart: ~800 ms in all, against a 300 ms deadline for the whole exchange.
    const response = await fetchWithTimeout(trickleServer(8, 100), {}, 300);

    const error = await response.text().then(
      () => null,
      (e: unknown) => e,
    );

    expect(isFetchTimeoutError(error)).toBe(true);
  });

  it("the same body is delivered whole in idle mode (a download that keeps arriving never times out)", async () => {
    const response = await fetchWithTimeout(trickleServer(8, 100), {}, 300, "idle");

    expect(await response.text()).toBe("chunk-0;chunk-1;chunk-2;chunk-3;chunk-4;chunk-5;chunk-6;chunk-7;");
  });

  it("a body that stalls ends in idle mode too, one deadline after its last chunk", async () => {
    const response = await fetchWithTimeout(trickleServer(2, 2_000), {}, 300, "idle");
    const started = Date.now();

    const error = await response.text().then(
      () => null,
      (e: unknown) => e,
    );

    expect(isFetchTimeoutError(error)).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_500);
  });
});
