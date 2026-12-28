// The Ravi operation families a cloud run can call: the MCP operations allowed
// for a project-bound actor, grouped by area. The preamble names only these
// and the capability manifest lists them.

import { listOperationDefinitions, operationAllowedForBoundProject } from "@/server/console/operations/registry";

export type CloudOperationFamily = "projects" | "pages" | "comments" | "bases" | "knowledge" | "meetings" | "mail" | "delivery" | "cloud_agents" | "actions";

const FAMILY_ORDER: readonly CloudOperationFamily[] = [
  "projects",
  "pages",
  "comments",
  "bases",
  "knowledge",
  "meetings",
  "mail",
  "delivery",
  "cloud_agents",
  "actions",
];

/** The family of an operation id (`ravi.<area>.…`), or null for an area a cloud run never gets. */
export function cloudOperationFamily(id: string): CloudOperationFamily | null {
  const [, area, sub] = id.split(".");
  switch (area) {
    case "projects":
      return "projects";
    case "pages":
      return sub === "comments" ? "comments" : "pages";
    case "bases":
      return "bases";
    case "knowledge":
      return "knowledge";
    case "meetings":
    case "calendar":
      return "meetings";
    case "mail":
      return "mail";
    case "channels":
    case "inbox":
      return "delivery";
    case "cloud_agents":
      return "cloud_agents";
    case "actions":
      return "actions";
    default:
      return null;
  }
}

/** The families with at least one operation a run's `ravi` server serves, in a stable order. */
export function cloudOperationFamilies(): CloudOperationFamily[] {
  const present = new Set<CloudOperationFamily>();
  for (const definition of listOperationDefinitions()) {
    if (!definition.surfaces.includes("mcp") || !operationAllowedForBoundProject(definition.id)) continue;
    const family = cloudOperationFamily(definition.id);
    if (family) present.add(family);
  }
  return FAMILY_ORDER.filter((family) => present.has(family));
}
