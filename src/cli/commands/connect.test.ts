import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { buildRegistry } from "../registry-snapshot.js";
import { buildRouteTable } from "../../sdk/gateway/route-table.js";
import { ContractError } from "../agent-contract.js";
import { CloudAuthError } from "../../cloud-auth/errors.js";
import { listRuntimeCredentials } from "../../runtime/credential-store.js";

afterAll(() => mock.restore());

const actualCliContextModule = await import("../context.js");
mock.module("../context.js", () => ({
  ...actualCliContextModule,
  hasContext: () => true,
  fail: (message: string) => {
    throw new Error(message);
  },
}));

const { ConnectCommands } = await import("./connect.js");

const SECRET = "sk-ant-oat01-cli-connect-fixture-value";

function okFetch(status = 200): typeof fetch {
  return (async () => new Response("{}", { status })) as unknown as typeof fetch;
}

async function capture<T>(fn: () => Promise<T>): Promise<{ output: string; result?: T; error?: unknown }> {
  const originalLog = console.log;
  const originalError = console.error;
  const lines: string[] = [];
  console.log = (value?: unknown) => lines.push(String(value));
  console.error = (value?: unknown) => lines.push(String(value));
  try {
    const result = await fn();
    return { output: lines.join("\n"), result };
  } catch (error) {
    return { output: lines.join("\n"), error };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

describe("ravi connect claude", () => {
  beforeEach(async () => {
    await createIsolatedRaviState("ravi-connect-cli-");
  });

  afterEach(async () => {
    for (const key of Object.keys(process.env)) if (/^RAVI_CLAUDE_[0-9A-F]{12}$/.test(key)) delete process.env[key];
    await cleanupIsolatedRaviState(process.env.RAVI_STATE_DIR);
  });

  it("is terminal-only: no gateway route exists, so an agent turn can never carry the code", () => {
    const table = buildRouteTable(buildRegistry([ConnectCommands]));
    expect([...table.byPath.keys()]).toEqual([]);
  });

  it("connects in one call and prints a Portuguese summary without the code", async () => {
    const commands = new ConnectCommands({ readSecret: async () => SECRET, fetch: okFetch() });
    const run = await capture(() => commands.claude(false, false, false));
    expect(run.error).toBeUndefined();
    expect(run.output).toContain("Conectado");
    expect(run.output).not.toContain(SECRET);
    expect(JSON.stringify(run.result)).not.toContain(SECRET);
    expect(listRuntimeCredentials({ runtimeProvider: "claude" }).items).toHaveLength(1);
  });

  it("reports SECRET_REJECTED and stores nothing when Anthropic refuses the code", async () => {
    const commands = new ConnectCommands({ readSecret: async () => SECRET, fetch: okFetch(401) });
    const run = await capture(() => commands.claude(false, false, true));
    expect(run.error).toBeInstanceOf(ContractError);
    expect((run.error as ContractError).code).toBe("SECRET_REJECTED");
    expect(run.output).not.toContain(SECRET);
    expect(listRuntimeCredentials({ runtimeProvider: "claude", includeDisabled: true }).items).toHaveLength(0);
  });

  it("refuses a code that is not a Claude credential, without echoing it", async () => {
    const other = "sk-proj-not-claude-value";
    const commands = new ConnectCommands({ readSecret: async () => other, fetch: okFetch() });
    const run = await capture(() => commands.claude(false, false, true));
    expect((run.error as ContractError).code).toBe("SECRET_NOT_CLAUDE");
    expect(run.output).not.toContain(other);
    expect((run.error as Error).message).not.toContain(other);
  });

  it("tells a non-interactive caller to use --stdin", async () => {
    const commands = new ConnectCommands({
      readSecret: async () => {
        throw new CloudAuthError("PAYLOAD_INVALID", "Non-interactive secret input requires --stdin.");
      },
      fetch: okFetch(),
    });
    const run = await capture(() => commands.claude(false, false, true));
    expect((run.error as ContractError).code).toBe("INPUT_REQUIRED");
    expect((run.error as Error).message).toContain("--stdin");
  });

  it("B5: a caller that is not the installation owner is refused before the prompt (OWNER_REQUIRED)", async () => {
    let asked = 0;
    const commands = new ConnectCommands({
      readSecret: async () => {
        asked += 1;
        return SECRET;
      },
      fetch: okFetch(),
    });
    const previous = process.env.RAVI_AGENT_ID;
    process.env.RAVI_AGENT_ID = "main";
    try {
      const run = await capture(() => commands.claude(false, false, true));
      expect((run.error as ContractError).code).toBe("OWNER_REQUIRED");
    } finally {
      if (previous === undefined) delete process.env.RAVI_AGENT_ID;
      else process.env.RAVI_AGENT_ID = previous;
    }
    expect(asked).toBe(0);
    expect(listRuntimeCredentials({ runtimeProvider: "claude", includeDisabled: true }).items).toHaveLength(0);
  });

  it("B4: a busy env file says nothing was connected and how to recover", async () => {
    const { writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    writeFileSync(join(process.env.RAVI_STATE_DIR!, ".env.lock"), "held", { mode: 0o600 });
    const commands = new ConnectCommands({ readSecret: async () => SECRET, fetch: okFetch() });
    const run = await capture(() => commands.claude(false, false, true));
    expect((run.error as ContractError).code).toBe("ENV_FILE_BUSY");
    expect((run.error as Error).message).toContain("Nada foi conectado");
    expect((run.error as Error).message).toContain(".env.lock");
    expect(listRuntimeCredentials({ runtimeProvider: "claude", includeDisabled: true }).items).toHaveLength(0);
  });
});
