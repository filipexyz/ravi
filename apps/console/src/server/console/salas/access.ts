// Whether Salas is on for a member: the organization's entitlement to `console.salas` and the member's role holding
// `console.salas.access`. Project read is the envelope's check (a Pages session proves it for the site's project).

import type { MemberRole } from "@/server/console/authorization";
import { getConsoleFeatureAccessForOrganizationRole } from "@/server/console/feature-access";

export async function salasFeatureEnabledFor(input: { organizationId: string; role: MemberRole | null }): Promise<boolean> {
  const access = await getConsoleFeatureAccessForOrganizationRole(input);
  const feature = access.byKey["console.salas"];
  return Boolean(feature?.available && feature.authorized);
}
