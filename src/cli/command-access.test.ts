import "../permissions/source/owner-check.js";
import { generateKeyPairSync, sign as signPayload } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { addContactTag, createContact, updateContact } from "../contacts.js";
import { runWithContext } from "./context.js";
import {
  buildCliCommandOperation,
  enforceCliCommandAccess,
  enforceCliCommandAuthorization,
  redactCommandAccessInput,
} from "./command-access.js";
import type { CommandAccessOptions } from "./decorators.js";
import { buildJobEnv } from "../jobs/runner.js";
import { createRuntimeContext } from "../runtime/context-registry.js";
import { emptyCredentialsFile, upsertCredentialsEntry, writeCredentialsFile } from "../runtime/credentials-store.js";
import {
  cleanupIsolatedRaviState,
  createIsolatedRaviState,
  RAVI_RUNTIME_CONTEXT_ENV_KEYS,
} from "../test/ravi-state.js";
import { dbSetSetting, type ContextRecord } from "../router/router-db.js";
import { type ConsoleInvocation, withConsoleInvocation } from "../sdk/gateway/console-context.js";
import {
  EXTERNAL_AUTHORITY_ASSERTION_SETTING,
  EXTERNAL_AUTHORITY_PUBKEY_SETTING,
  canonicalize,
  resetExternalAuthorityCacheForTests,
} from "../permissions/external-authority-provider.js";
import { PERMISSION_PROVIDER_IDS_SETTING } from "../permissions/provider-registry.js";
import {
  flushPermissionAuditEvents,
  listPermissionDenials,
  setPermissionAuditPublisherForTest,
} from "../permissions/denials.js";
import { dbCreateTagDefinition } from "../tags/index.js";

const ACCESS: CommandAccessOptions = {
  kind: "mutate",
  resource: "demo.items",
  action: "create",
  risk: "medium",
  input: ["id", "secret", "ignored"],
  redactions: ["secret"],
};

let stateDir: string | null = null;
let previousEnv: Partial<Record<(typeof RAVI_RUNTIME_CONTEXT_ENV_KEYS)[number], string>> = {};
let previousCredentialsPath: string | undefined;
let previousForceLocalOperator: string | undefined;
let auditEvents: Array<{ topic: string; data: Record<string, unknown> }> = [];

function context(capabilities: ContextRecord["capabilities"]): ContextRecord {
  return {
    contextId: "ctx_command_access_test",
    contextKey: "rctx_command_access_test",
    kind: "turn-runtime",
    agentId: "dev",
    capabilities,
    metadata: { authorityMode: "delegated" },
    createdAt: 0,
  };
}

describe("CLI command access enforcement", () => {
  it("redacts command-declared audit fields without changing the original input", () => {
    const input = { id: "item-1", secret: "provider-private-value" };

    expect(redactCommandAccessInput(ACCESS, input)).toEqual({ id: "item-1", secret: "[REDACTED]" });
    expect(input.secret).toBe("provider-private-value");
  });

  it("redacts a custom setting value declaratively without changing authorization input", () => {
    const input = { key: "custom.password", value: "SENTINEL_SECRET_7M4Q", json: true };
    const access: CommandAccessOptions = {
      kind: "mutate",
      resource: "settings",
      action: "set",
      risk: "medium",
      redactions: ["value"],
    };

    expect(redactCommandAccessInput(access, input)).toEqual({
      key: "custom.password",
      value: "[REDACTED]",
      json: true,
    });
    expect(input.value).toBe("SENTINEL_SECRET_7M4Q");
  });

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-cli-command-access-test-");
    previousEnv = {};
    previousCredentialsPath = process.env.RAVI_CREDENTIALS_PATH;
    previousForceLocalOperator = process.env.RAVI_CLI_FORCE_LOCAL_OPERATOR;
    auditEvents = [];
    setPermissionAuditPublisherForTest(async (topic, data) => {
      auditEvents.push({ topic, data });
    });
    for (const key of RAVI_RUNTIME_CONTEXT_ENV_KEYS) {
      if (process.env[key] !== undefined) {
        previousEnv[key] = process.env[key];
      }
      delete process.env[key];
    }
    delete process.env.RAVI_CLI_FORCE_LOCAL_OPERATOR;
  });

  afterEach(async () => {
    for (const key of RAVI_RUNTIME_CONTEXT_ENV_KEYS) {
      if (previousEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previousEnv[key];
      }
    }
    previousEnv = {};
    if (previousCredentialsPath === undefined) {
      delete process.env.RAVI_CREDENTIALS_PATH;
    } else {
      process.env.RAVI_CREDENTIALS_PATH = previousCredentialsPath;
    }
    previousCredentialsPath = undefined;
    if (previousForceLocalOperator === undefined) {
      delete process.env.RAVI_CLI_FORCE_LOCAL_OPERATOR;
    } else {
      process.env.RAVI_CLI_FORCE_LOCAL_OPERATOR = previousForceLocalOperator;
    }
    previousForceLocalOperator = undefined;
    setPermissionAuditPublisherForTest();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("fails closed when command access metadata is missing", () => {
    const result = enforceCliCommandAccess({
      group: "demo",
      command: "create",
      source: "cli",
    });

    expect(result.allowed).toBe(false);
    expect(result.errorMessage).toContain("missing @CommandAccess");
    expect(result.attempted).toEqual([]);
  });

  describe("for a channel command", () => {
    const CLOSE_THREAD: CommandAccessOptions = {
      kind: "mutate",
      resource: "sessions",
      action: "close-thread",
      risk: "medium",
    };

    function seedContact(options: { owner: boolean }) {
      const contact = createContact({ phone: "5511900000042", name: "Ana", status: "allowed" });
      if (options.owner) addContactTag(contact.phone, "permission-owner");
      return contact;
    }

    function ask(subject?: { type: "contact"; id: string }) {
      return enforceCliCommandAccess({
        group: "sessions",
        command: "close-thread",
        access: CLOSE_THREAD,
        source: "channel-command",
        subject,
      });
    }

    it("has no authority without a resolved contact", () => {
      const result = ask();

      expect(result.allowed).toBe(false);
      expect(result.errorMessage).toContain("requires a resolved contact");
      expect(result.attempted).toEqual([]);
    });

    it("is the contact's own: an owner may, a contact holding nothing may not", () => {
      const owner = seedContact({ owner: true });

      expect(ask({ type: "contact", id: owner.id })).toMatchObject({ allowed: true });

      const nobody = createContact({ phone: "5511900000043", name: "Beto", status: "allowed" });
      const denied = ask({ type: "contact", id: nobody.id });
      expect(denied.allowed).toBe(false);
      expect(denied.errorMessage).toContain(`contact:${nobody.id}`);
      expect(denied.denialDetails?.capability).toBe("mutate:sessions:close-thread");
    });

    it("never borrows the agent's ceiling or a live runtime context", () => {
      const nobody = createContact({ phone: "5511900000044", name: "Caio", status: "allowed" });
      const everything = context([{ permission: "admin", objectType: "system", objectId: "*", source: "test" }]);

      const result = runWithContext({ agentId: "dev", context: everything }, () =>
        ask({ type: "contact", id: nobody.id }),
      );

      expect(result.allowed).toBe(false);
    });

    it("never borrows the authority of a Console invocation it happens to run inside", () => {
      const nobody = createContact({ phone: "5511900000046", name: "Duda", status: "allowed" });
      // A live Console delegation that authorizes exactly this command.
      const live: ConsoleInvocation = {
        grant: {
          exp: Math.floor(Date.now() / 1000) + 3600,
          enrollmentId: "enrollment-1",
          sub: "console-user",
          projectId: "project-1",
          epoch: 1,
          policyRevision: 1,
          policyDigest: "digest-1",
          command: "sessions close-thread",
          access: CLOSE_THREAD,
          scope: { kind: "project" },
          agents: [],
        } as unknown as ConsoleInvocation["grant"],
        enrollment: {} as ConsoleInvocation["enrollment"],
        service: {
          store: {
            enrollment: () => ({ active: true, epoch: 1 }),
            db: { query: () => ({ get: () => ({ revision: 1, digest: "digest-1" }) }) },
          },
        } as unknown as ConsoleInvocation["service"],
      };
      const input = {
        canonicalName: "sessions close-thread",
        group: "sessions",
        command: "close-thread",
        access: CLOSE_THREAD,
      };

      // The delegation does allow it for the CLI...
      expect(withConsoleInvocation(live, () => enforceCliCommandAccess({ ...input, source: "cli" })).allowed).toBe(
        true,
      );
      // ...and a channel command inside the same invocation is still only its contact: this one holds nothing.
      const result = withConsoleInvocation(live, () =>
        enforceCliCommandAccess({ ...input, source: "channel-command", subject: { type: "contact", id: nobody.id } }),
      );
      expect(result.allowed).toBe(false);
      expect(result.errorMessage).toContain(`contact:${nobody.id}`);
    });

    it("refuses a blocked contact even when it carries the owner tag", () => {
      // The block comes first: a contact that holds the owner tag cannot be blocked, but one that was blocked may
      // still carry the tag (data from before that rule).
      const owner = seedContact({ owner: false });
      updateContact(owner.phone, { status: "blocked" });
      addContactTag(owner.phone, "permission-owner");

      expect(ask({ type: "contact", id: owner.id }).allowed).toBe(false);
    });

    it("keeps every channel name out of the command authority and its provider contract", () => {
      // Channels reach the core only through adapters: the source is `channel-command`, whichever channel sent it.
      for (const relativePath of ["src/cli/command-access.ts", "src/permissions/provider-types.ts"]) {
        const contents = readFileSync(join(process.cwd(), relativePath), "utf8");
        expect(contents).not.toMatch(/slack|whatsapp|telegram|discord|matrix/i);
      }
    });
  });

  it("selects and redacts only declared command input", () => {
    const operation = buildCliCommandOperation({
      group: "demo",
      command: "create",
      access: ACCESS,
      source: "tool",
      input: {
        id: "item_1",
        secret: "token",
        extra: "must-not-leak",
      },
    });

    expect(operation).toMatchObject({
      kind: "cli-command",
      source: "tool",
      group: "demo",
      command: "create",
      fullName: "demo.create",
      input: {
        id: "item_1",
        secret: "[REDACTED]",
      },
    });
    expect(operation.input).not.toHaveProperty("extra");
    expect(operation.input).not.toHaveProperty("ignored");
  });

  describe("with an external authority that requires approval", () => {
    function configureExternalAuthority(chain: string, scope: Array<Record<string, unknown>>): void {
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const payload = { iss: "issuer", sub: "agent:dev", exp: Math.floor(Date.now() / 1000) + 60, scope };
      const sig = signPayload(null, Buffer.from(canonicalize(payload)), privateKey).toString("base64");
      const assertionPath = join(stateDir!, "assertion.json");
      writeFileSync(assertionPath, JSON.stringify({ ...payload, sig }));
      dbSetSetting(PERMISSION_PROVIDER_IDS_SETTING, chain);
      dbSetSetting(EXTERNAL_AUTHORITY_ASSERTION_SETTING, assertionPath);
      dbSetSetting(EXTERNAL_AUTHORITY_PUBKEY_SETTING, publicKey.export({ type: "spki", format: "pem" }).toString());
      resetExternalAuthorityCacheForTests();
    }

    function runDemoCreate(capabilities: ContextRecord["capabilities"]) {
      return runWithContext({ agentId: "dev", context: context(capabilities) }, () =>
        enforceCliCommandAccess({ group: "demo", command: "create", access: ACCESS, source: "gateway" }),
      );
    }

    const approvalOnSemantic = [
      { permission: "mutate", objectType: "demo.items", objectId: "create", requiresApproval: true },
      // Candidato legado execute:group:demo, sem exigência de aprovação.
      { permission: "execute", objectType: "group", objectId: "demo" },
    ];
    const legacyGrant = [{ permission: "execute", objectType: "group", objectId: "demo", source: "test" }];

    afterEach(() => resetExternalAuthorityCacheForTests());

    it("stops at needs_approval instead of trying a broader candidate the authority allows", async () => {
      delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
      configureExternalAuthority("external-authority", approvalOnSemantic);

      const result = runDemoCreate([]);
      await flushPermissionAuditEvents();

      expect(result.allowed).toBe(false);
      expect(result.attempted).toHaveLength(1);
      expect(result.decision?.decision).toBe("needs_approval");
      expect(result.errorMessage).toStartWith("Approval required: agent:dev cannot execute demo create");
      expect(result.errorMessage).toContain("external_authority_requires_approval");
      expect(result.errorMessage).not.toContain("Missing capability");
      expect(result.errorMessage).not.toContain("ravi permissions allow");
      expect(result.errorMessage).toContain("or have the operator run it");
      expect(auditEvents).toEqual([
        {
          topic: "ravi.audit.denied",
          data: expect.objectContaining({
            blockType: "cli_command_access_needs_approval",
            denied: "mutate:demo.items:create",
            guidance: expect.not.objectContaining({ allowCommand: expect.anything() }),
          }),
        },
      ]);
    });

    it("keeps the operator approval alternative when localOperator is explicitly true", () => {
      configureExternalAuthority("external-authority", approvalOnSemantic);
      const result = runWithContext({ agentId: "dev", context: context([]) }, () =>
        enforceCliCommandAccess({
          group: "demo",
          command: "create",
          access: { ...ACCESS, localOperator: true },
          source: "gateway",
        }),
      );
      expect(result.allowed).toBe(false);
      expect(result.decision?.decision).toBe("needs_approval");
      expect(result.errorMessage).toContain("or have the operator run it");
    });

    it("does not offer the operator alternative for commands that disallow it without a custom note", () => {
      configureExternalAuthority("external-authority", approvalOnSemantic);
      const result = runWithContext({ agentId: "dev", context: context([]) }, () =>
        enforceCliCommandAccess({
          group: "demo",
          command: "create",
          access: { ...ACCESS, localOperator: false },
          source: "gateway",
        }),
      );
      expect(result.allowed).toBe(false);
      expect(result.errorMessage).toContain("ask the authority to reissue the scope without requiresApproval");
      expect(result.errorMessage).toContain("authorized runtime context through the gateway/agent");
      expect(result.errorMessage).not.toContain("or have the operator run it");
    });

    it("keeps the approval when context-capabilities denies earlier candidates first", () => {
      // Ordem natural: autoridade externa somada à cadeia default. O deny de
      // context-capabilities nos candidatos semânticos encerra a cadeia antes
      // da autoridade externa; só o legado execute:group:demo é liberado.
      configureExternalAuthority("operator-control,context-capabilities,external-authority", approvalOnSemantic);

      const result = runDemoCreate(legacyGrant);

      expect(result.allowed).toBe(false);
      expect(result.decision?.decision).toBe("needs_approval");
      expect(result.decision?.objectType).toBe("demo.items");
      expect(result.errorMessage).toStartWith("Approval required:");
    });

    it("keeps the approval when an earlier candidate matches an unconditional scope", () => {
      configureExternalAuthority("external-authority", [
        { permission: "mutate", objectType: "*", objectId: "*" },
        { permission: "execute", objectType: "group", objectId: "demo", requiresApproval: true },
      ]);

      const result = runDemoCreate([]);

      expect(result.allowed).toBe(false);
      expect(result.decision?.decision).toBe("needs_approval");
      expect(result.decision?.objectId).toBe("demo");
    });

    it("still allows when no candidate requires approval", () => {
      configureExternalAuthority("operator-control,context-capabilities,external-authority", [
        { permission: "execute", objectType: "group", objectId: "demo" },
      ]);

      const result = runDemoCreate(legacyGrant);

      expect(result.allowed).toBe(true);
      expect(result.decision?.providerId).toBe("external-authority");
    });
  });

  it("allows explicit local operator execution when no runtime principal exists", () => {
    process.env.RAVI_AGENT_ID = "ambient-agent";

    const result = enforceCliCommandAccess({
      group: "demo",
      command: "create",
      access: ACCESS,
      source: "cli",
    });

    expect(result.allowed).toBe(true);
    expect(result.decision?.providerId).toBe("operator-control");
    expect(result.decision?.permission).toBe("mutate");
    expect(result.decision?.objectType).toBe("demo.items");
    expect(result.decision?.objectId).toBe("create");
  });

  it("denies the local operator to a process the daemon spawned for a job", () => {
    process.env.RAVI_AUTOMATION_PRINCIPAL = "automation:job:job_abc123";

    const result = enforceCliCommandAccess({
      group: "demo",
      command: "create",
      access: ACCESS,
      source: "cli",
    });

    expect(result.allowed).toBe(false);
    expect(result.errorMessage).toContain("automation:job:job_abc123 is not the local operator");
  });

  it("denies the local operator when the automation marker is present but blank", () => {
    process.env.RAVI_AUTOMATION_PRINCIPAL = "  ";

    const result = enforceCliCommandAccess({
      group: "demo",
      command: "create",
      access: ACCESS,
      source: "cli",
    });

    expect(result.allowed).toBe(false);
    expect(result.errorMessage).toContain("an automation process is not the local operator");
  });

  it("denies the local operator in the exact env a job process receives", () => {
    const jobEnv = buildJobEnv({ id: "job_env_check" }, {});
    process.env.RAVI_AUTOMATION_PRINCIPAL = jobEnv.RAVI_AUTOMATION_PRINCIPAL;

    const result = enforceCliCommandAccess({
      group: "demo",
      command: "create",
      access: ACCESS,
      source: "cli",
    });

    expect(jobEnv.RAVI_CONTEXT_KEY).toBeUndefined();
    expect(result.allowed).toBe(false);
    expect(result.errorMessage).toContain("automation:job:job_env_check is not the local operator");
  });

  it("keeps the local operator for shell cron and shell triggers, which only run for the operator", () => {
    for (const principal of ["automation:cron:c1", "automation:trigger:t1"]) {
      process.env.RAVI_AUTOMATION_PRINCIPAL = principal;

      const result = enforceCliCommandAccess({
        group: "demo",
        command: "create",
        access: ACCESS,
        source: "cli",
      });

      expect(result.allowed).toBe(true);
      expect(result.decision?.providerId).toBe("operator-control");
    }
  });

  it("denies the local operator even when the automation marker is malformed", () => {
    process.env.RAVI_AUTOMATION_PRINCIPAL = "not-a-principal";

    const result = enforceCliCommandAccess({
      group: "demo",
      command: "create",
      access: ACCESS,
      source: "cli",
    });

    expect(result.allowed).toBe(false);
    expect(result.errorMessage).toContain("an automation process is not the local operator");
  });

  it("does not let env force local operator execution when a context key is present", () => {
    const record = createRuntimeContext({
      kind: "cli-runtime",
      agentId: "main",
      capabilities: [],
      ttlMs: 0,
    });
    process.env.RAVI_CONTEXT_KEY = record.contextKey;
    process.env.RAVI_CLI_FORCE_LOCAL_OPERATOR = "1";

    const result = enforceCliCommandAccess({
      group: "demo",
      command: "create",
      access: ACCESS,
      source: "cli",
    });

    expect(result.allowed).toBe(false);
    expect(result.errorMessage).toContain("agent:main cannot execute demo create");
    expect(result.attempted.every((decision) => decision.providerId === "context-capabilities")).toBe(true);
  });

  it("denies instead of falling back to the local operator when the context key does not resolve", () => {
    process.env.RAVI_CONTEXT_KEY = "rctx_unknown_to_this_install";

    const result = enforceCliCommandAccess({
      group: "demo",
      command: "create",
      access: ACCESS,
      source: "cli",
    });

    expect(result.allowed).toBe(false);
    expect(result.errorMessage).toContain("requires a resolved runtime principal");
  });

  it("ignores default credential context for direct local CLI authorization", () => {
    const record = createRuntimeContext({
      kind: "cli-runtime",
      agentId: "main",
      capabilities: [],
      ttlMs: 0,
    });
    const credentialsPath = join(stateDir!, "credentials.json");
    process.env.RAVI_CREDENTIALS_PATH = credentialsPath;
    writeCredentialsFile(
      upsertCredentialsEntry(
        emptyCredentialsFile(),
        record.contextKey,
        {
          context_id: record.contextId,
          agent_id: "main",
          label: "test",
          kind: record.kind,
          issued_at: record.createdAt,
          expires_at: record.expiresAt ?? null,
        },
        { setDefault: true },
      ),
      credentialsPath,
    );

    const result = enforceCliCommandAccess({
      group: "demo",
      command: "create",
      access: ACCESS,
      source: "cli",
    });

    expect(result.allowed).toBe(true);
    expect(result.decision?.providerId).toBe("operator-control");
    expect(result.decision?.permission).toBe("mutate");
    expect(result.decision?.objectType).toBe("demo.items");
    expect(result.decision?.objectId).toBe("create");
  });

  it("does not allow tool or gateway execution without a resolved runtime principal", () => {
    process.env.RAVI_AGENT_ID = "ambient-agent";

    for (const source of ["tool", "gateway"] as const) {
      const result = enforceCliCommandAccess({
        group: "demo",
        command: "create",
        access: ACCESS,
        source,
      });

      expect(result.allowed).toBe(false);
      expect(result.errorMessage).toContain("requires a resolved runtime principal");
      expect(result.attempted).toEqual([]);
    }
  });

  it("respects commands that disallow local operator fallback", () => {
    const result = enforceCliCommandAccess({
      group: "demo",
      command: "create",
      access: { ...ACCESS, localOperator: false },
      source: "cli",
    });

    expect(result.allowed).toBe(false);
    expect(result.errorMessage).toContain("local operator is not allowed");
    expect(result.attempted).toEqual([]);
  });

  it("includes the command's recovery note when denying local operator fallback", () => {
    const note = "Requires an authenticated session; run through the gateway/agent.";
    const result = enforceCliCommandAccess({
      group: "demo",
      command: "create",
      source: "cli",
      access: { ...ACCESS, localOperator: false, notes: note },
    });
    expect(result.allowed).toBe(false);
    expect(result.errorMessage).toContain(note);
    expect(result.attempted).toEqual([]);
  });

  it("authorizes runtime contexts through semantic command capabilities first", () => {
    const record = context([{ permission: "mutate", objectType: "demo.items", objectId: "create" }]);
    const result = runWithContext({ agentId: "dev", context: record }, () =>
      enforceCliCommandAccess({
        group: "demo",
        command: "create",
        access: ACCESS,
        source: "gateway",
      }),
    );

    expect(result.allowed).toBe(true);
    expect(result.decision?.providerId).toBe("context-capabilities");
    expect(result.decision?.permission).toBe("mutate");
    expect(result.decision?.objectType).toBe("demo.items");
    expect(result.decision?.objectId).toBe("create");
    expect(result.attempted).toHaveLength(1);
  });

  it("treats a semantic provider-runtime decision as final for normal legacy scopes", () => {
    const record = context([{ permission: "mutate", objectType: "media", objectId: "send" }]);
    const result = runWithContext({ agentId: "dev", context: record }, () =>
      enforceCliCommandAuthorization({
        group: "media",
        command: "send",
        access: { kind: "mutate", resource: "media", action: "send", risk: "high" },
        source: "tool",
        scope: "open",
      }),
    );

    expect(result.allowed).toBe(true);
    expect(result.attempted).toHaveLength(1);
    expect(result.decision).toMatchObject({ permission: "mutate", objectType: "media", objectId: "send" });
  });

  it("retains the explicit superadmin boundary after semantic authorization", () => {
    const semanticOnly = context([{ permission: "read", objectType: "secret", objectId: "show" }]);
    const denied = runWithContext({ agentId: "dev", context: semanticOnly }, () =>
      enforceCliCommandAuthorization({
        group: "secret",
        command: "show",
        access: { kind: "read", resource: "secret", action: "show", risk: "low" },
        source: "gateway",
        scope: "superadmin",
      }),
    );
    expect(denied.allowed).toBe(false);
    expect(denied.errorMessage).toContain("requires admin on system:*");

    const breakGlass = context([{ permission: "admin", objectType: "system", objectId: "*" }]);
    const allowed = runWithContext({ agentId: "dev", context: breakGlass }, () =>
      enforceCliCommandAuthorization({
        group: "secret",
        command: "show",
        access: { kind: "read", resource: "secret", action: "show", risk: "low" },
        source: "gateway",
        scope: "superadmin",
      }),
    );
    expect(allowed.allowed).toBe(true);
  });

  it("allows semantic resource wildcard command capabilities", () => {
    const record = context([{ permission: "mutate", objectType: "demo.items", objectId: "*" }]);
    const result = runWithContext({ agentId: "dev", context: record }, () =>
      enforceCliCommandAccess({
        group: "demo",
        command: "create",
        access: ACCESS,
        source: "gateway",
      }),
    );

    expect(result.allowed).toBe(true);
    expect(result.decision?.permission).toBe("mutate");
    expect(result.decision?.objectType).toBe("demo.items");
    expect(result.decision?.objectId).toBe("create");
    expect(
      result.attempted.map((decision) => `${decision.permission}:${decision.objectType}:${decision.objectId}`),
    ).toEqual(["mutate:demo.items:create"]);
  });

  it("supports dotted action resource wildcards as a transition alias", () => {
    const record = context([{ permission: "mutate", objectType: "demo.items.create", objectId: "*" }]);
    const result = runWithContext({ agentId: "dev", context: record }, () =>
      enforceCliCommandAccess({
        group: "demo",
        command: "create",
        access: ACCESS,
        source: "tool",
      }),
    );

    expect(result.allowed).toBe(true);
    expect(result.decision?.permission).toBe("mutate");
    expect(result.decision?.objectType).toBe("demo.items.create");
    expect(result.decision?.objectId).toBe("*");
  });

  it("authorizes resource-scoped commands through concrete resource capabilities", () => {
    const record = context([{ permission: "mutate", objectType: "task", objectId: "task-own" }]);
    const result = runWithContext({ agentId: "dev", context: record }, () =>
      enforceCliCommandAccess({
        group: "tasks",
        command: "report",
        access: {
          kind: "mutate",
          resource: "tasks",
          action: "report",
          risk: "medium",
          resourceId: "taskId",
          input: ["taskId"],
        },
        input: { taskId: "task-own" },
        source: "tool",
      }),
    );

    expect(result.allowed).toBe(true);
    expect(result.decision?.permission).toBe("mutate");
    expect(result.decision?.objectType).toBe("task");
    expect(result.decision?.objectId).toBe("task-own");
    expect(
      result.attempted.map((decision) => `${decision.permission}:${decision.objectType}:${decision.objectId}`),
    ).toEqual(["mutate:tasks:report", "mutate:tasks:*", "mutate:tasks.report:*", "mutate:task:task-own"]);
  });

  it("does not let a concrete resource capability authorize a different input resource", () => {
    const record = context([{ permission: "mutate", objectType: "task", objectId: "task-own" }]);
    const result = runWithContext({ agentId: "dev", context: record }, () =>
      enforceCliCommandAccess({
        group: "tasks",
        command: "report",
        access: {
          kind: "mutate",
          resource: "tasks",
          action: "report",
          risk: "medium",
          resourceId: "taskId",
          input: ["taskId"],
        },
        input: { taskId: "task-other" },
        source: "tool",
      }),
    );

    expect(result.allowed).toBe(false);
    expect(
      result.attempted.map((decision) => `${decision.permission}:${decision.objectType}:${decision.objectId}`),
    ).toEqual([
      "mutate:tasks:report",
      "mutate:tasks:*",
      "mutate:tasks.report:*",
      "mutate:task:task-other",
      "execute:group:tasks_report",
      "execute:group:tasks",
    ]);
  });

  it("tags a revoked context apart from a missing grant and audits the whole concrete resource id", async () => {
    delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
    const record = { ...context([]), revokedAt: 1 };
    const colonAccess: CommandAccessOptions = {
      kind: "read",
      resource: "env.vars",
      action: "show",
      risk: "low",
      resourceId: "name",
      requireConcreteResource: true,
      input: ["name"],
    };
    const result = runWithContext({ agentId: "dev", context: record }, () =>
      enforceCliCommandAccess({
        group: "env_vars",
        command: "show",
        access: colonAccess,
        input: { name: "env:OPENAI_API_KEY" },
        source: "tool",
      }),
    );
    expect(result.allowed).toBe(false);
    expect(result.denialDetails).toMatchObject({
      stage: "command_access",
      reason: "runtime_context_inactive",
      contextId: "ctx_command_access_test",
    });
    expect(listPermissionDenials({ subjectType: "agent", subjectId: "dev", resolved: false })).toContainEqual(
      expect.objectContaining({
        relation: "read",
        objectType: "env.vars",
        objectId: "env:OPENAI_API_KEY",
        // The code survives the ledger's redaction of free text; the category says the same in its own field.
        detail: expect.objectContaining({
          reasonCode: "runtime_context_inactive",
          blockType: "cli_command_access_context_inactive",
        }),
      }),
    );
    await flushPermissionAuditEvents();
    expect(auditEvents.at(-1)?.data).toMatchObject({
      denied: "read:env.vars:env:OPENAI_API_KEY",
      blockType: "cli_command_access_context_inactive",
    });
  });

  it("requires the canonical concrete resource when configured and rejects semantic or legacy fallbacks", () => {
    const strictAccess: CommandAccessOptions = {
      kind: "read",
      resource: "chats.lists",
      action: "preview",
      risk: "low",
      resourceId: "listId",
      requireConcreteResource: true,
      resourceIdPattern: "^crl_[0-9a-f]{24}$",
      input: ["listId"],
    };
    const listId = "crl_0123456789abcdef01234567";

    for (const capability of [
      { permission: "read", objectType: "chats.lists", objectId: "preview" },
      { permission: "read", objectType: "chats.lists", objectId: "*" },
      { permission: "admin", objectType: "system", objectId: "*" },
      { permission: "execute", objectType: "group", objectId: "chats_lists_preview" },
      { permission: "execute", objectType: "group", objectId: "chats_lists" },
    ]) {
      const record = context([capability]);
      const result = runWithContext({ agentId: "dev", context: record }, () =>
        enforceCliCommandAccess({
          group: "chats_lists",
          command: "preview",
          access: strictAccess,
          input: { listId },
          source: "tool",
        }),
      );
      expect(result.allowed).toBe(false);
      expect(result.attempted.map((decision) => decision.objectId)).toEqual([listId]);
      expect(result.errorMessage).toContain(`Missing capability: read:chats.lists:${listId}`);
    }

    const concrete = context([{ permission: "read", objectType: "chats.lists", objectId: listId }]);
    const allowed = runWithContext({ agentId: "dev", context: concrete }, () =>
      enforceCliCommandAccess({
        group: "chats_lists",
        command: "preview",
        access: strictAccess,
        input: { listId },
        source: "gateway",
      }),
    );
    expect(allowed.allowed).toBe(true);
    expect(allowed.attempted).toHaveLength(1);
    expect(allowed.decision).toMatchObject({ permission: "read", objectType: "chats.lists", objectId: listId });
  });

  it("fails closed before authorization when a strict resource ref is not canonical", () => {
    const record = context([{ permission: "read", objectType: "chats.lists", objectId: "secret-list" }]);
    const result = runWithContext({ agentId: "dev", context: record }, () =>
      enforceCliCommandAccess({
        group: "chats_lists",
        command: "show",
        access: {
          kind: "read",
          resource: "chats.lists",
          action: "show",
          risk: "low",
          resourceId: "listId",
          requireConcreteResource: true,
          resourceIdPattern: "^crl_[0-9a-f]{24}$",
        },
        input: { listId: "secret-list" },
        source: "tool",
      }),
    );

    expect(result.allowed).toBe(false);
    expect(result.attempted).toEqual([]);
  });

  it("ignores legacy group grants of a retired group but keeps them for other groups", () => {
    const access: CommandAccessOptions = {
      kind: "mutate",
      resource: "cloud.projects",
      action: "create",
      risk: "high",
      retiredLegacyGroups: ["projects"],
    };

    for (const objectId of ["projects", "projects_create"]) {
      const record = context([{ permission: "execute", objectType: "group", objectId }]);
      const result = runWithContext({ agentId: "dev", context: record }, () =>
        enforceCliCommandAccess({ group: "projects", command: "create", access, source: "tool" }),
      );
      expect(result.allowed).toBe(false);
      expect(result.attempted.some((decision) => decision.objectType === "group")).toBe(false);
    }

    const semantic = context([{ permission: "mutate", objectType: "cloud.projects", objectId: "create" }]);
    const viaSemantic = runWithContext({ agentId: "dev", context: semantic }, () =>
      enforceCliCommandAccess({ group: "projects", command: "create", access, source: "tool" }),
    );
    expect(viaSemantic.allowed).toBe(true);

    const alias = context([{ permission: "execute", objectType: "group", objectId: "cloud.projects" }]);
    const viaAlias = runWithContext({ agentId: "dev", context: alias }, () =>
      enforceCliCommandAccess({ group: "cloud.projects", command: "create", access, source: "tool" }),
    );
    expect(viaAlias.allowed).toBe(true);
  });

  it("falls back to legacy command-specific execute capabilities", () => {
    const record = context([{ permission: "execute", objectType: "group", objectId: "demo_create" }]);
    const result = runWithContext({ agentId: "dev", context: record }, () =>
      enforceCliCommandAccess({
        group: "demo",
        command: "create",
        access: ACCESS,
        source: "gateway",
      }),
    );

    expect(result.allowed).toBe(true);
    expect(result.decision?.providerId).toBe("context-capabilities");
    expect(result.decision?.permission).toBe("execute");
    expect(result.decision?.objectType).toBe("group");
    expect(result.decision?.objectId).toBe("demo_create");
  });

  it("falls back to legacy group-level execute capabilities for command execution", () => {
    const record = context([{ permission: "execute", objectType: "group", objectId: "demo" }]);
    const result = runWithContext({ agentId: "dev", context: record }, () =>
      enforceCliCommandAccess({
        group: "demo",
        command: "create",
        access: ACCESS,
        source: "tool",
      }),
    );

    expect(result.allowed).toBe(true);
    expect(result.decision?.objectId).toBe("demo");
    expect(
      result.attempted.map((decision) => `${decision.permission}:${decision.objectType}:${decision.objectId}`),
    ).toEqual([
      "mutate:demo.items:create",
      "mutate:demo.items:*",
      "mutate:demo.items.create:*",
      "execute:group:demo_create",
      "execute:group:demo",
    ]);
  });

  it("denies runtime contexts without matching execute capability", () => {
    const record = context([]);
    const result = runWithContext({ agentId: "dev", context: record }, () =>
      enforceCliCommandAccess({
        group: "demo",
        command: "create",
        access: ACCESS,
        source: "gateway",
      }),
    );

    expect(result.allowed).toBe(false);
    expect(result.errorMessage).toContain("agent:dev cannot execute demo create");
    expect(result.attempted).toHaveLength(5);
    expect(result.attempted.every((decision) => decision.providerId === "context-capabilities")).toBe(true);
  });

  it("includes matching provider-owned permission tags in command denial guidance", () => {
    dbCreateTagDefinition({
      slug: "permission-demo-writer",
      label: "Demo Writer",
      kind: "system",
      source: "permissions",
      metadata: {
        permissions: {
          capabilities: ["mutate:demo.items:create"],
        },
      },
    });

    const record = context([]);
    const result = runWithContext({ agentId: "dev", context: record }, () =>
      enforceCliCommandAccess({
        group: "demo",
        command: "create",
        access: ACCESS,
        source: "gateway",
      }),
    );

    expect(result.allowed).toBe(false);
    expect(result.errorMessage).toContain("Missing capability: mutate:demo.items:create");
    expect(result.errorMessage).toContain(
      "Required candidates: mutate:demo.items:create, mutate:demo.items:*, mutate:demo.items.create:*, execute:group:demo_create, execute:group:demo",
    );
    expect(result.errorMessage).toContain("permission-demo-writer");
    expect(result.errorMessage).toContain("ravi permissions allow permission-demo-writer --to agent:dev --apply");
    expect(result.errorMessage).toContain("full-access is break-glass");
  });

  it("lists every pages @CommandAccess candidate and a concrete allow command", () => {
    dbCreateTagDefinition({
      slug: "permission-pages-publisher",
      label: "Pages Publisher",
      kind: "system",
      source: "permissions",
      metadata: {
        permissions: {
          capabilities: ["execute:group:pages"],
        },
      },
    });

    const record = context([]);
    const result = runWithContext({ agentId: "dev", context: record }, () =>
      enforceCliCommandAccess({
        group: "pages",
        command: "ship",
        access: { kind: "mutate", resource: "pages", action: "ship", risk: "high" },
        source: "gateway",
      }),
    );

    expect(result.allowed).toBe(false);
    expect(result.errorMessage).toContain("Missing capability: mutate:pages:ship");
    expect(result.errorMessage).toContain(
      "Required candidates: mutate:pages:ship, mutate:pages:*, mutate:pages.ship:*, execute:group:pages_ship, execute:group:pages",
    );
    expect(result.errorMessage).toContain("ravi permissions allow permission-pages-publisher --to agent:dev --apply");
  });

  it("authorizes pages ship through a materialized execute:group:pages ceiling", () => {
    const record = context([{ permission: "execute", objectType: "group", objectId: "pages" }]);
    const result = runWithContext({ agentId: "dev", context: record }, () =>
      enforceCliCommandAccess({
        group: "pages",
        command: "ship",
        access: { kind: "mutate", resource: "pages", action: "ship", risk: "high" },
        source: "tool",
      }),
    );

    expect(result.allowed).toBe(true);
    expect(result.decision?.permission).toBe("execute");
    expect(result.decision?.objectType).toBe("group");
    expect(result.decision?.objectId).toBe("pages");
  });

  it("records and emits audit denied for runtime command access denies", async () => {
    delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
    const record = context([]);
    const result = runWithContext({ agentId: "dev", context: record }, () =>
      enforceCliCommandAccess({
        group: "demo",
        command: "create",
        access: ACCESS,
        source: "gateway",
      }),
    );
    await flushPermissionAuditEvents();

    expect(result.allowed).toBe(false);
    expect(auditEvents).toEqual([
      {
        topic: "ravi.audit.denied",
        data: expect.objectContaining({
          type: "scope",
          agentId: "dev",
          denied: "mutate:demo.items:create",
          blockType: "cli_command_access_missing_grant",
          command: "[REDACTED:content length=11]",
          denialId: expect.any(Number),
          context: expect.objectContaining({
            contextId: "ctx_command_access_test",
            authorityMode: "delegated",
          }),
        }),
      },
    ]);
    expect(listPermissionDenials({ subjectType: "agent", subjectId: "dev", resolved: false })).toContainEqual(
      expect.objectContaining({
        relation: "mutate",
        objectType: "demo.items",
        objectId: "create",
        command: "[REDACTED:content length=11]",
        notifiedAt: expect.any(Number),
      }),
    );
  });
});

describe("CLI command authorization call-site policy", () => {
  it("keeps CLI, tools, and gateway on the shared authorization pipeline", () => {
    for (const relativePath of ["src/cli/registry.ts", "src/cli/tools-export.ts", "src/sdk/gateway/dispatcher.ts"]) {
      const contents = readFileSync(join(process.cwd(), relativePath), "utf8");
      expect(contents).toContain("enforceCliCommandAuthorization");
      expect(contents).not.toContain("enforceScopeCheck");
    }
  });
});
