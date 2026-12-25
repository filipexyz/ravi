import { describe, expect, test } from "bun:test";
import { checkRoomFromRef } from "@/server/console/pages/connectors/host";
import type { CheckRefBody } from "./protocol";

const ref: CheckRefBody = { entryId: "ravi.salas.rooms.enter", purpose: "action", sessionId: "s", userId: "u",
  host: "site.example.test", tokenHash: "h", initialReleaseId: "r", organizationId: "o", projectId: "p",
  pageSiteId: "site", requestId: "q", exp: Date.now() + 60_000 };
const scope = { organizationId: "o", projectId: "p", pageSiteId: "site", pagesSessionId: "s", userId: "u",
  requestId: "q", runId: null };

// Refusals that must happen before any database read (no deps are wired, so a read would throw).
describe("checkRoomFromRef", () => {
  test("refuses a scope outside the sealed reference", async () => {
    for (const field of ["organizationId", "projectId", "pageSiteId", "pagesSessionId", "userId", "requestId"] as const) {
      expect(await checkRoomFromRef(ref, { ...scope, [field]: "other" })).toBeNull();
    }
  });

  test("refuses an entry that is not a live room action", async () => {
    expect(await checkRoomFromRef({ ...ref, entryId: "ravi.salas.rooms.request" as never }, scope)).toBeNull();
  });
});
