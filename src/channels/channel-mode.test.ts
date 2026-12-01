import { describe, expect, it } from "bun:test";
import type { ChannelConfig } from "../router/router-db.js";
import {
  assertModeTransitionAllowed,
  isChannelMode,
  parseChannelMode,
  registerShadowVerdictLookup,
} from "./channel-mode.js";
import { defaultChannelModeFor, isNativeOnlyProvider } from "./native-only.js";

function channel(mode: ChannelConfig["mode"]): ChannelConfig {
  return { name: "luis", provider: "whatsapp", enabled: true, mode, createdAt: 1, updatedAt: 1 };
}

describe("channel mode", () => {
  it("accepts exactly active and shadow", () => {
    expect(isChannelMode("active")).toBe(true);
    expect(isChannelMode("shadow")).toBe(true);
    expect(isChannelMode("paused")).toBe(false);
    expect(isChannelMode("")).toBe(false);
  });

  it("parses an operator value case-insensitively and names the valid values on error", () => {
    expect(parseChannelMode(" Shadow ")).toBe("shadow");
    expect(parseChannelMode("ACTIVE")).toBe("active");
    expect(() => parseChannelMode("paused")).toThrow('Invalid mode "paused". Valid: active, shadow');
  });

  it("allows every transition while no shadow report is registered", () => {
    // `ravi channels` registers the real lookup when it loads (the same process in a shared test run): start without it.
    const previous = registerShadowVerdictLookup(undefined);
    try {
      allowsEveryTransition();
    } finally {
      registerShadowVerdictLookup(previous);
    }
  });

  function allowsEveryTransition(): void {
    for (const from of ["active", "shadow", undefined] as const) {
      for (const to of ["active", "shadow"] as const) {
        expect(() => assertModeTransitionAllowed({ name: "luis", current: channel(from), to })).not.toThrow();
      }
    }
    expect(() => assertModeTransitionAllowed({ name: "luis", current: null, to: "shadow" })).not.toThrow();
    expect(() => assertModeTransitionAllowed({ name: "luis", current: null, to: "paused" as never })).toThrow();
  }

  it("starts a native-only provider active and every other provider in shadow", () => {
    expect(defaultChannelModeFor("slack")).toBe("active");
    expect(defaultChannelModeFor("Slack")).toBe("active");
    for (const provider of ["whatsapp", "whatsapp-baileys", "telegram", "discord", "", undefined]) {
      expect(defaultChannelModeFor(provider)).toBe("shadow");
    }
    expect(isNativeOnlyProvider("slack")).toBe(true);
    expect(isNativeOnlyProvider("whatsapp")).toBe(false);
  });
});

describe("channel mode: the shadow verdict rule", () => {
  const restore = (previous: ReturnType<typeof registerShadowVerdictLookup>) => registerShadowVerdictLookup(previous);

  it("does not refuse anything while no shadow report is registered", () => {
    const previous = registerShadowVerdictLookup(undefined);
    try {
      expect(() =>
        assertModeTransitionAllowed({ name: "luis", current: channel("shadow"), to: "active" }),
      ).not.toThrow();
    } finally {
      restore(previous);
    }
  });

  it("requires a passing verdict to move an account into active, and names what to do", () => {
    const previous = registerShadowVerdictLookup((account) => (account === "luis" ? "none" : "fail"));
    try {
      expect(() => assertModeTransitionAllowed({ name: "luis", current: channel("shadow"), to: "active" })).toThrow(
        "no shadow report yet",
      );
      expect(() => assertModeTransitionAllowed({ name: "other", current: channel("shadow"), to: "active" })).toThrow(
        "did not pass",
      );
      expect(() => assertModeTransitionAllowed({ name: "luis", current: null, to: "active" })).toThrow(
        "ravi channels shadow-report luis",
      );
    } finally {
      restore(previous);
    }
  });

  it("lets a passing verdict, an operator force, an account already active, the way back and a native-only provider through", () => {
    const previous = registerShadowVerdictLookup((account) => (account === "ok" ? "pass" : "fail"));
    try {
      expect(() => assertModeTransitionAllowed({ name: "ok", current: channel("shadow"), to: "active" })).not.toThrow();
      expect(() =>
        assertModeTransitionAllowed({ name: "luis", current: channel("shadow"), to: "active" }, { force: true }),
      ).not.toThrow();
      expect(() =>
        assertModeTransitionAllowed({ name: "luis", current: channel("active"), to: "active" }),
      ).not.toThrow();
      expect(() =>
        assertModeTransitionAllowed({ name: "luis", current: channel("active"), to: "shadow" }),
      ).not.toThrow();
      expect(() =>
        assertModeTransitionAllowed({
          name: "hana",
          current: { ...channel("shadow"), provider: "slack" },
          to: "active",
        }),
      ).not.toThrow();
    } finally {
      restore(previous);
    }
  });
});
