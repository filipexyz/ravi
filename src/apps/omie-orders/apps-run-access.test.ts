// The Omie host is reached through `apps run`, and the child context it gets carries the access form its manifest
// declares (`omieDelegation` takes the first form of OMIE_APP_ACCESS the manifest ceiling holds). A child never holds
// more than its caller. The packaged manifest used to declare only `execute:group:apps`, the wide form the router never
// passes on: a caller granted the minimal `mutate:apps:run` could not receive that delegation, so the minimal grant
// never worked and only the wide one did. The manifest now declares the narrow form.
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ContextCapability } from "../../router/router-db.js";
import { canWithCapabilities } from "../../permissions/capability-snapshot.js";
import { APPS_RUN_ACCESS_FORMS } from "../router.js";
import { omieDelegation } from "./delegation.js";
import { OMIE_APP_ACCESS } from "./scope.js";
import { SCOPE } from "./test-scope.js";

const NARROW: readonly string[] = APPS_RUN_ACCESS_FORMS;
const parse = (value: string): ContextCapability => {
  const [permission = "", objectType = "", ...rest] = value.split(":");
  return { permission, objectType, objectId: rest.join(":") };
};
const callerHolds = (caller: string[], wanted: string[]) =>
  wanted.every((value) => {
    const cap = parse(value);
    return canWithCapabilities(caller.map(parse), cap.permission, cap.objectType, cap.objectId);
  });
const rest = [
  "use:app:omie-orders",
  "read:omie:produtos.pedido.ListarPedidos",
  "use:credential:omie:example-orders",
  "execute:omie:produtos/pedido:ListarPedidos",
  "use:credential:slack:example-slack-connection",
  "execute:slack:conversations.members",
];

describe("the Omie manifest asks for apps run in a form a minimal grant satisfies", () => {
  it("prepare-client declares a narrow form and no wide one", () => {
    const script = readFileSync(join(import.meta.dir, "../../../integrations/omie-orders/prepare-client.py"), "utf8");
    const line = script.split("\n").find((text) => text.startsWith("required=["));
    expect(line).toBeDefined();
    const declared = OMIE_APP_ACCESS.filter((form) => line!.includes(`'${form}'`));
    expect(declared.length).toBeGreaterThan(0);
    expect(declared.every((form) => NARROW.includes(form))).toBe(true);
  });

  it("the delegation prefers the narrow form when the manifest holds it", () => {
    expect(NARROW).toContain(OMIE_APP_ACCESS[0]);
    const selected = omieDelegation("omie-orders.list", undefined, [], ["mutate:apps:run", ...rest], SCOPE);
    expect(selected).toContain("mutate:apps:run");
    expect(selected).not.toContain("execute:group:apps");
  });

  it("a caller granted only mutate:apps:run covers the new delegation, not the old one", () => {
    const caller = ["mutate:apps:run", ...rest];
    const now = omieDelegation("omie-orders.list", undefined, [], ["mutate:apps:run", ...rest], SCOPE);
    const before = omieDelegation("omie-orders.list", undefined, [], ["execute:group:apps", ...rest], SCOPE);
    expect(callerHolds(caller, now)).toBe(true);
    expect(callerHolds(caller, before)).toBe(false);
  });
});
