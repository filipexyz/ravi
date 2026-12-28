import { afterEach, describe, expect, test } from "bun:test";

import {
  defaultEntitlementsService,
  setEntitlementsServiceForTests,
  SELF_HOSTED_PLAN,
} from "@/server/console/entitlements";
import { emitConsoleEvent, setConsoleEventConsumersForTests } from "@/server/console/events";
import {
  CONSOLE_FEATURE_CATALOG,
  getConsoleFeatureAccessForOrganizationRole,
  resolveConsoleFeatureAccess,
} from "@/server/console/feature-access";
import { INSTALLED_CONSUMERS, INSTALLED_DISTRIBUTION, INSTALLED_FEATURES, INSTALLED_SERVICES } from "@/server/console/modules/installed.generated";
import { testRole } from "@/server/console/authorization/test-helpers";

const ALL_FEATURES = CONSOLE_FEATURE_CATALOG.map((definition) => definition.key);
const OSS_FEATURES = ALL_FEATURES.filter(
  (key) =>
    ![
      "console.billing",
      "console.channels",
      "console.cloud_agents",
      "console.event_plane",
      "console.internal_control",
      "console.managed_runtime",
    ].includes(key),
);

afterEach(() => {
  setEntitlementsServiceForTests(null);
  setConsoleEventConsumersForTests(null);
});

describe("default entitlements (no billing module)", () => {
  test("an organization gets every feature of an installed module and none of the others", async () => {
    const service = defaultEntitlementsService(OSS_FEATURES, ALL_FEATURES);
    const { plan, entitlements } = await service.forOrganization("org-1");
    const access = resolveConsoleFeatureAccess({ organizationId: "org-1", plan, role: testRole("owner"), entitlements });
    expect(plan).toBe(SELF_HOSTED_PLAN);
    expect(access.byKey["console.meetings"].available).toBe(true);
    expect(access.byKey["console.knowledge"].available).toBe(true);
    expect(access.byKey["console.billing"].available).toBe(false);
    expect(access.byKey["console.cloud_agents"].available).toBe(false);
  });

  test("Salas is an open module, so an installation without billing has it entitled from the start: on for the owner, and for nobody else until a role is given the access", async () => {
    const manifest = (await import("../../../modules/salas/module.json")).default;
    expect(manifest.distribution).toBe("oss");
    expect(manifest.features).toEqual(["console.salas"]);
    // `OSS_FEATURES` is this file's own list (every feature but six cloud ones), so the next line holds by
    // construction. The line after it is the one that checks the composition generated from the manifests, and it
    // runs only where the generated root is the open one: the "Open distribution" job.
    expect(OSS_FEATURES).toContain("console.salas");
    if (INSTALLED_DISTRIBUTION === "oss") expect(INSTALLED_FEATURES).toContain("console.salas");

    const service = defaultEntitlementsService(OSS_FEATURES, ALL_FEATURES);
    const { plan, entitlements } = await service.forOrganization("org-1");
    expect(entitlements.find((record) => record.key === "console.salas")?.valueJson).toEqual({ enabled: true });
    const access = (role: string) => resolveConsoleFeatureAccess({ organizationId: "org-1", plan, role: testRole(role), entitlements }).byKey["console.salas"];
    // `entitlementRequired` is satisfied by the installation's own entitlement: no person turns it on.
    expect(access("owner")).toMatchObject({ available: true, authorized: true, enabled: true, source: "entitlement" });
    for (const role of ["admin", "developer", "viewer", "billing"]) {
      expect(access(role)).toMatchObject({ available: true, authorized: false, enabled: false, reason: "role_denied" });
    }
    // An installation that does not install the module does not have it.
    const without = defaultEntitlementsService(OSS_FEATURES.filter((key) => key !== "console.salas"), ALL_FEATURES);
    const bare = await without.forOrganization("org-1");
    expect(resolveConsoleFeatureAccess({ organizationId: "org-1", plan: bare.plan, role: testRole("owner"), entitlements: bare.entitlements }).byKey["console.salas"]).toMatchObject({
      available: false,
      enabled: false,
    });
  });

  test("page chat is entitled; the installation switch still decides if it runs", async () => {
    const service = defaultEntitlementsService(OSS_FEATURES, ALL_FEATURES);
    const { entitlements } = await service.forOrganization("org-1");
    expect(entitlements.find((record) => record.key === "console.pages.chat")?.valueJson).toEqual({ enabled: true });
  });

  test("feature access reads plan and entitlements only through the service", async () => {
    setEntitlementsServiceForTests({
      async forOrganization(organizationId) {
        expect(organizationId).toBe("org-9");
        return { plan: "enterprise", entitlements: [{ key: "console.meetings", valueJson: { enabled: false } }] };
      },
      async plansForOrganizations() {
        throw new Error("not used");
      },
      async valueFor() {
        throw new Error("not used");
      },
    });
    const access = await getConsoleFeatureAccessForOrganizationRole({ organizationId: "org-9", role: testRole("owner") });
    expect(access.plan).toBe("enterprise");
    expect(access.byKey["console.meetings"].available).toBe(false);
    expect(access.byKey["console.meetings"].reason).toBe("entitlement_disabled");
  });

  test("one entitlement value: installed features are enabled, unknown keys have none", async () => {
    const service = defaultEntitlementsService(OSS_FEATURES, ALL_FEATURES);
    expect(await service.valueFor("org-1", "console.meetings")).toEqual({ enabled: true });
    expect(await service.valueFor("org-1", "console.billing")).toEqual({ enabled: false });
    expect(await service.valueFor("org-1", "console.not_a_feature")).toBeNull();
  });

  test("organization listings get a plan for every id", async () => {
    const plans = await defaultEntitlementsService(OSS_FEATURES, ALL_FEATURES).plansForOrganizations(["a", "b"]);
    expect([...plans]).toEqual([
      ["a", SELF_HOSTED_PLAN],
      ["b", SELF_HOSTED_PLAN],
    ]);
  });
});

describe("module events", () => {
  test("an event with no consumer is dropped", async () => {
    setConsoleEventConsumersForTests({});
    await expect(emitConsoleEvent("organization.created", { organizationId: "org-1", source: "auth-sync" })).resolves.toBeUndefined();
  });

  test("consumers run in order and a failing consumer fails the emitter", async () => {
    const calls: string[] = [];
    setConsoleEventConsumersForTests({
      "organization.created": [
        async ({ organizationId }) => {
          calls.push(`first:${organizationId}`);
        },
        async () => {
          throw new Error("consumer failed");
        },
      ],
    });
    await expect(emitConsoleEvent("organization.created", { organizationId: "org-2", source: "auth-sync" })).rejects.toThrow("consumer failed");
    expect(calls).toEqual(["first:org-2"]);
  });
});

describe("composition root", () => {
  test("cloud (committed): billing implements entitlements and opens the account of a new organization", () => {
    if (INSTALLED_DISTRIBUTION !== "cloud") return;
    expect(INSTALLED_SERVICES["core/entitlements"]).toBeDefined();
    expect(INSTALLED_CONSUMERS["organization.created"]?.length).toBe(1);
  });

  test("oss (the open build): no billing, so the default entitlements answer and new organizations open no account", () => {
    if (INSTALLED_DISTRIBUTION !== "oss") return;
    expect(INSTALLED_SERVICES["core/entitlements"]).toBeUndefined();
    expect(INSTALLED_CONSUMERS["organization.created"]).toBeUndefined();
  });
});
