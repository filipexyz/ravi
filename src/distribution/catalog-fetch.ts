// `ravi update` fetches the signed catalog of its channel from the public GitHub
// releases, so one command updates an install that already follows the signed
// releases. The network is never a source of trust: the release list only says
// WHERE a catalog may be, and the downloaded catalog goes through installCatalog,
// the same check the offline importer (ravi-stage-from-dir.js) uses: signed by the
// key of the anchor already in the account home, unexpired, generation at or above
// the anchor floor and never older than the catalog already installed. The anchor
// is never written. The package itself is then downloaded and checked by
// ReleaseStore.stage, as before.
import { semver } from "bun";
import {
  channelName,
  hostPlatform,
  CatalogWrittenError,
  installCatalog,
  LIMITS,
  REPOSITORY,
  releaseRoute,
  trustFileNames,
  type Channel,
  type Envelope,
  type Platform,
} from "./artifact.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { acquireKernelLock, type KernelLock } from "../cloud-auth/store-lock.js";
import { resolveAccountHome } from "../utils/account-home.js";
import { currentId, distributionRoot, receive } from "./releases.js";

type Get = (url: string, options: RequestInit) => Promise<Response>;

/** Asset name of a release's signed catalog. Same format as release/signer/release-tools.ts (tested equal). */
export const catalogName = (channel: Channel, platform: Platform) => `ravi-${channel}-catalog-${platform}.json`;

/** Release listing answered by api.github.com. Only a hint of where the catalog is: never trusted. */
export const RELEASES_API = `https://api.github.com/repos/${REPOSITORY}/releases?per_page=50`;
/** The release listing is metadata; it is cut at this size and never parsed beyond it. */
export const LISTING_LIMIT = 4 * 1024 ** 2;
const LISTING_TIMEOUT_MS = 30_000;
const TAG = /^v3\.\d{6}\.[1-9]\d{0,7}$/;

/**
 * Why the fetch did not install a catalog cleanly. `network`: the catalog could not be obtained (offline, GitHub
 * down, rate limit, no release with a catalog); nothing changed. `verification`: a catalog was obtained and refused
 * (signature, key, generation, expiry, size); nothing changed. `durability`: the new catalog was already written in
 * place of the old one and only the confirmation that followed failed; the home holds the new catalog. In every case
 * the update goes on with whatever catalog is in the home.
 */
export type CatalogFetchFailure = "network" | "verification" | "durability";
export class CatalogFetchError extends Error {
  constructor(
    readonly kind: CatalogFetchFailure,
    readonly reason: string,
  ) {
    super(
      kind === "network"
        ? `Não consegui buscar o catálogo assinado no GitHub (${reason}). Nada foi alterado.`
        : kind === "verification"
          ? `O catálogo baixado do GitHub foi recusado (${reason}). Nada foi alterado.`
          : `O catálogo baixado do GitHub foi gravado, mas a confirmação em disco falhou (${reason}).`,
    );
    this.name = "CatalogFetchError";
  }
}

/**
 * Classifies a failure of installCatalog by its type, never by the bytes on disk: only CatalogWrittenError, thrown
 * after the rename, means the new catalog is in place (`durability`). Every other throw happens before the
 * replacement and is a refusal (`verification`), even when the downloaded payload equals the installed one.
 */
export function classifyInstallFailure(cause: unknown): CatalogFetchError {
  return new CatalogFetchError(cause instanceof CatalogWrittenError ? "durability" : "verification", reasonOf(cause));
}

/** Time a writer waits for another one to finish replacing the catalog of the same account and platform. */
export const CATALOG_LOCK_TIMEOUT_MS = 10_000;

/**
 * installCatalog under a kernel lock per account and platform (a file next to the catalog), so the read of the
 * installed generation, the comparison and the replacement are one step: two writers (two updates, or an update and
 * the offline importer) can never make the installed generation go back. Both the download and ravi-stage-from-dir
 * use this. A writer that cannot get the lock in time is refused before reading anything. `now` is a test clock (a
 * function is called once the lock is held); in production it is undefined and the current time is read once the
 * lock is held.
 */
export function installCatalogExclusive(
  envelope: Envelope,
  platform: Platform,
  now: number | (() => number) | undefined,
  home: string | undefined,
  options: { lockTimeoutMs?: number; syncDirectory?: (dir: string) => void } = {},
) {
  const accountHome = home ?? resolveAccountHome();
  if (!accountHome) throw new Error("GitHub distribution refused: cannot establish account home");
  let lock: KernelLock | null;
  try {
    lock = acquireKernelLock(
      join(accountHome, `${trustFileNames(platform).catalog}.lock`),
      options.lockTimeoutMs ?? CATALOG_LOCK_TIMEOUT_MS,
    );
  } catch (cause) {
    throw new Error("GitHub distribution refused: catalog lock unavailable", { cause });
  }
  if (!lock) throw new Error("GitHub distribution refused: another process is replacing the catalog");
  try {
    // The expiry clock is read after the wait for the lock, so a catalog that expired meanwhile is refused here.
    const clock = typeof now === "function" ? now() : (now ?? Date.now());
    return installCatalog(envelope, platform, clock, accountHome, { syncDirectory: options.syncDirectory });
  } finally {
    lock.release();
  }
}

const reasonOf = (cause: unknown) =>
  (cause instanceof Error ? cause.message : String(cause)).replace(/^GitHub distribution refused: /, "");

type Listed = { tag_name?: unknown; draft?: unknown; prerelease?: unknown; assets?: { name?: unknown }[] };

/** Newest release tag of `channel` that carries the catalog for `platform`, from a listing that is only a hint. */
export function newestCatalogTag(listing: unknown, channel: Channel, platform: Platform): string | null {
  if (!Array.isArray(listing)) return null;
  const name = catalogName(channel, platform);
  const prerelease = releaseRoute(channel).prerelease;
  const tags = (listing as Listed[])
    .filter(
      (r) =>
        r &&
        typeof r.tag_name === "string" &&
        TAG.test(r.tag_name) &&
        r.draft === false &&
        r.prerelease === prerelease &&
        Array.isArray(r.assets) &&
        r.assets.some((a) => a?.name === name),
    )
    .map((r) => (r.tag_name as string).slice(1));
  if (!tags.length) return null;
  tags.sort((a, b) => semver.order(b, a));
  return "v" + tags[0];
}

async function readListing(get: Get): Promise<unknown> {
  let response: Response;
  try {
    response = await get(RELEASES_API, {
      signal: AbortSignal.timeout(LISTING_TIMEOUT_MS),
      redirect: "manual",
      credentials: "omit",
      headers: { Accept: "application/vnd.github+json", "User-Agent": "ravi-update" },
    });
  } catch (cause) {
    throw new CatalogFetchError("network", `lista de releases: ${reasonOf(cause)}`);
  }
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new CatalogFetchError("network", `lista de releases respondeu HTTP ${response.status}`);
  }
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > LISTING_LIMIT) throw new CatalogFetchError("network", "lista de releases grande demais");
      parts.push(value);
    }
  } catch (cause) {
    if (cause instanceof CatalogFetchError) throw cause;
    throw new CatalogFetchError("network", `lista de releases: ${reasonOf(cause)}`);
  } finally {
    // no-cause: the listing was already read or refused; a failed cancel of its stream changes nothing.
    await reader.cancel().catch(() => {});
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    // no-cause: the parser's message can quote the remote body; only the fact reaches the operator's terminal.
    throw new CatalogFetchError("network", "lista de releases ilegível");
  }
}

export type CatalogFetchResult = { tag: string; epoch: number; changed: boolean; head: string | undefined };

/**
 * Downloads the signed catalog of `channel` and installs it in the account home through installCatalog.
 * With `version`, the catalog comes from that release's tag and no listing is read.
 * Throws CatalogFetchError. On `network` and `verification` the installed catalog is unchanged; on `durability` the
 * new catalog is in place and only the sync of the directory failed.
 */
export async function fetchSignedCatalog(
  channel: Channel,
  options: {
    version?: string;
    get?: Get;
    platform?: Platform;
    now?: number | (() => number);
    home?: string;
    lockTimeoutMs?: number;
    syncDirectory?: (dir: string) => void;
  } = {},
): Promise<CatalogFetchResult> {
  if (!channelName(channel)) throw new CatalogFetchError("verification", "canal inválido");
  const get = options.get ?? (fetch as Get);
  const platform = options.platform ?? hostPlatform();
  const wanted = options.version?.replace(/^v/, "");
  let tag: string | null;
  if (wanted !== undefined) {
    tag = "v" + wanted;
    if (!TAG.test(tag)) throw new CatalogFetchError("verification", `versão inválida: ${options.version}`);
  } else {
    tag = newestCatalogTag(await readListing(get), channel, platform);
    if (!tag)
      throw new CatalogFetchError("network", `nenhuma release do canal ${channel} com catálogo para ${platform}`);
  }
  const url = `https://github.com/${REPOSITORY}/releases/download/${tag}/${catalogName(channel, platform)}`;
  const parts: Buffer[] = [];
  let size: number | null;
  try {
    size = await receive(get, url, LIMITS.policy, (chunk) => parts.push(Buffer.from(chunk)));
  } catch (cause) {
    const reason = reasonOf(cause);
    // An oversized or redirected-away answer is a refusal of what GitHub sent, not a failed connection.
    const refused = reason === "download limit exceeded" || reason === "untrusted download host";
    throw new CatalogFetchError(refused ? "verification" : "network", `catálogo de ${tag}: ${reason}`);
  }
  if (!size) throw new CatalogFetchError("network", `catálogo de ${tag} vazio`);
  let envelope: Envelope;
  try {
    envelope = JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    // no-cause: the parser's message can quote the remote body; only the fact reaches the operator's terminal.
    throw new CatalogFetchError("verification", `catálogo de ${tag} ilegível`);
  }
  try {
    const installed = installCatalogExclusive(envelope, platform, options.now, options.home, {
      lockTimeoutMs: options.lockTimeoutMs,
      syncDirectory: options.syncDirectory,
    });
    return { tag, epoch: installed.catalog.epoch, changed: installed.changed, head: installed.catalog.heads[channel] };
  } catch (cause) {
    throw classifyInstallFailure(cause);
  }
}

/**
 * Channel of the active release, read from its own immutable manifest in the state directory: no catalog is
 * needed, so an expired catalog can still be refreshed. Null when there is no active release or it is unreadable.
 */
export function activeReleaseChannel(stateDir: string): Channel | null {
  try {
    const id = currentId(stateDir);
    if (!id) return null;
    const manifest = JSON.parse(
      readFileSync(join(distributionRoot(stateDir), "releases", id, "manifest.json"), "utf8"),
    );
    return channelName(manifest?.channel) ? manifest.channel : null;
  } catch {
    // no-cause: an unreadable manifest only skips the catalog fetch; the caller says so and the update reads the imported catalog.
    return null;
  }
}
