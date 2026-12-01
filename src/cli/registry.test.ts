import "reflect-metadata";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Command as CommanderCommand } from "commander";
import { runWithContext } from "./context.js";
import { Arg, Command, CommandAccess, CliOnly, Group, Option } from "./decorators.js";
import { CONTRACT_EXIT_ERROR, ContractError, contractFail } from "./agent-contract.js";
import { registerCommands } from "./registry.js";
import { errorDiagnostic } from "../utils/error-diagnostic.js";
import type { ContextRecord } from "../router/router-db.js";

@Group({ name: "demo.child", description: "Nested child", scope: "open" })
class NestedChildCommands {
  @Command({ name: "show", description: "Show child" })
  @CommandAccess({ kind: "read", resource: "demo.child", action: "show", risk: "low", input: ["id"] })
  show(@Arg("id") _id: string) {}
}

@Group({ name: "demo", description: "Demo", scope: "open" })
class DemoCommands {
  @Command({ name: "child", description: "Show child directly" })
  @CommandAccess({ kind: "read", resource: "demo", action: "child", risk: "low", input: ["id"] })
  child(@Arg("id") _id: string) {}
}

@Group({ name: "plural", description: "Plural root", scope: "open", aliases: ["singular"] })
class GroupAliasCommands {
  @Command({ name: "show", description: "Show alias target" })
  @CommandAccess({ kind: "read", resource: "plural", action: "show", risk: "low" })
  show() {}
}

@Group({ name: "clionly", description: "CLI-only commands", scope: "open" })
class CliOnlyCommands {
  @Command({ name: "run", description: "Run only from the local CLI" })
  @CommandAccess({ kind: "read", resource: "clionly", action: "run", risk: "low" })
  @CliOnly()
  run() {
    capturedCliOnlyRan = true;
  }
}

@Group({ name: "internal", description: "Internal commands", scope: "open", hidden: true })
class HiddenGroupCommands {
  @Command({ name: "debug", description: "Hidden debug command" })
  @CommandAccess({ kind: "read", resource: "internal", action: "debug", risk: "low" })
  debug() {}
}

interface CapturedCall {
  id: string;
  json: boolean | undefined;
}

const capturedDirect: CapturedCall[] = [];
const capturedNested: CapturedCall[] = [];
const capturedNegated: boolean[] = [];
const capturedPaired: Array<{ resumable: boolean | undefined; noResumable: boolean }> = [];
let capturedCliOnlyRan = false;

const semanticOnlyContext: ContextRecord = {
  contextId: "ctx_registry_semantic_only",
  contextKey: "rctx_registry_semantic_only",
  kind: "test-runtime",
  agentId: "registry-test",
  capabilities: [{ permission: "read", objectType: "negative", objectId: "run", source: "test" }],
  createdAt: Date.now(),
};

@Group({ name: "shadow", description: "Direct command + nested group with --json", scope: "open" })
class ShadowDirectCommands {
  @Command({ name: "item", description: "Show item directly" })
  @CommandAccess({ kind: "read", resource: "shadow", action: "item", risk: "low", input: ["id"] })
  item(@Arg("id") id: string, @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean) {
    capturedDirect.push({ id, json: asJson });
  }
}

@Group({ name: "shadow.item", description: "Nested item operations", scope: "open" })
class ShadowNestedCommands {
  @Command({ name: "show", description: "Show nested item" })
  @CommandAccess({ kind: "read", resource: "shadow.item", action: "show", risk: "low", input: ["id"] })
  show(@Arg("id") id: string, @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean) {
    capturedNested.push({ id, json: asJson });
  }
}

@Group({ name: "negative", description: "Negated options", scope: "open" })
class NegatedOptionCommands {
  @Command({ name: "run", description: "Capture a negated option" })
  @CommandAccess({ kind: "read", resource: "negative", action: "run", risk: "low" })
  run(@Option({ flags: "--no-cascade", description: "Preserve descendants" }) noCascade = false) {
    capturedNegated.push(noCascade);
  }
}

@Group({ name: "paired", description: "Positive and negated options", scope: "open" })
class PairedOptionCommands {
  @Command({ name: "run", description: "Capture paired options" })
  @CommandAccess({ kind: "read", resource: "paired", action: "run", risk: "low" })
  run(
    @Option({ flags: "--resumable", description: "Enable resume" }) resumable?: boolean,
    @Option({ flags: "--no-resumable", description: "Disable resume" }) noResumable = false,
  ) {
    capturedPaired.push({ resumable, noResumable });
  }
}

@Group({ name: "collide", description: "Arg and option share one name", scope: "open" })
class CollidingNameCommands {
  @Command({ name: "send", description: "Positional channel plus a config --channel" })
  @CommandAccess({ kind: "read", resource: "collide", action: "send", risk: "low", input: ["channel"] })
  send(
    @Arg("channel", { description: "Provider conversation id" }) _channel: string,
    @Option({ flags: "--channel <name>", description: "Config name" }) _configName?: string,
  ) {}

  @Command({ name: "list", description: "Optional positional project plus a same-meaning --project" })
  @CommandAccess({ kind: "read", resource: "collide", action: "list", risk: "low", input: ["project"] })
  list(
    @Arg("project", { required: false, description: "Project ref" }) _project?: string,
    @Option({ flags: "--project <ref>", description: "Project ref" }) _projectOption?: string,
  ) {}
}

async function parseAsLocalOperator(program: CommanderCommand, argv: string[]): Promise<void> {
  const contextKey = process.env.RAVI_CONTEXT_KEY;
  delete process.env.RAVI_CONTEXT_KEY;
  try {
    await runWithContext({}, () => program.parseAsync(argv));
  } finally {
    if (contextKey === undefined) delete process.env.RAVI_CONTEXT_KEY;
    else process.env.RAVI_CONTEXT_KEY = contextKey;
  }
}

describe("registerCommands", () => {
  it("binds negated Commander options as no-prefixed flag presence", async () => {
    capturedNegated.length = 0;
    const program = new CommanderCommand();
    program.exitOverride();
    registerCommands(program, [NegatedOptionCommands]);

    await parseAsLocalOperator(program, ["node", "test", "negative", "run"]);
    await parseAsLocalOperator(program, ["node", "test", "negative", "run", "--no-cascade"]);

    expect(capturedNegated).toEqual([false, true]);
  });

  it("keeps paired positive and negated flags distinguishable", async () => {
    capturedPaired.length = 0;
    const program = new CommanderCommand();
    program.exitOverride();
    registerCommands(program, [PairedOptionCommands]);

    await parseAsLocalOperator(program, ["node", "test", "paired", "run"]);
    await parseAsLocalOperator(program, ["node", "test", "paired", "run", "--resumable"]);
    await parseAsLocalOperator(program, ["node", "test", "paired", "run", "--no-resumable"]);

    expect(capturedPaired).toEqual([
      { resumable: undefined, noResumable: false },
      { resumable: true, noResumable: false },
      { resumable: undefined, noResumable: true },
    ]);
  });

  it("refuses to run a keyed command locally when no gateway is reachable", async () => {
    capturedNegated.length = 0;
    const program = new CommanderCommand();
    program.exitOverride();
    registerCommands(program, [NegatedOptionCommands]);

    const previousNoAudit = process.env.RAVI_NO_AUDIT;
    const previousContextKey = process.env.RAVI_CONTEXT_KEY;
    const previousGatewayUrl = process.env.RAVI_GATEWAY_URL;
    const previousHostGateway = process.env.RAVI_HOST_CLI_GATEWAY;
    const originalExit = process.exit;
    const originalError = console.error;
    const output: string[] = [];
    let exitCode: number | undefined;
    process.env.RAVI_NO_AUDIT = "1";
    // Even a context that would be allowed locally must not be evaluated here.
    process.env.RAVI_CONTEXT_KEY = semanticOnlyContext.contextKey;
    delete process.env.RAVI_GATEWAY_URL;
    process.env.RAVI_HOST_CLI_GATEWAY = "0";
    console.error = (...args: unknown[]) => output.push(args.map(String).join(" "));
    process.exit = ((code?: number) => {
      exitCode = code;
      throw new Error("__gateway_required_exit__");
    }) as typeof process.exit;
    try {
      await expect(
        runWithContext({ agentId: semanticOnlyContext.agentId, context: semanticOnlyContext }, () =>
          program.parseAsync(["node", "test", "negative", "run"]),
        ),
      ).rejects.toThrow("__gateway_required_exit__");
    } finally {
      process.exit = originalExit;
      console.error = originalError;
      if (previousNoAudit === undefined) delete process.env.RAVI_NO_AUDIT;
      else process.env.RAVI_NO_AUDIT = previousNoAudit;
      if (previousContextKey === undefined) delete process.env.RAVI_CONTEXT_KEY;
      else process.env.RAVI_CONTEXT_KEY = previousContextKey;
      if (previousGatewayUrl === undefined) delete process.env.RAVI_GATEWAY_URL;
      else process.env.RAVI_GATEWAY_URL = previousGatewayUrl;
      if (previousHostGateway === undefined) delete process.env.RAVI_HOST_CLI_GATEWAY;
      else process.env.RAVI_HOST_CLI_GATEWAY = previousHostGateway;
    }

    expect(exitCode).toBe(1);
    expect(capturedNegated).toEqual([]);
    expect(output.join("\n")).toContain("must go through the Ravi gateway");
  });

  it("refuses a CLI-only command instead of dispatching it to the gateway", async () => {
    capturedCliOnlyRan = false;
    const program = new CommanderCommand();
    program.exitOverride();
    registerCommands(program, [CliOnlyCommands]);

    const previousGatewayUrl = process.env.RAVI_GATEWAY_URL;
    const previousContextKey = process.env.RAVI_CONTEXT_KEY;
    const previousSuppressAudit = process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
    const originalFetch = globalThis.fetch;
    const originalError = console.error;
    const originalExit = process.exit;
    const requests: string[] = [];
    const output: string[] = [];
    let exitCode: number | undefined;
    // A reachable gateway is what used to turn this into a 404: the route table
    // excludes CLI-only commands by design, so the dispatch could never succeed.
    process.env.RAVI_GATEWAY_URL = "https://gateway.example.test";
    process.env.RAVI_CONTEXT_KEY = "rctx_cli_only";
    process.env.RAVI_SUPPRESS_AUDIT_EVENTS = "1";
    globalThis.fetch = (async (input: unknown) => {
      requests.push(String(input));
      return Response.json({ ok: true });
    }) as typeof fetch;
    console.error = (...args: unknown[]) => output.push(args.map(String).join(" "));
    process.exit = ((code?: number) => {
      exitCode = code;
      throw new Error("__cli_only_exit__");
    }) as typeof process.exit;

    try {
      await expect(runWithContext({}, () => program.parseAsync(["node", "test", "clionly", "run"]))).rejects.toThrow(
        "__cli_only_exit__",
      );
    } finally {
      globalThis.fetch = originalFetch;
      console.error = originalError;
      process.exit = originalExit;
      if (previousGatewayUrl === undefined) delete process.env.RAVI_GATEWAY_URL;
      else process.env.RAVI_GATEWAY_URL = previousGatewayUrl;
      if (previousContextKey === undefined) delete process.env.RAVI_CONTEXT_KEY;
      else process.env.RAVI_CONTEXT_KEY = previousContextKey;
      if (previousSuppressAudit === undefined) delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
      else process.env.RAVI_SUPPRESS_AUDIT_EVENTS = previousSuppressAudit;
    }

    expect(requests).toEqual([]);
    expect(capturedCliOnlyRan).toBe(false);
    expect(exitCode).toBe(2);
    expect(output.join("\n")).toContain("exclusive to the local CLI");
  });

  it("lets the remote gateway authorize a context key that is not registered locally", async () => {
    capturedNegated.length = 0;
    const program = new CommanderCommand();
    program.exitOverride();
    registerCommands(program, [NegatedOptionCommands]);

    const previousGatewayUrl = process.env.RAVI_GATEWAY_URL;
    const previousContextKey = process.env.RAVI_CONTEXT_KEY;
    const previousSuppressAudit = process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
    const originalFetch = globalThis.fetch;
    const originalLog = console.log;
    const originalExit = process.exit;
    const requests: Array<{ url: string; authorization: string | null }> = [];
    process.env.RAVI_GATEWAY_URL = "https://gateway.example.test";
    process.env.RAVI_CONTEXT_KEY = "rctx_remote_only";
    process.env.RAVI_SUPPRESS_AUDIT_EVENTS = "1";
    globalThis.fetch = (async (input, init) => {
      requests.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
      });
      return Response.json({ ok: true });
    }) as typeof fetch;
    console.log = () => {};
    process.exit = ((code?: number) => {
      throw new Error(`unexpected process.exit(${code})`);
    }) as typeof process.exit;

    try {
      await runWithContext({}, () => program.parseAsync(["node", "test", "negative", "run"]));
    } finally {
      globalThis.fetch = originalFetch;
      console.log = originalLog;
      process.exit = originalExit;
      if (previousGatewayUrl === undefined) delete process.env.RAVI_GATEWAY_URL;
      else process.env.RAVI_GATEWAY_URL = previousGatewayUrl;
      if (previousContextKey === undefined) delete process.env.RAVI_CONTEXT_KEY;
      else process.env.RAVI_CONTEXT_KEY = previousContextKey;
      if (previousSuppressAudit === undefined) delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
      else process.env.RAVI_SUPPRESS_AUDIT_EVENTS = previousSuppressAudit;
    }

    expect(capturedNegated).toEqual([]);
    expect(requests).toEqual([
      {
        url: "https://gateway.example.test/api/v1/negative/run",
        authorization: "Bearer rctx_remote_only",
      },
    ]);
  });

  it("omits --json from the remote gateway body while keeping it for local rendering", async () => {
    const program = new CommanderCommand();
    program.exitOverride();
    registerCommands(program, [ShadowDirectCommands]);

    const previousGatewayUrl = process.env.RAVI_GATEWAY_URL;
    const previousContextKey = process.env.RAVI_CONTEXT_KEY;
    const previousSuppressAudit = process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
    const originalFetch = globalThis.fetch;
    const originalLog = console.log;
    const originalExit = process.exit;
    const bodies: unknown[] = [];

    process.env.RAVI_GATEWAY_URL = "https://gateway.example.test";
    process.env.RAVI_CONTEXT_KEY = "rctx_remote_only";
    process.env.RAVI_SUPPRESS_AUDIT_EVENTS = "1";
    globalThis.fetch = (async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")));
      return Response.json({ ok: true });
    }) as typeof fetch;
    console.log = () => {};
    process.exit = ((code?: number) => {
      throw new Error(`unexpected process.exit(${code})`);
    }) as typeof process.exit;

    try {
      await runWithContext({}, () => program.parseAsync(["node", "test", "shadow", "item", "demo", "--json"]));
    } finally {
      globalThis.fetch = originalFetch;
      console.log = originalLog;
      process.exit = originalExit;
      if (previousGatewayUrl === undefined) delete process.env.RAVI_GATEWAY_URL;
      else process.env.RAVI_GATEWAY_URL = previousGatewayUrl;
      if (previousContextKey === undefined) delete process.env.RAVI_CONTEXT_KEY;
      else process.env.RAVI_CONTEXT_KEY = previousContextKey;
      if (previousSuppressAudit === undefined) delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
      else process.env.RAVI_SUPPRESS_AUDIT_EVENTS = previousSuppressAudit;
    }

    expect(bodies).toEqual([{ id: "demo" }]);
    expect(JSON.stringify(bodies)).not.toContain('"json"');
  });

  it("keeps the positional value when an option shares the arg's name in the remote body", async () => {
    const program = new CommanderCommand();
    program.exitOverride();
    registerCommands(program, [CollidingNameCommands]);

    const previousGatewayUrl = process.env.RAVI_GATEWAY_URL;
    const previousContextKey = process.env.RAVI_CONTEXT_KEY;
    const previousSuppressAudit = process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
    const originalFetch = globalThis.fetch;
    const originalLog = console.log;
    const originalExit = process.exit;
    const bodies: unknown[] = [];

    process.env.RAVI_GATEWAY_URL = "https://gateway.example.test";
    process.env.RAVI_CONTEXT_KEY = "rctx_remote_only";
    process.env.RAVI_SUPPRESS_AUDIT_EVENTS = "1";
    globalThis.fetch = (async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")));
      return Response.json({ ok: true });
    }) as typeof fetch;
    console.log = () => {};
    process.exit = ((code?: number) => {
      throw new Error(`unexpected process.exit(${code})`);
    }) as typeof process.exit;

    try {
      await runWithContext({}, () =>
        program.parseAsync(["node", "test", "collide", "send", "C0PRIVATE1", "--channel", "workspace-a"]),
      );
    } finally {
      globalThis.fetch = originalFetch;
      console.log = originalLog;
      process.exit = originalExit;
      if (previousGatewayUrl === undefined) delete process.env.RAVI_GATEWAY_URL;
      else process.env.RAVI_GATEWAY_URL = previousGatewayUrl;
      if (previousContextKey === undefined) delete process.env.RAVI_CONTEXT_KEY;
      else process.env.RAVI_CONTEXT_KEY = previousContextKey;
      if (previousSuppressAudit === undefined) delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
      else process.env.RAVI_SUPPRESS_AUDIT_EVENTS = previousSuppressAudit;
    }

    expect(bodies).toEqual([{ channel: "C0PRIVATE1" }]);
  });

  it("lets an option fill the shared key when the positional is left out in the remote body", async () => {
    const program = new CommanderCommand();
    program.exitOverride();
    registerCommands(program, [CollidingNameCommands]);

    const previousGatewayUrl = process.env.RAVI_GATEWAY_URL;
    const previousContextKey = process.env.RAVI_CONTEXT_KEY;
    const previousSuppressAudit = process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
    const originalFetch = globalThis.fetch;
    const originalLog = console.log;
    const originalExit = process.exit;
    const bodies: unknown[] = [];

    process.env.RAVI_GATEWAY_URL = "https://gateway.example.test";
    process.env.RAVI_CONTEXT_KEY = "rctx_remote_only";
    process.env.RAVI_SUPPRESS_AUDIT_EVENTS = "1";
    globalThis.fetch = (async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")));
      return Response.json({ ok: true });
    }) as typeof fetch;
    console.log = () => {};
    process.exit = ((code?: number) => {
      throw new Error(`unexpected process.exit(${code})`);
    }) as typeof process.exit;

    try {
      await runWithContext({}, () => program.parseAsync(["node", "test", "collide", "list", "--project", "project-a"]));
      await runWithContext({}, () => program.parseAsync(["node", "test", "collide", "list", "project-b"]));
    } finally {
      globalThis.fetch = originalFetch;
      console.log = originalLog;
      process.exit = originalExit;
      if (previousGatewayUrl === undefined) delete process.env.RAVI_GATEWAY_URL;
      else process.env.RAVI_GATEWAY_URL = previousGatewayUrl;
      if (previousContextKey === undefined) delete process.env.RAVI_CONTEXT_KEY;
      else process.env.RAVI_CONTEXT_KEY = previousContextKey;
      if (previousSuppressAudit === undefined) delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
      else process.env.RAVI_SUPPRESS_AUDIT_EVENTS = previousSuppressAudit;
    }

    expect(bodies).toEqual([{ project: "project-a" }, { project: "project-b" }]);
  });

  it("renders a projected contract instead of a raw non-success remote body", async () => {
    const program = new CommanderCommand();
    program.exitOverride();
    registerCommands(program, [ShadowDirectCommands]);

    const previousGatewayUrl = process.env.RAVI_GATEWAY_URL;
    const previousContextKey = process.env.RAVI_CONTEXT_KEY;
    const previousSuppressAudit = process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
    const originalFetch = globalThis.fetch;
    const originalLog = console.log;
    const originalExit = process.exit;
    const rendered: string[] = [];
    const exitCodes: Array<number | undefined> = [];
    const exitSignal = new Error("remote exit signal");
    let failure: unknown;

    process.env.RAVI_GATEWAY_URL = "https://gateway.example.test";
    process.env.RAVI_CONTEXT_KEY = "rctx_remote_only";
    process.env.RAVI_SUPPRESS_AUDIT_EVENTS = "1";
    globalThis.fetch = (async (_input, _init) =>
      Response.json(
        {
          success: false,
          op: "shadow item",
          exitCode: 3,
          outcome: "blocked",
          providerBody: "PRIVATE_MESSAGE_8K2R",
          error: {
            code: "WRITE_REQUIRES_EXECUTE",
            message: "PRIVATE_MESSAGE_8K2R",
            retryable: false,
            plan: { token: "SENTINEL_SECRET_7M4Q" },
          },
        },
        { status: 409 },
      )) as typeof fetch;
    console.log = (...args: unknown[]) => rendered.push(args.map(String).join(" "));
    process.exit = ((code?: number) => {
      exitCodes.push(code);
      throw exitSignal;
    }) as typeof process.exit;

    try {
      await runWithContext({}, () => program.parseAsync(["node", "test", "shadow", "item", "demo", "--json"]));
    } catch (error) {
      failure = error;
    } finally {
      globalThis.fetch = originalFetch;
      console.log = originalLog;
      process.exit = originalExit;
      if (previousGatewayUrl === undefined) delete process.env.RAVI_GATEWAY_URL;
      else process.env.RAVI_GATEWAY_URL = previousGatewayUrl;
      if (previousContextKey === undefined) delete process.env.RAVI_CONTEXT_KEY;
      else process.env.RAVI_CONTEXT_KEY = previousContextKey;
      if (previousSuppressAudit === undefined) delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
      else process.env.RAVI_SUPPRESS_AUDIT_EVENTS = previousSuppressAudit;
    }

    const output = rendered.join("\n");
    expect(failure).toBe(exitSignal);
    expect(exitCodes).toEqual([3]);
    expect(output).toContain("WRITE_REQUIRES_EXECUTE");
    expect(output).not.toContain("PRIVATE_MESSAGE_8K2R");
    expect(output).not.toContain("SENTINEL_SECRET_7M4Q");
    expect(output).not.toContain("providerBody");
  });

  it("reuses existing nested command nodes for direct commands with subcommands", () => {
    const program = new CommanderCommand();

    expect(() => registerCommands(program, [NestedChildCommands, DemoCommands])).not.toThrow();

    const demo = program.commands.find((command) => command.name() === "demo");
    const child = demo?.commands.find((command) => command.name() === "child");

    expect(child).toBeDefined();
    expect(child?.commands.some((command) => command.name() === "show")).toBe(true);
  });

  it("registers aliases on command groups", () => {
    const program = new CommanderCommand();

    registerCommands(program, [GroupAliasCommands]);

    const plural = program.commands.find((command) => command.name() === "plural");
    expect(plural?.aliases()).toContain("singular");
  });

  it("skips hidden command groups", () => {
    const program = new CommanderCommand();

    registerCommands(program, [HiddenGroupCommands]);

    expect(program.commands.some((command) => command.name() === "internal")).toBe(false);
  });

  describe("dotted groups colliding with same-named direct command", () => {
    let envBackup: string | undefined;

    beforeAll(() => {
      envBackup = process.env.RAVI_NO_AUDIT;
      // Disable audit emission so action handler doesn't try to reach NATS.
      process.env.RAVI_NO_AUDIT = "1";
    });

    afterAll(() => {
      if (envBackup === undefined) delete process.env.RAVI_NO_AUDIT;
      else process.env.RAVI_NO_AUDIT = envBackup;
    });

    function buildProgram() {
      const program = new CommanderCommand();
      program.exitOverride();
      registerCommands(program, [ShadowDirectCommands, ShadowNestedCommands]);
      return program;
    }

    it("propagates --json to a nested subcommand when the parent declares the same flag", async () => {
      capturedNested.length = 0;
      const program = buildProgram();
      await parseAsLocalOperator(program, ["node", "test", "shadow", "item", "show", "id-123", "--json"]);

      expect(capturedNested).toEqual([{ id: "id-123", json: true }]);
    });

    it("still delivers --json to the parent direct command when used without a subcommand", async () => {
      capturedDirect.length = 0;
      const program = buildProgram();
      await parseAsLocalOperator(program, ["node", "test", "shadow", "item", "id-456", "--json"]);

      expect(capturedDirect).toEqual([{ id: "id-456", json: true }]);
    });

    it("omits --json from nested subcommand options when the user did not pass it", async () => {
      capturedNested.length = 0;
      const program = buildProgram();
      await parseAsLocalOperator(program, ["node", "test", "shadow", "item", "show", "id-789"]);

      expect(capturedNested).toEqual([{ id: "id-789", json: undefined }]);
    });
  });
});

@Group({ name: "failing", description: "Commands that fail", scope: "open" })
class FailingCommands {
  @Command({ name: "thrown", description: "Throws a ContractError nobody rendered" })
  @CommandAccess({ kind: "read", resource: "failing", action: "thrown", risk: "low" })
  @CliOnly()
  async thrown(@Option({ flags: "--json", description: "JSON" }) _json?: boolean) {
    await Promise.resolve();
    throw new ContractError(
      "failing thrown",
      "CHANNEL_NOT_FOUND",
      "There is no channel named 'demo'.",
      CONTRACT_EXIT_ERROR,
      {
        ...errorDiagnostic("There is no channel named 'demo'.", {
          operation: "failing thrown",
          code: "CHANNEL_NOT_FOUND",
        }),
        retryable: false,
      },
    );
  }

  @Command({ name: "rendered", description: "Fails through contractFail, which renders once" })
  @CommandAccess({ kind: "read", resource: "failing", action: "rendered", risk: "low" })
  @CliOnly()
  rendered() {
    contractFail("failing rendered", "VALIDATION_ERROR", "Rendered by contractFail.", {
      exitCode: 2,
      diagnostic: errorDiagnostic("rendered", { operation: "failing rendered" }),
    });
  }
}

describe("a failed command is never silent", () => {
  async function run(argv: string[]): Promise<{ exitCode: number | undefined; stderr: string[]; stdout: string[] }> {
    const program = new CommanderCommand();
    program.exitOverride();
    registerCommands(program, [FailingCommands]);
    const saved = {
      gateway: process.env.RAVI_GATEWAY_URL,
      context: process.env.RAVI_CONTEXT_KEY,
      host: process.env.RAVI_HOST_CLI_GATEWAY,
      audit: process.env.RAVI_SUPPRESS_AUDIT_EVENTS,
    };
    const originalExit = process.exit;
    const originalError = console.error;
    const originalLog = console.log;
    const stderr: string[] = [];
    const stdout: string[] = [];
    let exitCode: number | undefined;
    delete process.env.RAVI_GATEWAY_URL;
    delete process.env.RAVI_CONTEXT_KEY;
    process.env.RAVI_HOST_CLI_GATEWAY = "0";
    process.env.RAVI_SUPPRESS_AUDIT_EVENTS = "1";
    console.error = (...args: unknown[]) => stderr.push(args.map(String).join(" "));
    console.log = (...args: unknown[]) => stdout.push(args.map(String).join(" "));
    process.exit = ((code?: number) => {
      exitCode = code;
      throw new Error("__failed_command_exit__");
    }) as typeof process.exit;
    try {
      await runWithContext({}, () => program.parseAsync(["node", "test", ...argv])).catch((error: unknown) => {
        if (!(error instanceof Error) || error.message !== "__failed_command_exit__") throw error;
      });
    } finally {
      process.exit = originalExit;
      console.error = originalError;
      console.log = originalLog;
      for (const [key, name] of [
        ["gateway", "RAVI_GATEWAY_URL"],
        ["context", "RAVI_CONTEXT_KEY"],
        ["host", "RAVI_HOST_CLI_GATEWAY"],
        ["audit", "RAVI_SUPPRESS_AUDIT_EVENTS"],
      ] as const) {
        const value = saved[key];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    return { exitCode, stderr, stdout };
  }

  it("renders a ContractError a command threw without showing it", async () => {
    const result = await run(["failing", "thrown"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.join("\n")).toContain("There is no channel named 'demo'.");
    expect(result.stderr.join("\n")).toContain("code: CHANNEL_NOT_FOUND");
  });

  it("renders it as the JSON envelope with --json", async () => {
    const result = await run(["failing", "thrown", "--json"]);
    expect(result.exitCode).toBe(1);
    const envelope = JSON.parse(result.stdout.join("\n")) as { success: boolean; error: { code: string } };
    expect(envelope.success).toBe(false);
    expect(envelope.error.code).toBe("CHANNEL_NOT_FOUND");
  });

  it("does not render twice what contractFail already showed", async () => {
    const result = await run(["failing", "rendered"]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr.filter((line) => line.includes("Rendered by contractFail.")).length).toBe(1);
  });
});
