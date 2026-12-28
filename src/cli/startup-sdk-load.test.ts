import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The ElevenLabs SDK is thousands of small files. Imported at module scope it was read and parsed by every CLI start,
// about half of the CPU of a start, including starts that only print help or read context. It is loaded where a
// client is built. These tests start real processes with a probe in place of the SDK and look at what got loaded.

const scratch = mkdtempSync(join(tmpdir(), "ravi-startup-sdk-load-"));
const preloadPath = join(scratch, "probe-preload.ts");

writeFileSync(
  preloadPath,
  `import { plugin } from "bun";
import { appendFileSync } from "node:fs";

plugin({
  name: "sdk-load-probe",
  setup(build) {
    build.module("@elevenlabs/elevenlabs-js", () => {
      appendFileSync(process.env.SDK_LOAD_MARKER, "loaded\\n");
      return {
        loader: "object",
        exports: {
          ElevenLabsClient: class {
            voices = { search: async () => ({ voices: [], hasMore: false }) };
          },
        },
      };
    });
  },
});
`,
);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function probeEnv(name: string): { env: NodeJS.ProcessEnv; marker: string } {
  const stateDir = join(scratch, `state-${name}`);
  const marker = join(scratch, `marker-${name}`);
  const env: NodeJS.ProcessEnv = { ...process.env, RAVI_STATE_DIR: stateDir, SDK_LOAD_MARKER: marker };
  delete env.RAVI_CONTEXT_KEY;
  delete env.RAVI_SESSION_KEY;
  delete env.RAVI_SESSION_NAME;
  delete env.RAVI_AGENT_ID;
  delete env.RAVI_CHANNEL;
  delete env.RAVI_ACCOUNT_ID;
  delete env.RAVI_CHAT_ID;
  delete env.ELEVENLABS_API_KEY;
  return { env, marker };
}

function runWithProbe(args: string[], name: string, extraEnv: NodeJS.ProcessEnv = {}) {
  const { env, marker } = probeEnv(name);
  const result = spawnSync("bun", ["--preload", preloadPath, ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: { ...env, ...extraEnv },
  });
  return { result, loads: existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n").length : 0 };
}

// Each test starts one or two processes, 1.4 s to 4 s each on a CI runner, against Bun's 5 s default timeout.
describe("CLI start and the ElevenLabs SDK", () => {
  it("the probe sees the SDK being loaded", () => {
    const { result, loads } = runWithProbe(
      ["-e", 'const sdk = await import("@elevenlabs/elevenlabs-js"); console.log(typeof sdk.ElevenLabsClient);'],
      "control",
    );

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("function");
    expect(loads).toBe(1);
  }, 20_000);

  it("does not load the SDK to print root help, which registers every command group", () => {
    const { result, loads } = runWithProbe(["src/cli/index.ts", "--help"], "root-help");

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: ravi");
    expect(loads).toBe(0);
  }, 30_000);

  it("does not load the SDK for a context read", () => {
    const { result, loads } = runWithProbe(["src/cli/index.ts", "context", "whoami", "--json"], "context-read");

    // No runtime identity here, so the read is refused; the refusal is the CLI's own, not a crash.
    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain("Cannot find module");
    expect(loads).toBe(0);
  }, 30_000);

  it("loads the SDK when a client is built, and not when the module that builds it is imported", () => {
    const script = [
      'import { existsSync } from "node:fs";',
      `const audio = await import(${JSON.stringify(join(process.cwd(), "src/audio/generator.ts"))});`,
      `await import(${JSON.stringify(join(process.cwd(), "src/prox/calls/provider.ts"))});`,
      `await import(${JSON.stringify(join(process.cwd(), "src/webhooks/http-server.ts"))});`,
      "const loadedOnImport = existsSync(process.env.SDK_LOAD_MARKER);",
      "const listed = await audio.listElevenLabsVoices();",
      "console.log(JSON.stringify({ loadedOnImport, voices: listed.voices.length, hasMore: listed.hasMore }));",
    ].join("\n");
    const { result, loads } = runWithProbe(["-e", script], "point-of-use", { ELEVENLABS_API_KEY: "test-key" });

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}")).toEqual({
      loadedOnImport: false,
      voices: 0,
      hasMore: false,
    });
    expect(loads).toBe(1);
  }, 30_000);
});
