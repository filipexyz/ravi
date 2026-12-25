import { readFile } from "node:fs/promises";
import { z } from "zod";
import { cliApiError } from "@/server/cli/errors";

export const repositorySchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/).max(200).refine((v) => ![".", ".."].includes(v.split("/")[1] ?? ""));
const grantSchema = z.object({
  organizationId: z.string().min(1), projectId: z.string().min(1), repository: repositorySchema,
  allowedInstallationIds: z.union([z.literal("*"), z.array(z.string().min(1)).max(1000)]).optional(),
  revokedInstallationIds: z.array(z.string().min(1)).max(1000).default([]),
}).strict();
export const ownerPolicySchema = z.object({ version: z.literal(1), grants: z.array(grantSchema).max(1000) }).strict();
export type OwnerPolicy = z.infer<typeof ownerPolicySchema>;

export async function readOwnerPolicy(env: NodeJS.ProcessEnv): Promise<OwnerPolicy> {
  try {
    const path = env.RAVI_GITHUB_OWNER_POLICY_FILE;
    if (!path) throw new Error("missing");
    const bytes = await readFile(path);
    if (bytes.length > 256 * 1024) throw new Error("large");
    return ownerPolicySchema.parse(JSON.parse(bytes.toString("utf8")));
  } catch {
    throw cliApiError(503, "POLICY_DISABLED", "GitHub owner policy is missing or invalid on this Console.");
  }
}

export function assertOwnerPolicy(policy: unknown, input: { organizationId: string; projectId: string; repository: string; installationId: string }) {
  const parsed = ownerPolicySchema.safeParse(policy);
  if (!parsed.success) throw cliApiError(503, "POLICY_DISABLED", "GitHub owner policy is invalid.");
  const grants = parsed.data.grants.filter((g) => g.organizationId === input.organizationId && g.projectId === input.projectId && g.repository.toLowerCase() === input.repository.toLowerCase());
  const grant = grants.length === 1 ? grants[0] : null;
  if (!grant || grant.revokedInstallationIds.includes(input.installationId) ||
      !(grant.allowedInstallationIds === "*" || grant.allowedInstallationIds?.includes(input.installationId))) {
    throw cliApiError(403, "REPO_NOT_SELECTED", "This project, repository and installation have no GitHub owner grant.");
  }
}
