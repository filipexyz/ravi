// The golden of what a derived context inherits from its parent and which live contexts a revoked contact grant or a
// narrowed permission profile takes with it, taken from the code as it is (PR 1b-2 of the permission source) and kept
// byte for byte by the change that moves those rules behind the source. A byte of difference is a context that now
// keeps, loses or revokes authority it did not before: stop and read it, never edit the fixture to fit.
//
// Regenerate (only for an intended, reviewed change of the rule itself): UPDATE_GOLDEN=1 bun test <this file>.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dbCreateAgent, dbGetContext, type ContextCapability } from "../router/router-db.js";
import {
  cleanupIsolatedRaviState,
  clearInheritedRuntimeContextEnv,
  createIsolatedRaviState,
} from "../test/ravi-state.js";
import { inheritedTurnLimits } from "../permissions/source/lineage.js";
import {
  createRuntimeContext,
  revokeLiveRuntimeContextsForContactGrant,
  revokeLiveRuntimeContextsForPermissionProfile,
} from "./context-registry.js";

const GOLDEN_PATH = join(import.meta.dir, "fixtures", "context-lineage.golden.json");
const AGENT = "lineage-golden-agent";

let stateDir: string | null = null;
let restoreEnv: (() => void) | null = null;

const cap = (permission: string, objectType: string, objectId: string, source?: string): ContextCapability => ({
  permission,
  objectType,
  objectId,
  ...(source ? { source } : {}),
});

function issue(id: string, metadata: Record<string, unknown>, capabilities: ContextCapability[] = []) {
  return createRuntimeContext({
    contextId: id,
    kind: "turn-runtime",
    agentId: AGENT,
    capabilities,
    metadata,
    ttlMs: 60_000,
  });
}

describe("what a derived context inherits and what a revoked grant takes with it (golden)", () => {
  beforeEach(async () => {
    restoreEnv = clearInheritedRuntimeContextEnv();
    stateDir = await createIsolatedRaviState("ravi-context-lineage-golden-");
    dbCreateAgent({ id: AGENT, cwd: "/tmp/lineage-golden-agent" });
  });
  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
    restoreEnv?.();
    restoreEnv = null;
  });

  it("matches the golden", () => {
    const results: Record<string, unknown> = {};

    // What a child carries of its parent's limits.
    const denies = [
      cap("deny_admin", "system", "*"),
      cap("deny_execute", "executable", "*"),
      cap("read", "task", "t1"),
    ];
    const parents: Record<string, { capabilities: ContextCapability[]; metadata?: Record<string, unknown> }> = {
      plain: { capabilities: [], metadata: {} },
      "no-metadata": { capabilities: [] },
      "only-denies": { capabilities: denies, metadata: {} },
      withheld: { capabilities: [], metadata: { actorBreakGlassWithheld: ["admin:system:*"] } },
      "relay-narrowing": { capabilities: [], metadata: { relayNarrowing: true } },
      "relay-unrestricted": { capabilities: [], metadata: { relayNarrowing: true, relayCallerUnrestricted: true } },
      "overlay-chat": { capabilities: [], metadata: { userOverlayChat: "chat:one", userOverlay: "active" } },
      "user-overlay-mode": { capabilities: [], metadata: { actorAuthorizationMode: "user-overlay" } },
      "other-mode": { capabilities: [], metadata: { actorAuthorizationMode: "console-bridge" } },
      "undefined-values": {
        capabilities: [],
        metadata: { actorBreakGlassWithheld: undefined, relayNarrowing: undefined },
      },
      "everything-held": {
        capabilities: denies,
        metadata: {
          actorBreakGlassWithheld: ["admin:system:*", "execute:executable:*"],
          relayNarrowing: true,
          relayCallerUnrestricted: true,
          userOverlayChat: "chat:one",
          actorAuthorizationMode: "user-overlay",
          ownerAuthority: "contact:c1",
          userOverlayContact: "contact:c1",
        },
      },
    };
    results.inheritedTurnLimits = Object.fromEntries(
      Object.entries(parents).map(([name, parent]) => [name, inheritedTurnLimits(parent)]),
    );

    // A revoked contact grant: which live contexts it takes with it (the roots; the rest follow by cascade).
    const grant = "permission-image@chat:ch1";
    issue("ctx_chat_turn", { actorPrincipal: "contact:c1", userOverlayGrants: [grant] });
    issue("ctx_chat_child", {
      actorPrincipal: "contact:c1",
      userOverlayGrants: [grant],
      parentContextId: "ctx_chat_turn",
    });
    issue("ctx_cron_run", {
      actorPrincipal: "automation:cron:job1",
      userOverlayContact: "contact:c1",
      userOverlayGrants: [grant],
    });
    issue("ctx_other_contact", { actorPrincipal: "contact:c2", userOverlayGrants: [grant] });
    issue("ctx_other_grant", { actorPrincipal: "contact:c1", userOverlayGrants: ["permission-other@chat:ch1"] });
    issue("ctx_grants_not_array", { actorPrincipal: "contact:c1", userOverlayGrants: grant });
    issue("ctx_no_grants", { actorPrincipal: "contact:c1" });
    const grantRevoked = revokeLiveRuntimeContextsForContactGrant("c1", grant, { reason: "golden" });
    results.contactGrantRevocation = {
      roots: grantRevoked.map((r) => r.context.contextId).sort(),
      cascaded: grantRevoked.flatMap((r) => r.cascaded.map((c) => c.contextId)).sort(),
      revokedAfter: Object.fromEntries(
        [
          "ctx_chat_turn",
          "ctx_chat_child",
          "ctx_cron_run",
          "ctx_other_contact",
          "ctx_other_grant",
          "ctx_grants_not_array",
          "ctx_no_grants",
        ].map((id) => [id, typeof dbGetContext(id)?.revokedAt === "number"]),
      ),
    };

    // A narrowed permission profile: every live context that rests on it, and what rests on those.
    const profile = "permission-image";
    issue("ctx_p_overlay_grant", { userOverlayGrants: [`${profile}@chat:ch1`] });
    issue("ctx_p_similar_name", { userOverlayGrants: [`${profile}x@chat:ch1`] });
    issue("ctx_p_by_tag", {}, [cap("mutate", "image", "generate", `contact-policy:contact:c1:tag:${profile}`)]);
    issue("ctx_p_by_chat_profile", {}, [
      cap("mutate", "image", "generate", `contact-policy:contact:c1:chat:ch1:profile:${profile}`),
    ]);
    issue("ctx_p_other_tag", {}, [
      cap("mutate", "image", "generate", "contact-policy:contact:c1:tag:permission-other"),
    ]);
    issue("ctx_p_child_of_tag", { parentContextId: "ctx_p_by_tag" });
    issue("ctx_p_relay_of_overlay", {
      relayNarrowing: true,
      turnOrigin: { callerContextId: "ctx_p_overlay_grant" },
    });
    issue("ctx_p_not_a_relay", { turnOrigin: { callerContextId: "ctx_p_overlay_grant" } });
    issue("ctx_p_relay_narrowing_false", {
      relayNarrowing: false,
      turnOrigin: { callerContextId: "ctx_p_overlay_grant" },
    });
    issue("ctx_p_projection_of_chat_profile", { actorProjection: { sourceContextId: "ctx_p_by_chat_profile" } });
    issue("ctx_p_grandchild", { parentContextId: "ctx_p_relay_of_overlay" });
    issue("ctx_p_unrelated", {});
    const profileRevoked = revokeLiveRuntimeContextsForPermissionProfile(profile);
    const names = [
      "ctx_p_overlay_grant",
      "ctx_p_similar_name",
      "ctx_p_by_tag",
      "ctx_p_by_chat_profile",
      "ctx_p_other_tag",
      "ctx_p_child_of_tag",
      "ctx_p_relay_of_overlay",
      "ctx_p_not_a_relay",
      "ctx_p_relay_narrowing_false",
      "ctx_p_projection_of_chat_profile",
      "ctx_p_grandchild",
      "ctx_p_unrelated",
    ];
    results.permissionProfileRevocation = {
      roots: profileRevoked.map((r) => r.context.contextId).sort(),
      cascaded: profileRevoked.flatMap((r) => r.cascaded.map((c) => c.contextId)).sort(),
      markedAsWithdrawn: Object.fromEntries(
        names.map((id) => [id, typeof dbGetContext(id)?.metadata?.permissionProfileRevokedAt === "number"]),
      ),
      revokedAfter: Object.fromEntries(names.map((id) => [id, typeof dbGetContext(id)?.revokedAt === "number"])),
    };

    const text = `${JSON.stringify(results, null, 1)}\n`;
    if (process.env.UPDATE_GOLDEN === "1") {
      writeFileSync(GOLDEN_PATH, text);
      return;
    }
    expect(existsSync(GOLDEN_PATH)).toBe(true);
    expect(text).toBe(readFileSync(GOLDEN_PATH, "utf8"));
  });
});
