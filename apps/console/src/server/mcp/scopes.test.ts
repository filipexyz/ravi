import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { listOperationDefinitions } from "@/server/console/operations/registry";

import {
  BRIDGE_RESOURCE_SCOPES,
  CONSOLE_RESOURCE_SCOPES,
  CONSOLE_SCOPES,
  discovery,
  protectedResourceMetadata,
  scopesSupported,
} from "../../../workers/mcp/src/oauth";
import { BRIDGE_TOKEN, makeEnv } from "../../../workers/mcp/src/test-support";
import { CONSOLE_MCP_SCOPES as CONSOLE_TOOLS_SCOPES } from "./console-tools";
import {
  CONSOLE_MCP_SCOPES,
  isSupportedMcpScope,
  MCP_CONNECT_SCOPE,
  MCP_SCOPE_CATALOG,
  mcpScopeCopy,
  mcpScopesOf,
  WRITE_CONSENT_GROUPS,
  writeConsentGroupsFor,
} from "./scopes";

// The one scope catalog of the Console against the Worker's lists, and the write consent copy against every MCP write of
// the registry. See `.ravi/specs/console/mcp-bridges/SPEC.md` (Scopes) and CHECKS.md (Scopes and consent copy).

type Fixture = { definitions: Array<{ id: string; class: string; surfaces: string[] }> };

const FIXTURE = join(process.cwd(), "src/server/console/operations/operations-parity.fixture.json");
const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as Fixture;
const fixtureMcpWrites = fixture.definitions
  .filter((definition) => definition.class === "write" && definition.surfaces.includes("mcp"))
  .map((definition) => definition.id);

describe("the scope catalog and the Worker", () => {
  test("list the same scopes for each MCP server, in the same order", () => {
    expect(mcpScopesOf("bridge")).toEqual([...BRIDGE_RESOURCE_SCOPES]);
    expect(mcpScopesOf("console")).toEqual([...CONSOLE_RESOURCE_SCOPES]);
    expect(CONSOLE_MCP_SCOPES).toEqual(CONSOLE_SCOPES);
    expect(CONSOLE_TOOLS_SCOPES).toBe(CONSOLE_MCP_SCOPES);
    expect(MCP_SCOPE_CATALOG.map((scope) => scope.id)).toEqual(scopesSupported());
    expect(new Set(MCP_SCOPE_CATALOG.map((scope) => scope.id)).size).toBe(MCP_SCOPE_CATALOG.length);
    expect(MCP_CONNECT_SCOPE).toBe(BRIDGE_RESOURCE_SCOPES[0]);
  });

  test("the Console resource and the issuers name all three Console scopes, the skills scope included", () => {
    const env = makeEnv();
    const consoleScopes = ["mcp.console.tools.read", "mcp.console.tools.write", "mcp.console.skills.read"];
    expect(mcpScopesOf("console")).toEqual(consoleScopes);
    expect(protectedResourceMetadata(env, { kind: "console", bridgeToken: BRIDGE_TOKEN }).scopes_supported).toEqual(consoleScopes);
    for (const scope of consoleScopes) {
      expect(discovery(env, BRIDGE_TOKEN).scopes_supported).toContain(scope);
      expect(discovery(env).scopes_supported).toContain(scope);
      expect(protectedResourceMetadata(env).scopes_supported).toContain(scope);
    }
    expect(protectedResourceMetadata(env, { kind: "bridge", bridgeToken: BRIDGE_TOKEN }).scopes_supported).not.toContain(
      "mcp.console.skills.read",
    );
  });

  test("the approve route's supported set is the catalog", () => {
    for (const scope of scopesSupported()) expect(isSupportedMcpScope(scope)).toBe(true);
    expect(isSupportedMcpScope("mcp.console.skills.read")).toBe(true);
    expect(isSupportedMcpScope("mcp.console.skills.write")).toBe(false);
    expect(isSupportedMcpScope("")).toBe(false);
  });
});

describe("the write consent groups", () => {
  test("every MCP write of the registry fixture belongs to exactly one group (28 today)", () => {
    expect(fixtureMcpWrites).toHaveLength(28);
    const orphans = fixtureMcpWrites.filter((id) => writeConsentGroupsFor(id).length !== 1);
    expect(orphans).toEqual([]);
  });

  test("every MCP write of this distribution's registry belongs to exactly one group", () => {
    const writes = listOperationDefinitions()
      .filter((definition) => definition.class === "write" && definition.surfaces.includes("mcp"))
      .map((definition) => definition.id);
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.filter((id) => writeConsentGroupsFor(id).length !== 1)).toEqual([]);
  });

  test("each group's copy was written for the writes it holds; a new write means reading the copy again", () => {
    // A write added under an existing prefix fails here until its group's text is checked against it and the list below
    // is updated, so the consent screen never promises less than a token with the write scope can do.
    const byGroup = Object.fromEntries(
      WRITE_CONSENT_GROUPS.map((group) => [group.key, fixtureMcpWrites.filter((id) => writeConsentGroupsFor(id)[0] === group)]),
    );
    expect(byGroup).toEqual({
      bases: [
        "ravi.bases.charts.create",
        "ravi.bases.charts.update",
        "ravi.bases.create",
        "ravi.bases.properties.create",
        "ravi.bases.properties.update",
        "ravi.bases.rows.agent_fill",
        "ravi.bases.views.create",
        "ravi.bases.views.rows.archive",
        "ravi.bases.views.rows.create",
        "ravi.bases.views.rows.update",
        "ravi.bases.views.update",
      ],
      pages: ["ravi.pages.comments.mark_read", "ravi.pages.comments.reply", "ravi.pages.ship"],
      mail: ["ravi.mail.send"],
      messages: ["ravi.channels.deliver", "ravi.inbox.notify"],
      "cloud-agents": [
        "ravi.cloud_agents.approvals.decide",
        "ravi.cloud_agents.questions.answer",
        "ravi.cloud_agents.runs.message",
        "ravi.cloud_agents.runs.start",
        "ravi.cloud_agents.runs.stop",
      ],
      "external-agents": ["ravi.actions.cursor.launch", "ravi.actions.devin.start"],
      "library-feedback": ["ravi.bugs.comment", "ravi.bugs.create", "ravi.feedback.submit", "ravi.library.propose"],
    });
  });

  test("prefixes end at a segment and no two groups share one", () => {
    const prefixes = WRITE_CONSENT_GROUPS.flatMap((group) => [...group.prefixes]);
    expect(new Set(prefixes).size).toBe(prefixes.length);
    for (const prefix of prefixes) expect(prefix).toMatch(/^ravi\.[a-z_]+\.$/);
    // A sibling whose name only starts like a prefix belongs to no group.
    expect(writeConsentGroupsFor("ravi.basesx.create")).toEqual([]);
    expect(writeConsentGroupsFor("ravi.mail")).toEqual([]);
  });
});

describe("the consent copy", () => {
  test("the write scope carries its group list and a caution", () => {
    const copy = mcpScopeCopy("mcp.console.tools.write", "Claude");
    expect(copy?.items?.map((item) => item.label)).toEqual([
      "Bases",
      "Pages",
      "Mail",
      "Messages",
      "Cloud agents",
      "External agents",
      "Library and feedback",
    ]);
    expect(copy?.caution).toContain("Claude");
  });

  test("the skills scope names the client in its text and caution", () => {
    expect(mcpScopeCopy("mcp.console.skills.read", "Claude")).toEqual({
      text: "Offer your organization's published Library skills to Claude as instructions it may follow",
      caution: "A skill can tell Claude to run tools or code.",
    });
  });

  test("a client name is filled in literally, and a scope outside the catalog has no copy", () => {
    expect(mcpScopeCopy("mcp.console.skills.read", "$& $1 {client}")?.caution).toBe("A skill can tell $& $1 {client} to run tools or code.");
    expect(mcpScopeCopy("mcp.console.tools.read", "X")?.items).toBeUndefined();
    expect(mcpScopeCopy("mcp.unknown", "X")).toBeNull();
  });
});
