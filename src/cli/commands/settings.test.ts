import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";

afterAll(() => mock.restore());
const actualCliContextModule = await import("../context.js");
const actualRouterDbModule = await import("../../router/router-db.js");

let settingsStore: Record<string, string> = {};
const emitMock = mock(async () => {});

mock.module("../context.js", () => ({
  ...actualCliContextModule,
  getContext: () => undefined,
  // Real hasContext checks RAVI_* envs; the contract helpers use it to throw
  // ContractError instead of process.exit, which is what tests need.
  hasContext: () => true,
  fail: (message: string) => {
    throw new Error(message);
  },
}));

mock.module("../../nats.js", () => ({
  connectNats: mock(async () => {}),
  closeNats: mock(async () => {}),
  ensureConnected: mock(async () => ({})),
  getNats: mock(() => ({})),
  isExplicitConnect: () => false,
  publish: mock(async () => {}),
  subscribe: mock(() => (async function* () {})()),
  nats: {
    emit: emitMock,
    subscribe: mock(() => (async function* () {})()),
    close: mock(async () => {}),
  },
}));

mock.module("../../router/router-db.js", () => ({
  ...actualRouterDbModule,
  dbGetSetting: (key: string) => settingsStore[key] ?? null,
  dbSetSetting: (key: string, value: string) => {
    settingsStore[key] = value;
  },
  dbDeleteSetting: (key: string) => {
    const exists = key in settingsStore;
    if (exists) {
      delete settingsStore[key];
    }
    return exists;
  },
  dbListSettings: () => ({ ...settingsStore }),
  dbGetAgent: (id: string) => (id === "main" || id === "sales" ? { id } : null),
  dbListAgents: () => [{ id: "main" }, { id: "sales" }],
  dbGetInstance: (name: string) => (name === "wa-main" ? { name: "wa-main", channel: "whatsapp" } : null),
  DmScopeSchema: {
    options: ["main", "per-peer", "per-channel-peer", "per-account-channel-peer"],
    safeParse: (value: string) =>
      ["main", "per-peer", "per-channel-peer", "per-account-channel-peer"].includes(value)
        ? { success: true }
        : { success: false },
  },
}));

let scopeEnforced = false;
// The agent id of the scope: an admin agent by default; null is the operator's own terminal (no turn, no agent).
let scopeAgentId: string | null = "some-admin-agent";
const actualScopeModule = await import("../../permissions/scope.js");
mock.module("../../permissions/scope.js", () => ({
  ...actualScopeModule,
  getScopeContext: () => (scopeAgentId ? { agentId: scopeAgentId } : {}),
  isScopeEnforced: () => scopeEnforced,
}));

const { SettingsCommands } = await import("./settings.js");
const { knowledgeSettings } = await import("../../knowledge/settings.js");
const { ContractError } = await import("../agent-contract.js");
const { getCommandAccessMetadata } = await import("../decorators.js");

function captureLogs(run: () => void): string {
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  };

  try {
    run();
  } finally {
    console.log = originalLog;
  }

  return lines.join("\n");
}

describe("SettingsCommands", () => {
  beforeEach(() => {
    settingsStore = {};
    scopeEnforced = false;
    scopeAgentId = "some-admin-agent";
    emitMock.mockClear();
  });

  it("requires superadmin to set or delete permissions.* settings", () => {
    scopeEnforced = true;
    settingsStore = { "permissions.provider_ids": "operator-control,context-capabilities" };
    const commands = new SettingsCommands();

    expect(() => commands.set("permissions.provider_ids", "external-authority")).toThrow(/superadmin/);
    expect(() => commands.set("permissions.external_authority.pubkey", "/tmp/k.pem")).toThrow(/superadmin/);
    expect(() => commands.delete("permissions.provider_ids", false, true)).toThrow(/superadmin/);
    expect(settingsStore["permissions.provider_ids"]).toBe("operator-control,context-capabilities");

    scopeEnforced = false;
    captureLogs(() => commands.set("permissions.provider_ids", "external-authority"));
    expect(settingsStore["permissions.provider_ids"]).toBe("external-authority");
  });

  it("refuses any permissions.source.* key to a scoped caller, for set and delete (the prefix guard)", () => {
    scopeEnforced = true;
    settingsStore = {};
    const commands = new SettingsCommands();

    for (const area of ["turn", "gateway", "credentials", "automation", "owner", "writes"]) {
      const key = `permissions.source.${area}`;
      expect(() => commands.set(key, "source")).toThrow(/superadmin/);
      expect(() => commands.delete(key, false, true)).toThrow(/superadmin/);
      expect(settingsStore[key]).toBeUndefined();
    }
  });

  it("keeps the no-owner grace period for the installation owner: an admin agent can neither stretch it nor reset its clock", () => {
    const commands = new SettingsCommands();
    settingsStore = { "permissions.no_owner.since": "1764000000000" };

    // An agent that holds admin (the scope is not enforced) is still not the owner: it can neither stretch the grace
    // period or reset its clock.
    for (const key of ["permissions.no_owner.grace_days", "permissions.no_owner.since"]) {
      expect(() => commands.set(key, "365")).toThrow(/only the installation owner/);
      expect(() => commands.delete(key, false, true)).toThrow(/only the installation owner/);
    }
    expect(settingsStore["permissions.no_owner.since"]).toBe("1764000000000");
    expect(settingsStore["permissions.no_owner.grace_days"]).toBeUndefined();

    // The operator at the host terminal (no turn, no agent) may.
    scopeAgentId = null;
    captureLogs(() => commands.set("permissions.no_owner.grace_days", "30"));
    expect(settingsStore["permissions.no_owner.grace_days"]).toBe("30");
  });

  it("lets only the installation owner set or delete the commit identity of pr publish, and only to a GitHub login", () => {
    const commands = new SettingsCommands();
    // An admin agent is not the owner: it can neither pick nor drop the identity every published commit carries.
    expect(() => commands.set("pr.publish.commit_identity", "ravi-bot")).toThrow(/only the installation owner/);
    expect(() => commands.delete("pr.publish.commit_identity", false, true)).toThrow(/only the installation owner/);
    expect(settingsStore["pr.publish.commit_identity"]).toBeUndefined();

    scopeAgentId = null;
    expect(() => commands.set("pr.publish.commit_identity", "r <r@x>")).toThrow(/expected a GitHub login/);
    captureLogs(() => commands.set("pr.publish.commit_identity", "ravi-app[bot]"));
    expect(settingsStore["pr.publish.commit_identity"]).toBe("ravi-app[bot]");

    // The Ravi attribution switch is the owner's too, and only on or off.
    scopeAgentId = "some-admin-agent";
    expect(() => commands.set("pr.publish.attribution", "off")).toThrow(/only the installation owner/);
    expect(() => commands.delete("pr.publish.attribution", false, true)).toThrow(/only the installation owner/);
    scopeAgentId = null;
    expect(() => commands.set("pr.publish.attribution", "maybe")).toThrow(/expected on or off/);
    captureLogs(() => commands.set("pr.publish.attribution", "off"));
    expect(settingsStore["pr.publish.attribution"]).toBe("off");
  });

  it("rejects unknown permission provider ids", () => {
    expect(() => new SettingsCommands().set("permissions.provider_ids", "operator-control,nao-existe")).toThrow(
      /nao-existe/,
    );
  });

  it("hides legacy account settings from the default list output", () => {
    settingsStore = {
      "account.main.dmPolicy": "pairing",
      "custom.featureFlag": "on",
    };

    const output = captureLogs(() => {
      new SettingsCommands().list();
    });

    expect(output).toContain("Legacy account.* settings hidden by default");
    expect(output).not.toContain("account.main.dmPolicy: pairing");
    expect(output).toContain("custom.featureFlag: on");
  });

  it("shows legacy account settings only when --legacy is requested", () => {
    settingsStore = {
      "account.main.dmPolicy": "pairing",
    };

    const output = captureLogs(() => {
      new SettingsCommands().list(true);
    });

    expect(output).toContain("Settings (33 returned of 33, limit 50, offset 0):");
    expect(output).toContain("account.main.dmPolicy: pairing");
    expect(output).toContain("section: legacy");
  });

  it("labels legacy reads as shadowed by instances", () => {
    settingsStore = {
      "account.main.dmPolicy": "pairing",
    };

    const output = captureLogs(() => {
      new SettingsCommands().get("account.main.dmPolicy");
    });

    expect(output).toContain("Legacy setting shadowed by instances: account.main.dmPolicy: pairing");
    expect(output).toContain("Use `ravi instances set main dmPolicy <value>` instead.");
  });

  it("registers stored runtime defaults and keeps env as fallback only", () => {
    const commands = new SettingsCommands();
    expect(() => commands.set("runtime.defaultProvider", "not-a-provider")).toThrow(/Invalid provider/);
    expect(() => commands.set("runtime.defaultProvider", "claude", true)).not.toThrow();
    expect(settingsStore["runtime.defaultProvider"]).toBe("claude");

    expect(() => commands.set("runtime.defaultEffort", "ludicrous")).toThrow(/Invalid runtime effort/);
    expect(() => commands.set("runtime.defaultEffort", "high", true)).not.toThrow();
    expect(settingsStore["runtime.defaultEffort"]).toBe("high");

    expect(() => commands.set("runtime.defaultModel", "opus", true)).not.toThrow();
    expect(settingsStore["runtime.defaultModel"]).toBe("opus");

    const output = captureLogs(() => {
      commands.get("runtime.defaultModel");
    });
    expect(output).toContain("runtime.defaultModel: opus");
  });

  it("registers the disk bands and refuses a value that is not a positive number of GiB", () => {
    const output = captureLogs(() => {
      new SettingsCommands().list(true);
    });
    expect(output).toContain("disk.warn_free_gib");
    expect(output).toContain("disk.critical_free_gib");
    expect(() => new SettingsCommands().set("disk.warn_free_gib", "abc")).toThrow("positive number of GiB");
    expect(() => new SettingsCommands().set("disk.critical_free_gib", "0")).toThrow("positive number of GiB");
  });

  it("registers a strict global model-broker-required switch", () => {
    const commands = new SettingsCommands();
    expect(() => commands.set("runtime.model_broker.required", "yes")).toThrow(/true, false/);
    expect(() => commands.set("runtime.model_broker.required", "true", true)).not.toThrow();
    expect(settingsStore["runtime.model_broker.required"]).toBe("true");
  });

  it("registers announceCompaction as a known opt-in switch defaulting to false", () => {
    const commands = new SettingsCommands();
    const output = captureLogs(() => {
      expect(commands.get("announceCompaction").setting).toMatchObject({
        key: "announceCompaction",
        value: null,
        isSet: false,
        known: true,
        defaultValue: "false",
      });
    });
    expect(output).toContain("Default: false");

    expect(() => commands.set("announceCompaction", "yes")).toThrow(/true, false/);
    expect(() => commands.set("announceCompaction", "true", true)).not.toThrow();
    expect(settingsStore.announceCompaction).toBe("true");
  });

  it("rejects writes to legacy account settings", () => {
    const commands = new SettingsCommands();

    expect(() => commands.set("account.main.dmPolicy", "closed")).toThrow(
      "Legacy setting shadowed by instances: account.main.dmPolicy. Use `ravi instances set main dmPolicy <value>` instead.",
    );
    expect(settingsStore["account.main.dmPolicy"]).toBeUndefined();
  });

  it("refuses connectors.mode.* keys, which only `ravi connectors mode` sets behind its brake", () => {
    const commands = new SettingsCommands();

    expect(() => commands.set("connectors.mode.main.google", "shared")).toThrow(
      "connectors.mode.main.google is set with `ravi connectors mode <agent> <provider> <owner|person-asking|shared>`, not settings set.",
    );
    expect(settingsStore["connectors.mode.main.google"]).toBeUndefined();
  });

  it("refuses to delete connectors.mode.* keys, which only `ravi connectors mode` changes", () => {
    settingsStore["connectors.mode.main.google"] = "person_asking";
    const commands = new SettingsCommands();

    for (const execute of [false, true]) {
      expect(() => commands.delete("connectors.mode.main.google", false, execute)).toThrow(
        "connectors.mode.main.google is changed with `ravi connectors mode <agent> <provider> owner`, not settings delete.",
      );
    }
    expect(settingsStore["connectors.mode.main.google"]).toBe("person_asking");
  });

  it("registers the knowledge.* keys with validators", () => {
    const commands = new SettingsCommands();
    expect(() => commands.set("knowledge.digest.time", "8h")).toThrow(/knowledge.digest.time/);
    expect(() => commands.set("knowledge.owner.target", "whatsapp:wa-main")).toThrow(/knowledge.owner.target/);
    expect(() => commands.set("knowledge.owner.target", "whatsapp:ghost:5511999")).toThrow(/ghost/);
    expect(() => commands.set("knowledge.contactMemory.agents", "main,ghost")).toThrow(/ghost/);
    expect(() => commands.set("knowledge.curator.agent", "ghost")).toThrow(/ghost/);
    expect(() => commands.set("knowledge.digest.timezone", "Mars/Olympus")).toThrow(/timezone/);
    for (const bad of ['["a.com"]', '{"wa-main":"a.com"}', '{"wa-main":["not a host"]}', '{"ghost":["a.com"]}']) {
      expect(() => commands.set("knowledge.egress.allow", bad)).toThrow(/knowledge.egress.allow/);
    }
    expect(Object.keys(settingsStore)).toEqual([]);

    captureLogs(() => {
      commands.set("knowledge.digest.time", "07:30");
      commands.set("knowledge.owner.target", "whatsapp:wa-main:5511999999999");
      commands.set("knowledge.contactMemory.agents", "main,sales");
      commands.set("knowledge.egress.allow", '{"wa-main":["example.com"]}');
    });
    expect(knowledgeSettings().egressAllow("wa-main")).toEqual(["example.com"]);
    expect(knowledgeSettings().contactMemoryAgents).toEqual(["main", "sales"]);
    expect(knowledgeSettings().digestTime).toBe("07:30");
    const listed = captureLogs(() => commands.list(false, true));
    expect(listed).toContain("knowledge.egress.allow");
  });
});

describe("settings agent-first contract", () => {
  beforeEach(() => {
    settingsStore = {};
    emitMock.mockClear();
  });

  function capture<T>(run: () => T): { thrown?: unknown; result?: T } {
    const originalLog = console.log;
    console.log = () => {};
    try {
      return { result: run() };
    } catch (error) {
      return { thrown: error };
    } finally {
      console.log = originalLog;
    }
  }

  it("emits SETTING_NOT_FOUND envelope with suggestions on get --json (exit 1)", () => {
    const { thrown } = capture(() => new SettingsCommands().get("defaultAgnt", true));

    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(1);
    const envelope = contractError.envelope();
    expect(envelope.success).toBe(false);
    expect(envelope.op).toBe("settings get");
    expect(envelope.error.code).toBe("SETTING_NOT_FOUND");
    expect(envelope.error.suggestions).toContain("defaultAgent");
    expect((envelope.error.suggestions as string[]).length).toBeLessThanOrEqual(3);
  });

  it("still reads known-but-unset and legacy keys without a not-found envelope", () => {
    settingsStore = { "account.main.dmPolicy": "pairing" };
    const commands = new SettingsCommands();

    const known = capture(() => commands.get("defaultAgent", true));
    expect(known.thrown).toBeUndefined();

    const legacy = capture(() => commands.get("account.other.dmPolicy", true));
    expect(legacy.thrown).toBeUndefined();
  });

  it("blocks settings delete without --execute (dry-run, exit 3, no write)", () => {
    settingsStore = { "custom.password": "SENTINEL_SECRET_7M4Q" };
    const { thrown } = capture(() => new SettingsCommands().delete("custom.password", true));

    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(3);
    const envelope = contractError.envelope();
    expect(envelope.op).toBe("settings delete");
    expect(envelope.error.code).toBe("WRITE_REQUIRES_EXECUTE");
    expect(envelope.error.dryRun).toBe(true);
    expect(envelope.error.plan).toEqual({
      key: "custom.password",
      valuePresent: true,
      legacy: false,
      known: false,
    });
    expect(JSON.stringify(envelope.error.plan)).not.toContain("SENTINEL_SECRET_7M4Q");
    expect(settingsStore["custom.password"]).toBe("SENTINEL_SECRET_7M4Q");
    expect(emitMock).not.toHaveBeenCalled();
  });

  it("declares the setting value as redacted command input", () => {
    expect(getCommandAccessMetadata(SettingsCommands).get("set")).toMatchObject({
      kind: "mutate",
      resource: "settings",
      action: "set",
      redactions: ["value"],
    });
  });

  it("deletes with --execute and emits config change", () => {
    settingsStore = { "custom.featureFlag": "on" };
    const { thrown, result } = capture(() => new SettingsCommands().delete("custom.featureFlag", true, true));

    expect(thrown).toBeUndefined();
    expect(result).toMatchObject({ status: "deleted", changedCount: 1 });
    expect(settingsStore["custom.featureFlag"]).toBeUndefined();
    expect(emitMock).toHaveBeenCalled();
  });

  it("fails delete of an unset key with SETTING_NOT_FOUND before the brake (exit 1, never 3)", () => {
    settingsStore = { "custom.featureFlag": "on" };
    const { thrown } = capture(() => new SettingsCommands().delete("custom.featureFlg", true));

    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(1);
    expect(contractError.envelope().error.code).toBe("SETTING_NOT_FOUND");
    expect(contractError.envelope().error.suggestions).toContain("custom.featureFlag");
  });

  it("supports --fields compact mode on settings list", () => {
    settingsStore = { "custom.featureFlag": "on" };
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (value?: unknown) => {
      if (typeof value === "string") lines.push(value);
    };
    try {
      new SettingsCommands().list(false, true, undefined, undefined, "key,value");
    } finally {
      console.log = originalLog;
    }
    const payload = JSON.parse(lines.join("\n")) as { items: Array<Record<string, unknown>> };
    expect(payload.items.length).toBeGreaterThan(0);
    for (const item of payload.items) {
      expect(Object.keys(item).sort()).toEqual(["key", "value"]);
    }
  });
});
