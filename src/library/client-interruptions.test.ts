import { describe, expect, it } from "bun:test";
import { ConsoleApiClient } from "../cloud-auth/client.js";
import { FetchTimeoutError } from "../utils/paths.js";
import { isLibraryOfflineError, LibraryClient } from "./client.js";
import { FAKE_CONSOLE_URL, fakeCredentials } from "./test-fixtures.js";

function timingOutClient(kind: "theme" | "widget"): LibraryClient {
  const credentials = fakeCredentials();
  return new LibraryClient({
    client: new ConsoleApiClient({
      consoleUrl: FAKE_CONSOLE_URL,
      fetch: (async () => {
        throw new FetchTimeoutError(30_000);
      }) as unknown as typeof globalThis.fetch,
    }),
    credentials,
    write: () => undefined,
    delete: () => undefined,
    read: () => credentials,
  }).forKind(kind);
}

describe("a wait that ended on a Library request", () => {
  it("says nothing ran for a theme or widget check (a query sent as POST) and counts as offline for the cache", async () => {
    for (const run of [
      () => timingOutClient("theme").checkTheme([]),
      () => timingOutClient("widget").checkWidget([]),
    ]) {
      const error = await run().then(
        () => null,
        (e: unknown) => e,
      );

      expect(error).toMatchObject({ code: "CONSOLE_REQUEST_TIMEOUT", mayHaveRun: false, retryable: true });
      expect(isLibraryOfflineError(error)).toBe(true);
    }
  });

  it("does not count as offline for a write that may have been received", async () => {
    // Pulling replies is a POST that moves the Console's cursor: not a query.
    const error = await timingOutClient("theme")
      .pullReplies()
      .then(
        () => null,
        (e: unknown) => e,
      );

    expect(error).toMatchObject({ code: "CONSOLE_REQUEST_TIMEOUT", mayHaveRun: true });
    expect(isLibraryOfflineError(error)).toBe(false);
  });
});

describe("a wait that ended on the plan of a theme pointer", () => {
  it("says nothing ran for the plan (dryRun) and keeps the real change uncertain", async () => {
    const plan = await timingOutClient("theme")
      .setThemeActive({ ref: "org/acme", dryRun: true } as never)
      .then(
        () => null,
        (e: unknown) => e,
      );
    const apply = await timingOutClient("theme")
      .setThemeActive({ ref: "org/acme", dryRun: false } as never)
      .then(
        () => null,
        (e: unknown) => e,
      );

    expect(plan).toMatchObject({ code: "CONSOLE_REQUEST_TIMEOUT", mayHaveRun: false, retryable: true });
    expect(apply).toMatchObject({ code: "CONSOLE_REQUEST_TIMEOUT", mayHaveRun: true, retryable: false });
  });
});
