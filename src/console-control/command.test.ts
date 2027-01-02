import "reflect-metadata";
import { afterEach, expect, spyOn, test } from "bun:test";
import { ConsoleControlCommands } from "../cli/commands/console-control.js";
import { runWithContext } from "../cli/context.js";
import { getCliOnlyMetadata } from "../cli/decorators.js";
import { buildRegistry } from "../cli/registry-snapshot.js";
import { createGatewayHandlerContext } from "../sdk/gateway/server.js";
import { setInteractiveTerminalProbeForTests } from "../permissions/break-glass.js";
import { readConsoleControl, revokeConsoleControl } from "./credential.js";

afterEach(() => {
  revokeConsoleControl();
});

async function code(run: () => unknown): Promise<string> {
  try {
    await run();
    return "ok";
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
}

test("console control is never reachable from the gateway", () => {
  expect(getCliOnlyMetadata(ConsoleControlCommands).has("control")).toBe(true);
  const gateway = createGatewayHandlerContext({ registry: buildRegistry([ConsoleControlCommands]) });
  expect([...gateway.table.byPath.keys()].some((path) => path.startsWith("/api/v1/console/"))).toBe(false);
});

test("console control: `on` needs a person at an interactive terminal", async () => {
  const restore = setInteractiveTerminalProbeForTests(() => false);
  try {
    expect(await code(() => new ConsoleControlCommands().control("on", true, true))).toBe("CONTROL_TERMINAL_ONLY");
    expect(readConsoleControl()).toBeNull();
  } finally {
    restore();
  }
});

test("console control: invalid state, and `on` without a Console login, change nothing", async () => {
  const restore = setInteractiveTerminalProbeForTests(() => true);
  try {
    const cli = new ConsoleControlCommands();
    expect(await code(() => cli.control("maybe", true))).toBe("INVALID_STATE");
    expect(await code(() => cli.control("on", true, true))).toBe("CONSOLE_LOGIN_REQUIRED");
    expect(readConsoleControl()).toBeNull();
    const status = await cli.control("status", true);
    expect(status).toMatchObject({ success: true, enabled: false, contextId: null });
  } finally {
    restore();
  }
});

test("console control: an agent turn can read the status but never turn it on or off", async () => {
  const cli = new ConsoleControlCommands();
  const turn = { agentId: "main", transport: "gateway" } as never;
  for (const state of ["on", "off"]) {
    expect(await runWithContext(turn, () => code(() => cli.control(state, true, true)))).toBe("CONTROL_TERMINAL_ONLY");
  }
});

test("console control: `on` with a login shows the plan without --execute, and issues one bound root with it", async () => {
  const { writeCloudCredentials, deleteCloudCredentials } = await import("../cloud-auth/storage.js");
  const { dbListContexts } = await import("../router/router-db.js");
  const { CONSOLE_CONTROL_KIND } = await import("./credential.js");
  const previousBackend = process.env.RAVI_CLOUD_AUTH_BACKEND;
  process.env.RAVI_CLOUD_AUTH_BACKEND = "file";
  const restore = setInteractiveTerminalProbeForTests(() => true);
  try {
    writeCloudCredentials({
      version: 1,
      consoleUrl: "https://console.example.test",
      installationId: "inst-cmd",
      accessToken: "t",
      refreshToken: "r",
      accessTokenExpiresAt: null,
      scopes: [],
      organization: { id: "org-cmd" } as never,
      user: { id: "user-cmd" },
      loginId: "login-cmd",
      createdAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-30T00:00:00.000Z",
    } as never);
    const cli = new ConsoleControlCommands();
    const live = () => dbListContexts({ kind: CONSOLE_CONTROL_KIND, includeInactive: false }).length;
    // Without --execute: the plan only, nothing issued. The plan says exactly what the Console will see: every read on
    // the contract, with every field it returns, and what never comes back.
    const { CONSOLE_CONTROL_READS } = await import("./eligibility.js");
    const printed: string[] = [];
    const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(" "));
    });
    try {
      expect(await code(() => cli.control("on", true, false))).toBe("WRITE_REQUIRES_EXECUTE");
    } finally {
      logSpy.mockRestore();
    }
    const plan = (
      JSON.parse(printed.join("\n")) as { error: { plan: { effect: string; reads: Record<string, string[]> } } }
    ).error.plan;
    expect(plan.reads).toEqual(
      Object.fromEntries(Object.entries(CONSOLE_CONTROL_READS).map(([name, read]) => [name, [...read.fields]])),
    );
    for (const [name, read] of Object.entries(CONSOLE_CONTROL_READS)) {
      expect(plan.effect).toContain(`${name.replace(".list", "")} (${read.fields.join(", ")})`);
    }
    expect(plan.effect).toContain("no message text");
    expect(readConsoleControl()).toBeNull();
    expect(live()).toBe(0);
    // With --execute: one root, bound to this login, issued by the terminal user.
    expect(await code(() => cli.control("on", true, true))).toBe("ok");
    const control = readConsoleControl();
    expect(control?.issuedBy.startsWith("terminal:")).toBe(true);
    expect(control?.binding).toMatchObject({
      installationId: "inst-cmd",
      organizationId: "org-cmd",
      loginId: "login-cmd",
    });
    expect(live()).toBe(1);
    expect(await cli.control("status", true)).toMatchObject({ enabled: true, loginMatches: true });
    deleteCloudCredentials();
  } finally {
    restore();
    if (previousBackend === undefined) delete process.env.RAVI_CLOUD_AUTH_BACKEND;
    else process.env.RAVI_CLOUD_AUTH_BACKEND = previousBackend;
  }
});
