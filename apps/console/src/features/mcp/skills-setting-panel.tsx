"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useFeature, useOrgKey } from "@/features/shell/workspace";
import { api, describeError } from "@/lib/api/client";
import { Switch } from "@/ui/form";
import { Panel } from "@/ui/layout";
import { useToast } from "@/ui/toast";

/** What `GET|PATCH /api/internal/mcp/settings` answers (`src/server/mcp/org-settings.ts`). */
export type McpSkillsSetting = { skillsEnabled: boolean; canManage: boolean; changed?: boolean };

const PATH = "/api/internal/mcp/settings";

/**
 * What the mcp module contributes to `core/org-settings-panels`: the switch that serves the organization's published Library
 * skills to people's MCP clients. Only owners and admins see it (the settings answer `canManage`), and only in an organization
 * with MCP (`console.connectors`). The screen of Organization settings does not know this module; the generated root lists it.
 */
export function OrgSettingsMcpSkillsPanel() {
  return useFeature("console.connectors") ? <McpSkillsSettingPanel /> : null;
}

export function McpSkillsSettingPanel() {
  const setting = useMcpSkillsSetting();
  // Nothing while loading, on an error, or for a member who cannot change it: the panel is for owners and admins.
  if (!setting.data?.canManage) return null;
  return <McpSkillsSettingView setting={setting.data} />;
}

/** The panel itself, for a member who may change the switch. */
export function McpSkillsSettingView({ setting }: { setting: McpSkillsSetting }) {
  const save = useSaveMcpSkillsSetting();
  const toast = useToast();
  return (
    <Panel as="section" padded>
      <div className="space-y-3" id="mcp-skills">
        <h2 className="text-[15px] font-semibold text-ink">Skills over MCP</h2>
        <Switch
          checked={setting.skillsEnabled}
          description={
            <>
              MCP clients signed in to this organization receive its published Library skills, and those of the projects each
              person can open. Turning this off hides them from every client at once; the Library itself does not change.
            </>
          }
          disabled={save.isPending}
          label="Share Library skills with MCP clients"
          onChange={(skillsEnabled) =>
            save.mutate(
              { skillsEnabled },
              {
                onError: (error) => toast.show(describeError(error), "err"),
                onSuccess: () =>
                  toast.show(skillsEnabled ? "MCP clients receive the Library's skills now." : "MCP clients no longer receive skills."),
              },
            )
          }
        />
      </div>
    </Panel>
  );
}

export function useMcpSkillsSetting() {
  const orgKey = useOrgKey();
  return useQuery({
    queryFn: () => api.get<McpSkillsSetting>(PATH),
    queryKey: orgKey("mcp", "settings"),
  });
}

function useSaveMcpSkillsSetting() {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { skillsEnabled: boolean }) => api.patch<McpSkillsSetting>(PATH, input),
    onSuccess: (data) => queryClient.setQueryData(orgKey("mcp", "settings"), data),
  });
}
