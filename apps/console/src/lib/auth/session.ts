import { withAuth, type NoUserInfo, type UserInfo } from "@workos-inc/authkit-nextjs";
import type { User } from "@workos-inc/node";
import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import { isAnonymousModeEnabled, isWorkOSConfigured } from "./config";
import { isOidcConfigured, oidcModeEnabled } from "./oidc-config";
import { OIDC_SESSION_COOKIE } from "./oidc-transaction";
import type { OidcVerifiedIdentity } from "./oidc-client";
export { configuredWorkOSRedirectUri, isAnonymousModeEnabled, isWorkOSConfigured } from "./config";

export type ConsoleRole = "owner" | "admin" | "developer" | "viewer" | "billing";

export const WORKOS_PROVIDER = "workos" as const;

export type ConsoleViewer = {
  name: string;
  email: string;
  mark: string;
};

export type ConsoleAuthState = {
  mode: "workos" | "anonymous" | "oidc";
  /** `lineageId` ties every credential issued from this browser session to its sign-in (`oidc-lineage.ts`). */
  oidc?: OidcVerifiedIdentity & { userId: string; lineageId?: string; lineageVerifiedUntil?: Date };
  initialAuth?: Omit<UserInfo | NoUserInfo, "accessToken">;
  viewer: ConsoleViewer;
};

export async function getConsoleAuthState(): Promise<ConsoleAuthState> {
  if (oidcModeEnabled()) {
    if (!isOidcConfigured()) redirect("/login?auth=missing-config");
    const auth = await getConsoleApiAuthState();
    if (!auth) redirect("/login");
    return auth;
  }
  if (isAnonymousModeEnabled()) {
    return {
      mode: "anonymous",
      viewer: {
        name: "Anonymous Developer",
        email: "anonymous@local",
        mark: "A",
      },
    };
  }

  if (!isWorkOSConfigured()) {
    redirect("/login?auth=missing-config");
  }

  const auth = await withAuth({ ensureSignedIn: true });
  const { accessToken: _accessToken, ...initialAuth } = auth;

  return {
    mode: "workos",
    initialAuth,
    viewer: viewerFromUser(auth.user),
  };
}

export async function getConsoleApiAuthState(): Promise<ConsoleAuthState | null> {
  if (oidcModeEnabled()) {
    if (!isOidcConfigured()) return null;
    const { readOidcBrowserSession } = await import("./oidc-store");
    const identity = await readOidcBrowserSession((await cookies()).get(OIDC_SESSION_COOKIE)?.value);
    if (!identity) return null;
    return { mode: "oidc", oidc: identity,
      viewer: { name: identity.name, email: identity.email, mark: identity.name.slice(0, 1).toUpperCase() } };
  }
  if (isAnonymousModeEnabled()) {
    return {
      mode: "anonymous",
      viewer: {
        name: "Anonymous Developer",
        email: "anonymous@local",
        mark: "A",
      },
    };
  }

  if (!isWorkOSConfigured()) {
    return null;
  }

  const auth = await withAuth();
  if (!auth.user) return null;

  const { accessToken: _accessToken, ...initialAuth } = auth;

  return {
    mode: "workos",
    initialAuth,
    viewer: viewerFromUser(auth.user),
  };
}

function viewerFromUser(user: User): ConsoleViewer {
  const firstName = user.firstName?.trim();
  const lastName = user.lastName?.trim();
  const email = user.email ?? "user@ravi.bot";
  const name = [firstName, lastName].filter(Boolean).join(" ") || email;

  return {
    name,
    email,
    mark: (firstName ?? email).slice(0, 1).toUpperCase(),
  };
}
