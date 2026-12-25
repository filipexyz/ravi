// The panels modules add to Organization settings: the contribution point `core/org-settings-panels` (plan A3b, PR 5). A contribution is
// a component that decides for itself whether it shows (the cloud agents' panel checks the `console.cloud_agents` feature); the screen
// renders what the installed distribution lists, in the order it lists them, after its own panels. The list comes from the generated
// root `installed-ui.generated.tsx`, which only `features/org/general-screen.tsx` reads, so no module is named by the screen.

import type { ComponentType } from "react";

export type OrgSettingsPanel = ComponentType;

/** The contributed panels, in order. The list is fixed for a distribution, so the position is a stable key. */
export function OrgSettingsPanels({ panels }: { panels: readonly OrgSettingsPanel[] }) {
  return (
    <>
      {panels.map((Panel, index) => (
        <Panel key={index} />
      ))}
    </>
  );
}
