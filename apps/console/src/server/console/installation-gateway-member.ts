import { roleAllows, type MemberRole } from "@/server/console/authorization/roles";

/**
 * Whether a Console member may queue gateway calls for the organization's installations: an active membership whose role
 * holds `organization.installations.control` (the owner role holds the whole catalog; any other role only when granted).
 */
export function memberMayDriveInstallations(membership: { status: string; role: MemberRole | null | undefined }): boolean {
  return membership.status === "active" && roleAllows(membership.role, "organization.installations.control");
}
