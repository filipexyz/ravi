// `ravi update` fetches the signed catalog itself (catalog-fetch.ts). A fake GitHub answers the release listing
// (api.github.com) and the catalog asset (github.com, then a redirect to release-assets.githubusercontent.com), so
// no test touches the network. Trust stays in the anchor of the account home: every case reads the installed catalog
// back to prove what changed and what did not.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { catalogName as signerCatalogName } from "../../release/signer/release-tools.js";
import { REPOSITORY, trustFileNames, type Platform } from "./artifact.js";
import {
  CatalogFetchError,
  catalogName,
  classifyInstallFailure,
  fetchSignedCatalog,
  LISTING_LIMIT,
  newestCatalogTag,
  RELEASES_API,
} from "./catalog-fetch.js";
import { noNewerReleaseNotice } from "../cli/commands/update.js";

const platform: Platform = "linux-x64-gnu";
const names = trustFileNames(platform);
const asset = catalogName("next", platform);
const version = (n: number) => `3.261230.${n}`;

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ type: "spki", format: "der" });
  return { hex: Buffer.from(der.subarray(der.length - 32)).toString("hex"), privateKey };
}

// Catalog of generation `epoch` authorizing versions 1..epoch of `next`, head = epoch.
function catalog(key: KeyObject, epoch: number, expiresAt = 10_000) {
  const releases = Array.from({ length: epoch }, (_, i) => ({
    channel: "next" as const,
    version: version(i + 1),
    commit: "a".repeat(40),
    platform,
    sha256: (i + 1).toString(16).padStart(64, "0"),
  }));
  const payload = JSON.stringify({
    repository: REPOSITORY,
    heads: { next: version(epoch) },
    releases,
    epoch,
    expiresAt,
  });
  return { payload, signature: sign(null, Buffer.from(payload), key).toString("hex") };
}

const listed = (tag: string, opts: { prerelease?: boolean; draft?: boolean; assets?: string[] } = {}) => ({
  tag_name: tag,
  draft: opts.draft ?? false,
  prerelease: opts.prerelease ?? true,
  assets: (opts.assets ?? [asset]).map((name) => ({ name })),
});

type Route = () => Response | Promise<Response>;
function fakeGitHub(routes: Record<string, Route>) {
  const asked: string[] = [];
  const get = async (url: string, init: RequestInit) => {
    asked.push(url);
    expect(init.credentials).toBe("omit");
    expect(init.redirect).toBe("manual");
    const route = routes[url];
    return route ? route() : new Response(null, { status: 404 });
  };
  return { get, asked };
}
const json = (value: unknown) => () => new Response(JSON.stringify(value), { status: 200 });
const assetUrl = (tag: string) => `https://github.com/${REPOSITORY}/releases/download/${tag}/${asset}`;
const redirectToAsset = (tag: string, body: unknown) => {
  const cdn = `https://release-assets.githubusercontent.com/x/${tag}`;
  return {
    [assetUrl(tag)]: () => new Response(null, { status: 302, headers: { location: cdn } }),
    [cdn]: json(body),
  };
};

let home: string;
const write = (name: string, value: unknown) => writeFileSync(join(home, name), JSON.stringify(value), { mode: 0o600 });
const installed = () => readFileSync(join(home, names.catalog), "utf8");
let key: ReturnType<typeof keypair>;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ravi-catalog-fetch-"));
  key = keypair();
  write(names.anchor, { publicKey: key.hex, epoch: 1 });
  write(names.catalog, catalog(key.privateKey, 1));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));
const run = (get: ReturnType<typeof fakeGitHub>["get"], extra: { version?: string; now?: number } = {}) =>
  fetchSignedCatalog("next", { get, platform, home, now: extra.now ?? 50, version: extra.version });

describe("ravi update fetches the signed catalog of its channel", () => {
  it("uses the same asset name the release signer publishes", () => {
    for (const p of ["darwin-arm64", "darwin-x64", "linux-arm64-gnu", "linux-x64-gnu"] as const)
      for (const c of ["next", "latest"] as const) expect(catalogName(c, p)).toBe(signerCatalogName(c, p));
  });

  it("valid release: installs the newer signed catalog and never writes the anchor", async () => {
    const anchorBefore = readFileSync(join(home, names.anchor), "utf8");
    const gh = fakeGitHub({
      [RELEASES_API]: json([listed("v" + version(2)), listed("v" + version(1))]),
      ...redirectToAsset("v" + version(2), catalog(key.privateKey, 2)),
    });
    const result = await run(gh.get);
    expect(result).toEqual({ tag: "v" + version(2), epoch: 2, changed: true, head: version(2) });
    expect(JSON.parse(JSON.parse(installed()).payload).epoch).toBe(2);
    expect(readFileSync(join(home, names.anchor), "utf8")).toBe(anchorBefore);
  });

  it("nothing new: the same signed catalog is accepted with changed=false", async () => {
    const same = JSON.parse(installed());
    const gh = fakeGitHub({
      [RELEASES_API]: json([listed("v" + version(1))]),
      ...redirectToAsset("v" + version(1), same),
    });
    expect((await run(gh.get)).changed).toBe(false);
    expect(JSON.parse(installed())).toEqual(same);
  });

  it("signature swapped: refused as verification, installed catalog unchanged", async () => {
    const before = installed();
    const forged = { ...catalog(key.privateKey, 2), signature: catalog(keypair().privateKey, 2).signature };
    const gh = fakeGitHub({
      [RELEASES_API]: json([listed("v" + version(2))]),
      ...redirectToAsset("v" + version(2), forged),
    });
    const error = await run(gh.get).catch((e) => e);
    expect(error).toBeInstanceOf(CatalogFetchError);
    expect(error.kind).toBe("verification");
    expect(error.reason).toContain("signature invalid");
    expect(installed()).toBe(before);
  });

  it("catalog from another key (a lab anchor against the public releases): refused, unchanged", async () => {
    const before = installed();
    const other = keypair();
    const gh = fakeGitHub({
      [RELEASES_API]: json([listed("v" + version(2))]),
      ...redirectToAsset("v" + version(2), catalog(other.privateKey, 2)),
    });
    const error = await run(gh.get).catch((e) => e);
    expect(error.kind).toBe("verification");
    expect(installed()).toBe(before);
  });

  it("generation older than the installed one, or below the anchor floor: refused, unchanged", async () => {
    write(names.catalog, catalog(key.privateKey, 3));
    const before = installed();
    const older = fakeGitHub({
      [RELEASES_API]: json([listed("v" + version(2))]),
      ...redirectToAsset("v" + version(2), catalog(key.privateKey, 2)),
    });
    const e1 = await run(older.get).catch((e) => e);
    expect(e1.kind).toBe("verification");
    expect(e1.reason).toContain("older than the installed");
    write(names.anchor, { publicKey: key.hex, epoch: 5 });
    const below = fakeGitHub({
      [RELEASES_API]: json([listed("v" + version(4))]),
      ...redirectToAsset("v" + version(4), catalog(key.privateKey, 4)),
    });
    const e2 = await run(below.get).catch((e) => e);
    expect(e2.kind).toBe("verification");
    expect(e2.reason).toContain("epoch mismatch");
    expect(installed()).toBe(before);
  });

  it("expired catalog: refused, unchanged", async () => {
    const before = installed();
    const gh = fakeGitHub({
      [RELEASES_API]: json([listed("v" + version(2))]),
      ...redirectToAsset("v" + version(2), catalog(key.privateKey, 2, 100)),
    });
    const error = await run(gh.get, { now: 200 }).catch((e) => e);
    expect(error.reason).toContain("expired");
    expect(installed()).toBe(before);
  });

  it("network down: refused as network, nothing read or written", async () => {
    const before = installed();
    const down = async () => {
      throw new TypeError("fetch failed");
    };
    const error = await run(down as never).catch((e) => e);
    expect(error).toBeInstanceOf(CatalogFetchError);
    expect(error.kind).toBe("network");
    expect(error.message).toContain("Nada foi alterado");
    expect(installed()).toBe(before);
  });

  it("listing rate-limited (HTTP 403): network, unchanged", async () => {
    const before = installed();
    const gh = fakeGitHub({ [RELEASES_API]: () => new Response("{}", { status: 403 }) });
    const error = await run(gh.get).catch((e) => e);
    expect(error.kind).toBe("network");
    expect(error.reason).toContain("403");
    expect(installed()).toBe(before);
  });

  it("catalog asset larger than the policy limit: refused as verification, unchanged", async () => {
    const before = installed();
    const huge = { payload: "x".repeat(300 * 1024), signature: "0".repeat(128) };
    const gh = fakeGitHub({
      [RELEASES_API]: json([listed("v" + version(2))]),
      ...redirectToAsset("v" + version(2), huge),
    });
    const error = await run(gh.get).catch((e) => e);
    expect(error.kind).toBe("verification");
    expect(error.reason).toContain("download limit exceeded");
    expect(installed()).toBe(before);
  });

  it("release listing larger than its limit: network, unchanged", async () => {
    const before = installed();
    const gh = fakeGitHub({ [RELEASES_API]: () => new Response("x".repeat(LISTING_LIMIT + 1), { status: 200 }) });
    const error = await run(gh.get).catch((e) => e);
    expect(error.kind).toBe("network");
    expect(error.reason).toContain("grande demais");
    expect(installed()).toBe(before);
  });

  it("a redirect of the catalog to a host outside GitHub is refused before it is read", async () => {
    const before = installed();
    const tag = "v" + version(2);
    const gh = fakeGitHub({
      [RELEASES_API]: json([listed(tag)]),
      [assetUrl(tag)]: () => new Response(null, { status: 302, headers: { location: "https://evil.example/c.json" } }),
    });
    const error = await run(gh.get).catch((e) => e);
    expect(error.kind).toBe("verification");
    expect(error.reason).toContain("untrusted download host");
    expect(gh.asked).not.toContain("https://evil.example/c.json");
    expect(installed()).toBe(before);
  });

  it("the listing never redirects and is not followed", async () => {
    const gh = fakeGitHub({
      [RELEASES_API]: () => new Response(null, { status: 302, headers: { location: "https://evil.example/list" } }),
    });
    const error = await run(gh.get).catch((e) => e);
    expect(error.kind).toBe("network");
    expect(gh.asked).toEqual([RELEASES_API]);
  });

  it("--version reads that tag's catalog directly, without the listing", async () => {
    const tag = "v" + version(2);
    const gh = fakeGitHub(redirectToAsset(tag, catalog(key.privateKey, 2)));
    expect((await run(gh.get, { version: version(2) })).tag).toBe(tag);
    expect(gh.asked).not.toContain(RELEASES_API);
  });
});

describe("which release the listing points to (a hint only)", () => {
  it("newest by version, of the channel's prerelease flag, not draft, carrying the catalog of this platform", () => {
    const listing = [
      listed("v3.261229.9"),
      listed("v3.261230.10"),
      listed("v3.261230.2"),
      listed("v3.261231.1", { draft: true }),
      listed("v3.261231.2", { prerelease: false }),
      listed("v3.261231.3", { assets: [catalogName("next", "darwin-arm64")] }),
      listed("nightly"),
      { tag_name: 5 },
    ];
    expect(newestCatalogTag(listing, "next", platform)).toBe("v3.261230.10");
    expect(newestCatalogTag(listing, "latest", platform)).toBeNull();
    expect(newestCatalogTag({ message: "rate limited" }, "next", platform)).toBeNull();
  });

  it("no release with a catalog: network, nothing written", async () => {
    const before = installed();
    const gh = fakeGitHub({ [RELEASES_API]: json([listed("v" + version(2), { assets: [] })]) });
    const error = await run(gh.get).catch((e) => e);
    expect(error.kind).toBe("network");
    expect(error.reason).toContain("nenhuma release");
    expect(installed()).toBe(before);
    expect(existsSync(join(home, names.catalog + ".tmp-" + process.pid))).toBe(false);
  });
});

describe("what ravi update says when nothing is newer", () => {
  it("after a successful fetch: already on the newest release of the channel", () => {
    expect(noNewerReleaseNotice("next", "3.261230.1", true)).toEqual([
      "Já está na versão mais nova do canal next (3.261230.1). Nada a fazer.",
    ]);
  });

  it("without the fetch: names the imported catalog and the manual import step", () => {
    const lines = noNewerReleaseNotice("next", "3.261222.4", false).join("\n");
    expect(lines).toContain("Nenhuma versão mais nova no catálogo já importado; a ativa é 3.261222.4 (canal next).");
    expect(lines).toContain("ravi-stage-from-dir.js");
    expect(lines).toContain("ravi update --next");
  });
});

describe("a failure after the catalog was replaced is not reported as a refusal", () => {
  it("home already holds the catalog being installed: durability, the new catalog is in effect", () => {
    const next = catalog(key.privateKey, 2);
    write(names.catalog, next);
    const error = classifyInstallFailure(new Error("EIO: fsync failed"), next, platform, home);
    expect(error.kind).toBe("durability");
    expect(error.message).toContain("foi gravado");
    expect(error.message).not.toContain("Nada foi alterado");
  });

  it("home still holds the old catalog: verification, nothing changed", () => {
    const before = installed();
    const error = classifyInstallFailure(
      new Error("catalog signature invalid"),
      catalog(key.privateKey, 2),
      platform,
      home,
    );
    expect(error.kind).toBe("verification");
    expect(error.message).toContain("Nada foi alterado");
    expect(installed()).toBe(before);
  });

  it("home catalog unreadable after the failure: counted as a refusal, never as written", () => {
    rmSync(join(home, names.catalog));
    expect(classifyInstallFailure(new Error("x"), catalog(key.privateKey, 2), platform, home).kind).toBe(
      "verification",
    );
  });
});

describe("ravi update --version names the requested version, not the channel head", () => {
  it("says the requested version is already active, with or without the fetch", () => {
    for (const fetched of [true, false])
      expect(noNewerReleaseNotice("next", "3.261222.4", fetched, true)).toEqual([
        "A versão pedida (3.261222.4) já é a ativa no canal next. Nada a fazer.",
      ]);
  });
});
