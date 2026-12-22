export const DEFAULT_CONSOLE_URL = "https://console.ravi.bot";

export interface CloudAuthUser {
  id?: string | null;
  email?: string | null;
  name?: string | null;
  displayName?: string | null;
}

export interface CloudAuthOrganization {
  id?: string | null;
  name?: string | null;
  slug?: string | null;
}

export interface CloudCredentials {
  version: 1;
  consoleUrl: string;
  installationId: string;
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: string | null;
  refreshTokenExpiresAt?: string | null;
  scopes: string[];
  user?: CloudAuthUser | null;
  organization?: CloudAuthOrganization | null;
  createdAt: string;
  updatedAt: string;
  /**
   * Names one login (one `ravi login`), not the machine: minted when the Console accepts the login, carried by every renewal
   * of it and never by another login saved next to it. It is what tells the logout "this login" from "another login of this
   * installation". Absent on a login saved before it existed (such a login is told apart by account id or token only).
   */
  loginId?: string;
}

export const CLOUD_AUTH_BACKENDS = ["file", "libsecret", "keychain"] as const;
export type CloudAuthBackendName = (typeof CLOUD_AUTH_BACKENDS)[number];

export const LEGACY_CLOUD_AUTH_USER_ID = "_legacy";

export interface CloudAuthStorePointer {
  version: 1;
  activeUserId: string;
  backend: CloudAuthBackendName;
}

export interface ActorPlatformIdentity {
  channel?: string;
  accountId?: string;
  platformUserId?: string;
  platformIdentityId?: string;
}

export interface ActorBinding {
  id?: string;
  contactId: string;
  actorPrincipal: string;
  consoleUserId: string;
  orgId: string;
  installationId: string;
  platformIdentity?: ActorPlatformIdentity | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface ActorBindingCacheRecord {
  version: 1;
  binding: ActorBinding;
  expiresAt: string;
  updatedAt: string;
}

/**
 * The Console pins every link call to the installation of the CLI session, so
 * none of these inputs carries an installation or organization id.
 */
export interface ActorBindingUnlinkInput {
  contactId?: string;
  bindingId?: string;
}

export interface ActorBindingResolveQuery {
  contactId?: string;
  consoleUserId?: string;
}

/** `POST /api/cli/link/requests`: ask the person to approve a binding in the browser. */
export interface LinkRequestCreateInput {
  contactId: string;
  platformIdentities?: ActorPlatformIdentity | null;
  requester?: { displayName?: string } | null;
  /** Email the chat platform reports for the person; the Console stores only a keyed hash. */
  expectedEmail?: string | null;
}

export type LinkRequestStatus = "pending" | "approved" | "denied" | "expired" | "cancelled";

export interface LinkRequestRecord {
  id: string;
  status: LinkRequestStatus;
  expiresAt: string;
  approvedAt?: string;
  failureReason?: string;
}

export type LinkRequestCreateResult =
  | { status: "already_linked"; binding: ActorBinding }
  | { status: "pending"; request: LinkRequestRecord; approveUrl: string };

export interface LinkRequestStatusResult {
  request: LinkRequestRecord;
  binding: ActorBinding | null;
}

export interface SafeCloudAuthSession {
  consoleUrl: string;
  user: CloudAuthUser | null;
  organization: CloudAuthOrganization | null;
  installation: {
    id: string;
  };
  scopes: string[];
  accessTokenExpiresAt: string | null;
  refreshTokenExpiresAt: string | null;
}

export interface ConsoleAuthConfig {
  consoleUrl?: string;
  authorizationUrl?: string;
  authUrl?: string;
  loginUrl?: string;
  verificationUri?: string;
  verificationUrl?: string;
  verificationUriComplete?: string;
  userCode?: string;
  deviceCode?: string;
  expiresIn?: number;
  interval?: number;
  provider?: string;
  configured?: boolean;
  clientId?: string | null;
  scopes?: string[];
  endpoints?: {
    deviceAuthorization?: string | null;
    token?: string | null;
    exchange?: string | null;
    refresh?: string | null;
    logout?: string | null;
    me?: string | null;
  };
  [key: string]: unknown;
}

export interface DeviceAuthorizationResponse {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresIn: number | null;
  interval: number | null;
}

export interface DeviceTokenResponse {
  accessToken: string;
  refreshToken?: string | null;
  idToken?: string | null;
  tokenType?: string | null;
  expiresIn?: number | null;
}

export interface ConsoleMeResponse {
  user?: CloudAuthUser | null;
  organization?: CloudAuthOrganization | null;
  org?: CloudAuthOrganization | null;
  installation?: { id?: string | null; installationId?: string | null } | null;
  installationId?: string | null;
  /** The Console's record of this local install. Its id is the installation every CLI call is pinned to. */
  localInstallation?: { id?: string | null; name?: string | null; status?: string | null } | null;
  scopes?: string[];
  accessTokenExpiresAt?: string | null;
  expiresAt?: string | null;
  refreshTokenExpiresAt?: string | null;
  [key: string]: unknown;
}

export interface CredentialExchangeInput {
  installationId: string;
  workosAccessToken?: string;
  providerAccessToken?: string;
  deviceCode?: string;
  userCode?: string;
  installation?: {
    name?: string;
    hostname?: string;
    platform?: string;
    raviVersion?: string;
    machineFingerprint?: string;
  };
}

export interface CredentialRefreshInput {
  refreshToken: string;
  installationId: string;
}

export interface LogoutInput {
  refreshToken: string;
  installationId: string;
}
