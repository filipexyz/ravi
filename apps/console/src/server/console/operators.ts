// `core/platform-operators`: who is a Ravi platform operator (the Ravi team, not an organization role), and
// how sign-in learns it. The core reads operators only through this service; it never touches the operator
// table or the identity-provider metadata that grants the role. The service is an extension point (see
// `.ravi/specs/console/modules`): the cloud distribution plugs in the platform module's implementation, and
// an installation without it uses the default below, where nobody is an operator and sign-in does no extra work.

import { ConsoleApiError } from "@/server/console/api-error";
import { INSTALLED_SERVICES } from "@/server/console/modules/installed.generated";

/** What the sign-in sync knows about the person who signed in. */
export type OperatorIdentity = {
  email: string;
  provider: string;
  providerUserId: string;
  rawProfile: Record<string, unknown>;
};

export type OperatorUser = {
  id: string;
  primaryEmail: string;
};

export type PlatformOperatorsService = {
  /**
   * Before the sign-in sync stores the identity: returns it with whatever the operator grant reads added to
   * its raw profile, and whether that was resolved (when it was not, an existing grant is kept, not revoked).
   */
  enrichIdentity<T extends OperatorIdentity>(identity: T): Promise<{ identity: T; operatorMetadataResolved: boolean }>;
  /** After the sign-in sync stored the user: grants, keeps or revokes the operator role to match the identity. */
  mirror(input: { identity: OperatorIdentity; user: OperatorUser; operatorMetadataResolved?: boolean }): Promise<void>;
  isOperator(user: Pick<OperatorUser, "id">): Promise<boolean>;
};

/** Default for installations without the platform module: nobody is an operator, and sign-in adds nothing. */
export const NO_PLATFORM_OPERATORS: PlatformOperatorsService = {
  async enrichIdentity(identity) {
    return { identity, operatorMetadataResolved: true };
  },
  async mirror() {},
  async isOperator() {
    return false;
  },
};

let override: PlatformOperatorsService | null = null;

/** Tests only: replaces the installed service until reset with `null`. */
export function setPlatformOperatorsServiceForTests(service: PlatformOperatorsService | null): void {
  override = service;
}

/** The platform-operators service of this distribution. */
export function platformOperatorsService(): PlatformOperatorsService {
  return override ?? INSTALLED_SERVICES["core/platform-operators"] ?? NO_PLATFORM_OPERATORS;
}

export function isPlatformOperator(user: Pick<OperatorUser, "id">): Promise<boolean> {
  return platformOperatorsService().isOperator(user);
}

export async function assertPlatformOperator(user: Pick<OperatorUser, "id">): Promise<void> {
  if (await isPlatformOperator(user)) return;
  throw new ConsoleApiError(403, { error: "forbidden" });
}

/** Paths of the console API that only a platform operator may call (bug triage across installations). */
export function isConsoleManageBugsPath(segments: string[]): boolean {
  const [area, resource] = segments;
  return (area === "manage" || area === "admin") && resource === "bugs";
}

export function platformOperatorPageOutcome(isOperator: boolean): "ok" | "not_found" {
  return isOperator ? "ok" : "not_found";
}
