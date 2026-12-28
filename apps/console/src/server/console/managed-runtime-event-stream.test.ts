import { describe, expect, test } from "bun:test";

import {
  createManagedRuntimeEventStream,
  encodeManagedRuntimeStreamEvent,
  managedRuntimeEventCursor,
} from "./managed-runtime-event-stream";

describe("managed runtime event stream", () => {
  test("prefers a valid Last-Event-ID and rejects invalid cursors", () => {
    expect(
      managedRuntimeEventCursor({ after: "4", lastEventId: "8" }),
    ).toBe(8);
    expect(
      managedRuntimeEventCursor({ after: "-1", lastEventId: null }),
    ).toBe(0);
    expect(
      managedRuntimeEventCursor({ after: "wat", lastEventId: null }),
    ).toBe(0);
  });

  test("encodes resumable SSE events without exposing transport metadata", () => {
    const encoded = new TextDecoder().decode(
      encodeManagedRuntimeStreamEvent({
        id: "event-1",
        sequence: 7,
        eventType: "assistant.message",
        payload: { text: "done" },
      }),
    );

    expect(encoded).toContain("id: 7\n");
    expect(encoded).toContain("event: session\n");
    expect(encoded).toContain('"text":"done"');
  });

  test("delivers the initial page, polls from its cursor, and skips duplicates", async () => {
    const calls: number[] = [];
    const stream = createManagedRuntimeEventStream({
      initialPage: {
        items: [{ id: "one", sequence: 1 }],
        nextSequence: 1,
      },
      initialSequence: 0,
      loadEvents: async (afterSequence) => {
        calls.push(afterSequence);
        return {
          items: [
            { id: "duplicate", sequence: 1 },
            { id: "two", sequence: 2 },
          ],
          nextSequence: 2,
        };
      },
      pollIntervalMs: 1,
      streamWindowMs: 3,
    });
    const output = await new Response(stream).text();

    expect(output.match(/event: session/g)?.length).toBe(2);
    expect(output).toContain("id: 1");
    expect(output).toContain("id: 2");
    expect(calls[0]).toBe(1);
  });
});
