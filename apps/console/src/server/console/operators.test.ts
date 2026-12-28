import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { ConsoleApiError } from "@/server/console/api-error";
import { INSTALLED_DISTRIBUTION, INSTALLED_SERVICES } from "@/server/console/modules/installed.generated";
import {
  NO_PLATFORM_OPERATORS,
  assertPlatformOperator,
  isConsoleManageBugsPath,
  isPlatformOperator,
  platformOperatorPageOutcome,
  platformOperatorsService,
  setPlatformOperatorsServiceForTests,
  type OperatorIdentity,
  type PlatformOperatorsService,
} from "@/server/console/operators";

afterEach(() => setPlatformOperatorsServiceForTests(null));

const identity: OperatorIdentity = { email: "pessoa-25@example.test", provider: "workos", providerUserId: "user_01", rawProfile: { metadata: { a: 1 } } };

describe("core/platform-operators default (a distribution without the platform module)", () => {
  // The repository's committed composition root is the cloud one, so the default is installed explicitly.
  beforeEach(() => setPlatformOperatorsServiceForTests(NO_PLATFORM_OPERATORS));

  test("nobody is an operator, and the guard says forbidden without naming anyone", async () => {
    expect(await isPlatformOperator({ id: "user-1" })).toBe(false);
    const error = await assertPlatformOperator({ id: "user-1" }).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ConsoleApiError);
    expect((error as ConsoleApiError).status).toBe(403);
    expect((error as ConsoleApiError).payload).toEqual({ error: "forbidden" });
  });

  test("sign-in adds nothing to the identity, reports it resolved, and mirrors nothing", async () => {
    const enriched = await NO_PLATFORM_OPERATORS.enrichIdentity(identity);
    expect(enriched.identity).toBe(identity);
    expect(enriched.operatorMetadataResolved).toBe(true);
    await expect(NO_PLATFORM_OPERATORS.mirror({ identity, user: { id: "user-1", primaryEmail: identity.email } })).resolves.toBeUndefined();
  });
});

describe("core/platform-operators with an implementation installed", () => {
  const operators = (ids: string[]): PlatformOperatorsService => ({
    async enrichIdentity(value) {
      return { identity: { ...value, rawProfile: { ...value.rawProfile, enriched: true } }, operatorMetadataResolved: false };
    },
    async mirror() {},
    async isOperator(user) {
      return ids.includes(user.id);
    },
  });

  test("the installed service answers, and the guard lets an operator through", async () => {
    setPlatformOperatorsServiceForTests(operators(["op-1"]));
    expect(platformOperatorsService()).not.toBe(NO_PLATFORM_OPERATORS);
    expect(await isPlatformOperator({ id: "op-1" })).toBe(true);
    await expect(assertPlatformOperator({ id: "op-1" })).resolves.toBeUndefined();
    await expect(assertPlatformOperator({ id: "someone" })).rejects.toBeInstanceOf(ConsoleApiError);
    const enriched = await platformOperatorsService().enrichIdentity(identity);
    expect(enriched.identity.rawProfile).toEqual({ metadata: { a: 1 }, enriched: true });
    expect(enriched.operatorMetadataResolved).toBe(false);
  });

  test("the composition root decides: the cloud root installs a service, the open root leaves the default", () => {
    // Runs with the cloud root in the Checks job and with the oss root in the Open distribution job. Without an override,
    // the service is the installed one, or the default where none is installed.
    const installed = INSTALLED_SERVICES["core/platform-operators"];
    if (INSTALLED_DISTRIBUTION === "cloud") expect(installed).toBeDefined();
    else expect(installed).toBeUndefined();
    expect(platformOperatorsService()).toBe(installed ?? NO_PLATFORM_OPERATORS);
  });

  test("resetting a test override goes back to the distribution's service", () => {
    const installed = INSTALLED_SERVICES["core/platform-operators"] ?? NO_PLATFORM_OPERATORS;
    setPlatformOperatorsServiceForTests(operators([]));
    expect(platformOperatorsService()).not.toBe(installed);
    setPlatformOperatorsServiceForTests(null);
    expect(platformOperatorsService()).toBe(installed);
  });
});

describe("manage page operator gate", () => {
  test("404s when the Ravi platform-operator mirror is missing", () => {
    expect(platformOperatorPageOutcome(false)).toBe("not_found");
  });

  test("renders when the Ravi platform-operator mirror is present", () => {
    expect(platformOperatorPageOutcome(true)).toBe("ok");
  });
});

describe("manage bugs path", () => {
  test("treats manage and admin bug segments as the platform-operator BFF", () => {
    expect(isConsoleManageBugsPath(["manage", "bugs"])).toBe(true);
    expect(isConsoleManageBugsPath(["manage", "bugs", "id", "status"])).toBe(true);
    expect(isConsoleManageBugsPath(["manage", "bugs", "id"])).toBe(true);
    expect(isConsoleManageBugsPath(["admin", "bugs", "id"])).toBe(true);
    expect(isConsoleManageBugsPath(["admin", "bugs"])).toBe(true);
    expect(isConsoleManageBugsPath(["bugs"])).toBe(false);
    expect(isConsoleManageBugsPath(["bugs", "id"])).toBe(false);
    expect(isConsoleManageBugsPath(["admin", "orgs"])).toBe(false);
  });
});

describe("platform-operator API denial", () => {
  test("uses a forbidden envelope that does not mention other reporters", () => {
    const error = new ConsoleApiError(403, { error: "forbidden" });
    expect(error.status).toBe(403);
    expect(error.payload.error).toBe("forbidden");
    expect(JSON.stringify(error.payload)).not.toContain("reporter");
  });
});
