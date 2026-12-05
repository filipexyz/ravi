import "reflect-metadata";
import { describe, expect, it } from "bun:test";
import type { ContextCapability, ContextRecord } from "../../router/router-db.js";
import { buildRegistry } from "../../cli/registry-snapshot.js";
import { CloudScopeCommands } from "../../cli/commands/cloud-scope.js";
import { ProjectsCommands } from "../../cli/commands/projects.js";
import { dispatch } from "./dispatcher.js";

// `--flag [value]` options reach the gateway as a string when a value is given and as `true` when the
// flag comes bare (what commander hands to the command). The input schema inferred from the flag
// shape used to accept only a string, so the bare flag was refused at the gateway with USAGE_ERROR
// ("expected string, received boolean") while the local CLI accepted it.

const registry = buildRegistry([ProjectsCommands, CloudScopeCommands]);

function find(fullName: string) {
  const cmd = registry.commands.find((candidate) => candidate.fullName === fullName);
  if (!cmd) throw new Error(`fixture missing: ${fullName}`);
  return cmd;
}

function context(capabilities: ContextCapability[], agentId: string | null = "optional-value-agent"): ContextRecord {
  return {
    contextId: "ctx_optional_value",
    contextKey: "rctx_optional_value",
    kind: "test-runtime",
    ...(agentId ? { agentId } : {}),
    capabilities,
    metadata: { authorityMode: "delegated" },
    createdAt: Date.now(),
  };
}

const ALL: ContextCapability[] = [
  { permission: "mutate", objectType: "projects", objectId: "create", source: "test" } as ContextCapability,
  { permission: "mutate", objectType: "cloud.scope", objectId: "set", source: "test" } as ContextCapability,
  { permission: "mutate", objectType: "cloud.scope", objectId: "clear", source: "test" } as ContextCapability,
];

async function usageIssue(result: Awaited<ReturnType<typeof dispatch>>): Promise<string | null> {
  const body = (await result.response.clone().json()) as { error?: { code?: string; message?: string } };
  return body.error?.code === "USAGE_ERROR" ? String(body.error.message ?? "USAGE_ERROR") : null;
}

describe("gateway input for options with an optional value", () => {
  it("projects create --default-page-site: the bare flag (true) and a slug both pass the input schema", async () => {
    const cmd = find("projects.create");
    for (const value of [true, "demo"]) {
      const result = await dispatch(
        cmd,
        { slug: "demo", defaultPageSite: value },
        {},
        { contextRecord: context(ALL), emitAudit: () => {} },
      );
      expect(await usageIssue(result)).toBeNull();
    }
  });

  it("still refuses what the CLI can never produce: false and non-string values", async () => {
    const cmd = find("projects.create");
    for (const value of [false, 1, {}]) {
      const result = await dispatch(
        cmd,
        { slug: "demo", defaultPageSite: value },
        {},
        { contextRecord: context(ALL), emitAudit: () => {} },
      );
      expect(await usageIssue(result)).not.toBeNull();
    }
  });

  it("cloud scope set: --session, --agent and --workspace accept the bare flag too (same class)", async () => {
    const cmd = find("cloud.scope.set");
    for (const field of ["session", "agent", "workspace"]) {
      const result = await dispatch(
        cmd,
        { project: "p", [field]: true },
        {},
        { contextRecord: context(ALL), emitAudit: () => {} },
      );
      expect(await usageIssue(result)).toBeNull();
    }
  });

  it("cloud scope clear: a bare --workspace resolves to the caller's directory, not the daemon's", async () => {
    const cmd = find("cloud.scope.clear");
    const result = await dispatch(
      cmd,
      { workspace: true },
      {},
      { contextRecord: context(ALL, null), emitAudit: () => {}, cwd: "/tmp/caller-workspace-a" },
    );
    const text = await result.response.clone().text();
    expect(text).toContain("/tmp/caller-workspace-a");
    expect(text).not.toContain(process.cwd());
  });

  it("cloud scope clear: a bare --workspace with no caller cwd fails closed instead of using the daemon's", async () => {
    const result = await dispatch(
      find("cloud.scope.clear"),
      { workspace: true },
      {},
      { contextRecord: context(ALL, null), emitAudit: () => {} },
    );
    const text = await result.response.clone().text();
    expect(text).toContain("no usable working directory");
    expect(text).not.toContain(process.cwd());
  });

  it("cloud scope clear: an agent turn never takes its workspace from the cwd it declares", async () => {
    const result = await dispatch(
      find("cloud.scope.clear"),
      { workspace: true },
      {},
      { contextRecord: context(ALL), emitAudit: () => {}, cwd: "/tmp/caller-workspace-a" },
    );
    const text = await result.response.clone().text();
    expect(text).toContain("no usable working directory");
    expect(text).not.toContain("/tmp/caller-workspace-a");
  });

  it("a required-value option still refuses the bare flag", async () => {
    const cmd = find("projects.create");
    const result = await dispatch(
      cmd,
      { slug: "demo", visibility: true },
      {},
      { contextRecord: context(ALL), emitAudit: () => {} },
    );
    expect(await usageIssue(result)).not.toBeNull();
  });
});
