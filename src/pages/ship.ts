import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { resolveCallerPath } from "../cli/caller-cwd.js";
import { CliExpectedError } from "../cli/expected-error.js";
import { CloudAuthError } from "../cloud-auth/errors.js";

export type ShipContentKind = "body" | "html" | "dir";

export interface ShipSourceInput {
  body?: string;
  dir?: string;
  entrypoint: string;
  html?: string;
  title: string;
}

export interface ShipSource {
  cleanup?: () => Promise<void>;
  kind: ShipContentKind;
  path: string;
}

export function requireShipTitle(value: string | undefined): string {
  const title = value?.trim();
  if (!title) {
    throw new CloudAuthError("PAYLOAD_INVALID", "Missing --title. ravi pages ship requires a page title.");
  }
  return title;
}

/**
 * Path-shaped label for a page title. This is not a Pages host slug.
 * `pages ship` must not create a `*.ravi.page` host from a title.
 */
export function slugifyPageTitle(title: string): string {
  const slug = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || "page";
}

/** `ravi` and `ravi-*` host slugs are reserved and must not be created by the CLI. */
export function isReservedPageHostSlug(slug: string): boolean {
  const normalized = slug.trim().toLowerCase();
  return normalized === "ravi" || normalized.startsWith("ravi-");
}

/**
 * Project-owned default host slug: `<orgSlug>-<projectSlug>`.
 * Returns null when either part is missing, not a DNS label, or a UUID.
 * Callers still reject reserved `ravi` / `ravi-*` results before create.
 */
export function projectOwnedHostSlug(
  orgSlug: string | null | undefined,
  projectSlug: string | null | undefined,
): string | null {
  const org = dnsHostLabel(orgSlug);
  const project = dnsHostLabel(projectSlug);
  if (!org || !project) return null;
  const slug = `${org}-${project}`;
  if (slug.length > 63) return null;
  return slug;
}

export interface ProjectHostCandidate {
  defaultHostname?: unknown;
  hostname?: unknown;
  id?: unknown;
  isDefault?: unknown;
  slug?: unknown;
}

/**
 * Pick the one host a project owns.
 * Prefer `isDefault`. Otherwise match the project-owned slug or its hostname.
 * A title-derived slug is never a match by itself.
 */
export function selectProjectDefaultHost<T extends ProjectHostCandidate>(
  sites: readonly T[],
  conventionSlug: string | null,
): T | null {
  const defaults = sites.filter((site) => site.isDefault === true);
  if (defaults.length > 0) {
    if (conventionSlug) {
      const matched = defaults.find((site) => hostMatchesConvention(site, conventionSlug));
      if (matched) return matched;
    }
    return defaults[0] ?? null;
  }
  if (!conventionSlug) return null;
  return sites.find((site) => hostMatchesConvention(site, conventionSlug)) ?? null;
}

function hostMatchesConvention(site: ProjectHostCandidate, conventionSlug: string): boolean {
  const slug = typeof site.slug === "string" ? site.slug : "";
  const id = typeof site.id === "string" ? site.id : "";
  const hostname =
    (typeof site.defaultHostname === "string" ? site.defaultHostname : "") ||
    (typeof site.hostname === "string" ? site.hostname : "");
  return slug === conventionSlug || id === conventionSlug || hostname === `${conventionSlug}.ravi.page`;
}

function dnsHostLabel(value: string | null | undefined): string | null {
  const slug = value?.trim().toLowerCase() ?? "";
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return null;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(slug)) return null;
  return slug;
}

/**
 * How long the CLI waits on the gateway for an upload (`ship`, `publish`). A ship makes several Console calls in a
 * row, each allowed up to 30 s, so the gateway's 30 s default gave up while the upload was still going: the page went
 * live and the caller got GATEWAY_TIMEOUT (04/12, blog post of #1357). The wait covers the calls, not a busy daemon.
 */
export const PAGES_UPLOAD_REMOTE_TIMEOUT_MS = 180_000;
// Lives here, not in the command module: every export of src/cli/commands is registered as a command class.

export const RAVI_BASES_USE_PREFIX = "ravi.bases.";
const RAVI_SALAS_USE_PREFIX = "ravi.salas.";

export const SHIP_MEMBERS_BEST_EFFORT_FLAG = "--members-best-effort";

/**
 * Refusal copy, one line per issue. Each line stays under the 200-character
 * issue cap so the whole reason survives the remote CLI gateway.
 */
export const SHIP_LIVE_DATA_REFUSAL_LINES = [
  "Refusing to ship: this page calls ravi.bases.* and the route would be public. Nothing was uploaded or published.",
  "Live data works only for signed-in org members on private or protected_link routes; anonymous visitors get connector_session_required.",
  "next (members): drop --visibility (private is the default).",
  "next (outsiders): ship a snapshot instead, with the numbers inside the HTML and no ravi.bases.* in --uses, ideally on another project's host (ravi pages ship --project <other> ...).",
  `override: ${SHIP_MEMBERS_BEST_EFFORT_FLAG}, only when every reader is an org member already signed in.`,
] as const;

export const SHIP_LIVE_DATA_OVERRIDE_WARNING = `${SHIP_MEMBERS_BEST_EFFORT_FLAG}: this public route calls ravi.bases.*. Only org members already signed in get live data; everyone else gets connector_session_required.`;

/**
 * What visitors get for a shipped route, by the Console rule (`effectiveVisibility`): a route that is not `public` keeps
 * its own policy, and a `public` route follows the site default. `siteDefault` is what the Console returned for the
 * site; when it named none the effective visibility is not known to differ, so nothing is claimed.
 */
export function shipEffectiveVisibility(
  requested: string,
  siteDefault: string | null | undefined,
): { effective: string; limitedBySite: boolean } {
  if (requested !== "public" || !siteDefault || siteDefault === "public") {
    return { effective: requested, limitedBySite: false };
  }
  return { effective: siteDefault, limitedBySite: true };
}

/**
 * The warning for a public ship the site default limits, with the command that changes the default. The command carries
 * the project (and Console) this ship used, so pasting it elsewhere does not change another project's site.
 */
export function shipSiteLimitWarning(
  effective: string,
  siteDefault: string,
  scope: { siteRef: string; project: string; console?: string },
): string {
  const quote = (value: string) => (/^[A-Za-z0-9._@:/-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`);
  const flags = `--project ${quote(scope.project)}${scope.console ? ` --console ${quote(scope.console)}` : ""}`;
  return `The route is ${effective}, not public: the site default visibility (${siteDefault}) limits it. To make public routes open to everyone, run: ravi pages visibility ${scope.siteRef} public ${flags} (a dry run that shows what changes; add --execute to apply it, which changes the default for the whole site and opens every public route of the site).`;
}

export type ShipLiveDataCheck =
  | { status: "ok" }
  | { status: "refused"; connector: "salas"; visibility: string }
  | { status: "refused"; basesUses: string[] }
  | { status: "overridden"; basesUses: string[]; warning: string };

/**
 * Check this route's declarations, never the union of uses on the host.
 * Only private and protected_link require Pages sign-in. Public can also
 * inherit a host password, which does not establish a member session.
 */
export function checkShipLiveData(input: {
  membersBestEffort?: boolean;
  uses?: readonly string[];
  visibility: string;
}): ShipLiveDataCheck {
  const { visibility, uses = [] } = input;
  if (visibility === "private" || visibility === "protected_link") return { status: "ok" };

  // Salas always requires sign-in, including when the same route also uses Bases.
  if (uses.some((id) => id.startsWith(RAVI_SALAS_USE_PREFIX))) {
    return { status: "refused", connector: "salas", visibility };
  }

  const basesUses = uses.filter((id) => id.startsWith(RAVI_BASES_USE_PREFIX));
  if (basesUses.length === 0 || visibility !== "public") return { status: "ok" };
  if (input.membersBestEffort === true) {
    return { status: "overridden", basesUses, warning: SHIP_LIVE_DATA_OVERRIDE_WARNING };
  }
  return { status: "refused", basesUses };
}

export function resolveShipContentKind(input: Pick<ShipSourceInput, "body" | "dir" | "html">): ShipContentKind {
  const present = [
    input.body !== undefined ? "body" : null,
    input.html !== undefined ? "html" : null,
    input.dir !== undefined ? "dir" : null,
  ].filter((value): value is ShipContentKind => value !== null);
  if (present.length === 0) {
    throw new CloudAuthError("PAYLOAD_INVALID", "Missing page content. Pass exactly one of --body, --html, or --dir.");
  }
  if (present.length > 1) {
    throw new CloudAuthError(
      "PAYLOAD_INVALID",
      "Conflicting page content. Pass exactly one of --body, --html, or --dir.",
    );
  }
  return present[0];
}

/**
 * The `--body` document. `<html>` has no `lang` on purpose: the page kit sets
 * the theme's locale, and {@link ensureShipBodyLang} falls back to pt-BR when
 * the kit did not.
 */
export function wrapHtml5Document(title: string, body: string): string {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
</head>
<body>
${body.trim()}
</body>
</html>
`;
}

/** Runtime text defaults to pt-BR, so a `--body` page the kit gave no language gets this one. */
export const SHIP_BODY_FALLBACK_LANG = "pt-BR";

const HTML_OPEN_TAG = /<html\b[^>]*>/i;
const LANG_ATTRIBUTE = /\slang\s*=/i;

/** The document with `lang` on its first `<html>` tag, or unchanged when that tag already has one. */
export function withHtmlLang(html: string, lang: string): string {
  const match = HTML_OPEN_TAG.exec(html);
  if (!match || LANG_ATTRIBUTE.test(match[0])) return html;
  const at = match.index + "<html".length;
  return `${html.slice(0, at)} lang="${lang}"${html.slice(at)}`;
}

/**
 * After the page kit, before upload: the `--body` wrapper still without
 * `lang` (kit skipped or unavailable, or no theme and no tags) gets
 * {@link SHIP_BODY_FALLBACK_LANG}. Only the wrapper ship wrote; `--html` and
 * `--dir` files are the caller's and keep whatever they say. Returns whether
 * the file changed.
 */
export async function ensureShipBodyLang(source: ShipSource, entrypoint: string): Promise<boolean> {
  if (source.kind !== "body") return false;
  const path = join(source.path, entrypoint);
  const html = await readFile(path, "utf8");
  const updated = withHtmlLang(html, SHIP_BODY_FALLBACK_LANG);
  if (updated === html) return false;
  await writeFile(path, updated, "utf8");
  return true;
}

/**
 * Every source becomes a private temp copy, `--dir` included: the page kit
 * rewrites HTML before upload and must never touch the caller's files.
 */
export async function materializeShipSource(input: ShipSourceInput): Promise<ShipSource> {
  const kind = resolveShipContentKind(input);
  const dirPath = kind === "dir" ? requireText(input.dir, "--dir") : null;
  if (dirPath) await assertDirectory(dirPath);

  const tempRoot = await mkdtemp(join(tmpdir(), "ravi-pages-ship-"));
  const cleanup = async () => {
    await rm(tempRoot, { recursive: true, force: true });
  };
  try {
    if (dirPath) {
      // `--dir` may contain the system temp dir (`--dir /tmp`): the copy
      // walks the real source path and skips its own temp root.
      const source = await realpath(resolveCallerPath(dirPath));
      await copyShipDirectory(source, tempRoot, await realpath(tempRoot));
      return { kind, path: tempRoot, cleanup };
    }
    const dest = join(tempRoot, input.entrypoint);
    await mkdir(dirname(dest), { recursive: true });
    if (kind === "body") {
      const body = input.body?.trim();
      if (!body) {
        throw new CloudAuthError("PAYLOAD_INVALID", "Missing --body content. Pass a non-empty HTML fragment.");
      }
      await writeFile(dest, wrapHtml5Document(input.title, body), "utf8");
    } else {
      const htmlPath = requireText(input.html, "--html");
      await assertFile(htmlPath);
      await copyFile(resolveCallerPath(htmlPath), dest);
    }
    return { kind, path: tempRoot, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export async function validateShipSourceInput(
  input: Pick<ShipSourceInput, "body" | "dir" | "html">,
): Promise<ShipContentKind> {
  const kind = resolveShipContentKind(input);
  if (kind === "body") {
    if (!input.body?.trim()) {
      throw new CloudAuthError("PAYLOAD_INVALID", "Missing --body content. Pass a non-empty HTML fragment.");
    }
    return kind;
  }
  if (kind === "html") {
    await withShipReadHint(() => assertFile(requireText(input.html, "--html")));
    return kind;
  }
  await withShipReadHint(() => assertDirectory(requireText(input.dir, "--dir")));
  return kind;
}

/**
 * A context that may not read local files is refused on `--html`/`--dir` before
 * any Console call. The refusal names the permission; ship adds the way out that
 * needs none: `--body` carries the page in the command itself.
 */
async function withShipReadHint(run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    if (error instanceof CliExpectedError && error.code === "PERMISSION_DENIED") {
      throw new CliExpectedError(
        error.message,
        error.code,
        error.exitCode,
        "Pass the page with --body (no local file read), or ask the operator to give this context use:tool:Read",
      );
    }
    throw error;
  }
}

/**
 * Copy a `--dir` tree the way the artifact package reads it: `.git` and
 * `.DS_Store` are left out, and symlinks are copied as symlinks so the package
 * step still refuses them exactly as it did for the caller's folder. `skip`
 * (the real path of the copy's own root) is never entered, so a source that
 * contains it does not copy into itself. Directory symlinks are not
 * followed, so the joined paths stay real paths.
 */
async function copyShipDirectory(source: string, dest: string, skip: string): Promise<void> {
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === ".DS_Store") continue;
    const from = join(source, entry.name);
    const to = join(dest, entry.name);
    if (entry.isSymbolicLink()) {
      await symlink(await readlink(from), to);
    } else if (entry.isDirectory()) {
      if (from === skip) continue;
      await mkdir(to);
      await copyShipDirectory(from, to, skip);
    } else if (entry.isFile()) {
      await copyFile(from, to);
    }
  }
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function requireText(value: string | undefined, label: string): string {
  const text = value?.trim();
  if (!text) throw new CloudAuthError("PAYLOAD_INVALID", `Missing ${label}.`);
  return text;
}

async function assertFile(path: string): Promise<void> {
  const resolved = resolveCallerPath(path);
  const display = displayCallerPath(path);
  try {
    const info = await stat(resolved);
    if (!info.isFile()) {
      throw new CloudAuthError("PAYLOAD_INVALID", `--html must be a file: ${display}`);
    }
  } catch (error) {
    if (error instanceof CloudAuthError) throw error;
    throw new CloudAuthError("PAYLOAD_INVALID", `--html file was not found: ${display}`);
  }
}

async function assertDirectory(path: string): Promise<void> {
  const resolved = resolveCallerPath(path);
  const display = displayCallerPath(path);
  try {
    const info = await stat(resolved);
    if (!info.isDirectory()) {
      throw new CloudAuthError("PAYLOAD_INVALID", `--dir must be a directory: ${display}`);
    }
  } catch (error) {
    if (error instanceof CloudAuthError) throw error;
    throw new CloudAuthError("PAYLOAD_INVALID", `--dir was not found: ${display}`);
  }
}

function displayCallerPath(path: string): string {
  const trimmed = path.trim();
  if (!isAbsolute(trimmed)) return trimmed;
  return basename(trimmed) || "[REDACTED:path]";
}
