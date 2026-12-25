// HTTP side of the authority document (spec console/authority, "Routes").
//
// Who reads what:
// - the installation credential (`subject_type = installation`, `cli/installation-auth.ts`) reads the installation's
//   full document: everyone linked there and their Ravi actions;
// - a `ravi login` session (`subject_type = user`) of that installation whose role holds `ravi.admin` (owner, admin)
//   reads the full document too: the links of `ravi link` belong to the login's installation, so until links move to
//   the installation credential this is how a daemon reads its own document;
// - any other `ravi login` session reads only its own user's entry (a document with `subject` set). It never sees the
//   other people linked on the installation.
// The installation always comes from the credential, never from the request.
//
// When the database is unavailable (and only then: not on any other error), the installation credential may get the
// signed copy this process last served for its installation, unchanged and for at most 10 minutes after its last read
// from the database. The token is still verified (it is signed). Anything else fails.

import { authenticateCliRequest } from "@/server/cli/auth";
import { roleAllows } from "@/server/console/authorization";
import { CliApiError, cliApiError } from "@/server/cli/errors";
import { authenticateInstallationRequest } from "@/server/cli/installation-auth";
import { getCliAccessTokenSecret, verifyCliAccessToken, type CliAccessTokenClaims } from "@/server/cli/tokens";
import { isDatabaseUnavailable } from "@/server/db/postgres-errors";

import {
  AuthorityNotConfiguredError,
  issueAuthorityDocument,
  issueAuthorityDocumentFromMemory,
  type IssuedAuthorityDocument,
} from "./document";
import { AuthorityKeyError } from "./keys";

type Installation = { id: string; organizationId: string };

/** What the route needs from the rest of the Console; tests pass their own. */
export type AuthorityReadDeps = {
  secret: () => string | null | undefined;
  verifyToken: (token: string, secret: string) => Promise<Pick<CliAccessTokenClaims, "subjectType" | "localInstallationId">>;
  authenticateInstallation: (request: Request, requestId: string) => Promise<Installation>;
  authenticateUser: (
    request: Request,
    requestId: string,
  ) => Promise<{ installation: Installation; consoleUserId: string; holdsRaviAdmin: boolean }>;
  issue: typeof issueAuthorityDocument;
  issueFromMemory: typeof issueAuthorityDocumentFromMemory;
};

export const defaultAuthorityReadDeps: AuthorityReadDeps = {
  secret: getCliAccessTokenSecret,
  verifyToken: verifyCliAccessToken,
  async authenticateInstallation(request, requestId) {
    const auth = await authenticateInstallationRequest(request, requestId);
    return { id: auth.installation.id, organizationId: auth.installation.organizationId };
  },
  async authenticateUser(request, requestId) {
    const auth = await authenticateCliRequest(request, requestId, { actor: "executor", touch: false });
    return {
      installation: { id: auth.localInstallation.id, organizationId: auth.organization.id },
      consoleUserId: auth.user.id,
      holdsRaviAdmin: sessionReadsWholeDocument(auth.membership.role),
    };
  },
  issue: issueAuthorityDocument,
  issueFromMemory: issueAuthorityDocumentFromMemory,
};

function bearerToken(request: Request): string | null {
  const match = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

/**
 * The signed document for the request's credential. Throws `CliApiError` for every refusal; 503 with reason
 * `authority_not_configured` when the Console has no signing key, `authority_unavailable` when the database is down and
 * there is no recent copy to hand out.
 */
export async function readAuthorityDocument(
  request: Request,
  requestId: string,
  deps: AuthorityReadDeps = defaultAuthorityReadDeps,
): Promise<IssuedAuthorityDocument> {
  const token = bearerToken(request);
  if (!token) throw cliApiError(401, "AUTH_REQUIRED");
  const secret = deps.secret();
  if (!secret) throw cliApiError(503, "SERVER_UNAVAILABLE", "CLI token issuer is not configured.");

  let claims: Awaited<ReturnType<AuthorityReadDeps["verifyToken"]>>;
  try {
    claims = await deps.verifyToken(token, secret);
  } catch {
    throw cliApiError(401, "AUTH_EXPIRED");
  }

  try {
    if (claims.subjectType === "installation") {
      return await deps.issue({ installation: await deps.authenticateInstallation(request, requestId) });
    }
    const user = await deps.authenticateUser(request, requestId);
    if (user.holdsRaviAdmin) return await deps.issue({ installation: user.installation });
    return await deps.issue({ installation: user.installation, subject: { consoleUserId: user.consoleUserId } });
  } catch (error) {
    if (error instanceof CliApiError) throw error;
    if (error instanceof AuthorityNotConfiguredError || error instanceof AuthorityKeyError) {
      throw cliApiError(503, "SERVER_UNAVAILABLE", "The Console cannot sign authority documents: no valid signing key.", {
        reason: "authority_not_configured",
      });
    }
    if (!isDatabaseUnavailable(error)) throw error;
    const fromMemory =
      claims.subjectType === "installation" ? deps.issueFromMemory({ installationId: claims.localInstallationId }) : null;
    if (fromMemory) return fromMemory;
    throw cliApiError(503, "SERVER_UNAVAILABLE", "The Console database is unavailable and there is no recent authority document.", {
      reason: "authority_unavailable",
    });
  }
}

/** Whether a `ravi login` session reads the installation's full document: its role holds `ravi.admin`. */
export function sessionReadsWholeDocument(role: Parameters<typeof roleAllows>[0]): boolean {
  return roleAllows(role, "ravi.admin");
}
