import { describe, expect, it } from "bun:test";
import { assertHeldTurnMayPublishArtifact } from "./artifact-publish.js";

const held = (sessionKey: string) => ({
  sessionKey,
  capabilities: [
    { permission: "use", objectType: "tool", objectId: "Read" },
    { permission: "deny_execute", objectType: "executable", objectId: "*" },
  ],
});
const operator = {
  sessionKey: "agent:main:main",
  capabilities: [{ permission: "admin", objectType: "system", objectId: "*" }],
};

describe("a held turn publishes only the artifacts of its own session", () => {
  it("refuses another session's artifact, and an artifact with no session", () => {
    expect(() =>
      assertHeldTurnMayPublishArtifact({ id: "art_a_1", sessionKey: "agent:x:other" }, held("agent:x:mine")),
    ).toThrow(/not made by this session/);
    expect(() => assertHeldTurnMayPublishArtifact({ id: "art_a_2" }, held("agent:x:mine"))).toThrow(
      /not made by this session/,
    );
  });

  it("allows its own session's artifact", () => {
    expect(() =>
      assertHeldTurnMayPublishArtifact({ id: "art_a_3", sessionKey: "agent:x:mine" }, held("agent:x:mine")),
    ).not.toThrow();
  });

  it("does not narrow the operator or a call with no runtime context", () => {
    expect(() =>
      assertHeldTurnMayPublishArtifact({ id: "art_a_4", sessionKey: "agent:x:other" }, operator as never),
    ).not.toThrow();
    expect(() => assertHeldTurnMayPublishArtifact({ id: "art_a_5" }, undefined)).not.toThrow();
  });
});
