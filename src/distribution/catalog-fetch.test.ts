// `ravi update` fetches the signed catalog itself (catalog-fetch.ts). A fake GitHub answers the release listing
// (api.github.com) and the catalog asset (github.com, then a redirect to release-assets.githubusercontent.com), so
// no test touches the network. Trust stays in the anchor of the account home: every case reads the installed catalog
// back to prove what changed and what did not.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { catalogName as signerCatalogName } from "../../release/signer/release-tools.js";
import { acquireKernelLock } from "../cloud-auth/store-lock.js";
import {
  CatalogWrittenError,
  LIMITS,
  operatorPolicy,
  readOperatorFile,
  REPOSITORY,
  trustFileNames,
  type Platform,
} from "./artifact.js";
import {
  activeReleaseChannel,
  CatalogFetchError,
  catalogName,
  classifyInstallFailure,
  fetchSignedCatalog,
  LISTING_LIMIT,
  newestCatalogTag,
  RELEASES_API,
} from "./catalog-fetch.js";
import {
  activeIdentityPolicy,
  activeReleaseNotice,
  describeRequested,
  refreshAsActiveRelease,
  refreshesCatalog,
  refreshWhileStillActive,
  updateGitHub,
  type GitHubActivation,
} from "../cli/commands/update.js";
import { BOOTSTRAP } from "./lifecycle.js";
import type { Pin, Policy } from "./artifact.js";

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
const run = (
  get: ReturnType<typeof fakeGitHub>["get"],
  extra: {
    version?: string;
    now?: number | (() => number);
    lockTimeoutMs?: number;
    syncDirectory?: (dir: string) => void;
  } = {},
) =>
  fetchSignedCatalog("next", {
    get,
    platform,
    home,
    now: extra.now ?? 50,
    version: extra.version,
    lockTimeoutMs: extra.lockTimeoutMs,
    syncDirectory: extra.syncDirectory,
  });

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

const notice = {
  pin: (v: string, sha: string): Pin => ({
    channel: "next",
    version: v,
    commit: "c".repeat(40),
    platform: "linux-x64-gnu",
    sha256: sha,
  }),
  policy: (head: string): Policy => ({ repository: "filipexyz/ravi", heads: { next: head }, releases: [] }),
};
const ACTIVE = notice.pin("3.261230.1", "a".repeat(64));

describe("what ravi update says when nothing is newer", () => {
  it("after a successful fetch: names the signed catalog as the source, not the release listing", () => {
    expect(activeReleaseNotice(notice.policy(ACTIVE.version), {}, ACTIVE, ACTIVE.sha256, true)).toEqual([
      "No newer release: the signed catalog of the next channel, fetched from GitHub, names the active release 3.261230.1 as the channel head.",
    ]);
  });

  it("without the fetch: the imported catalog notice, with the manual import step", () => {
    const lines = activeReleaseNotice(notice.policy(ACTIVE.version), {}, ACTIVE, ACTIVE.sha256, false).join("\n");
    expect(lines).toContain("No newer release is imported; the active release is 3.261230.1 (channel next).");
    expect(lines).toContain("ravi-stage-from-dir.js");
    expect(lines).toContain("ravi update --next");
  });
});

describe("a refusal is reported as a refusal; only a failure after the replacement is reported as written", () => {
  it("payload equal to the installed one with a forged signature: verification, never 'written'", async () => {
    const before = installed();
    const same = JSON.parse(before);
    const forged = { payload: same.payload, signature: catalog(keypair().privateKey, 1).signature };
    const gh = fakeGitHub({
      [RELEASES_API]: json([listed("v" + version(1))]),
      ...redirectToAsset("v" + version(1), forged),
    });
    const error = await run(gh.get).catch((e) => e);
    expect(error).toBeInstanceOf(CatalogFetchError);
    expect(error.kind).toBe("verification");
    expect(error.message).toContain("Nada foi alterado");
    expect(installed()).toBe(before);
  });

  it("installed catalog itself expired and served again: verification, never 'written'", async () => {
    write(names.catalog, catalog(key.privateKey, 1, 20));
    const before = installed();
    const gh = fakeGitHub({
      [RELEASES_API]: json([listed("v" + version(1))]),
      ...redirectToAsset("v" + version(1), JSON.parse(before)),
    });
    const error = await run(gh.get, { now: 100 }).catch((e) => e);
    expect(error.kind).toBe("verification");
    expect(installed()).toBe(before);
  });

  it("directory sync fails after the rename: durability, and the home holds the new catalog", async () => {
    const next = catalog(key.privateKey, 2);
    const gh = fakeGitHub({
      [RELEASES_API]: json([listed("v" + version(2))]),
      ...redirectToAsset("v" + version(2), next),
    });
    const error = await run(gh.get, {
      syncDirectory: () => {
        throw new Error("EIO: fsync failed");
      },
    }).catch((e) => e);
    expect(error.kind).toBe("durability");
    expect(error.message).toContain("foi gravado");
    expect(error.message).not.toContain("Nada foi alterado");
    expect(JSON.parse(installed())).toEqual(next);
  });

  it("classification is by type only: CatalogWrittenError is durability, anything else is verification", () => {
    expect(classifyInstallFailure(new CatalogWrittenError(new Error("EIO"))).kind).toBe("durability");
    expect(classifyInstallFailure(new Error("GitHub distribution refused: catalog signature invalid")).kind).toBe(
      "verification",
    );
  });
});

describe("an expired installed catalog does not stop its own renewal", () => {
  it("installed catalog expired 91 days ago: a newer valid one is installed in the same run", async () => {
    const day = 86_400_000;
    const expiredAt = 1_000 * day;
    const now = expiredAt + 91 * day;
    write(names.catalog, catalog(key.privateKey, 1, expiredAt));
    const next = catalog(key.privateKey, 2, now + 90 * day);
    const gh = fakeGitHub({
      [RELEASES_API]: json([listed("v" + version(2))]),
      ...redirectToAsset("v" + version(2), next),
    });
    const result = await run(gh.get, { now });
    expect(result.changed).toBe(true);
    expect(result.epoch).toBe(2);
    expect(JSON.parse(installed())).toEqual(next);
  });

  it("the requested channel is resolved without the catalog: explicit selector, then the active release manifest", () => {
    const state = mkdtempSync(join(tmpdir(), "ravi-catalog-state-"));
    try {
      expect(describeRequested({ next: true }, state)).toBe("next");
      expect(describeRequested({ stable: true }, state)).toBe("latest");
      const id = "a".repeat(64);
      const release = join(state, "distribution", "releases", id);
      mkdirSync(join(release, "package"), { recursive: true });
      writeFileSync(join(release, "manifest.json"), JSON.stringify({ channel: "next" }));
      symlinkSync(`releases/${id}/package`, join(state, "distribution", "current"));
      // No anchor and no catalog anywhere: reading the catalog here would throw.
      expect(activeReleaseChannel(state)).toBe("next");
      expect(describeRequested({}, state)).toBe("next");
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  });
});

describe("two writers never make the installed generation go back", () => {
  it("while another writer holds the catalog lock, a fetch is refused before reading or writing", async () => {
    const before = installed();
    const held = acquireKernelLock(join(home, `${names.catalog}.lock`), 0);
    expect(held).not.toBeNull();
    try {
      const gh = fakeGitHub({
        [RELEASES_API]: json([listed("v" + version(2))]),
        ...redirectToAsset("v" + version(2), catalog(key.privateKey, 2)),
      });
      const error = await run(gh.get, { lockTimeoutMs: 50 }).catch((e) => e);
      expect(error.kind).toBe("verification");
      expect(error.reason).toContain("another process is replacing the catalog");
      expect(installed()).toBe(before);
    } finally {
      held!.release();
    }
  });

  it("generation 3 then generation 2 (the slower writer last): the home keeps generation 3", async () => {
    const third = catalog(key.privateKey, 3);
    const second = catalog(key.privateKey, 2);
    const gh3 = fakeGitHub({
      [RELEASES_API]: json([listed("v" + version(3))]),
      ...redirectToAsset("v" + version(3), third),
    });
    const gh2 = fakeGitHub(redirectToAsset("v" + version(2), second));
    expect((await run(gh3.get)).epoch).toBe(3);
    const error = await run(gh2.get, { version: version(2) }).catch((e) => e);
    expect(error.kind).toBe("verification");
    expect(JSON.parse(installed())).toEqual(third);
  });
});

describe("ravi update --version names the requested version, not the channel head", () => {
  it("after a fetch: says the requested version is active and never claims it is the newest", () => {
    expect(
      activeReleaseNotice(notice.policy(ACTIVE.version), { version: ACTIVE.version }, ACTIVE, ACTIVE.sha256, true),
    ).toEqual(["Version 3.261230.1 is already active. To look for a newer release, run: ravi update --next"]);
  });

  it("with a different head, fetched or not: names that head and the command that activates it", () => {
    for (const fetched of [true, false]) {
      const lines = activeReleaseNotice(
        notice.policy("3.261230.2"),
        { version: ACTIVE.version },
        ACTIVE,
        ACTIVE.sha256,
        fetched,
      );
      expect(lines[0]).toBe("Version 3.261230.1 is already active.");
      expect(lines.join("\n")).toContain("channel head is 3.261230.2");
      expect(lines.join("\n")).not.toContain("No newer release");
    }
  });
});

// Signed catalog of generation `epoch` padded so its persisted file (signed fields plus the final newline) is `bytes`.
function catalogOfFileSize(epoch: number, bytes: number) {
  const make = (pad: number) => {
    const payload = JSON.stringify({
      repository: REPOSITORY,
      heads: { next: version(epoch) },
      releases: Array.from({ length: epoch }, (_, i) => ({
        channel: "next" as const,
        version: version(i + 1),
        commit: "a".repeat(40),
        platform,
        sha256: (i + 1).toString(16).padStart(64, "0"),
      })),
      epoch,
      expiresAt: 10_000,
      pad: "x".repeat(pad),
    });
    return { payload, signature: sign(null, Buffer.from(payload), key.privateKey).toString("hex") };
  };
  const fileSize = (e: { payload: string; signature: string }) => Buffer.byteLength(JSON.stringify(e) + "\n");
  const probe = make(0);
  const sized = make(bytes - fileSize(probe));
  expect(fileSize(sized)).toBe(bytes);
  return sized;
}

describe("the written catalog file always fits the limit its reader enforces", () => {
  it("persisted file of exactly the limit: installed and read back by the operator file reader", async () => {
    const next = catalogOfFileSize(2, LIMITS.policy);
    const gh = fakeGitHub({
      [RELEASES_API]: json([listed("v" + version(2))]),
      ...redirectToAsset("v" + version(2), next),
    });
    expect((await run(gh.get)).epoch).toBe(2);
    expect(Buffer.byteLength(installed())).toBe(LIMITS.policy);
    expect(readOperatorFile(names.catalog, home)).toEqual(next);
  });

  it("persisted file one byte over the limit: refused as verification, the installed catalog unchanged", async () => {
    const before = installed();
    const next = catalogOfFileSize(2, LIMITS.policy + 1);
    // The download itself fits: the HTTP body has no final newline, so only the file to be written is too large.
    expect(Buffer.byteLength(JSON.stringify(next))).toBe(LIMITS.policy);
    const gh = fakeGitHub({
      [RELEASES_API]: json([listed("v" + version(2))]),
      ...redirectToAsset("v" + version(2), next),
    });
    const error = await run(gh.get).catch((e) => e);
    expect(error.kind).toBe("verification");
    expect(error.reason).toContain("catalog file larger than the operator file limit");
    expect(installed()).toBe(before);
    expect(existsSync(join(home, `${names.catalog}.tmp-${process.pid}`))).toBe(false);
    expect(JSON.parse(JSON.stringify(readOperatorFile(names.catalog, home)))).toEqual(JSON.parse(before));
  });

  it("extra envelope fields are not written: only payload and signature reach the file", async () => {
    const next = { ...catalog(key.privateKey, 2), extra: "y".repeat(1024) };
    const gh = fakeGitHub({
      [RELEASES_API]: json([listed("v" + version(2))]),
      ...redirectToAsset("v" + version(2), next),
    });
    await run(gh.get);
    expect(Object.keys(JSON.parse(installed())).sort()).toEqual(["payload", "signature"]);
  });
});

describe("the expiry clock of a catalog write is read once the catalog lock is held", () => {
  it("the clock is called while the lock is taken, so a catalog that expires during the wait is refused", async () => {
    const before = installed();
    let heldWhenClockRead = null as boolean | null;
    const clock = () => {
      const probe = acquireKernelLock(join(home, `${names.catalog}.lock`), 0);
      heldWhenClockRead = probe === null;
      probe?.release();
      return 20_000; // after expiresAt (10_000): the catalog expired while the writer waited
    };
    const gh = fakeGitHub({
      [RELEASES_API]: json([listed("v" + version(2))]),
      ...redirectToAsset("v" + version(2), catalog(key.privateKey, 2)),
    });
    const error = await run(gh.get, { now: clock }).catch((e) => e);
    expect(heldWhenClockRead).toBe(true);
    expect(error.kind).toBe("verification");
    expect(installed()).toBe(before);
  });
});

describe("a CLI that stopped being the active release never fetches the catalog", () => {
  it("another update activates a different release before the lock is taken: zero requests, catalog unchanged", async () => {
    const before = installed();
    let active = "A";
    let released = false;
    const gh = fakeGitHub({
      [RELEASES_API]: json([listed("v" + version(2))]),
      ...redirectToAsset("v" + version(2), catalog(key.privateKey, 2)),
    });
    const error = await refreshWhileStillActive("A", {
      acquire: () => {
        active = "B"; // the other update finished activating B and released update.lock
        return { release: () => (released = true) };
      },
      current: () => active,
      refresh: () => run(gh.get),
    }).catch((e) => e);
    expect(String(error.message)).toContain("use the active release or the authenticated bootstrap");
    expect(gh.asked).toEqual([]);
    expect(installed()).toBe(before);
    expect(released).toBe(true);
  });

  it("still the active release once the lock is held: the catalog is fetched", async () => {
    const gh = fakeGitHub({
      [RELEASES_API]: json([listed("v" + version(2))]),
      ...redirectToAsset("v" + version(2), catalog(key.privateKey, 2)),
    });
    const result = await refreshWhileStillActive("A", {
      acquire: () => ({ release: () => {} }),
      current: () => "A",
      refresh: () => run(gh.get),
    });
    expect(result.epoch).toBe(2);
    expect(gh.asked.length).toBeGreaterThan(0);
  });
});

describe("how ravi update wires the fetch: only the active release, verified, under update.lock", () => {
  const reporter = { log: () => {}, warn: () => {} } as never;
  const options = { next: true } as never;
  const wiring = (active: string | null) => {
    const calls: string[] = [];
    const gh = fakeGitHub({
      [RELEASES_API]: json([listed("v" + version(2))]),
      ...redirectToAsset("v" + version(2), catalog(key.privateKey, 2)),
    });
    return {
      calls,
      gh,
      deps: {
        current: () => active,
        verify: (id: string) => {
          calls.push(`verify:${id}`);
        },
        acquire: () => {
          calls.push("acquire");
          return { release: () => calls.push("release") };
        },
        refresh: async () => {
          calls.push("refresh");
          await run(gh.get);
          return { fetched: true, warning: null };
        },
      },
    };
  };

  it("a CLI that is not the active release is refused before the identity check, the lock and any request", async () => {
    const before = installed();
    const w = wiring("B");
    const error = await refreshAsActiveRelease(options, reporter, home, "A", w.deps).catch((e) => e);
    expect(String(error.message)).toContain("use the active release or the authenticated bootstrap");
    expect(w.calls).toEqual([]);
    expect(w.gh.asked).toEqual([]);
    expect(installed()).toBe(before);
  });

  it("no caller identity: refused before any request", async () => {
    const w = wiring(null);
    const error = await refreshAsActiveRelease(options, reporter, home, null, w.deps).catch((e) => e);
    expect(String(error.message)).toContain("use the active release or the authenticated bootstrap");
    expect(w.calls).toEqual([]);
    expect(w.gh.asked).toEqual([]);
  });

  it("identity check refused: neither the lock nor any request", async () => {
    const w = wiring("A");
    const error = await refreshAsActiveRelease(options, reporter, home, "A", {
      ...w.deps,
      verify: () => {
        throw new Error("GitHub distribution refused: running CLI is not the verified release");
      },
    }).catch((e) => e);
    expect(String(error.message)).toContain("running CLI is not the verified release");
    expect(w.calls).toEqual([]);
    expect(w.gh.asked).toEqual([]);
  });

  it("update.lock held by another update: refused before any request", async () => {
    const w = wiring("A");
    const error = await refreshAsActiveRelease(options, reporter, home, "A", {
      ...w.deps,
      acquire: () => {
        throw new Error("another ravi update is in progress");
      },
    }).catch((e) => e);
    expect(String(error.message)).toContain("another ravi update is in progress");
    expect(w.calls).toEqual(["verify:A"]);
    expect(w.gh.asked).toEqual([]);
  });

  it("the active, verified release fetches under the lock and releases it", async () => {
    const w = wiring("A");
    expect(await refreshAsActiveRelease(options, reporter, home, "A", w.deps)).toEqual({
      fetched: true,
      warning: null,
    });
    expect(w.calls).toEqual(["verify:A", "acquire", "refresh", "release"]);
    expect(w.gh.asked.length).toBeGreaterThan(0);
  });

  it("the identity check ignores the expiry of the installed catalog; activation does not", () => {
    // The catalog installed in beforeEach expires at 10_000 ms, long gone.
    expect(activeIdentityPolicy(platform, home).heads.next).toBe(version(1));
    expect(() => operatorPolicy(platform, Date.now(), home)).toThrow(/catalog expired/);
  });

  it("the first hop from npm (bootstrap) never fetches; a normal update does", () => {
    expect(refreshesCatalog(["bun", "ravi", BOOTSTRAP, "a".repeat(64)])).toBe(false);
    expect(refreshesCatalog(["bun", "ravi", "update", "--next"])).toBe(true);
  });

  it("the offline importer writes the catalog only through the locked writer", () => {
    const script = readFileSync(join(import.meta.dir, "../../scripts/release/stage-from-dir.ts"), "utf8");
    expect(script).toContain("installCatalogExclusive(");
    expect(script).not.toMatch(/\binstallCatalog\(/);
  });
});

describe("updateGitHub runs the fetch before activation and carries its result to the end", () => {
  const sha = "c".repeat(64);
  const pin = { channel: "next", version: version(1), sha256: sha, commit: "d".repeat(40), platform } as unknown as Pin;
  const policy = { heads: { next: version(1) } } as unknown as Policy;
  const UPDATE = ["bun", "ravi", "update", "--next"];
  const recorder = () => {
    const lines: string[] = [];
    return {
      lines,
      reporter: {
        json: false,
        line: () => {},
        log: (m: string) => lines.push(`log:${m}`),
        ok: (m: string) => lines.push(`ok:${m}`),
        warn: (m: string) => lines.push(`warn:${m}`),
      },
    };
  };
  const activation =
    (lines: string[], warnings: string[] = []) =>
    async (): Promise<GitHubActivation> => {
      lines.push("activate");
      return {
        policy,
        pin,
        activeSha: sha,
        previousVersion: null,
        restarted: false,
        runtime: { managed: false, rebound: false, bundlePath: null, cwd: null, version: null },
        path: null,
        cliUpdated: true,
        warnings,
      };
    };

  it("a normal update fetches first, as the caller, then activates and names the fetched catalog", async () => {
    const { lines, reporter } = recorder();
    const asked: (string | null)[] = [];
    const result = await updateGitHub({ next: true }, reporter, home, "A", {
      argv: UPDATE,
      refresh: async (_options, _reporter, _state, callerId) => {
        asked.push(callerId);
        lines.push("refresh");
        return { fetched: true, warning: null };
      },
      activate: activation(lines),
    });
    expect(asked).toEqual(["A"]);
    expect(lines.slice(0, 2)).toEqual(["refresh", "activate"]);
    expect(lines).toContain(
      `log:No newer release: the signed catalog of the next channel, fetched from GitHub, names the active release ${version(1)} as the channel head.`,
    );
    expect(lines.join("\n")).not.toContain("ravi-stage-from-dir.js");
    expect(result.warnings).toEqual([]);
  });

  it("a fetch warning is said once, before activation, and leads the warnings of the result", async () => {
    const { lines, reporter } = recorder();
    const warning =
      "O catálogo baixado do GitHub foi recusado (x). Nada foi alterado. Sigo com o catálogo já importado.";
    const result = await updateGitHub({ next: true }, reporter, home, "A", {
      argv: UPDATE,
      refresh: async () => ({ fetched: false, warning }),
      activate: activation(lines, ["Use /x/current/bin/ravi. PATH points elsewhere."]),
    });
    expect(lines.filter((l) => l === `warn:${warning}`)).toHaveLength(1);
    expect(lines.indexOf(`warn:${warning}`)).toBeLessThan(lines.indexOf("activate"));
    expect(result.warnings).toEqual([warning, "Use /x/current/bin/ravi. PATH points elsewhere."]);
    // Not fetched: the notice keeps the manual import step.
    expect(lines.join("\n")).toContain("ravi-stage-from-dir.js");
  });

  it("the first hop from npm (bootstrap) never fetches", async () => {
    const { lines, reporter } = recorder();
    await updateGitHub({ next: true }, reporter, home, sha, {
      argv: ["bun", "ravi", BOOTSTRAP, sha],
      refresh: async () => {
        lines.push("refresh");
        return { fetched: true, warning: null };
      },
      activate: activation(lines),
    });
    expect(lines).not.toContain("refresh");
    expect(lines).toContain("activate");
  });

  it("without a seam the real fetch runs: a CLI that is not the active release stops before activation", async () => {
    const { lines, reporter } = recorder();
    const error = await updateGitHub({ next: true }, reporter, home, "A", {
      argv: UPDATE,
      activate: activation(lines),
    }).catch((e) => e);
    expect(String(error?.message)).toContain("use the active release or the authenticated bootstrap");
    expect(lines).not.toContain("activate");
  });
});
