import { describe, expect, it } from "bun:test";
import type { RaviAppManifest } from "../types.js";
import { disableAppHooks, enableAppHook, isAppHookEnabled, listAppHookBindings } from "./bindings.js";
import { appPromptHooksOn } from "./prompt-preamble.js";
import { validateAppHooks } from "./manifest.js";

describe("app hook bindings", () => {
  it("switches a prompt hook on per agent, and off at once", () => {
    expect(appPromptHooksOn("agent-a")).toBe(false);
    const pins = { manifestSha256: "sha-1", command: "bun hook.ts" };
    expect(
      enableAppHook({ appId: "crm", agentId: "agent-a", hook: "prompt", enabledBy: "operator", now: 5, ...pins }),
    ).toBe(true);
    expect(enableAppHook({ appId: "crm", agentId: "agent-a", hook: "prompt", enabledBy: "operator", ...pins })).toBe(
      false,
    );
    enableAppHook({ appId: "crm", agentId: "agent-b", hook: "prompt", enabledBy: "owner", ...pins });

    expect(appPromptHooksOn("agent-a")).toBe(true);
    expect(isAppHookEnabled("crm", "agent-b", "prompt")).toBe(true);
    expect(isAppHookEnabled("crm", "agent-b", "prompt", pins)).toBe(true);
    // On for another manifest is not "held" for this one: a new approval re-pins it.
    expect(isAppHookEnabled("crm", "agent-b", "prompt", { ...pins, manifestSha256: "sha-2" })).toBe(false);
    expect(
      enableAppHook({
        appId: "crm",
        agentId: "agent-b",
        hook: "prompt",
        enabledBy: "owner",
        ...pins,
        manifestSha256: "sha-2",
      }),
    ).toBe(true);
    expect(isAppHookEnabled("crm", "agent-b", "prompt", { ...pins, manifestSha256: "sha-2" })).toBe(true);
    expect(listAppHookBindings({ agentId: "agent-a" })).toEqual([
      { appId: "crm", agentId: "agent-a", hook: "prompt", enabledAt: 5, enabledBy: "operator", ...pins },
    ]);

    expect(disableAppHooks({ appId: "crm", agentId: "agent-a" })).toBe(1);
    expect(appPromptHooksOn("agent-a")).toBe(false);
    expect(appPromptHooksOn("agent-b")).toBe(true);
    expect(disableAppHooks({ appId: "crm" })).toBe(1);
    expect(listAppHookBindings()).toEqual([]);
  });
});

describe("hooks in the manifest", () => {
  const base = (hooks: unknown, operation: Record<string, unknown> = { interface: "cli", command: "bun hook.ts" }) =>
    ({ id: "crm", operations: { "crm.hooks.prompt": operation }, hooks }) as unknown as RaviAppManifest;

  it("accepts a prompt hook on a cli operation of the same manifest", () => {
    expect(validateAppHooks(base({ prompt: { operation: "crm.hooks.prompt", timeoutMs: 1500, order: 10 } }))).toEqual(
      [],
    );
    expect(validateAppHooks({ id: "crm" } as RaviAppManifest)).toEqual([]);
  });

  it("refuses what this version does not run and what would not work", () => {
    expect(validateAppHooks(base({ toolBefore: { operation: "crm.hooks.prompt" } }))[0]).toContain("not supported yet");
    expect(validateAppHooks(base({ prompt: { operation: "crm.missing" } }))[0]).toContain("not declared");
    expect(validateAppHooks(base({ prompt: { operation: "crm.hooks.prompt", timeoutMs: 9000 } }))[0]).toContain(
      "at most 5000",
    );
    expect(
      validateAppHooks(base({ prompt: { operation: "crm.hooks.prompt" } }, { interface: "builtin", handler: "x" }))[0],
    ).toContain("must be a cli or a script operation");
    expect(
      validateAppHooks(
        base({ prompt: { operation: "crm.hooks.prompt" } }, { interface: "cli", command: "x", mutating: true }),
      )[0],
    ).toContain("must not be mutating");
    expect(validateAppHooks(base({ prompt: { operation: "crm.hooks.prompt", extra: 1 } }))[0]).toContain("Unknown key");
  });
});
