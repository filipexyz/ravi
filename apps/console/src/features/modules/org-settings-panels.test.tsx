import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, test } from "bun:test";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { McpSkillsSettingPanel, OrgSettingsMcpSkillsPanel } from "@/features/mcp/skills-setting-panel";
import { OrgGeneralScreen } from "@/features/org/general-screen";
import { WorkspaceProvider, type Workspace } from "@/features/shell/workspace";
import { orgScopedKey } from "@/lib/query-keys";
import { INSTALLED_DISTRIBUTION } from "@/server/console/modules/installed.generated";

import { installedOrgSettingsPanels } from "./installed-ui.generated";
import { OrgSettingsPanels, type OrgSettingsPanel } from "./org-settings-panels";

// The panels modules add to Organization settings are contributions to `core/org-settings-panels` (plan A3b, PR 5): the screen renders
// what the installed distribution lists, and does not name a module. The tests render the contributions, so they run on the root of the
// distribution they run in.

function panel(text: string): OrgSettingsPanel {
  function Fake() {
    return <p>{text}</p>;
  }
  return Fake;
}

function workspaceWith(features: string[]): Workspace {
  const byKey = Object.fromEntries(features.map((key) => [key, { enabled: true, visible: true }]));
  return {
    features: { byKey },
    organization: { id: "org", name: "Acme", slug: "acme", role: "owner" },
    platformOperator: false,
    projects: [],
    viewer: {},
  } as unknown as Workspace;
}

function show(node: ReactNode, features: string[] = [], seed?: (client: QueryClient) => void) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seed?.(client);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <WorkspaceProvider value={workspaceWith(features)}>{node}</WorkspaceProvider>
    </QueryClientProvider>,
  );
}

describe("OrgSettingsPanels", () => {
  test("renders the contributed panels in order, and nothing when no module contributes one", () => {
    expect(show(<OrgSettingsPanels panels={[panel("first"), panel("second")]} />)).toBe("<p>first</p><p>second</p>");
    expect(show(<OrgSettingsPanels panels={[]} />)).toBe("");
  });

  test("a panel that decides not to show leaves the others where they are", () => {
    const hidden: OrgSettingsPanel = () => null;
    expect(show(<OrgSettingsPanels panels={[panel("a"), hidden, panel("c")]} />)).toBe("<p>a</p><p>c</p>");
  });
});

describe("the panels of this distribution", () => {
  const panels = installedOrgSettingsPanels();

  test("the open distribution lists the MCP skills panel, and the cloud one the cloud agents' panel before it", () => {
    expect(panels.length).toBe(INSTALLED_DISTRIBUTION === "cloud" ? 2 : 1);
    expect(panels.at(-1)).toBe(OrgSettingsMcpSkillsPanel);
  });

  test("the screen is what it was: the cloud agents' key panel shows for an organization that has the feature, and for no other", () => {
    const withFeature = show(<OrgSettingsPanels panels={panels} />, ["console.cloud_agents"]);
    const withoutFeature = show(<OrgSettingsPanels panels={panels} />, ["console.meetings"]);
    // The open distribution has no panel at all; the cloud one gates its panel by the `console.cloud_agents` feature itself.
    expect(withoutFeature).toBe("");
    if (INSTALLED_DISTRIBUTION === "cloud") {
      expect(withFeature).toContain('id="cloud-agents"');
      expect(withFeature).toContain("Cloud agents");
    } else {
      expect(withFeature).toBe("");
    }
  });
});

describe("the MCP skills panel", () => {
  const seeded = (setting: { skillsEnabled: boolean; canManage: boolean }) => (client: QueryClient) =>
    client.setQueryData(orgScopedKey("org", "mcp", "settings"), setting);

  test("shows to owners and admins (canManage), with the switch where it is", () => {
    const on = show(<McpSkillsSettingPanel />, [], seeded({ skillsEnabled: true, canManage: true }));
    expect(on).toContain('id="mcp-skills"');
    expect(on).toContain("Skills over MCP");
    expect(on).toContain("Share Library skills with MCP clients");
    expect(on).toContain('aria-checked="true"');
    const off = show(<McpSkillsSettingPanel />, [], seeded({ skillsEnabled: false, canManage: true }));
    expect(off).toContain('aria-checked="false"');
  });

  test("shows nothing to other members, nor while the setting loads", () => {
    expect(show(<McpSkillsSettingPanel />, [], seeded({ skillsEnabled: true, canManage: false }))).toBe("");
    expect(show(<McpSkillsSettingPanel />)).toBe("");
  });

  test("the contribution shows only in an organization with MCP (console.connectors)", () => {
    const setting = seeded({ skillsEnabled: true, canManage: true });
    expect(show(<OrgSettingsMcpSkillsPanel />, ["console.connectors"], setting)).toContain('id="mcp-skills"');
    expect(show(<OrgSettingsMcpSkillsPanel />, ["console.settings"], setting)).toBe("");
  });
});

describe("the Organization settings screen", () => {
  const router = { back() {}, forward() {}, prefetch() {}, push() {}, refresh() {}, replace() {} } as unknown as AppRouterInstance;

  /** The whole screen, with the organization's settings already loaded, for an organization that has `features`. */
  function showScreen(features: string[]) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(orgScopedKey("org", "settings", "org"), {
      canManageMembers: true,
      currentRole: "owner",
      currentUserId: "user",
      id: "org",
      name: "Acme",
      slug: "acme",
      visibility: "private",
      members: [],
      tokens: [],
    });
    return renderToStaticMarkup(
      <AppRouterContext.Provider value={router}>
        <QueryClientProvider client={client}>
          <WorkspaceProvider value={workspaceWith(features)}>
            <OrgGeneralScreen />
          </WorkspaceProvider>
        </QueryClientProvider>
      </AppRouterContext.Provider>,
    );
  }

  test("shows its own panels, and the contributed one after them, only for an organization that has the feature", () => {
    const withFeature = showScreen(["console.settings", "console.cloud_agents"]);
    const without = showScreen(["console.settings"]);
    // Its own form is there in both.
    for (const html of [withFeature, without]) expect(html).toContain("Who can open pages is set in each project");
    expect(without).not.toContain('id="cloud-agents"');
    if (INSTALLED_DISTRIBUTION === "cloud") {
      expect(withFeature).toContain('id="cloud-agents"');
      // After the screen's own text: the contributed panels come last.
      expect(withFeature.indexOf('id="cloud-agents"')).toBeGreaterThan(withFeature.indexOf("Who can open pages is set in each project"));
    } else {
      expect(withFeature).not.toContain('id="cloud-agents"');
    }
  });

  test("the contributed panels come after the screen's own, the meetings panels included", () => {
    const html = showScreen(["console.settings", "console.meetings", "console.cloud_agents"]);
    const at = (heading: string) => html.indexOf(`>${heading}</h2>`);
    expect(at("Meetings")).toBeGreaterThan(-1);
    expect(at("Calendar recording")).toBeGreaterThan(at("Meetings"));
    if (INSTALLED_DISTRIBUTION === "cloud") expect(at("Cloud agents")).toBeGreaterThan(at("Calendar recording"));
    else expect(at("Cloud agents")).toBe(-1);
  });
});
