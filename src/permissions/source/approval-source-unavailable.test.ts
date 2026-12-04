// A failed read of the permission source is NEVER a yes (invariant I6), and a gate that can only OPEN something stays shut on
// it. These are the places that decide who may approve (PR 1e-2): with a source that cannot answer, nobody is a grantor, nobody
// holds admin, and a set covers nothing. The golden next to this file proves the answers while the source works.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { actorCanGrantRequestedPermission } from "../../approval/grantor.js";
import { APPROVAL_TEST_SLACK_OWNER_PHONE, seedApprovalContact } from "../../approval/test-support.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { capabilitySetCovers } from "../delegation.js";
import { contactHoldsAdmin } from "../grant-requests/service.js";
import { setSnapshotPermissionSourceForTests } from "./local-snapshot.js";
import { PermissionSourceError, type PermissionSource } from "./types.js";

let stateDir: string | null = null;

const unavailableSource: PermissionSource = {
  kind: "local",
  ownerPresence: () => {
    throw new PermissionSourceError("AUTHORITY_UNAVAILABLE", "the document could not be read");
  },
  decide: (() => {
    throw new PermissionSourceError("AUTHORITY_UNAVAILABLE", "the document could not be read");
  }) as PermissionSource["decide"],
  status: () => {
    throw new PermissionSourceError("AUTHORITY_UNAVAILABLE", "the document could not be read");
  },
};

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-approval-unavailable-");
});

afterEach(async () => {
  setSnapshotPermissionSourceForTests(null);
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

describe("approval decisions when the permission source cannot answer", () => {
  it("the same admin is a grantor while the source works and is not one when it fails", () => {
    const admin = seedApprovalContact({
      phone: APPROVAL_TEST_SLACK_OWNER_PHONE,
      name: "Admin",
      tags: ["permission.admin"],
    });
    const ask = { channel: "whatsapp", senderId: APPROVAL_TEST_SLACK_OWNER_PHONE };

    expect(actorCanGrantRequestedPermission(ask)).toMatchObject({ allowed: true, reason: "authorized_grantor" });
    expect(contactHoldsAdmin(admin.id)).toBe(true);
    expect(
      capabilitySetCovers(
        [{ permission: "admin", objectType: "system", objectId: "*", source: "t" }],
        [{ permission: "use", objectType: "tool", objectId: "Read", source: "t" }],
      ),
    ).toBe(true);

    setSnapshotPermissionSourceForTests(unavailableSource);

    expect(actorCanGrantRequestedPermission(ask)).toMatchObject({
      allowed: false,
      reason: "unauthorized_grantor",
      subjectId: admin.id,
    });
    expect(contactHoldsAdmin(admin.id)).toBe(false);
    expect(
      capabilitySetCovers(
        [{ permission: "admin", objectType: "system", objectId: "*", source: "t" }],
        [{ permission: "use", objectType: "tool", objectId: "Read", source: "t" }],
      ),
    ).toBe(false);
  });
});
