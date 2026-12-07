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
});
