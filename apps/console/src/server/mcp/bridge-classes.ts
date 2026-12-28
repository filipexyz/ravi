// `PATCH /api/internal/mcp/bridges/[bridgeId]`: the "Allow changes" switch of a person's bridge. It sets the bridge's capability
// classes to reads only or to reads and changes; the Console endpoint then lists and runs writes only on a bridge with `write`
// (`console-tools.ts`). Turning changes on takes write access to the bridge's project (`project.write`), the same access that
// creates a bridge with changes allowed, so the switch never grants more than creating a new bridge would. Turning them off only
// removes authority and takes read access to the project (anyone who sees the bridge there; revoking it needs no more). The
// decision is made on the locked row in the same transaction as the change and its audit event (`write.ts`). See
// `.ravi/specs/console/mcp-bridges/SPEC.md` (Capability classes on the Console endpoint).

import { z } from "zod";

import { decideProjectAccess, loadProjectMembershipRole, type ProjectAccessAction } from "@/server/console/project-access";

import { READ_ONLY_CAPABILITY_CLASSES, READ_WRITE_CAPABILITY_CLASSES } from "./capability-classes";
import { updateBridgeCapabilityClasses } from "./write";
import type { MemberRole } from "@/server/console/authorization";

/** The signed-in member changing the bridge, as the route resolved it (session, selected organization, feature gate). */
export type BridgeClassesWorkspace = {
  mode: string;
  user: { id: string };
  organization: { id: string };
  membership: { role: MemberRole };
};

export type BridgeClassesDeps = {
  /** The member's active role in a project, or null; defaults to `project_memberships`. */
  projectRole?: (input: { userId: string; projectId: string }) => Promise<MemberRole | null>;
  update?: typeof updateBridgeCapabilityClasses;
};

export type BridgeClassesResponse = { status: number; body: Record<string, unknown> };

const bridgeIdSchema = z.string().uuid();

/** Exactly `["read"]` or `["read","write"]`, in that order: the two settings of the switch. Nothing else is accepted. */
const bodySchema = z
  .object({
    allowedCapabilityClasses: z.union([
      z.tuple([z.literal("read")]),
      z.tuple([z.literal("read"), z.literal("write")]),
    ]),
  })
  .strict();

export async function patchBridgeCapabilityClasses(
  input: { workspace: BridgeClassesWorkspace; bridgeId: string; body: unknown; requestId: string },
  deps: BridgeClassesDeps = {},
): Promise<BridgeClassesResponse> {
  const bridgeId = bridgeIdSchema.safeParse(input.bridgeId);
  if (!bridgeId.success) return error(404, "bridge_not_found");
  const parsed = bodySchema.safeParse(input.body);
  if (!parsed.success) return error(400, "payload_invalid");
  const allowWrites = parsed.data.allowedCapabilityClasses.length === 2;
  const classes = allowWrites ? READ_WRITE_CAPABILITY_CLASSES : READ_ONLY_CAPABILITY_CLASSES;

  const { workspace } = input;
  const projectRole = deps.projectRole ?? ((input: { userId: string; projectId: string }) => loadProjectMembershipRole(input.projectId, input.userId));
  const result = await (deps.update ?? updateBridgeCapabilityClasses)({
    organizationId: workspace.organization.id,
    bridgeId: bridgeId.data,
    classes,
    actor: { type: workspace.mode === "anonymous" ? "anonymous" : "user", userId: workspace.user.id },
    requestId: input.requestId,
    canChange: async ({ projectId }) =>
      decideProjectAccess(
        {
          organizationRole: workspace.membership.role,
          projectRole: await projectRole({ userId: workspace.user.id, projectId }),
        },
        bridgeClassesAccess(allowWrites),
      ),
  });

  switch (result.status) {
    case "updated":
      return {
        status: 200,
        body: { status: "ok", bridgeId: result.bridgeId, allowedCapabilityClasses: result.after, changed: result.changed },
      };
    case "not_found":
      return error(404, "bridge_not_found");
    case "forbidden":
      return error(403, "bridge_forbidden");
    case "managed":
      return error(409, "bridge_managed");
    case "revoked":
      return error(409, "bridge_revoked");
  }
}

/** The project access the switch takes: write to allow changes, read to turn them off. */
export function bridgeClassesAccess(allowWrites: boolean): ProjectAccessAction {
  return allowWrites ? "write" : "read";
}

function error(status: number, code: string): BridgeClassesResponse {
  return { status, body: { status: "error", code } };
}
