/**
 * Who is looking at a credential link: the signed-in account, never a workspace.
 *
 * `getConsoleWorkspace` syncs the sign-in into an organization, and with a
 * WorkOS session it sets a removed or suspended membership back to active
 * (`upsertMembership`). Opening `/credential/<token>` or sending its form must
 * never give access back, even while the person still has a valid session. So
 * these two paths resolve only the account (`getConsoleUserFromAuth`, which
 * writes no membership), and `intakes.ts` reads, never writes, whether that
 * account is still an active member of the request's organization.
 */

import type { ConsoleAuthState } from "@/lib/auth/session";
import {
  ConsoleEmailVerificationRequiredError,
  ConsoleWorkspaceSelectionRequiredError,
  getConsoleUserFromAuth,
} from "@/server/console/workspace";
import { getCredentialPageState, type CredentialPageState } from "@/server/credentials/intakes";

export type CredentialViewerDeps = {
  /** The signed-in account. Must not create, change or reactivate any membership. */
  getUser: (auth: ConsoleAuthState) => Promise<{ id: string }>;
};

export const credentialViewerDeps: CredentialViewerDeps = { getUser: getConsoleUserFromAuth };

/**
 * The account id, or null when the sign-in resolves to no usable account (the
 * page shows "wrong person", the submit route answers 403). Other failures
 * (database down) are thrown, so they are not mistaken for a refusal.
 */
export async function credentialViewerUserId(
  auth: ConsoleAuthState,
  deps: CredentialViewerDeps = credentialViewerDeps,
): Promise<string | null> {
  try {
    return (await deps.getUser(auth)).id;
  } catch (error) {
    if (error instanceof ConsoleWorkspaceSelectionRequiredError || error instanceof ConsoleEmailVerificationRequiredError) {
      return null;
    }
    throw error;
  }
}

export type CredentialPageDeps = CredentialViewerDeps & {
  pageState: (input: { token: string; viewerUserId: string | null }) => Promise<CredentialPageState>;
};

export const credentialPageDeps: CredentialPageDeps = { ...credentialViewerDeps, pageState: getCredentialPageState };

/** What `/credential/<token>` shows. Opening it changes nothing, membership included. */
export async function credentialPageForViewer(
  input: { auth: ConsoleAuthState; token: string },
  deps: CredentialPageDeps = credentialPageDeps,
): Promise<CredentialPageState> {
  // As before this change, a page that cannot resolve the account shows "wrong person".
  const viewerUserId = await credentialViewerUserId(input.auth, deps).catch(() => null);
  return deps.pageState({ token: input.token, viewerUserId });
}
