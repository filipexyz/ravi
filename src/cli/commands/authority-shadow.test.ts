import { describe, expect, test } from "bun:test";
import type { getScopeContext } from "../../permissions/scope.js";
import { shadowReaderRefusal } from "./authority.js";

type Scope = ReturnType<typeof getScopeContext>;

const scope = (metadata?: Record<string, unknown>) =>
  (() => (metadata === undefined ? {} : { context: { metadata } })) as unknown as () => Scope;

describe("ravi authority shadow: who may read it", () => {
  test("someone who is not the owner is refused, whatever grant they hold", () => {
    expect(shadowReaderRefusal({ isOwner: () => false, scope: scope() })).toContain("owner only");
  });

  test("the local operator's terminal may read it", () => {
    expect(shadowReaderRefusal({ isOwner: () => true, scope: scope() })).toBeNull();
  });

  test("the owner in a direct message may read it", () => {
    const refusal = shadowReaderRefusal({
      isOwner: () => true,
      scope: scope({ surfacePrincipal: "chat:c-dm" }),
      chatType: () => "dm",
    });
    expect(refusal).toBeNull();
  });

  test("the owner in a group is refused", () => {
    const refusal = shadowReaderRefusal({
      isOwner: () => true,
      scope: scope({ surfacePrincipal: "chat:c-group" }),
      chatType: () => "group",
    });
    expect(refusal).toContain("never in a group");
  });

  test("a context with no chat surface (relay, cron, delegation) is refused", () => {
    expect(shadowReaderRefusal({ isOwner: () => true, scope: scope({}) })).toContain("direct message");
  });

  test("an unknown chat is refused", () => {
    const refusal = shadowReaderRefusal({
      isOwner: () => true,
      scope: scope({ surfacePrincipal: "chat:gone" }),
      chatType: () => null,
    });
    expect(refusal).not.toBeNull();
  });
});
