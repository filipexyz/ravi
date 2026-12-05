import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHostCliGateway, type HostCliGatewayHandle } from "./host-cli-gateway.js";

// The real CLI process against a gateway socket it cannot tell from the daemon's. What an agent turn sees on stdout,
// stderr and the exit code is the contract: text with the fact on the first line, `--json` byte for byte as before,
// and never a silent exit 0 when the gateway did not give a result.

const stateDir = mkdtempSync(join(tmpdir(), "ravi-agent-text-cli-"));
const handles: HostCliGatewayHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) await handles.pop()?.stop();
});
afterAll(() => rmSync(stateDir, { recursive: true, force: true }));

let socketCounter = 0;
async function gateway(answer: () => Response | Promise<Response>): Promise<string> {
  const socketPath = join(stateDir, `gw-${socketCounter++}.sock`);
  const handle = await startHostCliGateway({ socketPath, handleRequest: async () => answer() });
  expect(handle).not.toBeNull();
  handles.push(handle!);
  return socketPath;
}

function runCli(args: string[], socketPath: string, extraEnv: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: stateDir, RAVI_STATE_DIR: stateDir };
  for (const key of Object.keys(env)) if (key.startsWith("RAVI_") && key !== "RAVI_STATE_DIR") delete env[key];
  Object.assign(env, {
    RAVI_GATEWAY_URL: `unix://${socketPath}`,
    RAVI_CONTEXT_KEY: "rctx_agent_text_cli_test",
    RAVI_SESSION_NAME: "main",
    ...extraEnv,
  });
  // Async spawn: the fake gateway runs in this process and must keep answering while the CLI waits.
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn("bun", ["src/cli/index.ts", ...args], { cwd: process.cwd(), env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

const ACK = { id: "hof_a", changed: true, status: "acknowledged" };

describe("ravi CLI in an agent turn", () => {
  it("prints text with the fact on the first line", async () => {
    const socket = await gateway(() => Response.json(ACK));
    const result = await runCli(["sessions", "handoff-ack", "hof_a"], socket);
    expect(result.status).toBe(0);
    expect(result.stdout.split("\n")[0]).toBe("espera hof_a: acknowledged (marcada agora)");
  }, 60_000);

  it("--json prints the gateway JSON exactly as before", async () => {
    const socket = await gateway(() => Response.json(ACK));
    const result = await runCli(["sessions", "handoff-ack", "hof_a", "--json"], socket);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${JSON.stringify(ACK, null, 2)}\n`);
  }, 60_000);

  it("RAVI_CLI_OUTPUT=json and a key without a runtime session keep the JSON", async () => {
    const socket = await gateway(() => Response.json(ACK));
    const forced = await runCli(["sessions", "handoff-ack", "hof_a"], socket, { RAVI_CLI_OUTPUT: "json" });
    expect(forced.stdout).toBe(`${JSON.stringify(ACK, null, 2)}\n`);
    const noSession = await runCli(["sessions", "handoff-ack", "hof_a"], socket, { RAVI_SESSION_NAME: "" });
    expect(noSession.stdout).toBe(`${JSON.stringify(ACK, null, 2)}\n`);
  }, 60_000);

  it("an empty answer is never a silent success: exit 1, may have run, check first", async () => {
    const socket = await gateway(
      () => new Response("", { status: 200, headers: { "content-type": "application/json" } }),
    );
    const result = await runCli(["sessions", "thread-send", "main-t-1", "faz X"], socket);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    const lines = result.stderr.trim().split("\n");
    expect(lines[0]).toStartWith("ERRO GATEWAY_EMPTY_RESPONSE");
    expect(result.stderr).toContain("pode ter rodado");
    expect(result.stderr).toContain("confira o estado");
  }, 60_000);

  it("a gateway that refuses with a contract error keeps its code, exit and next step in text", async () => {
    const socket = await gateway(() =>
      Response.json(
        {
          success: false,
          op: "sessions handoff-ack",
          error: {
            code: "HANDOFF_NOT_FOUND",
            message: "No handoff hof_zz.",
            retryable: false,
            exitCode: 1,
            cause: "No handoff hof_zz.",
            context: { operation: "sessions handoff-ack" },
            suggestedAction: "List them with ravi sessions handoffs",
          },
          exitCode: 1,
          outcome: "failed",
        },
        { status: 404 },
      ),
    );
    const result = await runCli(["sessions", "handoff-ack", "hof_zz"], socket);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr.split("\n")[0]).toStartWith("ERRO ");
    expect(result.stderr).toContain("hof_zz");
  }, 60_000);

  it("a gateway that is not there fails with a code, not an empty exit 0", async () => {
    const result = await runCli(["sessions", "handoffs"], join(stateDir, "missing.sock"));
    expect(result.status).not.toBe(0);
    expect(result.stderr.split("\n")[0]).toStartWith("ERRO ");
  }, 60_000);
});
