import { ConsoleApiClient, getMeWithAutoRefresh, normalizeConsoleUrl } from "../cloud-auth/client.js";
import { CloudAuthError, classifyConsoleNetworkError } from "../cloud-auth/errors.js";
import { inspectExecutionPlane } from "../isolation/execution-plane.js";
import { deleteCloudCredentials, readCloudCredentials, writeCloudCredentials } from "../cloud-auth/storage.js";
import type { CloudCredentials } from "../cloud-auth/types.js";

export type PageVisibility = "public" | "private" | "protected_link";

export interface PagesClientOptions {
  console?: string;
}

export interface PageSiteListOptions extends PagesClientOptions {
  project: string;
}

export interface PublishedPageListOptions extends PagesClientOptions {
  project: string;
}

export interface PageSiteCreateOptions extends PagesClientOptions {
  defaultVisibility?: PageVisibility;
  isDefault?: boolean;
  project: string;
  slug: string;
}

export interface PageSiteUpdateOptions extends PagesClientOptions {
  defaultVisibility?: PageVisibility;
  project: string;
  site: string;
}

export interface PageRouteVisibilityUpdateOptions extends PagesClientOptions {
  path: string;
  project: string;
  site: string;
  visibility: PageVisibility;
}

export interface PageDomainBindOptions extends PagesClientOptions {
  check?: boolean;
  hostnames: string[];
  project: string;
  site: string;
}

export type PagePasswordReplacementVisibility = "public" | "private" | "protected_link";

export type PagePasswordManageOptions = PagesClientOptions & {
  project: string;
  site: string;
  path: string;
} & (
    | { action: "set"; password: string }
    | { action: "status" }
    | { action: "remove"; visibility: PagePasswordReplacementVisibility }
  );

export interface PagesClientDeps {
  client?: ConsoleApiClient;
  readCredentials?: typeof readCloudCredentials;
  writeCredentials?: typeof writeCloudCredentials;
  deleteCredentials?: typeof deleteCloudCredentials;
  /**
   * Names the person the Console calls act for (`x-ravi-actor-contact`),
   * fixed by the caller's own turn decision instead of recomputed by the
   * client. Only used when no `client` is given.
   */
  actorContact?: () => string | null;
}

export interface AuthenticatedPagesContext {
  accessToken: string;
  client: ConsoleApiClient;
  consoleUrl: string;
}

export type PageSitePayload = Record<string, unknown>;
export type PublishedPagePayload = Record<string, unknown>;

export interface PageSiteListResult {
  success: true;
  consoleUrl: string;
  projectRef: string;
  total: number;
  sites: PageSitePayload[];
  items: PageSitePayload[];
}

export interface PublishedPageListResult {
  success: true;
  consoleUrl: string;
  projectRef: string;
  total: number;
  pages: PublishedPagePayload[];
  items: PublishedPagePayload[];
}

export interface PageSiteCreateResult {
  success: true;
  contentPublishCommand: string | null;
  consoleUrl: string;
  projectRef: string;
  site: PageSitePayload;
  url: string | null;
}

export interface PageSiteUpdateResult {
  success: true;
  consoleUrl: string;
  projectRef: string;
  siteRef: string;
  site: PageSitePayload;
  edgeManifestRepair: unknown;
  url: string | null;
}

export type PageRouteVisibility = PageVisibility | "password";

export interface PageRouteVisibilityPayload {
  bindingId?: string;
  effectiveVisibility: PageRouteVisibility;
  id?: string;
  path: string;
  visibility: PageRouteVisibility;
}

export interface PageRouteVisibilityUpdateResult {
  success: true;
  consoleUrl: string;
  defaultVisibility: string | null;
  effectiveVisibility: PageRouteVisibility;
  edgeManifestRepair: unknown;
  path: string;
  projectRef: string;
  route: PageRouteVisibilityPayload;
  site: PageSitePayload;
  siteRef: string;
  target: "route";
  url: string | null;
}

export interface PageDomainBindResult {
  success: true;
  bindings: PageSitePayload[];
  consoleUrl: string;
  hostnames: string[];
  projectRef: string;
  site: PageSitePayload;
  siteRef: string;
  total: number;
}

export type PagePasswordPolicyPayload = {
  configured: boolean;
  id: string;
  rotatedAt: string;
  scope: "route";
  status: "active" | "disabled";
  version: number;
};

export type PagePasswordManagePayload = {
  action: "remove" | "set" | "status";
  configured: boolean;
  path: string;
  policy: PagePasswordPolicyPayload | null;
  projectRef: string;
  release: { id: string; number: number };
  route: {
    bindingId: string;
    effectiveVisibility: "password" | PagePasswordReplacementVisibility;
    id: string;
    path: string;
    visibility: "password" | PagePasswordReplacementVisibility;
  };
  scope: "route";
  site: { defaultHostname: string; id: string; projectId: string };
  siteRef: string;
  url: string;
};

export type PagePasswordManageResult = PagePasswordManagePayload & {
  consoleUrl: string;
  success: true;
};

export class RaviPagesClient {
  constructor(private readonly client: ConsoleApiClient) {}

  async listSites(accessToken: string, options: PageSiteListOptions): Promise<PageSitePayload[]> {
    const payload = await this.request<unknown>(
      "GET",
      `/api/cli/projects/${encodeURIComponent(requireText(options.project, "project"))}/pages`,
      undefined,
      accessToken,
    );
    return normalizeSiteListPayload(payload);
  }

  async listPublishedPages(accessToken: string, options: PublishedPageListOptions): Promise<PublishedPagePayload[]> {
    return normalizePublishedPageListPayload(await this.listPublishedPagesPayload(accessToken, options));
  }

  async listPublishedPagesPayload(accessToken: string, options: PublishedPageListOptions): Promise<unknown> {
    return await this.request<unknown>(
      "GET",
      `/api/cli/projects/${encodeURIComponent(requireText(options.project, "project"))}/pages/published`,
      undefined,
      accessToken,
    );
  }

  async createSite(accessToken: string, options: PageSiteCreateOptions): Promise<PageSitePayload> {
    const payload = await this.request<unknown>(
      "POST",
      `/api/cli/projects/${encodeURIComponent(requireText(options.project, "project"))}/pages`,
      {
        slug: requireText(options.slug, "slug"),
        ...(options.defaultVisibility ? { defaultVisibility: options.defaultVisibility } : {}),
        ...(options.isDefault !== undefined ? { isDefault: options.isDefault } : {}),
      },
      accessToken,
    );
    return normalizeSitePayload(payload);
  }

  async updateSite(
    accessToken: string,
    options: PageSiteUpdateOptions,
  ): Promise<{
    edgeManifestRepair: unknown;
    site: PageSitePayload;
  }> {
    const payload = await this.request<unknown>(
      "PATCH",
      `/api/cli/projects/${encodeURIComponent(requireText(options.project, "project"))}/pages`,
      {
        siteRef: requireText(options.site, "site"),
        defaultVisibility: requirePageVisibility(options.defaultVisibility),
      },
      accessToken,
    );
    const record = objectValue(payload);
    return {
      site: normalizeSitePayload(payload),
      edgeManifestRepair: record?.edgeManifestRepair ?? null,
    };
  }

  /**
   * Operator path: Console `updateAuthorizedPagesRouteVisibility`.
   * Changes one published route's visibility without uploading artifacts.
   */
  async updateRouteVisibility(
    accessToken: string,
    options: PageRouteVisibilityUpdateOptions,
  ): Promise<{
    edgeManifestRepair: unknown;
    route: PageRouteVisibilityPayload;
    site: PageSitePayload;
    url: string | null;
  }> {
    const path = normalizePageRoutePath(options.path);
    const visibility = requirePageVisibility(options.visibility);
    const payload = await this.request<unknown>(
      "PATCH",
      `/api/cli/projects/${encodeURIComponent(requireText(options.project, "project"))}/pages/visibility`,
      {
        siteRef: requireText(options.site, "site"),
        path,
        visibility,
      },
      accessToken,
    );
    return normalizeRouteVisibilityUpdatePayload(payload, { path, visibility });
  }

  async bindDomains(
    accessToken: string,
    options: PageDomainBindOptions,
  ): Promise<{
    bindings: PageSitePayload[];
    hostnames: string[];
    site: PageSitePayload;
    total: number;
  }> {
    const payload = await this.request<unknown>(
      "POST",
      `/api/cli/projects/${encodeURIComponent(requireText(options.project, "project"))}/pages/${encodeURIComponent(
        requireText(options.site, "site"),
      )}/domains`,
      {
        ...(options.check ? { check: true } : {}),
        hostnames: normalizeHostnames(options.hostnames),
      },
      accessToken,
    );
    const record = objectValue(payload);
    const bindings = Array.isArray(record?.bindings) ? record.bindings.map(normalizeSitePayload) : [];
    const hostnames = Array.isArray(record?.hostnames)
      ? record.hostnames.map((value) => (typeof value === "string" ? value : "")).filter(Boolean)
      : [];
    return {
      bindings,
      hostnames,
      site: normalizeSitePayload(record?.site),
      total: typeof record?.total === "number" ? record.total : bindings.length,
    };
  }

  async manageRoutePassword(
    accessToken: string,
    options: PagePasswordManageOptions,
  ): Promise<PagePasswordManagePayload> {
    const body = {
      action: options.action,
      path: requireText(options.path, "path"),
      siteRef: requireText(options.site, "site"),
      ...(options.action === "set" ? { password: options.password } : {}),
      ...(options.action === "remove" ? { visibility: options.visibility } : {}),
    };
    const payload = await this.request<unknown>(
      "POST",
      `/api/cli/projects/${encodeURIComponent(requireText(options.project, "project"))}/pages/password`,
      body,
      accessToken,
    );
    return normalizePagePasswordPayload(payload);
  }

  private async request<T>(method: string, path: string, body: unknown, accessToken: string): Promise<T> {
    try {
      return await this.client.requestJson<T>(method, path, body, accessToken);
    } catch (error) {
      throw normalizePagesError(error);
    }
  }
}

export async function createAuthenticatedPagesContext(
  options: PagesClientOptions = {},
  deps: PagesClientDeps = {},
): Promise<AuthenticatedPagesContext> {
  const credentials = requireStoredCredentials((deps.readCredentials ?? readCloudCredentials)(), options.console);
  const client =
    deps.client ??
    new ConsoleApiClient({
      consoleUrl: credentials.consoleUrl,
      ...(deps.actorContact ? { actorContact: deps.actorContact } : {}),
    });
  const auth = await getMeWithAutoRefresh({
    client,
    credentials,
    write: deps.writeCredentials ?? writeCloudCredentials,
    delete: deps.deleteCredentials ?? deleteCloudCredentials,
  });
  return {
    accessToken: auth.credentials.accessToken,
    client,
    consoleUrl: auth.credentials.consoleUrl,
  };
}

export async function listPageSites(
  options: PageSiteListOptions,
  deps: PagesClientDeps = {},
): Promise<PageSiteListResult> {
  const auth = await createAuthenticatedPagesContext(options, deps);
  const sites = await new RaviPagesClient(auth.client).listSites(auth.accessToken, options);
  return {
    success: true,
    consoleUrl: auth.consoleUrl,
    projectRef: requireText(options.project, "project"),
    total: sites.length,
    sites,
    items: sites,
  };
}

export async function listPublishedPages(
  options: PublishedPageListOptions,
  deps: PagesClientDeps = {},
): Promise<PublishedPageListResult> {
  const auth = await createAuthenticatedPagesContext(options, deps);
  const pages = await new RaviPagesClient(auth.client).listPublishedPages(auth.accessToken, options);
  return {
    success: true,
    consoleUrl: auth.consoleUrl,
    projectRef: requireText(options.project, "project"),
    total: pages.length,
    pages,
    items: pages,
  };
}

/** One active route as the published listing states it, for a decision that gates a write. */
export interface PublishedRouteRow {
  path: string;
  siteId: string | null;
  siteSlug: string | null;
  releaseNumber: number | null;
}

/**
 * The published listing read strictly. `ok: false` means the response cannot
 * tell "no route there" from "listing unreadable"; the reason is fixed text
 * and never echoes response data.
 */
export type PublishedRouteListing = { ok: true; rows: PublishedRouteRow[] } | { ok: false; reason: string };

export function parsePublishedRouteListing(payload: unknown): PublishedRouteListing {
  const record = Array.isArray(payload) ? null : objectValue(payload);
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(record?.pages)
      ? record.pages
      : Array.isArray(record?.items)
        ? record.items
        : null;
  if (!list) return { ok: false, reason: "The response has no pages or items list." };
  const rows: PublishedRouteRow[] = [];
  for (const [index, entry] of list.entries()) {
    const row = objectValue(entry);
    if (!row) return { ok: false, reason: `Listed route ${index + 1} is not an object.` };
    const path = typeof row.path === "string" && row.path.startsWith("/") ? row.path : null;
    if (!path) return { ok: false, reason: `Listed route ${index + 1} has no path.` };
    const siteId = listedHostField(row.siteId);
    const siteSlug = listedHostField(row.siteSlug);
    if (siteId === false || siteSlug === false) {
      return { ok: false, reason: `Listed route ${index + 1} has a blank or padded host field.` };
    }
    if (!siteId && !siteSlug) return { ok: false, reason: `Listed route ${index + 1} names no host.` };
    const releaseNumber =
      typeof row.releaseNumber === "number" && Number.isSafeInteger(row.releaseNumber) ? row.releaseNumber : null;
    rows.push({ path, siteId, siteSlug, releaseNumber });
  }
  return { ok: true, rows };
}

/** Absent or null = not stated; a non-empty unpadded string = the value; anything else = invalid (`false`). */
function listedHostField(value: unknown): string | null | false {
  if (value === undefined || value === null) return null;
  return typeof value === "string" && value.length > 0 && value.trim() === value ? value : false;
}

export async function readPublishedRouteListing(
  options: PublishedPageListOptions,
  deps: PagesClientDeps = {},
): Promise<PublishedRouteListing> {
  const auth = await createAuthenticatedPagesContext(options, deps);
  const payload = await new RaviPagesClient(auth.client).listPublishedPagesPayload(auth.accessToken, options);
  return parsePublishedRouteListing(payload);
}

export async function createPageSite(
  options: PageSiteCreateOptions,
  deps: PagesClientDeps = {},
): Promise<PageSiteCreateResult> {
  const auth = await createAuthenticatedPagesContext(options, deps);
  const site = await new RaviPagesClient(auth.client).createSite(auth.accessToken, options);
  const projectRef = requireText(options.project, "project");
  return {
    success: true,
    contentPublishCommand: contentPublishCommandForSite(projectRef, site),
    consoleUrl: auth.consoleUrl,
    projectRef,
    site,
    url: hostedSiteUrl(site),
  };
}

export async function updatePageSite(
  options: PageSiteUpdateOptions,
  deps: PagesClientDeps = {},
): Promise<PageSiteUpdateResult> {
  const auth = await createAuthenticatedPagesContext(options, deps);
  const result = await new RaviPagesClient(auth.client).updateSite(auth.accessToken, options);
  return {
    success: true,
    consoleUrl: auth.consoleUrl,
    projectRef: requireText(options.project, "project"),
    siteRef: requireText(options.site, "site"),
    site: result.site,
    edgeManifestRepair: result.edgeManifestRepair,
    url: hostedSiteUrl(result.site),
  };
}

export async function updatePageRouteVisibility(
  options: PageRouteVisibilityUpdateOptions,
  deps: PagesClientDeps = {},
): Promise<PageRouteVisibilityUpdateResult> {
  const auth = await createAuthenticatedPagesContext(options, deps);
  const result = await new RaviPagesClient(auth.client).updateRouteVisibility(auth.accessToken, options);
  const site = result.site;
  const defaultVisibility = stringValue(site.defaultVisibility) ?? stringValue(site.visibility);
  return {
    success: true,
    consoleUrl: auth.consoleUrl,
    defaultVisibility,
    effectiveVisibility: result.route.effectiveVisibility,
    edgeManifestRepair: result.edgeManifestRepair,
    path: result.route.path,
    projectRef: requireText(options.project, "project"),
    route: result.route,
    site,
    siteRef: requireText(options.site, "site"),
    target: "route",
    url: result.url ?? hostedRouteUrl(site, result.route.path),
  };
}

export async function bindPageDomains(
  options: PageDomainBindOptions,
  deps: PagesClientDeps = {},
): Promise<PageDomainBindResult> {
  const auth = await createAuthenticatedPagesContext(options, deps);
  const result = await new RaviPagesClient(auth.client).bindDomains(auth.accessToken, options);
  return {
    success: true,
    bindings: result.bindings,
    consoleUrl: auth.consoleUrl,
    hostnames: result.hostnames,
    projectRef: requireText(options.project, "project"),
    site: result.site,
    siteRef: requireText(options.site, "site"),
    total: result.total,
  };
}

export async function managePagePassword(
  options: PagePasswordManageOptions,
  deps: PagesClientDeps = {},
): Promise<PagePasswordManageResult> {
  const auth = await createAuthenticatedPagesContext(options, deps);
  const result = await new RaviPagesClient(auth.client).manageRoutePassword(auth.accessToken, options);
  return {
    ...result,
    consoleUrl: auth.consoleUrl,
    success: true,
  };
}

export function normalizePageVisibility(value: string | undefined): PageVisibility | undefined {
  if (!value?.trim()) return undefined;
  const normalized = value.trim().toLowerCase().replace(/-/g, "_");
  if (normalized === "public" || normalized === "private" || normalized === "protected_link") return normalized;
  throw new CloudAuthError("PAYLOAD_INVALID", "--visibility must be one of: public, private, protected_link.");
}

export function normalizePageRoutePath(value: string | undefined): string {
  const trimmed = value?.trim() ?? "";
  if (!trimmed || trimmed === "/") return "/";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function normalizePagePasswordReplacementVisibility(
  value: string | undefined,
): PagePasswordReplacementVisibility {
  const visibility = normalizePageVisibility(value);
  if (!visibility) {
    throw new CloudAuthError(
      "PAYLOAD_INVALID",
      "Missing --visibility. Choose the access mode that replaces password protection.",
    );
  }
  return visibility;
}

function requirePageVisibility(value: PageVisibility | undefined): PageVisibility {
  if (!value) throw new CloudAuthError("PAYLOAD_INVALID", "Missing --visibility.");
  return value;
}

function requireStoredCredentials(credentials: CloudCredentials | null, consoleUrl?: string): CloudCredentials {
  if (!credentials) {
    throw new CloudAuthError("AUTH_REQUIRED", "No Ravi Cloud CLI credentials found. Run `ravi login`.");
  }
  if (consoleUrl && normalizeConsoleUrl(consoleUrl) !== credentials.consoleUrl) {
    throw new CloudAuthError(
      "AUTH_REQUIRED",
      `No Ravi Cloud CLI credentials found for ${normalizeConsoleUrl(consoleUrl)}. Run \`ravi login --console ${normalizeConsoleUrl(
        consoleUrl,
      )}\`.`,
    );
  }
  return credentials;
}

function normalizePagesError(error: unknown): CloudAuthError {
  if (error instanceof CloudAuthError) return error;
  return classifyConsoleNetworkError(error, inspectExecutionPlane());
}

function normalizeSiteListPayload(payload: unknown): PageSitePayload[] {
  if (Array.isArray(payload)) return payload.map(normalizeSitePayload);
  const record = objectValue(payload);
  if (Array.isArray(record?.sites)) return record.sites.map(normalizeSitePayload);
  if (Array.isArray(record?.items)) return record.items.map(normalizeSitePayload);
  return [];
}

function normalizePublishedPageListPayload(payload: unknown): PublishedPagePayload[] {
  if (Array.isArray(payload)) return payload.map(normalizeSitePayload);
  const record = objectValue(payload);
  if (Array.isArray(record?.pages)) return record.pages.map(normalizeSitePayload);
  if (Array.isArray(record?.items)) return record.items.map(normalizeSitePayload);
  return [];
}

function normalizeSitePayload(payload: unknown): PageSitePayload {
  const record = objectValue(payload);
  const nested = objectValue(record?.site);
  return nested ?? record ?? {};
}

function normalizePagePasswordPayload(payload: unknown): PagePasswordManagePayload {
  const record = requireObject(payload, "Pages password response");
  const action = enumValue(record.action, ["remove", "set", "status"] as const, "action");
  const policyRecord =
    record.policy === null || record.policy === undefined ? null : requireObject(record.policy, "policy");
  const policy = policyRecord
    ? {
        configured: booleanValue(policyRecord.configured, "policy.configured"),
        id: requiredStringValue(policyRecord.id, "policy.id"),
        rotatedAt: requiredStringValue(policyRecord.rotatedAt, "policy.rotatedAt"),
        scope: enumValue(policyRecord.scope, ["route"] as const, "policy.scope"),
        status: enumValue(policyRecord.status, ["active", "disabled"] as const, "policy.status"),
        version: nonNegativeInteger(policyRecord.version, "policy.version"),
      }
    : null;
  const release = requireObject(record.release, "release");
  const route = requireObject(record.route, "route");
  const site = requireObject(record.site, "site");
  const visibilities = ["password", "public", "private", "protected_link"] as const;
  return {
    action,
    configured: booleanValue(record.configured, "configured"),
    path: requiredStringValue(record.path, "path"),
    policy,
    projectRef: requiredStringValue(record.projectRef, "projectRef"),
    release: {
      id: requiredStringValue(release.id, "release.id"),
      number: nonNegativeInteger(release.number, "release.number"),
    },
    route: {
      bindingId: requiredStringValue(route.bindingId, "route.bindingId"),
      effectiveVisibility: enumValue(route.effectiveVisibility, visibilities, "route.effectiveVisibility"),
      id: requiredStringValue(route.id, "route.id"),
      path: requiredStringValue(route.path, "route.path"),
      visibility: enumValue(route.visibility, visibilities, "route.visibility"),
    },
    scope: enumValue(record.scope, ["route"] as const, "scope"),
    site: {
      defaultHostname: requiredStringValue(site.defaultHostname, "site.defaultHostname"),
      id: requiredStringValue(site.id, "site.id"),
      projectId: requiredStringValue(site.projectId, "site.projectId"),
    },
    siteRef: requiredStringValue(record.siteRef, "siteRef"),
    url: requiredStringValue(record.url, "url"),
  };
}

function normalizeHostnames(values: string[]): string[] {
  const hostnames = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  if (hostnames.length === 0) throw new CloudAuthError("PAYLOAD_INVALID", "Missing hostname.");
  if (hostnames.length > 20) throw new CloudAuthError("PAYLOAD_INVALID", "Bind at most 20 hostnames per request.");
  return hostnames;
}

function hostedSiteUrl(site: PageSitePayload): string | null {
  const hostname = stringValue(site.defaultHostname) ?? stringValue(site.hostname);
  return hostname ? `https://${hostname}/` : null;
}

function hostedRouteUrl(site: PageSitePayload, path: string): string | null {
  const hostname = stringValue(site.defaultHostname) ?? stringValue(site.hostname);
  if (!hostname) return null;
  const normalized = normalizePageRoutePath(path);
  return `https://${hostname}${normalized === "/" ? "/" : normalized}`;
}

function normalizeRouteVisibilityUpdatePayload(
  payload: unknown,
  fallback: { path: string; visibility: PageVisibility },
): {
  edgeManifestRepair: unknown;
  route: PageRouteVisibilityPayload;
  site: PageSitePayload;
  url: string | null;
} {
  const record = objectValue(payload) ?? {};
  const site = normalizeSitePayload(payload);
  const routeRecord = objectValue(record.route) ?? {};
  const visibilities = ["password", "public", "private", "protected_link"] as const;
  const visibility =
    optionalEnumValue(routeRecord.visibility, visibilities) ??
    optionalEnumValue(record.visibility, visibilities) ??
    fallback.visibility;
  const effectiveVisibility =
    optionalEnumValue(routeRecord.effectiveVisibility, visibilities) ??
    optionalEnumValue(record.effectiveVisibility, visibilities) ??
    visibility;
  const path = stringValue(routeRecord.path) ?? stringValue(record.path) ?? normalizePageRoutePath(fallback.path);
  const route: PageRouteVisibilityPayload = {
    effectiveVisibility,
    path,
    visibility,
  };
  const bindingId = stringValue(routeRecord.bindingId);
  const routeId = stringValue(routeRecord.id);
  if (bindingId) route.bindingId = bindingId;
  if (routeId) route.id = routeId;
  return {
    edgeManifestRepair: record.edgeManifestRepair ?? null,
    route,
    site,
    url: stringValue(record.url) ?? hostedRouteUrl(site, path),
  };
}

function optionalEnumValue<const T extends readonly string[]>(value: unknown, values: T): T[number] | undefined {
  if (typeof value === "string" && values.includes(value)) return value as T[number];
  return undefined;
}

function contentPublishCommandForSite(projectRef: string, site: PageSitePayload): string | null {
  const siteRef = stringValue(site.slug) ?? stringValue(site.id);
  if (!siteRef) return null;
  const visibility = stringValue(site.defaultVisibility) ?? stringValue(site.visibility) ?? "public";
  return `ravi pages publish ${projectRef} ${siteRef} ./site --route / --visibility ${visibility} --entrypoint index.html`;
}

function requireText(value: string | undefined, label: string): string {
  const text = value?.trim();
  if (!text) throw new CloudAuthError("PAYLOAD_INVALID", `Missing ${label}.`);
  return text;
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
  const record = objectValue(value);
  if (!record) throw invalidConsoleResponse(label);
  return record;
}

function requiredStringValue(value: unknown, label: string): string {
  const text = stringValue(value);
  if (!text) throw invalidConsoleResponse(label);
  return text;
}

function booleanValue(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw invalidConsoleResponse(label);
  return value;
}

function nonNegativeInteger(value: unknown, label: string): number {
  if (!Number.isInteger(value) || Number(value) < 0) throw invalidConsoleResponse(label);
  return Number(value);
}

function enumValue<const T extends readonly string[]>(value: unknown, values: T, label: string): T[number] {
  if (typeof value === "string" && values.includes(value)) return value as T[number];
  throw invalidConsoleResponse(label);
}

function invalidConsoleResponse(label: string): CloudAuthError {
  return new CloudAuthError("SERVER_UNAVAILABLE", `Console returned an invalid ${label}.`);
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}
