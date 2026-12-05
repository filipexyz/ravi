import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { serve, spawn } from "bun";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContextRecord } from "../../router/router-db.js";
import type { HostCliGatewayHandle } from "../host-cli-gateway.js";

const stateDir = mkdtempSync(join(tmpdir(), "ravi-hook-gateway-test-"));
const previousStateDir = process.env.RAVI_STATE_DIR;
const previousAuditSuppression = process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
process.env.RAVI_STATE_DIR = stateDir;
process.env.RAVI_SUPPRESS_AUDIT_EVENTS = "1";

const { ContextCommands } = await import("./context.js");
const { buildRegistry } = await import("../registry-snapshot.js");
const { startHostCliGateway } = await import("../host-cli-gateway.js");
const { dispatchRemote } = await import("../remote-gateway.js");
const { redactCommandAccessInput } = await import("../command-access.js");

const registry = buildRegistry([ContextCommands]);
const socketPath = join(stateDir, "cli-gateway.sock");
const allowedContext: ContextRecord = {
  contextId: "ctx_hook_fixture",
  contextKey: "rctx_hook_fixture",
  kind: "test-runtime",
  agentId: "hook-fixture",
  capabilities: [{ permission: "admin", objectType: "system", objectId: "*" }],
  createdAt: Date.now(),
};
const contexts: Record<string, ContextRecord> = {
  allowed: allowedContext,
  restricted: {
    ...allowedContext,
    contextKey: "rctx_hook_restricted",
    capabilities: [{ permission: "read", objectType: "context", objectId: "codex-bash-hook" }],
  },
  denied: { ...allowedContext, contextKey: "rctx_hook_denied", capabilities: [] },
  // An identified actor whose grants leave the hook out.
  ungranted: {
    ...allowedContext,
    contextKey: "rctx_hook_ungranted",
    capabilities: [{ permission: "use", objectType: "tool", objectId: "Read" }],
  },
  expired: { ...allowedContext, contextKey: "rctx_hook_expired", expiresAt: Date.now() - 1 },
  revoked: { ...allowedContext, contextKey: "rctx_hook_revoked", revokedAt: Date.now() - 1 },
};
let gateway: HostCliGatewayHandle;

beforeAll(async () => {
  gateway = (await startHostCliGateway({
    socketPath,
    gateway: {
      registry,
      auth: { resolveContext: (key) => Object.values(contexts).find((context) => context.contextKey === key) ?? null },
    },
  }))!;
});

afterAll(async () => {
  await gateway?.stop();
  if (previousStateDir === undefined) delete process.env.RAVI_STATE_DIR;
  else process.env.RAVI_STATE_DIR = previousStateDir;
  if (previousAuditSuppression === undefined) delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
  else process.env.RAVI_SUPPRESS_AUDIT_EVENTS = previousAuditSuppression;
  rmSync(stateDir, { recursive: true, force: true });
});

async function callHook(
  stdin: string,
  options: {
    alias?: boolean;
    contextKey?: string;
    gatewayUrl?: string;
    autoGateway?: boolean;
    noContextKey?: boolean;
    stateDir?: string;
    script?: string;
    args?: string[];
    /** Extra variables for the hook process (applied last). */
    env?: Record<string, string>;
  } = {},
) {
  const { stdout } = await runHook(stdin, options, 0);
  return JSON.parse(stdout);
}

async function runHook(stdin: string, options: Parameters<typeof callHook>[1] = {}, expectedCode: number) {
  const env: NodeJS.ProcessEnv = { ...process.env, RAVI_CONTEXT_KEY: options.contextKey ?? allowedContext.contextKey };
  if (options.noContextKey) delete env.RAVI_CONTEXT_KEY;
  if (options.stateDir) env.RAVI_STATE_DIR = options.stateDir;
  if (options.autoGateway) delete env.RAVI_GATEWAY_URL;
  else env.RAVI_GATEWAY_URL = options.gatewayUrl ?? `unix://${socketPath}`;
  Object.assign(env, options.env ?? {});
  const child = spawn({
    cmd: [
      process.execPath,
      options.script ?? join(import.meta.dir, "../fixtures/codex-hook-cli.ts"),
      ...(options.args ?? ["context", options.alias ? "codex-tool-hook" : "codex-bash-hook"]),
    ],
    env,
    stdin: new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const timeout = setTimeout(() => child.kill(), 10_000);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(code).toBe(expectedCode);
    expect(stderr).not.toContain("rctx_");
    expect(stdout).not.toContain("rctx_");
    return { stdout, stderr };
  } finally {
    clearTimeout(timeout);
  }
}

function expectDeny(value: unknown) {
  expect(value).toMatchObject({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } });
}

// Every case runs against the full CLI and against the minimal entry the installed hook uses
// (src/cli/codex-hook-entry.ts, bundled as dist/bundle/codex-hook.js): the entry must give the same answer.
const HOOK_ENTRIES = [
  { name: "full CLI", script: join(import.meta.dir, "../fixtures/codex-hook-cli.ts") },
  { name: "minimal hook entry", script: join(import.meta.dir, "../codex-hook-entry.ts") },
] as const;

for (const hookEntry of HOOK_ENTRIES) {
  describe(`Codex hook through the host gateway (${hookEntry.name})`, () => {
    const call = (stdin: string, options: Parameters<typeof callHook>[1] = {}) =>
      callHook(stdin, { ...options, script: hookEntry.script });

    it("preserves stdin through automatic host socket dispatch", async () => {
      expect(await call(JSON.stringify({ tool_input: { command: "pwd" } }), { autoGateway: true })).toEqual({});
    }, 20_000);

    it("preserves stdin through the compatibility alias and explicit gateway", async () => {
      expect(await call(JSON.stringify({ tool_input: { command: "pwd" } }), { alias: true })).toEqual({});
    }, 20_000);

    for (const stdin of ["", "{invalid", "{}", "null", "[]"]) {
      it(`denies invalid hook input ${JSON.stringify(stdin)}`, async () => {
        expectDeny(await call(stdin));
      }, 20_000);
    }

    it("keeps Bash permission checks for a context allowed to invoke the hook", async () => {
      expectDeny(
        await call(JSON.stringify({ tool_input: { command: "node --version" } }), {
          contextKey: contexts.restricted!.contextKey,
        }),
      );
    }, 20_000);

    for (const kind of ["denied", "expired", "revoked", "unknown"]) {
      it(`fails closed when gateway authorization is ${kind}`, async () => {
        expectDeny(
          await call(JSON.stringify({ tool_input: { command: "pwd" } }), {
            contextKey: contexts[kind]?.contextKey ?? "rctx_hook_unknown",
          }),
        );
      }, 20_000);
    }

    // Only live credentials reach command access, even though the context group is open.
    for (const kind of ["denied", "ungranted"]) {
      it(`names the denied capability instead of a gateway HTTP status (${kind})`, async () => {
        const output = await call(JSON.stringify({ tool_input: { command: "pwd" } }), {
          contextKey: contexts[kind]?.contextKey ?? "rctx_hook_unknown",
        });
        expectDeny(output);
        const reason = output.hookSpecificOutput.permissionDecisionReason as string;
        expect(reason).toContain(
          "Ravi denied tool use in this turn (missing capability: read:context:codex-bash-hook)",
        );
        expect(reason).toContain("PERMISSION_DENIED");
        expect(reason).toContain("cause=Permission denied:");
        expect(reason).toContain("HTTP 403");
      }, 20_000);
    }

    for (const [kind, code, cause] of [
      ["expired", "CONTEXT_EXPIRED", "The runtime context credential has expired."],
      ["revoked", "AUTH_REQUIRED", "context has been revoked"],
      ["unknown", "AUTH_REQUIRED", "unknown context key"],
    ] as const) {
      it(`reports rejected context authority before capability access (${kind})`, async () => {
        const output = await call(JSON.stringify({ tool_input: { command: "pwd" } }), {
          contextKey: contexts[kind]?.contextKey ?? "rctx_hook_unknown",
        });
        expectDeny(output);
        const reason = output.hookSpecificOutput.permissionDecisionReason as string;
        expect(reason).toContain("Ravi refused this turn's context.");
        expect(reason).toContain(`code=${code}`);
        expect(reason).toContain("operation=context codex-bash-hook");
        expect(reason).toContain("HTTP 401");
        expect(reason).toContain(`cause=${cause}`);
        expect(reason).toContain("Stop retrying and report the refusal.");
        expect(reason).not.toContain("missing capability");
        expect(reason).not.toContain("PERMISSION_DENIED");
        expect(reason).not.toContain("rctx_");
      }, 20_000);
    }

    it("fails closed when the configured gateway is unavailable", async () => {
      expectDeny(
        await call(JSON.stringify({ tool_input: { command: "pwd" } }), {
          gatewayUrl: `unix://${join(stateDir, "missing.sock")}`,
        }),
      );
    }, 20_000);

    it("fails closed on invalid gateway configuration", async () => {
      expectDeny(await call(JSON.stringify({ tool_input: { command: "pwd" } }), { gatewayUrl: "invalid-gateway" }));
    }, 20_000);

    for (const body of ["not-json", '{"ok":true}', '{"hookSpecificOutput":{"permissionDecision":"allow"}}']) {
      it(`rejects a successful HTTP response with invalid hook output ${body}`, async () => {
        const server = serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(body) });
        try {
          const output = await call(JSON.stringify({ tool_input: { command: "pwd" } }), {
            gatewayUrl: server.url.href,
          });
          expectDeny(output);
          expect(JSON.stringify(output)).not.toContain(body);
        } finally {
          await server.stop(true);
        }
      }, 20_000);
    }

    it("carries the exact denied operation and provider reason with credential values redacted", async () => {
      const server = serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () =>
          Response.json(
            {
              success: false,
              op: "context codex-bash-hook",
              exitCode: 1,
              outcome: "denied",
              error: {
                code: "PERMISSION_DENIED",
                message:
                  "Policy provider fixture denied agent:worker: executable ffmpeg is blocked; api_key=fixture-token",
                retryable: false,
              },
            },
            { status: 403 },
          ),
      });
      try {
        const output = await call(JSON.stringify({ tool_input: { command: "ffmpeg --version" } }), {
          gatewayUrl: server.url.href,
        });
        expectDeny(output);
        const reason = output.hookSpecificOutput.permissionDecisionReason;
        expect(reason).toContain("executable ffmpeg is blocked");
        expect(reason).toContain("agent:worker");
        expect(reason).toContain("HTTP 403");
        expect(reason).toContain("api_key=[redacted:api_key]");
        expect(reason).not.toContain("fixture-token");
      } finally {
        await server.stop(true);
      }
    }, 20_000);

    it("fails closed with a runtime context key and no host gateway socket", async () => {
      const emptyState = mkdtempSync(join(stateDir, "no-socket-"));
      expectDeny(
        await call(JSON.stringify({ tool_input: { command: "pwd" } }), { autoGateway: true, stateDir: emptyState }),
      );
    }, 20_000);

    it("reaches a gateway set only in the installation's env file (<state dir>/.env)", async () => {
      // No inherited gateway and no socket where autodetection looks: only the file names the gateway.
      const installState = mkdtempSync(join(stateDir, "env-file-gateway-"));
      writeFileSync(join(installState, ".env"), `RAVI_GATEWAY_URL="unix://${socketPath}"\n`);
      expect(
        await call(JSON.stringify({ tool_input: { command: "pwd" } }), { autoGateway: true, stateDir: installState }),
      ).toEqual({});
    }, 20_000);

    it("keeps an inherited gateway over the env file's (CLI precedence)", async () => {
      const installState = mkdtempSync(join(stateDir, "env-file-precedence-"));
      writeFileSync(join(installState, ".env"), "RAVI_GATEWAY_URL=unix:///nonexistent/ravi-gateway.sock\n");
      expect(await call(JSON.stringify({ tool_input: { command: "pwd" } }), { stateDir: installState })).toEqual({});
    }, 20_000);

    it("refuses an app hook child without its own key before the default credential is used", async () => {
      // The default credential is a valid admin key the gateway would allow: only the guard stands in the way.
      const credentialsPath = join(mkdtempSync(join(stateDir, "app-hook-creds-")), "credentials.json");
      writeFileSync(
        credentialsPath,
        JSON.stringify({
          version: 1,
          default: allowedContext.contextKey,
          contexts: {
            [allowedContext.contextKey]: {
              context_id: allowedContext.contextId,
              agent_id: "hook-fixture",
              label: "test",
              kind: "admin-bootstrap",
              issued_at: Date.now(),
              expires_at: null,
            },
          },
        }),
        { mode: 0o600 },
      );
      const stdin = JSON.stringify({ tool_input: { command: "pwd" } });
      const base = { noContextKey: true, env: { RAVI_CREDENTIALS_PATH: credentialsPath } };
      // Control: outside an app hook the default credential reaches the gateway and is allowed.
      expect(await call(stdin, base)).toEqual({});
      const appHook = { ...base, env: { ...base.env, RAVI_APP_HOOK: "1" } };
      if (hookEntry.name === "full CLI") {
        // The full CLI refuses with its contract error (exit 3, policy) before any command runs.
        const { stdout, stderr } = await runHook(stdin, { ...appHook, script: hookEntry.script }, 3);
        expect(`${stdout}${stderr}`).toContain("An app hook without its own context key cannot call Ravi.");
      } else {
        const result = await call(stdin, appHook);
        expectDeny(result);
        expect(JSON.stringify(result)).toContain("APP_HOOK_NO_RAVI_ACCESS");
      }
    }, 20_000);

    it("fails closed with no runtime context key and no gateway", async () => {
      expectDeny(
        await call(JSON.stringify({ tool_input: { command: "pwd" } }), { noContextKey: true, autoGateway: true }),
      );
    }, 20_000);
  });
}

// Where the minimal entry is deliberately STRICTER than the full CLI (spec runtime/providers/codex, "stricter than
// dev"): the full CLI exits 1 or 3 with no PreToolUse decision, which Codex 0.174 treats as a failed hook and, under
// its default failure policy, lets the Bash call run; the entry answers deny. Each case also proves the gateway is
// never asked: a counting gateway that would allow everything sees zero requests.
describe("minimal hook entry: stricter than the full CLI (deny, no gateway request)", () => {
  const entry = HOOK_ENTRIES[1].script;
  const stdin = JSON.stringify({ tool_input: { command: "pwd" } });

  async function withCountingGateway(run: (url: string) => Promise<void>): Promise<number> {
    let requests = 0;
    const server = serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        requests += 1;
        return new Response("{}");
      },
    });
    try {
      await run(server.url.href);
    } finally {
      await server.stop(true);
    }
    return requests;
  }

  function defaultCredentialsFile(): string {
    const path = join(mkdtempSync(join(stateDir, "strict-creds-")), "credentials.json");
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        default: allowedContext.contextKey,
        contexts: {
          [allowedContext.contextKey]: {
            context_id: allowedContext.contextId,
            agent_id: "hook-fixture",
            label: "test",
            kind: "admin-bootstrap",
            issued_at: Date.now(),
            expires_at: null,
          },
        },
      }),
      { mode: 0o600 },
    );
    return path;
  }

  it("an unreadable installation env file denies (the full CLI exits 1 while loading it)", async () => {
    const installState = mkdtempSync(join(stateDir, "strict-unreadable-env-"));
    const envFile = join(installState, ".env");
    writeFileSync(envFile, "RAVI_SOMETHING=1\n");
    chmodSync(envFile, 0o000);
    try {
      // A root runner can still read a 0000 file; the case needs a real EACCES.
      if (process.getuid?.() === 0) return;
      const requests = await withCountingGateway(async (url) => {
        const result = await callHook(stdin, { script: entry, stateDir: installState, gatewayUrl: url });
        expectDeny(result);
        expect(JSON.stringify(result)).toContain("EACCES");
      });
      expect(requests).toBe(0);
    } finally {
      chmodSync(envFile, 0o600);
    }
  }, 20_000);

  for (const variant of [
    { name: "with a valid default credential", contextKey: undefined, defaultCredential: true },
    { name: "with no default credential", contextKey: undefined, defaultCredential: false },
    { name: "with a context key of blanks", contextKey: "   ", defaultCredential: true },
  ]) {
    it(`an app hook child without its own key denies ${variant.name} (the full CLI exits 3)`, async () => {
      const env: Record<string, string> = { RAVI_APP_HOOK: "1" };
      env.RAVI_CREDENTIALS_PATH = variant.defaultCredential
        ? defaultCredentialsFile()
        : join(mkdtempSync(join(stateDir, "strict-no-creds-")), "credentials.json");
      if (variant.contextKey !== undefined) env.RAVI_CONTEXT_KEY = variant.contextKey;
      const requests = await withCountingGateway(async (url) => {
        const result = await callHook(stdin, {
          script: entry,
          gatewayUrl: url,
          noContextKey: variant.contextKey === undefined,
          env,
        });
        expectDeny(result);
        expect(JSON.stringify(result)).toContain("APP_HOOK_NO_RAVI_ACCESS");
      });
      expect(requests).toBe(0);
    }, 20_000);
  }
});

describe("Codex hook through the host gateway", () => {
  it("minimal entry refuses arguments other than the hook command", async () => {
    const script = HOOK_ENTRIES[1].script;
    for (const args of [[], ["context"], ["context", "info"], ["context", "codex-bash-hook", "--payload", "{}"]]) {
      expectDeny(await callHook(JSON.stringify({ tool_input: { command: "pwd" } }), { script, args }));
    }
  }, 20_000);

  it("does not read daemon stdin when a gateway caller omits the payload", async () => {
    const result = await dispatchRemote({
      groupSegments: ["context"],
      command: "codex-bash-hook",
      body: {},
      config: { url: `unix://${socketPath}`, socketPath, source: "env" },
      contextKey: allowedContext.contextKey,
    });
    expectDeny(JSON.parse(result.body));
    expect(result.body).toContain("payload is missing");
  });

  it("redacts the transported payload from command audit", () => {
    const command = registry.commands.find((entry) => entry.fullName === "context.codex-bash-hook")!;
    const redacted = redactCommandAccessInput(command.access, { payload: "PRIVATE_HOOK_INPUT_SENTINEL" });
    expect(redacted).toEqual({ payload: "[REDACTED]" });
  });
});
