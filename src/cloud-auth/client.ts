import { randomUUID } from "node:crypto";
import { inspectExecutionPlane } from "../isolation/execution-plane.js";
import { projectPublicIssues } from "../cli/redaction.js";
import { fetchWithTimeout } from "../utils/paths.js";
import {
  CloudAuthError,
  RenewalNotSentError,
  RenewalNotStoredError,
  type CloudAuthErrorCode,
  classifyConsoleNetworkError,
  normalizeCloudAuthErrorCode,
  ConsoleRequestInterruptedError,
  isConsoleRequestInterruptedError,
  RenewalAnswerUnreadableError,
  mimeTypeOrNull,
} from "./errors.js";
import {
  canRememberUncertainRefresh,
  clearUncertainRefresh,
  forgetUnstoredRenewal,
  isRefreshUncertain,
  recordUncertainRefresh,
  rememberUnstoredRenewal,
  unstoredRenewalOf,
} from "./refresh-uncertain.js";
import { parseActorBinding } from "./actor-bindings.js";
import type {
  ActorBinding,
  ActorBindingResolveQuery,
  ActorBindingUnlinkInput,
  CloudAuthOrganization,
  CloudAuthUser,
  CloudCredentials,
  ConsoleAuthConfig,
  ConsoleMeResponse,
  CredentialExchangeInput,
  CredentialRefreshInput,
  DeviceAuthorizationResponse,
  DeviceTokenResponse,
  LinkRequestCreateInput,
  LinkRequestCreateResult,
  LinkRequestRecord,
  LinkRequestStatus,
  LinkRequestStatusResult,
  LogoutInput,
} from "./types.js";
import { DEFAULT_CONSOLE_URL } from "./types.js";
import { completeVerificationUri } from "./verification-uri.js";
import { readCloudLastIdentity } from "./last-identity.js";
import { clearCloudLoginLostIf, recordCloudLoginLostIf } from "./login-lost.js";
import { withCloudRefreshLock } from "./refresh-lock.js";
import {
  cloudAuthBackendEnumeratesLogins,
  storeLockOpens,
  deleteCloudCredentials,
  deleteCloudCredentialsIfHolding,
  listCloudAuthUserIds,
  readCloudCredentials,
  readCloudCredentialsForUser,
  type WriteCloudCredentialsOptions,
  WRITE_NOT_STORED,
} from "./storage.js";
import { logger } from "../utils/logger.js";

const log = logger.child("cloud-auth:client");
import type { TurnLinkFlow } from "../identity-link/turn-link-copy.js";

/** `timeoutMs` is the deadline of this one call; a fetch without a deadline of its own (a test double) ignores it. */
type FetchLike = (
  url: string,
  init?: RequestInit,
  timeoutMs?: number,
  bodyDeadline?: "total" | "idle",
) => Promise<Response>;

/** Per-call limits of one Console request. Omitted fields keep the client defaults (`timeoutMs`: 30 s, no signal). */
export interface ConsoleRequestLimits {
  /** Local deadline of this call alone; never changes the deadline of any other call of the client. */
  timeoutMs?: number;
  /** The caller's cancel: it ends the wait as `CONSOLE_REQUEST_CANCELLED`, not as a timeout or an outage. */
  signal?: AbortSignal;
  /** The request only reads, whatever its verb (a query sent as POST): a wait that ended says nothing ran. */
  readOnly?: boolean;
  /**
   * Repeating this request is safe by its own contract (the login exchange, which reuses its provider token): a timeout
   * stays retryable. Never the refresh: the Console rotates the refresh token on use, so one that timed out may have
   * rotated it.
   */
  repeatable?: boolean;
  /**
   * What the request is for, when the words of an interruption must say so. `login_refresh`: renewing the saved login
   * after the Console refused the access token. The command that needed it did not run, so a wait that ended says that
   * (`mayHaveRun: false`) and what to do about the login; the refresh itself is never repeated by the code.
   */
  purpose?: "login_refresh";
  /** Filled with the shape of the answer (status, content type, body size), never its text. */
  observe?: ConsoleAnswerShape;
}

/** The shape of a Console answer, for a diagnostic: never its text. */
export interface ConsoleAnswerShape {
  status?: number;
  contentType?: string | null;
  bodyBytes?: number;
}

/** Same name as `ACTOR_CONTACT_HEADER` in `turn-actor.ts`, kept here so this module never loads it eagerly. */
const ACTOR_CONTACT_HEADER = "x-ravi-actor-contact";
const LINK_REQUESTS_PATH = "/api/cli/link/requests";
/** `ravi link`'s own calls never start another link. */
const LINK_PATH_PREFIX = "/api/cli/link";
const LINK_REQUEST_STATUSES: readonly LinkRequestStatus[] = ["pending", "approved", "denied", "expired", "cancelled"];

export interface ConsoleApiClientOptions {
  consoleUrl?: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  /**
   * The contact who wrote the current turn, sent as `x-ravi-actor-contact` on
   * authenticated calls (default: `turnActorContactId`, read once per client).
   */
  actorContact?: () => string | null | Promise<string | null>;
  /**
   * Console refused a call for that contact (`ACTOR_NOT_LINKED`): start their
   * `ravi link` and say what was set in motion (default: `startTurnLink`).
   */
  startActorLink?: (contactId: string) => Promise<TurnLinkFlow>;
}

const AUTHORITY_DOCUMENT_PATH = "/api/cli/authority/document";
const AUTHORITY_KEYS_PATH = "/api/cli/authority/jwks";

/**
 * Calls that are about the `ravi login` session itself, or about the whole installation (its authority document),
 * never name the turn's author.
 */
const SESSION_PATHS = ["/api/cli/auth/", "/api/cli/me", "/api/cli/authority/"];

export class ConsoleApiClient {
  readonly consoleUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly actorContact: () => string | null | Promise<string | null>;
  private readonly startActorLink: (contactId: string) => Promise<TurnLinkFlow>;
  private actorContactValue: Promise<string | null> | null = null;

  constructor(options: ConsoleApiClientOptions = {}) {
    this.consoleUrl = normalizeConsoleUrl(options.consoleUrl ?? DEFAULT_CONSOLE_URL);
    this.fetchImpl =
      options.fetch ??
      ((url, init, timeoutMs, bodyDeadline) => {
        return fetchWithTimeout(url, init, timeoutMs ?? options.timeoutMs, bodyDeadline);
      });
    this.actorContact =
      options.actorContact ??
      (async () => {
        // Only a runtime turn can have an author other than the operator; the
        // check covers commands the daemon gateway runs for a turn, whose
        // process has no RAVI_CONTEXT_KEY.
        const { turnActorContactId } = await import("./turn-actor.js");
        return turnActorContactId();
      });
    this.startActorLink =
      options.startActorLink ??
      (async (contactId) => {
        const { startTurnLink } = await import("../identity-link/turn-link.js");
        return startTurnLink(contactId);
      });
  }

  async getAuthConfig(): Promise<ConsoleAuthConfig> {
    return this.requestJson<ConsoleAuthConfig>("GET", "/api/cli/auth/config", undefined, undefined, {
      "x-ravi-cli-auth-flow": "console_device",
    });
  }

  async startDeviceAuthorization(config: ConsoleAuthConfig): Promise<DeviceAuthorizationResponse> {
    const endpoint = requireAuthEndpoint(config, "deviceAuthorization");
    const clientId = requireClientId(config);
    const body = new URLSearchParams({ client_id: clientId });
    const scopes = stringArray(config.scopes);
    if (scopes?.length) body.set("scope", scopes.join(" "));

    const response = await this.requestFormJson<unknown>("POST", endpoint, body);
    return deviceAuthorizationFromResponse(response);
  }

  async pollDeviceToken(config: ConsoleAuthConfig, deviceCode: string): Promise<DeviceTokenResponse> {
    const endpoint = requireAuthEndpoint(config, "token");
    const clientId = requireClientId(config);
    const body = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: deviceCode,
      client_id: clientId,
    });

    const response = await this.requestFormJson<unknown>("POST", endpoint, body);
    return deviceTokenFromResponse(response);
  }

  async exchange(input: CredentialExchangeInput): Promise<CloudCredentials> {
    const response = await this.requestJson<unknown>(
      "POST",
      "/api/cli/auth/exchange",
      input,
      undefined,
      {},
      {
        repeatable: true,
      },
    );
    return credentialsFromConsoleResponse(response, this.consoleUrl, input.installationId);
  }

  async refresh(input: CredentialRefreshInput, previous?: CloudCredentials | null): Promise<CloudCredentials> {
    // Only the shape of the answer (status, content type, size), for the words of an unreadable answer: never its text.
    const seen: ConsoleAnswerShape = {};
    let response: unknown;
    try {
      response = await this.requestJson<unknown>(
        "POST",
        "/api/cli/auth/refresh",
        input,
        undefined,
        {},
        {
          purpose: "login_refresh",
          observe: seen,
        },
      );
    } catch (error) {
      // A success status whose body is not JSON: the Console may have accepted the renewal and rotated the token.
      if (error instanceof CloudAuthError && error.code === "PAYLOAD_INVALID" && isSuccessStatus(seen.status)) {
        throw new RenewalAnswerUnreadableError({ ...seen, cause: error });
      }
      throw error;
    }
    try {
      return credentialsFromConsoleResponse(response, this.consoleUrl, input.installationId, previous);
    } catch (error) {
      // `requestJson` only returns for a success status: an empty body or JSON without the tokens is the same unknown.
      if (error instanceof CloudAuthError && error.code === "PAYLOAD_INVALID") {
        throw new RenewalAnswerUnreadableError({ ...seen, cause: error });
      }
      throw error;
    }
  }

  async logout(input: LogoutInput, accessToken?: string): Promise<{ success: true }> {
    await this.requestJson<unknown>("POST", "/api/cli/auth/logout", input, accessToken);
    return { success: true };
  }

  async me(accessToken: string): Promise<ConsoleMeResponse> {
    return this.requestJson<ConsoleMeResponse>("GET", "/api/cli/me", undefined, accessToken);
  }

  /**
   * `POST /api/cli/link/requests`: start a link the person approves in the
   * browser. An already linked contact answers `already_linked` without
   * creating state; a pending request for the same contact is replaced.
   * The returned `approveUrl` carries a single-use token: hand it only to
   * the person, never to logs, NATS or agent output.
   */
  async createLinkRequest(input: LinkRequestCreateInput, accessToken: string): Promise<LinkRequestCreateResult> {
    const payload = await this.requestJson<unknown>(
      "POST",
      LINK_REQUESTS_PATH,
      toConsoleLinkRequestBody(input),
      accessToken,
    );
    const root = objectValue(payload);
    if (root?.status === "already_linked") {
      return { status: "already_linked", binding: parseActorBinding(payload) };
    }
    const approveUrl = stringValue(root?.approveUrl);
    if (root?.status !== "pending" || !approveUrl) {
      throw new CloudAuthError("PAYLOAD_INVALID", "Console link request response is incomplete.");
    }
    return { status: "pending", request: parseLinkRequest(root.request), approveUrl };
  }

  async getLinkRequest(requestId: string, accessToken: string): Promise<LinkRequestStatusResult> {
    const payload = await this.requestJson<unknown>(
      "GET",
      `${LINK_REQUESTS_PATH}/${encodeURIComponent(requestId)}`,
      undefined,
      accessToken,
    );
    const root = objectValue(payload);
    return { request: parseLinkRequest(root?.request), binding: parseOptionalActorBinding(payload) };
  }

  async cancelLinkRequest(requestId: string, accessToken: string): Promise<LinkRequestRecord> {
    const payload = await this.requestJson<unknown>(
      "DELETE",
      `${LINK_REQUESTS_PATH}/${encodeURIComponent(requestId)}`,
      undefined,
      accessToken,
    );
    return parseLinkRequest(objectValue(payload)?.request);
  }

  async unlinkActorBinding(
    input: ActorBindingUnlinkInput,
    accessToken: string,
  ): Promise<{ unlinked: true; binding: ActorBinding | null }> {
    const payload = await this.requestJson<unknown>(
      "POST",
      "/api/cli/link/unlink",
      toConsoleLinkUnlinkBody(input),
      accessToken,
    );
    return { unlinked: true, binding: parseOptionalActorBinding(payload) };
  }

  /**
   * Active bindings of this installation for a Console user. Without a
   * contact the Console answers in the plural (`{ version, bindings: [...] }`);
   * an entry that does not parse is skipped, never the whole list.
   */
  async listActorBindingsForUser(consoleUserId: string, accessToken: string): Promise<ActorBinding[]> {
    const params = new URLSearchParams({ consoleUserId });
    const payload = await this.requestJson<unknown>(
      "GET",
      `/api/cli/link?${params.toString()}`,
      undefined,
      accessToken,
    );
    const list = objectValue(payload)?.bindings;
    if (!Array.isArray(list)) return [];
    const bindings: ActorBinding[] = [];
    for (const entry of list) {
      const binding = parseOptionalActorBinding(entry);
      if (binding) bindings.push(binding);
    }
    return bindings;
  }

  /** Active binding of this installation for the contact, or null. */
  async resolveActorBinding(query: ActorBindingResolveQuery, accessToken: string): Promise<ActorBinding | null> {
    const params = new URLSearchParams();
    if (query.contactId) params.set("contactId", query.contactId);
    if (query.consoleUserId) params.set("consoleUserId", query.consoleUserId);
    const payload = await this.requestJson<unknown>(
      "GET",
      `/api/cli/link?${params.toString()}`,
      undefined,
      accessToken,
    );
    return parseOptionalActorBinding(payload);
  }

  async createPageUploadSession(
    input: PageUploadSessionCreateInput,
    accessToken: string,
  ): Promise<PageUploadSessionCreateResponse> {
    return this.requestJson<PageUploadSessionCreateResponse>(
      "POST",
      "/api/cli/artifacts/upload-sessions",
      input,
      accessToken,
    );
  }

  async finalizeArtifactPublish(
    input: ArtifactPublishFinalizeInput,
    accessToken: string,
    limits: ConsoleRequestLimits = {},
  ): Promise<ArtifactPublishFinalizeResponse> {
    return this.requestJson<ArtifactPublishFinalizeResponse>(
      "POST",
      "/api/cli/artifacts/publish",
      input,
      accessToken,
      {},
      limits,
    );
  }

  async activatePageSiteRelease(
    input: PageSiteReleaseActivateInput,
    accessToken: string,
    limits: ConsoleRequestLimits = {},
  ): Promise<PageSiteReleaseActivateResponse> {
    return this.requestJson<PageSiteReleaseActivateResponse>(
      "POST",
      "/api/cli/artifacts/publish",
      input,
      accessToken,
      {},
      limits,
    );
  }

  /**
   * The installation's signed authority document (spec cloud/authority), or `null` when the Console still serves the
   * copy named by `etag` (304). Read for the whole installation, so it never names a turn's author.
   */
  async getAuthorityDocument(
    accessToken: string,
    etag?: string | null,
  ): Promise<{ jws: string; etag: string | null } | null> {
    const headers: Record<string, string> = { Accept: "application/json", Authorization: `Bearer ${accessToken}` };
    if (etag) headers["If-None-Match"] = etag;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.consoleUrl}${AUTHORITY_DOCUMENT_PATH}`, { method: "GET", headers });
    } catch (error) {
      throw classifyConsoleNetworkError(error, inspectExecutionPlane());
    }
    if (response.status === 304) return null;
    if (response.status === 402) throw await consolePaymentRequiredError(response);
    const payload = await readJsonBodyOfRequest(response, { method: "GET" });
    if (!response.ok) throw mapConsoleError(response.status, payload, response.headers, AUTHORITY_DOCUMENT_PATH);
    const jws = stringValue(objectValue(payload)?.document);
    if (!jws) throw new CloudAuthError("PAYLOAD_INVALID", "Console returned no authority document.");
    return { jws, etag: response.headers.get("etag") };
  }

  /** The keys the Console signs authority documents with (a public route). */
  async getAuthorityKeys(): Promise<unknown> {
    return this.requestJson<unknown>("GET", AUTHORITY_KEYS_PATH);
  }

  async requestJson<T>(
    method: string,
    path: string,
    body?: unknown,
    accessToken?: string,
    extraHeaders: Record<string, string> = {},
    limits: ConsoleRequestLimits = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...extraHeaders,
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let contactId: string | null = null;
    if (accessToken) {
      headers.Authorization = `Bearer ${accessToken}`;
      contactId = await this.turnActorContact(path);
      if (contactId) headers[ACTOR_CONTACT_HEADER] = contactId;
    }

    let response: Response;
    try {
      response = await this.fetchImpl(
        `${this.consoleUrl}${path}`,
        {
          method,
          headers,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          ...(limits.signal ? { signal: limits.signal } : {}),
        },
        limits.timeoutMs,
      );
    } catch (error) {
      throw classifyConsoleNetworkError(error, inspectExecutionPlane(), {
        method,
        repeatable: limits.repeatable,
        readOnly: limits.readOnly,
        purpose: limits.purpose,
      });
    }

    if (response.status === 402) throw await consolePaymentRequiredError(response);
    if (limits.observe) {
      limits.observe.status = response.status;
      limits.observe.contentType = mimeTypeOrNull(response.headers.get("content-type"));
    }
    // The wait covers the body: a 200 whose body stalls ends as the same interruption as a silent Console.
    const payload = await readJsonBodyOfRequest(response, {
      method,
      path,
      repeatable: limits.repeatable,
      readOnly: limits.readOnly,
      purpose: limits.purpose,
      observe: limits.observe,
    });
    if (!response.ok) {
      const error = mapConsoleError(response.status, payload, response.headers, path);
      // The person of the turn has no link: start it, so the refusal says what happens next.
      if (contactId && error.code === "ACTOR_NOT_LINKED" && !path.startsWith(LINK_PATH_PREFIX)) {
        const { withTurnLinkFlow } = await import("../identity-link/turn-link.js");
        throw withTurnLinkFlow(error, await this.startActorLink(contactId).catch(() => "unavailable" as const));
      }
      throw error;
    }
    return (payload ?? {}) as T;
  }

  /**
   * An authenticated GET whose success body is bytes (a file the Console
   * proxies). Failures carry the same JSON envelope and mapping as `requestJson`.
   */
  async requestBytes(path: string, accessToken: string): Promise<{ bytes: Uint8Array; contentType: string | null }> {
    const headers: Record<string, string> = { Accept: "*/*", Authorization: `Bearer ${accessToken}` };
    const contactId = await this.turnActorContact(path);
    if (contactId) headers[ACTOR_CONTACT_HEADER] = contactId;
    let response: Response;
    try {
      // A download keeps arriving for as long as it takes: the deadline of the body is per chunk, not for the whole file.
      response = await this.fetchImpl(`${this.consoleUrl}${path}`, { method: "GET", headers }, undefined, "idle");
    } catch (error) {
      throw classifyConsoleNetworkError(error, inspectExecutionPlane());
    }
    if (response.status === 402) throw await consolePaymentRequiredError(response);
    if (!response.ok) {
      throw mapConsoleError(
        response.status,
        await readJsonBodyOfRequest(response, { method: "GET" }),
        response.headers,
        path,
      );
    }
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      throw classifyConsoleNetworkError(error, inspectExecutionPlane(), { method: "GET" });
    }
    return {
      bytes,
      contentType: response.headers.get("content-type"),
    };
  }

  private async turnActorContact(path: string): Promise<string | null> {
    if (SESSION_PATHS.some((prefix) => path.startsWith(prefix))) return null;
    this.actorContactValue ??= Promise.resolve()
      .then(() => this.actorContact())
      .catch(() => null);
    return this.actorContactValue;
  }

  private async requestFormJson<T>(method: string, url: string, body: URLSearchParams): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: body.toString(),
      });
    } catch (error) {
      throw new CloudAuthError("SERVER_UNAVAILABLE", `Provider auth request failed: ${errorMessage(error)}`, {
        cause: error,
      });
    }

    if (response.status === 402) throw await consolePaymentRequiredError(response);
    const payload = await readJsonBody(response);
    if (!response.ok) {
      throw mapOAuthDeviceError(response.status, payload, response.headers);
    }
    return (payload ?? {}) as T;
  }
}

export interface PageUploadSessionCreateInput {
  projectRef: string;
  siteRef?: string | null;
  idempotencyKey?: string | null;
  packageManifest?: {
    entrypoint?: string;
    basePath?: string;
    assetBase?: string;
    files: Array<{
      path: string;
      sha256?: string | null;
      sizeBytes?: number | null;
      contentType?: string | null;
      stagingKey?: string | null;
      cache?: string;
    }>;
  };
  uploadPolicy?: Record<string, unknown>;
}

export interface PageUploadSessionCreateResponse {
  uploadSession: Record<string, unknown>;
  uploadPolicy: Record<string, unknown>;
}

export interface ArtifactPublishFinalizeInput {
  uploadSessionId: string;
  idempotencyKey?: string | null;
  artifact?: {
    id?: string | null;
    slug?: string | null;
    name?: string | null;
    description?: string | null;
    localArtifactId?: string | null;
  };
  packageManifest: {
    entrypoint?: string;
    basePath?: string;
    assetBase?: string;
    files: Array<{
      path: string;
      sha256?: string | null;
      sizeBytes?: number | null;
      contentType?: string | null;
      stagingKey?: string | null;
      cache?: string;
    }>;
  };
  publish?: {
    siteRef?: string | null;
    activate?: boolean;
    route?: {
      path?: string;
      matchType?: string;
      priority?: number;
      visibility?: string;
    };
    routes?: Array<{
      path: string;
      matchType?: string;
      priority?: number;
      visibility?: string;
    }>;
    replaceRelease?: boolean;
    reason?: string | null;
    visibility?: string;
    /** Capability ids such as `ravi.identity.assertion`. Omitted when empty. */
    uses?: string[];
    /** Page kit presentation metadata from `/api/cli/pages/kit`, passed through unchanged. */
    presentation?: Record<string, unknown>;
  };
  source?: Record<string, unknown>;
}

export type ArtifactPublishFinalizeResponse = Record<string, unknown>;

export interface PageSiteReleaseActivateInput {
  siteRef: string;
  releaseId: string;
}

export type PageSiteReleaseActivateResponse = Record<string, unknown>;

export function normalizeConsoleUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new CloudAuthError("PAYLOAD_INVALID", `Invalid Console URL: ${value}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new CloudAuthError("PAYLOAD_INVALID", `Invalid Console URL protocol: ${parsed.protocol}. Use http or https.`);
  }
  if (parsed.protocol === "http:" && !isAllowedInsecureConsoleUrl(parsed)) {
    throw new CloudAuthError(
      "PAYLOAD_INVALID",
      "Insecure Console URL is only allowed for localhost. Use https or set RAVI_ALLOW_INSECURE_CONSOLE_URL=true for development.",
    );
  }
  parsed.hash = "";
  parsed.search = "";
  return parsed.toString().replace(/\/+$/, "");
}

function isAllowedInsecureConsoleUrl(url: URL) {
  if (process.env.RAVI_ALLOW_INSECURE_CONSOLE_URL === "true") return true;
  return (
    url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1" || url.hostname === "[::1]"
  );
}

export function credentialsFromConsoleResponse(
  response: unknown,
  consoleUrl: string,
  fallbackInstallationId: string,
  previous?: CloudCredentials | null,
): CloudCredentials {
  const root = objectValue(response);
  if (!root) {
    throw new CloudAuthError("PAYLOAD_INVALID", "Console did not return a credentials object.");
  }
  const source = objectValue(root.credentials) ?? root;
  const now = new Date().toISOString();

  const accessToken = stringValue(source.accessToken) ?? stringValue(source.access_token);
  const refreshToken = stringValue(source.refreshToken) ?? stringValue(source.refresh_token);
  if (!accessToken || !refreshToken) {
    throw new CloudAuthError("PAYLOAD_INVALID", "Console did not return Ravi CLI credentials.");
  }

  return {
    version: 1,
    consoleUrl,
    installationId: consoleInstallationId(source) ?? consoleInstallationId(root) ?? fallbackInstallationId,
    accessToken,
    refreshToken,
    accessTokenExpiresAt:
      stringValue(source.accessTokenExpiresAt) ??
      stringValue(source.access_token_expires_at) ??
      stringValue(source.expiresAt) ??
      stringValue(root.accessTokenExpiresAt) ??
      expiresInToIso(numberValue(source.expiresIn) ?? numberValue(source.expires_in)),
    refreshTokenExpiresAt:
      stringValue(source.refreshTokenExpiresAt) ??
      stringValue(source.refresh_token_expires_at) ??
      stringValue(root.refreshTokenExpiresAt) ??
      previous?.refreshTokenExpiresAt ??
      null,
    scopes: stringArray(source.scopes) ?? stringArray(root.scopes) ?? previous?.scopes ?? [],
    user: userValue(source.user) ?? userValue(root.user) ?? previous?.user ?? null,
    organization:
      organizationValue(source.organization) ??
      organizationValue(source.org) ??
      organizationValue(root.organization) ??
      organizationValue(root.org) ??
      previous?.organization ??
      null,
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
    // A renewal is the login it renews; a login the Console just accepted is a new one and never copies another's name.
    ...(previous ? (previous.loginId ? { loginId: previous.loginId } : {}) : { loginId: randomUUID() }),
  };
}

/**
 * The Console names the install it enrolled as `localInstallation`; every CLI
 * call is pinned to that id. Older shapes (`installationId`, `installation`)
 * are read only when it is absent.
 */
export function consoleInstallationId(value: unknown): string | null {
  const record = objectValue(value);
  if (!record) return null;
  const local = objectValue(record.localInstallation);
  const legacy = objectValue(record.installation);
  return (
    stringValue(local?.id) ??
    stringValue(record.installationId) ??
    stringValue(legacy?.id) ??
    stringValue(legacy?.installationId)
  );
}

/** Codes that mean the stored login is gone for good: only a new `ravi login` brings it back. */
const LOGIN_LOST_CODES: ReadonlySet<CloudAuthErrorCode> = new Set([
  "AUTH_REQUIRED",
  "AUTH_EXPIRED",
  "INSTALLATION_REVOKED",
  "CREDENTIALS_INVALID",
]);

/** A stored access token this close to expiry is refreshed instead of reused. */
const ACCESS_TOKEN_REUSE_SKEW_MS = 60_000;

export interface RefreshCredentialsForStoreInput {
  client: ConsoleApiClient;
  credentials: CloudCredentials;
  /**
   * Stores a renewed login. It has the shape of `writeCloudCredentials` (credentials, env, options): a writer that keeps the
   * store lock MUST pass `options.validate` on to it, which runs inside the lock before anything is stored and throws to
   * refuse the write. A kept renewal is checked through it, so a logout or another login that lands between the look and the
   * write is never written over, whatever wrapper sits between this code and the store. A writer that ignores the options
   * still gets the check just before the write (outside its lock): a declared limit, not the daemon's case. A writer that
   * chose not to store the renewal answers `RENEWAL_NOT_WRITTEN`; any other return means it was stored.
   */
  write: (credentials: CloudCredentials, env?: NodeJS.ProcessEnv, options?: WriteCloudCredentialsOptions) => unknown;
  delete: () => void;
  /**
   * Removes the saved login only if it still holds this refresh token, decided inside the store's lock, and says what
   * happened: removed, replaced (the saved login is another one: nothing removed) or busy (the lock did not come). A refusal of
   * the renewal removes the refused login through it, whatever function `delete` is. Without it, a `delete` that is the store's
   * own function gets the same treatment and any other one is called as it is (a stand-in, or a session of its own).
   */
  deleteIfHolding?: (refreshToken: string) => "removed" | "removed-inactive" | "replaced" | "busy";
  /**
   * Reads the login as stored right now. Default: the active login of this
   * machine. Under the refresh lock it decides whether another process already
   * rotated the token, in which case that newer login is used as it is.
   */
  read?: () => CloudCredentials | null;
  /** Runs the refresh under the machine-wide lock. Default: `withCloudRefreshLock`. */
  lock?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Records that the login was lost, for the owner notice. Default: `recordCloudLoginLost`. */
  onLoginLost?: (error: CloudAuthError, credentials: CloudCredentials) => void;
  now?: () => number;
}

/**
 * Refresh the Console login once for the whole machine.
 *
 * The Console rotates the refresh token on every use and revokes the login
 * when an already used one comes back more than two minutes later. Several
 * local processes (daemon, channel runner, apps, one-off commands) hold the
 * same login, often in memory for a long time, so each one refreshing on its
 * own lost the login on 02/12. Here every refresh takes one file lock and
 * reads the stored login again first: if another process already rotated it,
 * that login is returned without calling the Console. A refusal only removes
 * the stored login when the store still holds the token that was refused, so
 * a failed refresh never deletes a newer, working login.
 */
export async function refreshCredentialsForStore(input: RefreshCredentialsForStoreInput): Promise<CloudCredentials> {
  const read = input.read ?? readStoredCredentialsSafely;
  const lock = input.lock ?? (<T>(fn: () => Promise<T>) => withCloudRefreshLock(fn));
  const now = input.now ?? Date.now;
  return lock(async () => {
    const stored = read();
    let base = input.credentials;
    if (stored && sameCloudLogin(stored, input.credentials) && stored.refreshToken !== input.credentials.refreshToken) {
      // Another process (or a new `ravi login`) already replaced the token this caller holds.
      if (!accessTokenExpiring(stored, now())) return stored;
      base = stored;
    }
    // This process already renewed this login and the Console rotated the token, but the result could not be stored (the
    // store lock did not come in its wait). The renewal in hand is stored now, and the token that was rotated away is not
    // sent again. It is written only over the very login it renews: if another login (another account, a new login, or a
    // logout) is saved now, the renewal in hand is dropped and nothing is written over it.
    const unstored = unstoredRenewalOf<CloudCredentials>(base.refreshToken);
    if (unstored) {
      const stillPredecessor = (): void => {
        const saved = read();
        if (!saved || saved.refreshToken !== base.refreshToken || !sameCloudLogin(saved, unstored)) {
          throw new PredecessorChanged();
        }
      };
      try {
        // The check and the write are one step under the store lock (the writer of the store runs the check inside it): a
        // logout or another login that lands between them is never written over.
        const written = storeRenewalIf(input, unstored, stillPredecessor, base.refreshToken);
        // A writer that decided not to store it leaves it kept, and the mark of the consumed token stays.
        if (written) {
          forgetUnstoredRenewal(base.refreshToken);
          clearUncertainRefresh(base.refreshToken);
        }
        return unstored;
      } catch (error) {
        if (!(error instanceof PredecessorChanged)) {
          // The same retryable failure as for the first store: the upload waits for the credentials, it did not fail.
          throw asStoreFailure(error);
        }
        forgetUnstoredRenewal(base.refreshToken);
      }
    }
    // An earlier renewal with this same refresh token did not finish and may have rotated it at the Console: it is not
    // sent again (by any queue, command or process) until the saved login is a different one. Whatever needed the login
    // stays queued; `ravi login` is the way out.
    if (isRefreshUncertain(base.refreshToken)) {
      const held = new ConsoleRequestInterruptedError("timeout", {
        method: "POST",
        purpose: "login_refresh",
        deferred: true,
        mayHaveRun: false,
      });
      // The owner was told when the renewal did not finish; if that record is gone (a failed write), it is made again,
      // and the same loss keeps its one notice.
      noteLoginLost(input, held, base, read);
      throw held;
    }
    // A renewal whose mark cannot be written to disk is not sent: a mark held only in this process is a token another process
    // sends again. (Never the case with the list of the saved logins; only a secret store with a file at its cap.)
    if (!canRememberUncertainRefresh(process.env, cloudAuthBackendEnumeratesLogins() ? [] : undefined)) {
      const full = new ConsoleRequestInterruptedError("timeout", {
        method: "POST",
        purpose: "login_refresh",
        deferred: true,
        mayHaveRun: false,
      });
      noteLoginLost(input, full, base, read);
      throw full;
    }
    // The same for a lock that cannot be opened: the renewal is not sent either, because the rotated login could not be stored
    // and a restart would lose it. Nothing was asked of the Console, so nothing is marked or reported as lost.
    if (!storeLockOpens(process.env)) throw new RenewalNotSentError();
    let refreshed: CloudCredentials;
    try {
      refreshed = await input.client.refresh(
        {
          refreshToken: base.refreshToken,
          installationId: base.installationId,
        },
        base,
      );
    } catch (error) {
      const cloudError = mapRefreshFailure(error);
      const latest = read();
      if (latest && sameCloudLogin(latest, base) && latest.refreshToken !== base.refreshToken) {
        // A process outside this lock (an older Ravi) rotated it meanwhile: its login is the good one, and nothing
        // about the token this caller held is remembered or reported.
        return latest;
      }
      if (isConsoleRequestInterruptedError(cloudError) && cloudError.purpose === "login_refresh") {
        const remembered = recordUncertainRefresh(base.refreshToken, now(), process.env, savedRefreshTokens(read));
        // A failed write still holds in this process; another process could send the token. Said, not swallowed.
        if (!remembered) log.warn("A login renewal did not finish and this could not be remembered on disk");
        // The saved login is unusable until a new one is approved: that is a lost login for the owner, who is told
        // once, in the chat, with the approval link (never a terminal-only way out).
        noteLoginLost(input, cloudError, base, read);
      }
      if (cloudError.code === "AUTH_PENDING") {
        throw new CloudAuthError(
          "AUTH_PENDING",
          "Another local process refreshed the Console login at the same moment. Retry: the newest stored login is used.",
          { status: cloudError.status, cause: cloudError, retryable: true, requestId: cloudError.requestId },
        );
      }
      if (!LOGIN_LOST_CODES.has(cloudError.code)) throw cloudError;
      // The refused login is removed only if it is still the saved one WHEN the removal runs: decided inside the store lock
      // (a login saved between the read above and the removal, another account's or a new one of the same, is never the one
      // removed). A removal another process already did removed nothing here, and nothing is recorded for it.
      let deleted = false;
      // The saved login is still the refused one but the store was busy for the whole wait: nothing replaced it, so its loss
      // is still owed to the owner (the notice must not depend on the removal winning the lock).
      let stillRefused = false;
      if (!latest || latest.refreshToken === base.refreshToken) {
        const conditional =
          input.deleteIfHolding ?? (input.delete === deleteCloudCredentials ? deleteCloudCredentialsIfHolding : null);
        if (conditional) {
          try {
            const outcome = conditional(base.refreshToken);
            deleted = outcome === "removed";
            stillRefused = outcome === "busy";
          } catch {
            // no-cause: the secret store refused to remove the refused login: it is still saved and its loss is still owed to the owner.
            stillRefused = true;
          }
        } else {
          input.delete();
          deleted = true;
        }
      }
      const lost = loginLostError(cloudError);
      // The loss is recorded only for a login this refusal really removed, or still holds (a busy store). A late answer for
      // an account that is no longer the saved one (another account is saved now) removed nothing and recorded nothing: telling the
      // owner to approve it would be a notice for an account that left.
      if (deleted || stillRefused) {
        try {
          if (input.onLoginLost) input.onLoginLost(lost, base);
          // A busy store proves nothing about the saved login: the notice is made only if, under the lock that records it, the
          // saved login is still the refused one (a login of this account saved again during the wait is the good one).
          else
            recordLoginLostDefault(
              lost,
              base,
              stillRefused ? () => read()?.refreshToken === base.refreshToken : undefined,
            );
        } catch {
          // no-cause: the notice record is best effort; the refusal below still reaches the caller with its cause.
        }
      }
      throw lost;
    }
    // Outside the try: a failure to STORE the renewed login is not a refusal of the Console (it must not delete the login
    // or record a loss); it reaches the caller as what it is.
    try {
      if (
        input.write(refreshed, process.env, {
          replacesRefreshToken: base.refreshToken,
          continues: { refreshTokens: [base.refreshToken], ...(base.loginId ? { loginId: base.loginId } : {}) },
        }) === RENEWAL_NOT_WRITTEN
      ) {
        // The writer did not store it on purpose (the login it renews is not the active one): kept like one that failed to
        // be stored, so the consumed token is never sent again and the renewal is stored when that login is the saved one.
        keepUnstoredRenewal(input, base, refreshed, read, now);
        return refreshed;
      }
    } catch (storeFailure) {
      // The Console already rotated the token it was sent: it is not sent again by anyone, and the renewed login is kept in
      // this process to be stored by the next try. If this process ends first, the login is lost with an owner notice (the
      // next holder of the old token is held back and records it). No wait is added and nothing is written without the lock.
      keepUnstoredRenewal(input, base, refreshed, read, now);
      throw asStoreFailure(storeFailure);
    }
    clearUncertainRefresh(base.refreshToken);
    return refreshed;
  });
}

/**
 * What a writer returns when it decided, on purpose, not to store a renewal (the login it renews is not the active one any
 * more): the renewal is then kept in this process and remembered like one that could not be stored, never cleared as if
 * it were saved.
 */
export const RENEWAL_NOT_WRITTEN = WRITE_NOT_STORED;

/**
 * What a failure of the store's writer is, once the Console already accepted the renewal: the upload that waited on it did not
 * fail, so it keeps its attempt. A native failure of the file (EIO, ENOSPC, EACCES) is as much "could not be saved yet" as a busy
 * store; only a refusal that names itself (a non-retryable CloudAuthError: the approval no longer applies, the login was
 * replaced) keeps its own meaning.
 */
function asStoreFailure(error: unknown): unknown {
  if (error instanceof RenewalNotStoredError || error instanceof RenewalNotSentError) return error;
  if (error instanceof CloudAuthError) return error.retryable ? new RenewalNotStoredError(error) : error;
  return new RenewalNotStoredError(error);
}

/** Remembers a renewal that was not stored: the consumed token is held back on disk and the renewal waits in this process. */
function keepUnstoredRenewal(
  _input: RefreshCredentialsForStoreInput,
  base: CloudCredentials,
  refreshed: CloudCredentials,
  read: () => CloudCredentials | null,
  now: () => number,
): void {
  // The renewal itself is kept first (in this process, nothing to fail): the mark on disk takes the store lock, and a lock that
  // cannot be had or opened must not take the rotated login down with it.
  rememberUnstoredRenewal(base.refreshToken, refreshed);
  let remembered = false;
  try {
    remembered = recordUncertainRefresh(base.refreshToken, now(), process.env, savedRefreshTokens(read));
  } catch (error) {
    // The lock file cannot be opened: the mark stays in this process only, as when it does not reach the disk.
    log.warn("A rotated login could not be stored and this could not be remembered on disk", {
      cause: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  if (!remembered) log.warn("A rotated login could not be stored and this could not be remembered on disk");
}

/** The saved login is no longer the one a kept renewal renews: the renewal is dropped, nothing is written over it. */
class PredecessorChanged extends Error {
  constructor() {
    super("The saved login changed; the kept renewal was dropped.");
  }
}

/**
 * Stores a renewal only while the saved login is still the one it renews. The check is handed to the writer as
 * `options.validate` (the store runs it inside its lock); it also runs once just before, so a writer that does not forward
 * the options (a test double, a session of its own) is still checked, outside a lock. Nothing here depends on which
 * function the writer is.
 */
function storeRenewalIf(
  input: RefreshCredentialsForStoreInput,
  renewal: CloudCredentials,
  stillValid: () => void,
  replacesRefreshToken?: string,
): boolean {
  stillValid();
  return (
    input.write(renewal, process.env, {
      validate: stillValid,
      ...(replacesRefreshToken ? { replacesRefreshToken, continues: { refreshTokens: [replacesRefreshToken] } } : {}),
    }) !== RENEWAL_NOT_WRITTEN
  );
}

/**
 * Record, for the owner notice, that this login cannot be renewed any more because a renewal did not finish. The record
 * is the one a refused login leaves (`login-lost.json`), so the daemon sweep tells the owner once with the approval link
 * and any new login removes it. A login stored meanwhile (the store no longer holds this token) is the good one: the
 * record is taken back, so a late write never reports a loss over a working login.
 */
function noteLoginLost(
  input: RefreshCredentialsForStoreInput,
  error: CloudAuthError,
  credentials: CloudCredentials,
  read: () => CloudCredentials | null,
): void {
  try {
    // Another account is the saved login now (the operator logged in as someone else while this process still held
    // the old one): nothing was lost for the owner, and an approval link for the old account would swap the active
    // one back. Only the interruption below reaches the caller.
    const saved = read();
    // No saved login (a logout) or another account's: nothing was lost for the owner here.
    if (!saved || !sameCloudLogin(saved, credentials)) return;
    if (input.onLoginLost) {
      input.onLoginLost(error, credentials);
      return;
    }
    const mine = recordLoginLostDefault(error, credentials);
    const after = read();
    // Taken back only if the record is still the one just written (a newer loss of another episode is not ours to remove).
    if (mine && after && sameCloudLogin(after, credentials) && after.refreshToken !== credentials.refreshToken) {
      clearCloudLoginLostIf(mine);
    }
  } catch {
    // no-cause: the notice record is best effort; the interruption below still reaches the caller.
  }
}

/** The refresh tokens of every saved login (all accounts): the entries of any other token are no longer needed. */
export function savedRefreshTokens(
  readActive: () => CloudCredentials | null,
  enumerates: () => boolean = cloudAuthBackendEnumeratesLogins,
): string[] | undefined {
  // A keychain or libsecret keeps logins this list cannot see: with it, nothing is pruned (a hold is never dropped for a
  // login the list did not show).
  if (!enumerates()) return undefined;
  const tokens = new Set<string>();
  try {
    const active = readActive();
    if (active) tokens.add(active.refreshToken);
    for (const userId of listCloudAuthUserIds()) {
      const saved = readCloudCredentialsForUser(userId);
      if (saved) tokens.add(saved.refreshToken);
    }
  } catch {
    // no-cause: a store that cannot be listed keeps every entry (no live list means no pruning).
    return undefined;
  }
  return [...tokens];
}

function readStoredCredentialsSafely(): CloudCredentials | null {
  try {
    return readCloudCredentials();
  } catch {
    // no-cause: an unreadable store is treated as empty here; the refresh then uses the caller's login.
    return null;
  }
}

function sameCloudLogin(a: CloudCredentials, b: CloudCredentials): boolean {
  if (a.installationId !== b.installationId) return false;
  const userA = a.user?.id?.trim() || null;
  const userB = b.user?.id?.trim() || null;
  return !userA || !userB || userA === userB;
}

function accessTokenExpiring(credentials: CloudCredentials, nowMs: number): boolean {
  if (!credentials.accessTokenExpiresAt) return false;
  const expiresAt = Date.parse(credentials.accessTokenExpiresAt);
  if (!Number.isFinite(expiresAt)) return false;
  return expiresAt - nowMs <= ACCESS_TOKEN_REUSE_SKEW_MS;
}

/** The refusal with its cause and the one step that fixes it. */
function loginLostError(error: CloudAuthError): CloudAuthError {
  const why =
    error.code === "INSTALLATION_REVOKED"
      ? "the Console revoked this machine's installation"
      : error.code === "CREDENTIALS_INVALID"
        ? "the Console no longer accepts the stored login"
        : "the Console ended this machine's login session (expired, revoked, or its refresh token was used twice)";
  return new CloudAuthError(
    error.code,
    `The Console login of this machine was lost: ${why}. Every Console command fails until the owner approves a new login; the daemon sends the owner an approval link in their own chat, and agents cannot approve it for them. Cause: ${error.message}`,
    {
      status: error.status,
      cause: error,
      retryable: false,
      ...(error.requestId ? { requestId: error.requestId } : {}),
    },
  );
}

function recordLoginLostDefault(
  error: CloudAuthError,
  credentials: CloudCredentials,
  stillLost?: () => boolean,
): string | null {
  // A login stored before its identity was read names no account; the last known one of this Console does.
  const known = credentials.user?.id || credentials.user?.email ? null : readCloudLastIdentity();
  const last = known && known.consoleUrl === credentials.consoleUrl ? known : null;
  return (
    recordCloudLoginLostIf(
      {
        code: error.code,
        reason: error.message,
        consoleUrl: credentials.consoleUrl ?? null,
        userId: credentials.user?.id ?? last?.userId ?? null,
        userEmail: credentials.user?.email ?? last?.userEmail ?? null,
        organizationName: credentials.organization?.name ?? last?.organizationName ?? null,
      },
      stillLost,
    )?.id ?? null
  );
}

export async function getMeWithAutoRefresh(input: {
  client: ConsoleApiClient;
  credentials: CloudCredentials;
  write: RefreshCredentialsForStoreInput["write"];
  delete: () => void;
  deleteIfHolding?: RefreshCredentialsForStoreInput["deleteIfHolding"];
}): Promise<{ me: ConsoleMeResponse; credentials: CloudCredentials }> {
  try {
    return { me: await input.client.me(input.credentials.accessToken), credentials: input.credentials };
  } catch (error) {
    if (!(error instanceof CloudAuthError) || error.code !== "AUTH_EXPIRED") {
      throw error;
    }
  }

  const refreshed = await refreshCredentialsForStore(input);
  return { me: await input.client.me(refreshed.accessToken), credentials: refreshed };
}

function mapRefreshFailure(error: unknown): CloudAuthError {
  if (error instanceof CloudAuthError) {
    // A 404 used to arrive as PAYLOAD_INVALID; keep treating it as stale credentials.
    if (error.code === "PAYLOAD_INVALID" || (error.code === "NOT_FOUND" && error.status === 404)) {
      return new CloudAuthError("CREDENTIALS_INVALID", "Console refresh returned invalid credentials.", {
        status: error.status,
        cause: error,
      });
    }
    return error;
  }
  return new CloudAuthError("SERVER_UNAVAILABLE", `Console refresh failed: ${errorMessage(error)}`, { cause: error });
}

const LOGOUT_PATH = "/api/cli/auth/logout";

/** What a 401 whose body did not come stands for: the expired access it almost always is (see the catch below). */
const UNEXPLAINED_401_BODY = { error: { code: "AUTH_EXPIRED" } } as const;

/** Reads a JSON body inside the request's wait: a deadline or a cancel that ends the read is classified like one on the headers. */
async function readJsonBodyOfRequest(
  response: Response,
  request: {
    method: string;
    repeatable?: boolean;
    readOnly?: boolean;
    purpose?: "login_refresh";
    path?: string;
    observe?: ConsoleAnswerShape;
  },
): Promise<unknown> {
  try {
    return await readJsonBody(response, request.observe);
  } catch (error) {
    if (error instanceof CloudAuthError && error.code === "PAYLOAD_INVALID") throw error;
    const interrupted = classifyConsoleNetworkError(error, inspectExecutionPlane(), request);
    // A renewal the Console answered with a success status whose body broke while it was read (a reset, not a deadline or
    // a cancel, which stay what they are): the Console may have rotated the token, so it is a renewal that did not finish.
    if (response.ok && request.purpose === "login_refresh" && !isConsoleRequestInterruptedError(interrupted)) {
      throw new RenewalAnswerUnreadableError({
        status: response.status,
        contentType: response.headers.get("content-type"),
        cause: error,
      });
    }
    // A failure the Console already answered by status (a 503, a 429) stays that failure when its body is slow or cut:
    // the status is known, the body is only its explanation. Any other status is an interruption when its body does not come.
    // The status alone decides for an outage or a throttle (429, 5xx), and for a 401 (below). A 403 is classified by the code
    // in its body (an expired login renews, any other one does not), so a 403 whose body does not arrive stays an
    // interruption, which keeps whatever was waiting on the answer.
    if (
      !response.ok &&
      interrupted.code === "CONSOLE_REQUEST_TIMEOUT" &&
      (response.status === 429 || response.status >= 500)
    ) {
      return null;
    }
    // A 401 is the Console refusing the access token. Its body only says whether that is an expired login (renew it) or
    // something else; when the body does not come, the refusal is treated as the expired access it almost always is, so the
    // renewal runs in the same attempt exactly as if the body had arrived (the renewal itself says whether the login lives).
    // The work that was refused is neither repeated blindly nor counted against its attempts.
    // Not for the logout request: logging out never renews the login to be logged out, and a 401 that did not explain itself is
    // reported as what it is (an interruption), so no renewal or removal starts from it.
    if (
      !response.ok &&
      interrupted.code === "CONSOLE_REQUEST_TIMEOUT" &&
      response.status === 401 &&
      request.path !== LOGOUT_PATH
    ) {
      return UNEXPLAINED_401_BODY;
    }
    throw interrupted;
  }
}

async function readJsonBody(response: Response, observe?: ConsoleAnswerShape): Promise<unknown> {
  const text = await response.text();
  if (observe) observe.bodyBytes = new TextEncoder().encode(text).byteLength;
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch (parseError) {
    if (response.ok) {
      throw new CloudAuthError("PAYLOAD_INVALID", "Console returned invalid JSON.", {
        // The parse error's message can quote the answer (a token, a page): only its name is kept.
        cause: parseFailureWithoutText(parseError),
        status: response.status,
        // Only the shape of the answer, for a diagnostic: never its text.
        details: {
          contentType: mimeTypeOrNull(response.headers.get("content-type")),
          bodyBytes: new TextEncoder().encode(text).byteLength,
        },
      });
    }
    return { message: text };
  }
}

function toConsoleLinkRequestBody(input: LinkRequestCreateInput): Record<string, unknown> {
  const displayName = input.requester?.displayName?.trim();
  const expectedEmail = input.expectedEmail?.trim();
  return {
    contactId: input.contactId,
    ...(input.platformIdentities ? { platformIdentities: input.platformIdentities } : {}),
    ...(displayName ? { requester: { displayName } } : {}),
    ...(expectedEmail ? { expectedEmail } : {}),
  };
}

function toConsoleLinkUnlinkBody(input: ActorBindingUnlinkInput): Record<string, unknown> {
  return {
    ...(input.contactId ? { contactId: input.contactId } : {}),
    ...(input.bindingId ? { bindingId: input.bindingId } : {}),
  };
}

function parseLinkRequest(value: unknown): LinkRequestRecord {
  const record = objectValue(value);
  const id = stringValue(record?.id);
  const status = stringValue(record?.status);
  const expiresAt = stringValue(record?.expiresAt);
  if (!id || !expiresAt || !status || !(LINK_REQUEST_STATUSES as readonly string[]).includes(status)) {
    throw new CloudAuthError("PAYLOAD_INVALID", "Console link request response is incomplete.");
  }
  const approvedAt = stringValue(record?.approvedAt);
  const failureReason = stringValue(record?.failureReason);
  return {
    id,
    status: status as LinkRequestStatus,
    expiresAt,
    ...(approvedAt ? { approvedAt } : {}),
    ...(failureReason ? { failureReason } : {}),
  };
}

function parseOptionalActorBinding(payload: unknown): ActorBinding | null {
  const root = objectValue(payload);
  if (!root) return null;
  if ("binding" in root && root.binding == null) return null;
  try {
    return parseActorBinding(payload);
  } catch (error) {
    if (error instanceof CloudAuthError && error.code === "PAYLOAD_INVALID") return null;
    throw error;
  }
}

/**
 * A Console HTTP 402 (a plan, payment or project limit) is decided by the status, BEFORE the body is read, and built from
 * local data only: its code, message and exit are the catalog's. Of the body, at most one TOKEN is kept, and only when it
 * equals an entry of this fixed local list (exact equality: no trim, no case change, no normalization): it keeps the Console's own typed refusal (`ravi cloud` reads it as
 * `consoleCode`). Prose, `message`, `issues`, `error_description`, a `requestId` and the `Retry-After` header are never
 * copied, and a body that cannot be read (cut, empty, not JSON) changes nothing.
 */
const PAYMENT_REQUIRED_CONSOLE_CODES: ReadonlyMap<string, string> = new Map([
  ["cloud_credits_insufficient", "CLOUD_CREDITS_INSUFFICIENT"],
]);

function paymentRequiredToken(payload: unknown): string | undefined {
  const data = objectValue(payload);
  const raw = objectValue(data?.error)?.code ?? data?.code ?? data?.error;
  return typeof raw === "string" ? PAYMENT_REQUIRED_CONSOLE_CODES.get(raw) : undefined;
}

/** Best effort: a body that cannot be read or parsed gives no token and never throws. */
async function readPaymentRequiredToken(response: Response): Promise<string | undefined> {
  try {
    const text = await response.text();
    return text.trim() ? paymentRequiredToken(JSON.parse(text)) : undefined;
  } catch {
    // no-cause: a body that cannot be read or parsed gives no token, and the 402 does not depend on it.
    return undefined;
  }
}

async function consolePaymentRequiredError(response: Response): Promise<CloudAuthError> {
  const consoleCode = await readPaymentRequiredToken(response);
  return new CloudAuthError("CONSOLE_PAYMENT_REQUIRED", defaultErrorMessage("CONSOLE_PAYMENT_REQUIRED"), {
    status: 402,
    ...(consoleCode ? { consoleCode } : {}),
  });
}

function mapConsoleError(status: number, payload: unknown, headers: Headers | undefined, path: string): CloudAuthError {
  const data = objectValue(payload);
  const nested = objectValue(data?.error);
  const rawCode = data?.code ?? nested?.code ?? data?.error;
  // A bare 409 means "still pending" only on the login/refresh flow.
  // A Console from before link approval requests answers the route with a bare 404.
  // The same holds for a Console from before Knowledge: a 404 on
  // `/api/cli/knowledge/*` without a CLI error code means "unavailable", while
  // its own 404s (missing ref, unknown segment) always carry `error.code`.
  const fallback =
    status === 404 && rawCode === undefined && isConsoleLinkRequestsPath(path)
      ? "LINK_REQUESTS_UNAVAILABLE"
      : status === 404 && !hasConsoleErrorCode(data, nested) && isConsoleKnowledgePath(path)
        ? "KNOWLEDGE_UNAVAILABLE"
        : // A Console from before bug comments answers the route with a bare 404;
          // its own 404 (unknown bug) carries `error.code`.
          status === 404 && !hasConsoleErrorCode(data, nested) && isConsoleBugCommentsPath(path)
          ? "SERVER_UNAVAILABLE"
          : statusToErrorCode(status, { authFlow: isConsoleAuthPath(path) });
  const code = normalizeCloudAuthErrorCode(rawCode, fallback, { linkAliases: isConsoleLinkPath(path) });
  const message =
    stringValue(data?.message) ??
    stringValue(nested?.message) ??
    stringValue(data?.error_description) ??
    defaultErrorMessage(code);
  const issues = projectPublicIssues(data?.issues ?? nested?.issues);
  // A page kit 422 may carry its diagnostics at the top level of the body.
  const nestedDetails =
    objectValue(nested?.details) ?? (Array.isArray(data?.diagnostics) ? { diagnostics: data.diagnostics } : undefined);
  // A conflict reason sent next to the code instead of inside `details` still names the conflict.
  const reason = stringValue(nested?.reason) ?? stringValue(data?.reason);
  const details =
    reason && /^[a-z][a-z0-9_]{0,63}$/.test(reason) && typeof nestedDetails?.reason !== "string"
      ? { ...(nestedDetails ?? {}), reason }
      : nestedDetails;
  // Whatever its shape, a reason in any of the three places makes the response a refusal (the CLI decides later which it knows).
  const consoleNamedReason = [nestedDetails?.reason, nested?.reason, data?.reason].some(
    (value) => typeof value === "string" && value.trim() !== "",
  );
  const requestId = stringValue(nested?.requestId) ?? stringValue(data?.requestId) ?? undefined;
  // Keep a Console code the CLI does not know (it maps to the fallback) so callers can act on it.
  // Lowercase codes (`cloud_credential_missing`) are kept in their uppercase form.
  const upperCode = typeof rawCode === "string" ? rawCode.trim().toUpperCase() : undefined;
  const consoleCode =
    upperCode && /^[A-Z][A-Z0-9_]{1,63}$/.test(upperCode) && upperCode !== code ? upperCode : undefined;
  return new CloudAuthError(code, message, {
    ...cloudAuthErrorOptions(status, headers, data, issues),
    ...(details ? { details } : {}),
    ...(requestId ? { requestId } : {}),
    ...(consoleCode ? { consoleCode } : {}),
    ...(consoleNamedReason ? { consoleNamedReason } : {}),
  });
}

function isConsoleAuthPath(path: string): boolean {
  return path === "/api/cli/auth" || path.startsWith("/api/cli/auth/") || path.startsWith("/api/cli/auth?");
}

function isConsoleLinkRequestsPath(path: string): boolean {
  return path === LINK_REQUESTS_PATH || path.startsWith(`${LINK_REQUESTS_PATH}/`);
}

const KNOWLEDGE_PATH = "/api/cli/knowledge";

function isConsoleKnowledgePath(path: string): boolean {
  return path === KNOWLEDGE_PATH || path.startsWith(`${KNOWLEDGE_PATH}/`) || path.startsWith(`${KNOWLEDGE_PATH}?`);
}

function isConsoleBugCommentsPath(path: string): boolean {
  return /^\/api\/cli\/bugs\/[^/?]+\/comments(?:[/?]|$)/.test(path);
}

/** A string `code` in the body or in the CLI envelope's `error`. */
function hasConsoleErrorCode(data: Record<string, unknown> | null, nested: Record<string, unknown> | null): boolean {
  return stringValue(data?.code) !== null || stringValue(nested?.code) !== null || stringValue(data?.error) !== null;
}

function isConsoleLinkPath(path: string): boolean {
  return path === "/api/cli/link" || path.startsWith("/api/cli/link/") || path.startsWith("/api/cli/link?");
}

function mapOAuthDeviceError(status: number, payload: unknown, headers?: Headers): CloudAuthError {
  const data = objectValue(payload);
  const rawCode = stringValue(data?.error);
  const rawDescription = stringValue(data?.error_description) ?? stringValue(data?.message);
  const normalized = rawCode?.toLowerCase();
  const options = cloudAuthErrorOptions(status, headers, data);

  if (normalized === "authorization_pending" || normalized === "slow_down") {
    return new CloudAuthError("AUTH_PENDING", rawDescription ?? "Login is still pending.", options);
  }
  if (normalized === "expired_token") {
    return new CloudAuthError("AUTH_EXPIRED", rawDescription ?? "Login code expired.", options);
  }
  if (normalized === "access_denied") {
    return new CloudAuthError("ORG_ACCESS_DENIED", rawDescription ?? "Login was denied.", options);
  }
  if (normalized === "invalid_client") {
    return new CloudAuthError("SERVER_UNAVAILABLE", rawDescription ?? "Console CLI auth client is misconfigured.", {
      ...options,
      retryable: false,
    });
  }

  const fallback = statusToErrorCode(status);
  const code = normalizeCloudAuthErrorCode(rawCode, fallback);
  return new CloudAuthError(code, rawDescription ?? defaultErrorMessage(code), options);
}

function cloudAuthErrorOptions(
  status: number,
  headers: Headers | undefined,
  payload: Record<string, unknown> | null,
  issues?: ReturnType<typeof projectPublicIssues>,
): { status: number; issues?: NonNullable<ReturnType<typeof projectPublicIssues>>; retryAfterMs?: number } {
  const retryAfterMs = retryAfterMsFrom(headers, payload);
  return {
    status,
    ...(issues ? { issues } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

/** Prefer the HTTP Retry-After header. Fall back to a numeric `retry_after` / `retryAfter` body field (seconds). */
function retryAfterMsFrom(
  headers: Headers | undefined,
  payload: Record<string, unknown> | null,
  nowMs = Date.now(),
): number | undefined {
  const fromHeader = retryAfterMsFromHeader(headers?.get("retry-after"), nowMs);
  if (fromHeader !== undefined) return fromHeader;
  return retryAfterMsFromPayload(payload);
}

function retryAfterMsFromHeader(value: string | null | undefined, nowMs: number): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return secondsToRetryMs(Number(trimmed));
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return undefined;
  return Math.max(0, timestamp - nowMs);
}

function retryAfterMsFromPayload(payload: Record<string, unknown> | null): number | undefined {
  if (!payload) return undefined;
  const nested = objectValue(payload.error);
  const raw = payload.retry_after ?? payload.retryAfter ?? nested?.retry_after ?? nested?.retryAfter;
  if (typeof raw === "number") return secondsToRetryMs(raw);
  if (typeof raw === "string" && raw.trim()) return secondsToRetryMs(Number(raw));
  return undefined;
}

function secondsToRetryMs(seconds: number): number | undefined {
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.round(seconds * 1000);
}

function statusToErrorCode(status: number, options: { authFlow?: boolean } = {}): CloudAuthErrorCode {
  if (status === 401) return "AUTH_REQUIRED";
  if (status === 403) return "ORG_ACCESS_DENIED";
  if (status === 409) return options.authFlow === false ? "CONFLICT" : "AUTH_PENDING";
  if (status === 408 || status === 425) return "AUTH_PENDING";
  if (status === 429) return "RATE_LIMITED";
  if (status >= 500) return "SERVER_UNAVAILABLE";
  return "PAYLOAD_INVALID";
}

function defaultErrorMessage(code: string): string {
  switch (code) {
    case "AUTH_REQUIRED":
      return "Login required. Run `ravi login`.";
    case "AUTH_PENDING":
      return "Login is still pending.";
    case "AUTH_EXPIRED":
      return "Ravi Cloud credentials expired.";
    case "INSTALLATION_REVOKED":
      return "This local Ravi installation was revoked. Run `ravi login` again.";
    case "RATE_LIMITED":
      return "Console rate limit reached. Try again later.";
    case "CONSOLE_PAYMENT_REQUIRED":
      return "The Console refused the request with HTTP 402 (a plan, payment or project limit).";
    case "SERVER_UNAVAILABLE":
      return "Console is unavailable. Try again later.";
    case "KNOWLEDGE_TURN_NOT_OPERATOR":
      return "Knowledge answers only the operator's own turns: the terminal, the operator's direct chat and the operator's routines.";
    case "KNOWLEDGE_DISABLED":
      return "Knowledge is not enabled for this organization.";
    case "KNOWLEDGE_UNAVAILABLE":
      return "This Console does not serve Knowledge yet.";
    default:
      return "Console request failed.";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function objectValue(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/** A JSON parse failure without its message, which can quote the text that failed to parse. */
function parseFailureWithoutText(error: unknown): Error {
  return new Error(`The answer is not JSON (${error instanceof Error ? error.name : "unknown error"}).`);
}

function isSuccessStatus(status: number | undefined): status is number {
  return typeof status === "number" && status >= 200 && status < 300;
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((item): item is string => typeof item === "string");
}

function userValue(value: unknown): CloudAuthUser | null {
  return objectValue(value) as CloudAuthUser | null;
}

function organizationValue(value: unknown): CloudAuthOrganization | null {
  return objectValue(value) as CloudAuthOrganization | null;
}

function expiresInToIso(value: number | null): string | null {
  if (!value) return null;
  return new Date(Date.now() + value * 1000).toISOString();
}

function requireClientId(config: ConsoleAuthConfig): string {
  const clientId = stringValue(config.clientId);
  if (config.configured === false || !clientId) {
    throw new CloudAuthError("SERVER_UNAVAILABLE", "Console CLI auth is not configured.", { retryable: false });
  }
  return clientId;
}

function requireAuthEndpoint(config: ConsoleAuthConfig, key: "deviceAuthorization" | "token"): string {
  const endpoint = stringValue(config.endpoints?.[key]);
  if (config.configured === false || !endpoint) {
    throw new CloudAuthError("SERVER_UNAVAILABLE", "Console CLI auth is not configured.", { retryable: false });
  }
  return endpoint;
}

function deviceAuthorizationFromResponse(response: unknown): DeviceAuthorizationResponse {
  const data = objectValue(response);
  const deviceCode = stringValue(data?.deviceCode) ?? stringValue(data?.device_code);
  const userCode = stringValue(data?.userCode) ?? stringValue(data?.user_code);
  const verificationUri = stringValue(data?.verificationUri) ?? stringValue(data?.verification_uri);
  const providedComplete = stringValue(data?.verificationUriComplete) ?? stringValue(data?.verification_uri_complete);

  if (!deviceCode || !userCode || !verificationUri) {
    throw new CloudAuthError("PAYLOAD_INVALID", "Provider did not return device authorization metadata.");
  }

  return {
    deviceCode,
    userCode,
    verificationUri,
    verificationUriComplete: completeVerificationUri(providedComplete ?? verificationUri, userCode),
    expiresIn: numberValue(data?.expiresIn) ?? numberValue(data?.expires_in),
    interval: numberValue(data?.interval),
  };
}

function deviceTokenFromResponse(response: unknown): DeviceTokenResponse {
  const data = objectValue(response);
  const accessToken = stringValue(data?.accessToken) ?? stringValue(data?.access_token);
  if (!accessToken) {
    throw new CloudAuthError("PAYLOAD_INVALID", "Provider did not return an access token.");
  }

  return {
    accessToken,
    refreshToken: stringValue(data?.refreshToken) ?? stringValue(data?.refresh_token),
    idToken: stringValue(data?.idToken) ?? stringValue(data?.id_token),
    tokenType: stringValue(data?.tokenType) ?? stringValue(data?.token_type),
    expiresIn: numberValue(data?.expiresIn) ?? numberValue(data?.expires_in),
  };
}
