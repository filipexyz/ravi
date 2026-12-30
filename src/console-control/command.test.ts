import "reflect-metadata";
import { afterEach, expect, test } from "bun:test";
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
    const status = cli.control("status", true);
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
