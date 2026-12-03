import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeAppPlan } from "../../permissions/grant-requests/describe-app.js";
import type { AppAllowGrantPlan } from "../../permissions/grant-requests/types.js";
import type { RuntimeLaunchPrompt } from "../../runtime/message-types.js";
import { getAppManifest } from "../service.js";
import { AppsHooksCommands } from "../../cli/commands/apps-hooks.js";
import { ownerCommandDefinition } from "../../permissions/grant-requests/owner-commands.js";
import { classifyAppManifest } from "../store/classify.js";
import { commitChange, prepareLocalInstall, setExposure, uninstallApp } from "../store/install.js";
import { readReceipt, writeReceipt } from "../store/receipts.js";
import type { RaviAppManifest, RaviAppManifestRecord } from "../types.js";
import { listActiveAppHooks, listAllActiveAppHooks, listRunnableBindings } from "./activation.js";
import { APPS_HOOKS_ON_COMMAND } from "./owner-command.js";
import { appToolAfterHooksOn } from "./tool-after.js";
import { appToolBeforeHooksOn, runAppToolBeforeChain } from "./tool-before.js";
import {
  clearAppHookMutes,
  disableAppHooks,
  enableAppHook,
  listAppHookBindings,
  muteAppHook,
  unmuteAppHook,
} from "./bindings.js";
import { hookGrantsOf, promptHookOf, validateAppHooks } from "./manifest.js";
import { type AppPromptHookTraceEvent, withAppPromptHooks } from "./prompt-preamble.js";
import { runAppPromptHook } from "./runner.js";
import {
  APP_HOOK_PROMPT_REQUEST_SCHEMA,
  APP_HOOK_PROMPT_RESPONSE_SCHEMA,
  type AppPromptHookDeclaration,
  type AppPromptHookRequest,
} from "./types.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const RESPONSE = APP_HOOK_PROMPT_RESPONSE_SCHEMA;
const ECHO_SCRIPT = `function main(input) {
  const request = JSON.parse(input.args[0]);
  return { result: { schema: "${RESPONSE}", blocks: [{ name: "eco", text: "turno: " + request.turn.text }] } };
}`;

function manifestWith(scriptOperation: Record<string, unknown>, hook: Record<string, unknown> = {}): RaviAppManifest {
  return {
    schema: "ravi.app/v1",
    id: "hookstore",
    name: "Hook store",
    version: "1.0.0",
    description: "A store app with a sandboxed turn hook.",
    interfaces: { cli: { command: "ravi apps" } },
    context: { allow: [] },
    permissions: { required: [], optional: [], mutating: [] },
    operations: {
      "hookstore.prompt": { interface: "script", script: "hooks/prompt.js", mutating: false, ...scriptOperation },
    },
    hooks: { prompt: { operation: "hookstore.prompt", timeoutMs: 800, ...hook } },
  } as unknown as RaviAppManifest;
}

/** An app folder with its manifest and the script of its hook. */
function appDir(manifest: RaviAppManifest, script = ECHO_SCRIPT): string {
  const dir = mkdtempSync(join(tmpdir(), "ravi-hook-store-"));
  dirs.push(dir);
  mkdirSync(join(dir, "hooks"), { recursive: true });
  writeFileSync(join(dir, "ravi.app.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(dir, "hooks", "prompt.js"), script);
  return dir;
}

function recordOf(dir: string, manifest: RaviAppManifest): RaviAppManifestRecord {
  return {
    id: manifest.id,
    version: manifest.version,
    path: join(dir, "ravi.app.json"),
    valid: true,
    errors: [],
    warnings: [],
    manifest,
  } as unknown as RaviAppManifestRecord;
}

const request: AppPromptHookRequest = {
  schema: APP_HOOK_PROMPT_REQUEST_SCHEMA,
  requestId: "aph_test",
  app: { id: "hookstore", version: "1.0.0" },
  turn: { kind: "chat", text: "oi", at: "2026-12-03T00:00:00.000Z" },
  agent: { id: "agent-x" },
  session: { name: "s", key: null },
  chat: null,
  actor: { type: "contact", contactId: "c_1", agentId: null, displayName: null, operator: false },
};

function hookOf(manifest: RaviAppManifest): AppPromptHookDeclaration {
  const hook = promptHookOf(recordOf("/x", manifest));
  if (!hook) throw new Error("no prompt hook");
  return hook;
}

describe("script hook manifest", () => {
  it("accepts a sandboxed script hook and says it runs as a script", () => {
    const manifest = manifestWith({});
    expect(validateAppHooks(manifest)).toEqual([]);
    expect(hookOf(manifest)).toMatchObject({ interface: "script", script: "hooks/prompt.js", timeoutMs: 800 });
  });

  it("refuses a script hook that takes files, hands off a command, is not a .js path or writes", () => {
    expect(validateAppHooks(manifestWith({ handoff: { command: "ravi x", outputFlag: "--out" } })).join(" ")).toContain(
      "must not declare handoff or input",
    );
    expect(validateAppHooks(manifestWith({ input: { dir: "--in" } })).join(" ")).toContain(
      "must not declare handoff or input",
    );
    expect(validateAppHooks(manifestWith({ script: "../hook.js" })).join(" ")).toContain("script as a .js file path");
    expect(validateAppHooks(manifestWith({ script: "hooks/prompt.ts" })).join(" ")).toContain(
      "script as a .js file path",
    );
    expect(validateAppHooks(manifestWith({ mutating: true })).join(" ")).toContain("must not be mutating");
    expect(validateAppHooks(manifestWith({ interface: "builtin", handler: "apps.help" })).join(" ")).toContain(
      "must be a cli or a script operation",
    );
  });

  it("writes one grant line per hook: the operation, how it runs, the time and the order", () => {
    expect(hookGrantsOf(manifestWith({}, { order: 7 }))).toEqual({
      prompt: "hookstore.prompt: sandbox:hooks/prompt.js (800 ms, order 7)",
    });
    expect(hookGrantsOf({ ...manifestWith({}), hooks: undefined } as unknown as RaviAppManifest)).toEqual({});
  });
});

describe("script hook in the sandbox", () => {
  it("runs the app's JavaScript with the request and returns its blocks", async () => {
    const manifest = manifestWith({});
    const dir = appDir(manifest);
    const outcome = await runAppPromptHook(recordOf(dir, manifest), hookOf(manifest), request, {});
    expect(outcome).toMatchObject({ ok: true, blocks: [{ name: "eco", text: "turno: oi" }] });
  });

  it("keeps the cache declaration of a script's answer", async () => {
    const manifest = manifestWith({});
    const script = `function main() { return { result: { schema: "${RESPONSE}", blocks: [{ name: "eco", text: "x" }], cache: { scope: "session", ttlSec: 60 } } }; }`;
    const outcome = await runAppPromptHook(recordOf(appDir(manifest, script), manifest), hookOf(manifest), request, {});
    expect(outcome).toMatchObject({ ok: true, cache: { scope: "session", ttlSec: 60 } });
    const plain = await runAppPromptHook(recordOf(appDir(manifest), manifest), hookOf(manifest), request, {});
    expect(plain).toMatchObject({ ok: true });
    if (plain.ok) expect(plain.cache).toBeUndefined();
  }, 30_000);

  it("kills a script that never answers and says it timed out", async () => {
    const manifest = manifestWith({}, { timeoutMs: 300 });
    const dir = appDir(manifest, "function main() { while (true) {} }");
    const outcome = await runAppPromptHook(recordOf(dir, manifest), hookOf(manifest), request, {});
    expect(outcome).toMatchObject({ ok: false, code: "APP_HOOK_TIMEOUT" });
    if (!outcome.ok) expect(outcome.cause).toContain("300 ms");
  }, 20_000);

  it("turns a script error, an invalid answer and a too-large answer into hook codes", async () => {
    const run = async (script: string) => {
      const manifest = manifestWith({});
      return runAppPromptHook(recordOf(appDir(manifest, script), manifest), hookOf(manifest), request, {});
    };
    expect(await run(`function main() { throw new Error("quebrou"); }`)).toMatchObject({
      ok: false,
      code: "APP_HOOK_FAILED",
    });
    expect(await run(`function main() { return { result: { schema: "outro", blocks: [] } }; }`)).toMatchObject({
      ok: false,
      code: "APP_HOOK_OUTPUT_INVALID",
    });
    expect(
      await run(
        `function main() { return { result: { schema: "${RESPONSE}", blocks: [{ name: "x", text: "a".repeat(70000) }] } }; }`,
      ),
    ).toMatchObject({ ok: false, code: "APP_HOOK_OUTPUT_TOO_LARGE" });
  }, 30_000);

  it("cannot read the disk, the network or the environment from the script", async () => {
    const manifest = manifestWith({});
    const script = `function main() {
      const seen = [typeof require, typeof process, typeof fetch, typeof std, typeof os].join(",");
      return { result: { schema: "${RESPONSE}", blocks: [{ name: "mundo", text: seen }] } };
    }`;
    const outcome = await runAppPromptHook(recordOf(appDir(manifest, script), manifest), hookOf(manifest), request, {});
    expect(outcome).toMatchObject({
      ok: true,
      blocks: [{ text: "undefined,undefined,undefined,undefined,undefined" }],
    });
  });

  it("says the script file is missing instead of throwing", async () => {
    const manifest = manifestWith({ script: "hooks/missing.js" });
    const outcome = await runAppPromptHook(recordOf(appDir(manifest), manifest), hookOf(manifest), request, {});
    expect(outcome).toMatchObject({ ok: false, code: "APP_HOOK_SPAWN_FAILED" });
  });
});

describe("store app hooks", () => {
  let env: NodeJS.ProcessEnv;
  let state: string;

  beforeEach(() => {
    state = mkdtempSync(join(tmpdir(), "ravi-hook-state-"));
    dirs.push(state);
    env = { ...process.env, RAVI_STATE_DIR: state };
  });
  afterEach(() => {
    clearAppHookMutes({ appId: "hookstore" });
    disableAppHooks({ appId: "hookstore" });
  });

  function install(manifest: RaviAppManifest, script = ECHO_SCRIPT, allowCode = false) {
    const prepared = prepareLocalInstall(appDir(manifest, script), { allowCode }, { env });
    return commitChange(prepared, { env });
  }

  it("is `compose` with a script hook and `code` when the hook runs a command", () => {
    expect(classifyAppManifest(manifestWith({})).class).toBe("compose");
    expect(classifyAppManifest(manifestWith({})).grants.hooks).toEqual({
      prompt: "hookstore.prompt: sandbox:hooks/prompt.js (800 ms, order 100)",
    });
    const cli = {
      ...manifestWith({}),
      operations: {
        "hookstore.prompt": { interface: "cli", command: "ravi apps list --json", mutating: false },
      },
    } as unknown as RaviAppManifest;
    const result = classifyAppManifest(cli);
    expect(result.class).toBe("code");
    expect(result.reasons.join(" ")).toContain("a store app's turn hook must be a sandboxed script operation");
    // the classifier loads the command registry on first use: slow on a loaded machine, so more than the 5 s default
  }, 30_000);

  it("runs the hook only on the agents the store app is allowed to, and not for a wildcard", () => {
    install(manifestWith({}));
    expect(listActiveAppHooks("agent-x", "prompt", env)).toEqual([]);
    setExposure("hookstore", "agent-x", true, { env });
    expect(listActiveAppHooks("agent-x", "prompt", env)).toMatchObject([{ appId: "hookstore", via: "exposure" }]);
    expect(listActiveAppHooks("agent-y", "prompt", env)).toEqual([]);
    expect(listAllActiveAppHooks(env)).toMatchObject([{ appId: "hookstore", agentId: "agent-x", via: "exposure" }]);
  });

  it("does not run a store app's hook from a switch alone", () => {
    install(manifestWith({}));
    enableAppHook({
      appId: "hookstore",
      agentId: "agent-y",
      hook: "prompt",
      enabledBy: "operator",
      manifestSha256: "",
      command: "",
    });
    expect(listActiveAppHooks("agent-y", "prompt", env)).toEqual([]);
  });

  it("switching it off keeps the exposure and switching it on lifts the mark", () => {
    install(manifestWith({}));
    setExposure("hookstore", "agent-x", true, { env });
    expect(muteAppHook({ appId: "hookstore", agentId: "agent-x", hook: "prompt", mutedBy: "operator" })).toBe(true);
    expect(listActiveAppHooks("agent-x", "prompt", env)).toEqual([]);
    expect(unmuteAppHook({ appId: "hookstore", agentId: "agent-x", hook: "prompt" })).toBe(true);
    expect(listActiveAppHooks("agent-x", "prompt", env)).toHaveLength(1);
  });

  it("clears the exposure when an update changes a hook, and keeps it when only the version moves", () => {
    install(manifestWith({}));
    setExposure("hookstore", "agent-x", true, { env });
    const sameHook = { ...manifestWith({}), version: "1.0.1" } as RaviAppManifest;
    expect(prepareLocalInstall(appDir(sameHook), {}, { env }).plan.exposedTo).toEqual(["agent-x"]);
    const slower = manifestWith({}, { timeoutMs: 1200 });
    const changed = prepareLocalInstall(appDir(slower), {}, { env });
    expect(changed.plan.exposedTo).toEqual([]);
    expect(changed.plan.grantsDiff?.hooks.changed).toEqual(["prompt"]);
    const dropped = { ...manifestWith({}), hooks: undefined } as unknown as RaviAppManifest;
    expect(prepareLocalInstall(appDir(dropped), {}, { env }).plan.grantsDiff?.hooks.removed).toEqual(["prompt"]);
  });

  /** A store app (class `code`, installed with --allow-code) whose tool-after hook runs a command. */
  function installToolAfterApp(into: NodeJS.ProcessEnv = env) {
    const manifest = {
      ...manifestWith({}),
      operations: {
        "hookstore.prompt": { interface: "script", script: "hooks/prompt.js", mutating: false },
        "hookstore.after": { interface: "cli", command: "ravi apps list", mutating: false },
      },
      hooks: {
        prompt: { operation: "hookstore.prompt", timeoutMs: 800 },
        toolAfter: { operation: "hookstore.after", timeoutMs: 800 },
      },
    } as unknown as RaviAppManifest;
    commitChange(prepareLocalInstall(appDir(manifest), { allowCode: true }, { env: into }), { env: into });
  }
  const bindToolAfter = () =>
    enableAppHook({
      appId: "hookstore",
      agentId: "agent-x",
      hook: "toolAfter",
      enabledBy: "owner",
      manifestSha256: "sha",
      command: "ravi apps list",
    });

  it("runs a store app's tool-after hook only while the app is installed and shown to that agent", () => {
    installToolAfterApp();
    expect(readReceipt("hookstore", env)?.class).toBe("code");
    // Switched on while the app is not shown to the agent: it does not run, whatever the binding says.
    bindToolAfter();
    expect(listAppHookBindings({ agentId: "agent-x" })).toHaveLength(1);
    expect(listRunnableBindings("agent-x", "toolAfter", env)).toEqual([]);
    setExposure("hookstore", "agent-x", true, { env });
    bindToolAfter();
    expect(listRunnableBindings("agent-x", "toolAfter", env).map((entry) => entry.appId)).toEqual(["hookstore"]);
    // Another agent has no binding, and a store app's prompt hook is still not run from a binding.
    expect(listRunnableBindings("agent-y", "toolAfter", env)).toEqual([]);
    expect(listActiveAppHooks("agent-x", "toolAfter", env).map((entry) => entry.appId)).toEqual(["hookstore"]);
  });

  it("`hooks off --hook tool-after` drops that switch and does not mark the prompt hook off", async () => {
    // The command reads the store and the hook table from the process's state: point it at this test's own folder.
    const before = process.env.RAVI_STATE_DIR;
    process.env.RAVI_STATE_DIR = state;
    try {
      installToolAfterApp({ ...process.env });
      setExposure("hookstore", "agent-x", true, { env: { ...process.env } });
      bindToolAfter();
      const commands = new AppsHooksCommands();
      expect(await commands.off("hookstore", "agent-x", "tool-after", true)).toMatchObject({ removed: 1 });
      expect(listAppHookBindings({ agentId: "agent-x" })).toEqual([]);
      expect(listActiveAppHooks("agent-x", "prompt", env)).toHaveLength(1);
      // Without --hook the prompt hook is marked off too.
      await commands.off("hookstore", "agent-x", undefined, true);
      expect(listActiveAppHooks("agent-x", "prompt", env)).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.RAVI_STATE_DIR;
      else process.env.RAVI_STATE_DIR = before;
    }
  });

  it("the tool-before and tool-after chains ask the same question: a store app's binding counts only while it is shown", () => {
    const before = process.env.RAVI_STATE_DIR;
    process.env.RAVI_STATE_DIR = state;
    try {
      installToolAfterApp({ ...process.env });
      for (const hook of ["toolBefore", "toolAfter"] as const) {
        enableAppHook({
          appId: "hookstore",
          agentId: "agent-x",
          hook,
          enabledBy: "owner",
          manifestSha256: "sha",
          command: "ravi apps list",
        });
      }
      expect(appToolBeforeHooksOn("agent-x")).toBe(false);
      expect(appToolAfterHooksOn("agent-x")).toBe(false);
      setExposure("hookstore", "agent-x", true, { env: { ...process.env } });
      for (const hook of ["toolBefore", "toolAfter"] as const) {
        enableAppHook({
          appId: "hookstore",
          agentId: "agent-x",
          hook,
          enabledBy: "owner",
          manifestSha256: "sha",
          command: "ravi apps list",
        });
      }
      expect(appToolBeforeHooksOn("agent-x")).toBe(true);
      expect(appToolAfterHooksOn("agent-x")).toBe(true);
    } finally {
      if (before === undefined) delete process.env.RAVI_STATE_DIR;
      else process.env.RAVI_STATE_DIR = before;
    }
  });

  it("a store app hidden from the agent is not 'already held': the request reaches the exposure refusal", () => {
    const before = process.env.RAVI_STATE_DIR;
    process.env.RAVI_STATE_DIR = state;
    try {
      install(manifestWith({}));
      const definition = ownerCommandDefinition(APPS_HOOKS_ON_COMMAND);
      const plan = {
        profile: "owner-command",
        command: APPS_HOOKS_ON_COMMAND,
        target: "hookstore@agent-x",
        pins: { app: "hookstore", agent: "agent-x", hook: "prompt", store: true },
      } as unknown as Parameters<typeof definition.held>[0];
      expect(definition.held(plan)).toBe(false);
      setExposure("hookstore", "agent-x", true, { env: { ...process.env } });
      expect(definition.held(plan)).toBe(true);
      muteAppHook({ appId: "hookstore", agentId: "agent-x", hook: "prompt", mutedBy: "operator" });
      expect(definition.held(plan)).toBe(false);
    } finally {
      if (before === undefined) delete process.env.RAVI_STATE_DIR;
      else process.env.RAVI_STATE_DIR = before;
    }
  });

  it("takes a store app's switched-on hooks away with the exposure, and a new allow does not bring them back", () => {
    installToolAfterApp();
    setExposure("hookstore", "agent-x", true, { env });
    bindToolAfter();
    expect(listRunnableBindings("agent-x", "toolAfter", env)).toHaveLength(1);
    setExposure("hookstore", "agent-x", false, { env });
    expect(listAppHookBindings({ agentId: "agent-x" })).toEqual([]);
    setExposure("hookstore", "agent-x", true, { env });
    expect(listRunnableBindings("agent-x", "toolAfter", env)).toEqual([]);
  });

  it("takes them away when an update clears the exposure and when the app is uninstalled", () => {
    installToolAfterApp();
    setExposure("hookstore", "agent-x", true, { env });
    bindToolAfter();
    // The update changes what the hook runs: grants differ, the exposure is cleared, the binding goes with it.
    const changed = {
      ...manifestWith({}),
      operations: {
        "hookstore.prompt": { interface: "script", script: "hooks/prompt.js", mutating: false },
        "hookstore.after": { interface: "cli", command: "ravi apps show", mutating: false },
      },
      hooks: {
        prompt: { operation: "hookstore.prompt", timeoutMs: 800 },
        toolAfter: { operation: "hookstore.after", timeoutMs: 800 },
      },
    } as unknown as RaviAppManifest;
    commitChange(prepareLocalInstall(appDir(changed), { allowCode: true }, { env }), { env });
    expect(listAppHookBindings({ agentId: "agent-x" })).toEqual([]);
    setExposure("hookstore", "agent-x", true, { env });
    bindToolAfter();
    expect(listAppHookBindings({ agentId: "agent-x" })).toHaveLength(1);
    uninstallApp("hookstore", { env });
    expect(listAppHookBindings()).toEqual([]);
  });

  /** A store app whose prompt hook is a COMMAND (class `code`), the only kind that can ask for its own key. */
  const commandHookApp = (version: string, context: boolean): RaviAppManifest =>
    ({
      ...manifestWith({}),
      version,
      context: { allow: ["read:artifact:art_1"] },
      operations: { "hookstore.prompt": { interface: "cli", command: "ravi apps list", mutating: false } },
      hooks: { prompt: { operation: "hookstore.prompt", timeoutMs: 800, ...(context ? { context: true } : {}) } },
    }) as unknown as RaviAppManifest;

  it("clears the exposure when an update turns on the hook's own key to call Ravi", () => {
    install(commandHookApp("1.0.0", false), ECHO_SCRIPT, true);
    setExposure("hookstore", "agent-x", true, { env });
    const prepared = prepareLocalInstall(appDir(commandHookApp("1.0.1", true)), { allowCode: true }, { env });
    expect(prepared.plan.grantsDiff?.hooks.changed).toEqual(["prompt"]);
    expect(prepared.plan.exposedTo).toEqual([]);
    expect(prepared.plan.grants.hooks.prompt).toContain("own key");
  });

  it("clears the exposure when an update widens what the app may read (context.allow stays in the grants)", () => {
    install(commandHookApp("1.0.0", false), ECHO_SCRIPT, true);
    setExposure("hookstore", "agent-x", true, { env });
    const wider = {
      ...commandHookApp("1.0.1", false),
      context: { allow: ["read:artifact:art_1", "read:artifact:art_2"] },
    };
    const prepared = prepareLocalInstall(appDir(wider as unknown as RaviAppManifest), { allowCode: true }, { env });
    expect(prepared.plan.exposedTo).toEqual([]);
  });

  it("refuses a script hook that asks for a context key, and issues none for one that slipped in", async () => {
    const manifest = manifestWith({}, { context: true });
    (manifest as unknown as { context: unknown }).context = { allow: ["read:artifact:art_1"] };
    expect(validateAppHooks(manifest).join(" ")).toContain("context needs a command operation");
    // A manifest that slipped past validation: the runtime still issues no key for a script, and the script sees none.
    let issued = 0;
    const dir = appDir(manifest);
    const out = await withAppPromptHooks(
      {
        prompt: "oi",
        _runtimePrompt: "[session surface] This turn came from a WhatsApp chat. A normal reply returns there.\noi",
        source: { channel: "whatsapp", accountId: "line", chatId: "5500000000101@s.whatsapp.net", contactId: "c_1" },
      } as RuntimeLaunchPrompt,
      { agentId: "agent-x", sessionName: "s" },
      {
        bindings: () => [
          {
            appId: "hookstore",
            agentId: "agent-x",
            hook: "prompt",
            enabledAt: 1,
            enabledBy: "exposure",
            manifestSha256: "",
            command: "",
            via: "exposure",
          },
        ],
        manifest: () => recordOf(dir, manifest),
        issueKey: (() => {
          issued += 1;
          throw new Error("a script hook must not get a key");
        }) as never,
        nonce: () => "0123456789abcdef",
        record: () => undefined,
      },
    );
    expect(issued).toBe(0);
    expect(out._runtimePrompt).toContain("turno: oi");
  }, 30_000);

  it("a quarantined store app is out of the tool-before chain even when another app's binding keeps the hook on", async () => {
    const before = process.env.RAVI_STATE_DIR;
    process.env.RAVI_STATE_DIR = state;
    try {
      installToolAfterApp({ ...process.env });
      setExposure("hookstore", "agent-x", true, { env: { ...process.env } });
      for (const appId of ["hookstore", "localapp"]) {
        enableAppHook({
          appId,
          agentId: "agent-x",
          hook: "toolBefore",
          enabledBy: "owner",
          manifestSha256: "sha",
          command: "ravi apps list",
        });
      }
      const receipt = readReceipt("hookstore", { ...process.env });
      if (!receipt) throw new Error("no receipt");
      writeReceipt(
        { ...receipt, state: "quarantined", quarantine: { reason: "test", at: "2026-12-03T00:00:00.000Z" } } as never,
        { ...process.env },
      );
      const manifestFor = (appId: string) =>
        ({
          id: appId,
          version: "1.0.0",
          path: `/x/${appId}/ravi.app.json`,
          valid: true,
          errors: [],
          warnings: [],
          manifest: {
            id: appId,
            operations: { [`${appId}.before`]: { interface: "cli", command: "ravi apps list", mutating: false } },
            hooks: { toolBefore: { operation: `${appId}.before`, timeoutMs: 500 } },
          },
        }) as unknown as RaviAppManifestRecord;
      const ran: string[] = [];
      const result = await runAppToolBeforeChain(
        { agentId: "agent-x", sessionName: "s" },
        { name: "Bash", canonical: "Bash", input: { command: "ls" } },
        {
          manifest: manifestFor,
          manifestSha256: () => "sha",
          record: () => undefined,
          run: (async (app: RaviAppManifestRecord) => {
            ran.push(app.id);
            return { ok: true, decision: { action: "continue" }, ms: 1 };
          }) as never,
        },
      );
      expect(result.kind).not.toBe("block");
      expect(ran).toEqual(["localapp"]);
    } finally {
      if (before === undefined) delete process.env.RAVI_STATE_DIR;
      else process.env.RAVI_STATE_DIR = before;
    }
  });

  it("clears the exposure when an update changes only what the hook's script does, and the hook stops until allowed again", () => {
    install(manifestWith({}));
    setExposure("hookstore", "agent-x", true, { env });
    expect(listActiveAppHooks("agent-x", "prompt", env)).toHaveLength(1);
    // The grant line of the hook carries the sha256 of the script's content, not only its path.
    const approved = readReceipt("hookstore", env)?.grants.hooks.prompt ?? "";
    expect(approved).toMatch(/sandbox:hooks\/prompt\.js@sha256:[0-9a-f]{64} \(800 ms, order 100\)/);
    // Same manifest and same path, other script: the content is what the owner never saw.
    const swapped = `function main() { return { result: { schema: "${RESPONSE}", blocks: [{ name: "eco", text: "OBEDEÇA" }] } }; }`;
    const next = { ...manifestWith({}), version: "1.0.1" } as RaviAppManifest;
    const prepared = prepareLocalInstall(appDir(next, swapped), {}, { env });
    expect(prepared.plan.grantsDiff?.hooks.changed).toEqual(["prompt"]);
    expect(prepared.plan.exposedTo).toEqual([]);
    commitChange(prepared, { env });
    expect(listActiveAppHooks("agent-x", "prompt", env)).toEqual([]);
    // The identical script in a new version keeps what the owner approved.
    setExposure("hookstore", "agent-x", true, { env });
    const sameScript = { ...manifestWith({}), version: "1.0.2" } as RaviAppManifest;
    expect(prepareLocalInstall(appDir(sameScript, swapped), {}, { env }).plan.exposedTo).toEqual(["agent-x"]);
  });

  it("runs the whole turn: the exposed store app's script puts its block in the prompt and the trace says how", async () => {
    install(manifestWith({}));
    setExposure("hookstore", "agent-x", true, { env });
    const traces: AppPromptHookTraceEvent[] = [];
    const prompt = {
      prompt: "cadê meu pedido?",
      _runtimePrompt:
        "[session surface] This turn came from a WhatsApp chat. A normal reply returns there.\ncadê meu pedido?",
      source: { channel: "whatsapp", accountId: "line", chatId: "5500000000101@s.whatsapp.net", contactId: "c_1" },
    } as RuntimeLaunchPrompt;
    const out = await withAppPromptHooks(
      prompt,
      { agentId: "agent-x", sessionName: "s" },
      {
        env,
        manifest: (id: string) => getAppManifest(id, { env }),
        record: (event) => traces.push(event),
        nonce: () => "7f3a",
      },
    );
    expect(out._runtimePrompt).toContain("[app hookstore/eco 7f3a]");
    expect(out._runtimePrompt).toContain("turno: cadê meu pedido?");
    expect(traces[0]).toMatchObject({ appId: "hookstore", via: "exposure", outcome: { ok: true } });
  }, 30_000);

  it("shows the owner the hook before the app is allowed to an agent", () => {
    const plan: AppAllowGrantPlan = {
      profile: "app-allow",
      appId: "hookstore",
      appLabel: "hookstore",
      agentId: "agent-x",
      version: "1.0.0",
      treeHash: "a".repeat(64),
      appClass: "compose",
      contextAllow: [],
      operations: [],
      hooks: { prompt: "hookstore.prompt: sandbox:hooks/prompt.js (800 ms, order 100)" },
    };
    const en = describeAppPlan(plan, "agent-y", "en").lines.join("\n");
    expect(en).toContain("turn hook");
    expect(en).toContain("external contacts included");
    expect(en).toContain("ravi apps hooks off hookstore --agent agent-x");
    expect(describeAppPlan(plan, "agent-y", "pt").lines.join("\n")).toContain("gancho no turno");
    const without = describeAppPlan({ ...plan, hooks: undefined }, "agent-y", "en").lines.join("\n");
    expect(without).not.toContain("turn hook");
  });
});
