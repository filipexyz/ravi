import { describe, expect, it } from "bun:test";
import type { ChannelConfig } from "../router/router-db.js";
import { defaultChannelModeFor, isNativeOnlyProvider } from "./native-only.js";
import { assertModeTransitionAllowed, isChannelMode, parseChannelMode } from "./channel-mode.js";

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

  it("allows every transition that does not move a shadow account to active; that one is covered by the shadow verdict tests", () => {
    for (const from of ["active", "shadow", undefined] as const) {
      for (const to of ["active", "shadow"] as const) {
        if (from === "shadow" && to === "active") continue;
        expect(() => assertModeTransitionAllowed({ name: "luis", current: channel(from), to })).not.toThrow();
      }
    }
    expect(() => assertModeTransitionAllowed({ name: "luis", current: null, to: "shadow" })).not.toThrow();
    expect(() => assertModeTransitionAllowed({ name: "luis", current: null, to: "paused" as never })).toThrow();
  });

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
