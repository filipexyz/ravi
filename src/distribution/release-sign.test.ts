import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { commitOnBranch, requireChannel, type Api } from "../../release/signer/github.js";
import { checkKeyDir, generate, nodeIo, type KeygenIo } from "../../release/signer/keygen.js";
import { daysLeft, expiryReport, needsRenewal } from "../../release/signer/expiry-check.js";
import {
  assetsMatch,
  EXIT as PUBLISH_EXIT,
  publishRelease,
  reconcile,
  type Asset,
} from "../../release/signer/publish.js";
import { EXIT as PROMOTE_EXIT, promote } from "../../release/signer/promote.js";
import { lastSignerCommit, signerDigest, validateDispatch } from "../../release/signer/plan.js";
import { samePredecessor, selectPredecessor, type PublishedRelease } from "../../release/signer/predecessor.js";
import { cleanOrphanDraft, expectedEpoch, refuseConflicts } from "../../release/signer/prepare.js";
import {
  catalogName,
  ENVELOPE_BUDGET,
  envelopeFile,
  KEY_ENV,
  loadSigningKey,
  nextCatalog,
  publicHex,
  requireMonotonic,
  requireProvenance,
  signCatalog,
  VALIDITY,
  verifyArtifacts,
} from "../../release/signer/release-tools.js";
import { extraAssets, verifyPublished } from "../../release/signer/verify-published.js";
import { anchorFingerprint, formatFingerprint } from "./anchor-fingerprint.js";
import {
  authenticateCatalog,
  LIMITS,
  readOperatorFile,
  REPOSITORY,
  stem,
  type Anchor,
  type Catalog,
  type Channel,
  type Envelope,
  type Platform,
} from "./artifact.js";

const platform: Platform = "linux-x64-gnu";
const commit = "c".repeat(40);
const identity = (version: string, channel: Channel = "next") => ({ channel, version, commit });
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const DAY = 24 * 3600 * 1000;

// A synthetic release pair (manifest + gzip payload) that passes the consumer's
// manifest checks. Never executed.
function writeRelease(dir: string, version: string, channel: Channel = "next", tamper?: "payload") {
  const exec = new Set(["bin/ravi", "dist/sidecars/whatsapp/linux-amd64/ravi-whatsapp-sidecar"]);
  const paths = [
    "package.json",
    "bin/ravi",
    "dist/bundle/index.js",
    "dist/bundle/internal-plugins.json",
    "dist/bundle/bridge-stdio.js",
    "dist/bundle/bridge-hook.js",
    "dist/bundle/codex-hook.js",
    "dist/bundle/app-script-runner.js",
    "dist/bundle/watch-local-state.js",
    "dist/bundle/watch-local-state.md",
    "dist/tui/index.js",
    "dist/sidecars/whatsapp/linux-amd64/ravi-whatsapp-sidecar",
    "dist/sidecars/whatsapp/SHA256SUMS",
    "dist/sidecars/whatsapp/SOURCE.md",
    "dist/sidecars/whatsapp/LICENSE-GPL-3.0",
    "dist/sidecars/whatsapp/THIRD_PARTY_NOTICES.md",
    "node_modules/@opentui/core-linux-x64/package.json",
    "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/package.json",
  ];
  const chunks = paths.map((p) => Buffer.from(`content of ${p} for ${version}\n`));
  const payload = Buffer.concat(chunks);
  const manifest = {
    ...identity(version, channel),
    platform,
    repository: REPOSITORY,
    format: "ravi.files.v1",
    branch: channel === "next" ? "dev" : "main",
    bytes: payload.length,
    sha256: sha(payload),
    files: paths.map((path, i) => ({
      path,
      bytes: chunks[i].length,
      executable: exec.has(path),
      sha256: sha(chunks[i]),
    })),
  };
  const base = join(dir, stem({ ...identity(version, channel), platform }));
  writeFileSync(base + ".json", JSON.stringify(manifest));
  const shipped = tamper === "payload" ? Buffer.concat([payload.subarray(0, -1), Buffer.from("X")]) : payload;
  writeFileSync(base + ".bin.gz", gzipSync(shipped));
  return { base, raw: readFileSync(base + ".json") };
}

function testKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  return { pem, publicKey: publicHex(publicKey), key: loadSigningKey({ [KEY_ENV]: pem }, () => {}, true).key };
}
const pinFor = (raw: Buffer, version: string, channel: Channel = "next") => ({
  ...identity(version, channel),
  platform,
  sha256: sha(raw),
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ravi-release-sign-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("signing key handling", () => {
  it("refuses to sign without a key", () => {
    expect(() => loadSigningKey({ GITHUB_ACTIONS: "true" }, () => {})).toThrow("signing key absent");
  });

  it("inside GitHub Actions masks every key line before anything else and removes the key from the env", () => {
    const k = testKey();
    const env: NodeJS.ProcessEnv = { [KEY_ENV]: k.pem, GITHUB_ACTIONS: "true" };
    const out: string[] = [];
    expect(loadSigningKey(env, (line) => out.push(line)).publicKey).toBe(k.publicKey);
    expect(out).toEqual(
      k.pem
        .split("\n")
        .filter((l) => l && !l.startsWith("-----"))
        .map((l) => `::add-mask::${l}`),
    );
    expect(env[KEY_ENV]).toBeUndefined();
  });

  it("outside GitHub Actions refuses without --lab and, with --lab, emits nothing", () => {
    const k = testKey();
    const out: string[] = [];
    const env: NodeJS.ProcessEnv = { [KEY_ENV]: k.pem };
    expect(() => loadSigningKey(env, (line) => out.push(line))).toThrow("only runs with --lab");
    expect(env[KEY_ENV]).toBeUndefined();
    expect(loadSigningKey({ [KEY_ENV]: k.pem }, (line) => out.push(line), true).publicKey).toBe(k.publicKey);
    expect(out).toEqual([]);
  });

  it("refuses a key that is not Ed25519", () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    expect(() => loadSigningKey({ [KEY_ENV]: pem }, () => {}, true)).toThrow("not Ed25519");
  });
});

describe("release data and provenance", () => {
  it("accepts exactly one manifest + gzip payload per platform with matching hashes", () => {
    writeRelease(dir, "3.261222.1");
    const built = verifyArtifacts(dir, identity("3.261222.1"), [platform]);
    expect(built[0].pin.sha256).toBe(sha(readFileSync(built[0].manifestPath)));
    expect(built[0].manifestPath.endsWith("ravi-next-3.261222.1-linux-x64-gnu.json")).toBe(true);
  });

  it("refuses a payload whose bytes differ from the manifest", () => {
    writeRelease(dir, "3.261222.1", "next", "payload");
    expect(() => verifyArtifacts(dir, identity("3.261222.1"), [platform])).toThrow("payload hash mismatch");
  });

  it("refuses an extra file and a missing file", () => {
    const { base } = writeRelease(dir, "3.261222.1");
    writeFileSync(join(dir, "evil.js"), "x");
    expect(() => verifyArtifacts(dir, identity("3.261222.1"), [platform])).toThrow("unexpected asset evil.js");
    rmSync(join(dir, "evil.js"));
    rmSync(base + ".bin.gz");
    expect(() => verifyArtifacts(dir, identity("3.261222.1"), [platform])).toThrow("missing asset");
  });

  it("refuses a manifest of another release identity", () => {
    writeRelease(dir, "3.261222.1");
    expect(() => verifyArtifacts(dir, identity("3.261222.1", "latest"), [platform])).toThrow();
    expect(() => verifyArtifacts(dir, { ...identity("3.261222.1"), commit: "d".repeat(40) }, [platform])).toThrow();
  });

  it("accepts a provenance report only for exactly the signed files with their current hashes", () => {
    const a = join(dir, "a.json");
    const b = join(dir, "b.bin.gz");
    writeFileSync(a, "A");
    writeFileSync(b, "B");
    const ok = { verifier: "t", files: { "a.json": sha(Buffer.from("A")), "b.bin.gz": sha(Buffer.from("B")) } };
    expect(() => requireProvenance(ok, [a, b])).not.toThrow();
    expect(() => requireProvenance(null, [a, b])).toThrow("no provenance report");
    expect(() => requireProvenance({ ...ok, files: { "a.json": ok.files["a.json"] } }, [a, b])).toThrow(
      "provenance not verified for b.bin.gz",
    );
    expect(() => requireProvenance({ ...ok, files: { ...ok.files, "x.js": "0" } }, [a, b])).toThrow(
      "unexpected file x.js",
    );
    writeFileSync(b, "changed after attestation");
    expect(() => requireProvenance(ok, [a, b])).toThrow("provenance not verified for b.bin.gz");
  });
});

describe("catalog generation, validity and size", () => {
  const anchorFor = (publicKey: string, epoch = 1): Anchor => ({ publicKey, epoch });

  it("starts at the anchor floor, then goes exactly one generation up keeping releases and the other head", () => {
    const k = testKey();
    const first = nextCatalog(
      anchorFor(k.publicKey),
      null,
      pinFor(writeRelease(dir, "3.261222.1", "latest").raw, "3.261222.1", "latest"),
      1000,
      90,
    );
    expect(first.epoch).toBe(1);
    const second = nextCatalog(
      anchorFor(k.publicKey),
      signCatalog(first, k.key),
      pinFor(writeRelease(dir, "3.261222.2").raw, "3.261222.2"),
      2000,
      90,
    );
    expect(second.epoch).toBe(2);
    expect(second.releases.map((p) => p.version)).toEqual(["3.261222.1", "3.261222.2"]);
    expect(second.heads).toEqual({ latest: "3.261222.1", next: "3.261222.2" });
    expect(authenticateCatalog(anchorFor(k.publicKey), signCatalog(second, k.key), platform, 3000).epoch).toBe(2);
  });

  it("refuses a generation that is not exactly previous + 1 (2->2 and 1->3)", () => {
    const base = { epoch: 1 } as Catalog;
    expect(() => requireMonotonic(base, { epoch: 2 } as Catalog)).not.toThrow();
    expect(() => requireMonotonic({ epoch: 2 } as Catalog, { epoch: 2 } as Catalog)).toThrow("not previous + 1");
    expect(() => requireMonotonic(base, { epoch: 3 } as Catalog)).toThrow("not previous + 1");
  });

  it("refuses a predecessor signed by another key and a repeated version", () => {
    const k = testKey();
    const other = testKey();
    const pin1 = pinFor(writeRelease(dir, "3.261222.1").raw, "3.261222.1");
    const forged = signCatalog(nextCatalog(anchorFor(other.publicKey), null, pin1, 1000, 90), other.key);
    expect(() =>
      nextCatalog(anchorFor(k.publicKey), forged, pinFor(writeRelease(dir, "3.261222.2").raw, "3.261222.2"), 2000, 90),
    ).toThrow("signature invalid");
    const own = signCatalog(nextCatalog(anchorFor(k.publicKey), null, pin1, 1000, 90), k.key);
    expect(() => nextCatalog(anchorFor(k.publicKey), own, pin1, 2000, 90)).toThrow("already released");
  });

  it("accepts validity exactly 1 and 90 days, refuses 0, 91 and fractions, and uses the requested length", () => {
    const k = testKey();
    const pin = pinFor(writeRelease(dir, "3.261222.1").raw, "3.261222.1");
    expect(nextCatalog(anchorFor(k.publicKey), null, pin, 1000, 1).expiresAt).toBe(1000 + DAY);
    expect(nextCatalog(anchorFor(k.publicKey), null, pin, 1000, 90).expiresAt).toBe(1000 + 90 * DAY);
    for (const days of [0, 91, 1.5]) {
      expect(() => nextCatalog(anchorFor(k.publicKey), null, pin, 1000, days)).toThrow("validity outside");
    }
    expect(VALIDITY.defaultDays).toBe(90);
  });

  it("measures the final catalog FILE (escapes + LF) against 90% of the client limit and the client re-reads it", () => {
    const k = testKey();
    const releases = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        channel: "next" as const,
        version: `3.261222.${i + 1}`,
        commit,
        platform,
        sha256: sha(Buffer.from(String(i))),
      }));
    const catalog = (n: number): Catalog => ({
      repository: REPOSITORY,
      heads: { next: `3.261222.${n}` },
      releases: releases(n),
      epoch: 1,
      expiresAt: 10_000,
    });
    let n = 200;
    while (JSON.stringify(signCatalog(catalog(n + 50), k.key)).length + 1 <= ENVELOPE_BUDGET) n += 50;
    const fits = envelopeFile(signCatalog(catalog(n), k.key));
    expect(fits.length).toBeLessThanOrEqual(ENVELOPE_BUDGET);
    expect(() => envelopeFile(signCatalog(catalog(n + 200), k.key))).toThrow("exceeds 90% of the client limit");
    // the client stores the file and reads it back through its own guarded reader
    const home = join(dir, "home");
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(join(home, "catalog.json"), fits, { mode: 0o600 });
    const envelope = readOperatorFile("catalog.json", home);
    expect(authenticateCatalog({ publicKey: k.publicKey, epoch: 1 }, envelope, platform, 5000).releases).toHaveLength(
      n,
    );
    expect(ENVELOPE_BUDGET).toBe(Math.floor(LIMITS.policy * 0.9));
  });
});

describe("predecessor (one authenticated chain, legacy ignored)", () => {
  const platforms: Platform[] = [platform];
  function chain() {
    const k = testKey();
    const anchor: Anchor = { publicKey: k.publicKey, epoch: 1 };
    const envelopes = new Map<string, Envelope>();
    let prev: Envelope | null = null;
    const publish = (version: string) => {
      const pin = pinFor(writeRelease(dir, version).raw, version);
      const env = signCatalog(nextCatalog(anchor, prev, pin, 1000, 90), k.key);
      envelopes.set(`v${version}`, env);
      prev = env;
    };
    const fetch = async (tag: string, asset: string) => {
      expect(asset).toBe("ravi-next-catalog-linux-x64-gnu.json");
      const env = envelopes.get(tag);
      if (!env) throw new Error("network failure");
      return env;
    };
    return { k, anchor, publish, fetch, envelopes };
  }
  const legacy: PublishedRelease = { tag: "v3.260425.2", draft: false, assets: [] };
  const signed = (tag: string): PublishedRelease => ({
    tag,
    draft: false,
    assets: ["ravi-next-catalog-linux-x64-gnu.json", "x.bin.gz"],
  });

  it("ignores the legacy release without catalogs: the first signed release starts at the floor", async () => {
    const c = chain();
    expect(await selectPredecessor(c.anchor, [legacy], platforms, c.fetch)).toBeNull();
    c.publish("3.261222.1");
    const first = await selectPredecessor(c.anchor, [signed("v3.261222.1"), legacy], platforms, c.fetch);
    expect(first?.tag).toBe("v3.261222.1");
    expect(first?.epoch).toBe(1);
    c.publish("3.261222.2");
    const second = await selectPredecessor(
      c.anchor,
      [signed("v3.261222.2"), signed("v3.261222.1"), legacy],
      platforms,
      c.fetch,
    );
    expect(second?.epoch).toBe(2);
  });

  it("chooses by generation, not by creation order (an out-of-order rerun does not repeat a generation)", async () => {
    const c = chain();
    c.publish("3.261222.1");
    c.publish("3.261222.2");
    // created first (listed last) but higher generation
    const chosen = await selectPredecessor(
      c.anchor,
      [signed("v3.261222.1"), signed("v3.261222.2")],
      platforms,
      c.fetch,
    );
    expect(chosen?.tag).toBe("v3.261222.2");
    const next = nextCatalog(
      c.anchor,
      c.envelopes.get("v3.261222.2")!,
      pinFor(writeRelease(dir, "3.261222.3").raw, "3.261222.3"),
      3000,
      90,
    );
    expect(next.epoch).toBe(3);
  });

  it("stops on an incomplete catalog set, a mixed set, a fetch error, a forged catalog or a tie", async () => {
    const c = chain();
    c.publish("3.261222.1");
    const two: Platform[] = [platform, "darwin-arm64"];
    await expect(selectPredecessor(c.anchor, [signed("v3.261222.1")], two, c.fetch)).rejects.toThrow(
      "incomplete or mixed",
    );
    const mixed = {
      tag: "v3.261222.1",
      draft: false,
      assets: ["ravi-next-catalog-linux-x64-gnu.json", "ravi-latest-catalog-linux-x64-gnu.json"],
    };
    await expect(selectPredecessor(c.anchor, [mixed], platforms, c.fetch)).rejects.toThrow("incomplete or mixed");
    await expect(selectPredecessor(c.anchor, [signed("v3.261222.9")], platforms, c.fetch)).rejects.toThrow(
      "network failure",
    );
    const other = chain();
    other.publish("3.261222.1");
    await expect(selectPredecessor(c.anchor, [signed("v3.261222.1")], platforms, other.fetch)).rejects.toThrow(
      "signature invalid",
    );
    c.envelopes.set("v3.261222.5", c.envelopes.get("v3.261222.1")!);
    await expect(
      selectPredecessor(c.anchor, [signed("v3.261222.1"), signed("v3.261222.5")], platforms, c.fetch),
    ).rejects.toThrow("same highest generation");
  });

  it("compare-and-swap: the predecessor right before publishing must be the signed one", async () => {
    const c = chain();
    c.publish("3.261222.1");
    const a = await selectPredecessor(c.anchor, [signed("v3.261222.1")], platforms, c.fetch);
    expect(samePredecessor(a, a)).toBe(true);
    c.publish("3.261222.2");
    const b = await selectPredecessor(c.anchor, [signed("v3.261222.2"), signed("v3.261222.1")], platforms, c.fetch);
    expect(samePredecessor(a, b)).toBe(false);
    expect(samePredecessor(null, null)).toBe(true);
    expect(samePredecessor(null, a)).toBe(false);
  });
});

describe("dispatch, channel and drafts", () => {
  const env = (over: Record<string, string>) => ({
    GITHUB_REF: "refs/heads/main",
    INPUT_VERSION: "3.261222.1",
    INPUT_COMMIT: commit,
    INPUT_CHANNEL: "next",
    ...over,
  });

  it("runs only from refs/heads/main with well-formed inputs; stable means the latest channel", () => {
    expect(validateDispatch(env({}))).toEqual({ version: "3.261222.1", commit, channel: "next", tag: "v3.261222.1" });
    expect(validateDispatch(env({ INPUT_CHANNEL: "stable" })).channel).toBe("latest");
    expect(() => validateDispatch(env({ GITHUB_REF: "refs/heads/dev" }))).toThrow(
      "only from a dispatch on refs/heads/main",
    );
    expect(() => validateDispatch(env({ GITHUB_REF: "refs/tags/v3.261222.1" }))).toThrow("refs/heads/main");
    expect(() => validateDispatch(env({ INPUT_VERSION: "v3.261222.1" }))).toThrow("invalid version");
    expect(() => validateDispatch(env({ INPUT_COMMIT: "C".repeat(40) }))).toThrow("invalid commit");
    expect(() => validateDispatch(env({ INPUT_CHANNEL: "beta" }))).toThrow("invalid channel");
  });

  function api(statuses: Record<string, Array<number | string | Error>>): Api & { calls: string[] } {
    const calls: string[] = [];
    return {
      repo: REPOSITORY,
      calls,
      attempts: 3,
      pause: async () => {},
      http: async (url: string) => {
        calls.push(url);
        const branch = url.endsWith("...main") ? "main" : "dev";
        const next = statuses[branch].shift();
        if (next instanceof Error) throw next;
        if (typeof next === "number") return new Response("{}", { status: next });
        return new Response(JSON.stringify({ status: next }), { status: 200 });
      },
    };
  }

  it("decides the channel only from valid answers: common, main-only, dev-only and outside both", async () => {
    await expect(requireChannel(api({ main: ["identical"], dev: [] }), commit, "latest")).resolves.toBeUndefined();
    await expect(requireChannel(api({ main: [], dev: ["ahead"] }), commit, "next")).resolves.toBeUndefined();
    await expect(requireChannel(api({ main: ["diverged"], dev: [] }), commit, "latest")).rejects.toThrow(
      "is not on main",
    );
    await expect(requireChannel(api({ main: [], dev: ["behind"] }), commit, "next")).rejects.toThrow("is not on dev");
  });

  it("retries transient failures, then stops as indeterminate instead of guessing", async () => {
    const flaky = api({ main: [502, new Error("ECONNRESET"), "ahead"], dev: [] });
    expect(await commitOnBranch(flaky, commit, "main")).toBe(true);
    expect(flaky.calls).toHaveLength(3);
    await expect(commitOnBranch(api({ main: [502, 503, 429], dev: [] }), commit, "main")).rejects.toThrow(
      "indeterminate",
    );
    await expect(commitOnBranch(api({ main: [404], dev: [] }), commit, "main")).rejects.toThrow("HTTP 404");
  });

  it("refuses an already published version and a draft of another version (read-only); the cleanup deletes only this version's orphan draft", async () => {
    const rel = (tag: string, draft: boolean, id = 1) => ({
      id,
      tag,
      draft,
      prerelease: true,
      assets: [],
      assetIds: {},
    });
    expect(() => refuseConflicts([rel("v3.261222.1", false)], "v3.261222.1")).toThrow("already published");
    expect(() => refuseConflicts([rel("v3.261222.0", true)], "v3.261222.1")).toThrow("draft of another version");
    expect(() => refuseConflicts([rel("v3.261222.1", true)], "v3.261222.1")).not.toThrow();
    const calls: string[] = [];
    const lister = (releases: object[]): Api => ({
      repo: REPOSITORY,
      attempts: 1,
      pause: async () => {},
      http: async (url: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? "GET"} ${url}`);
        if (init?.method === "DELETE") return new Response(null, { status: 204 });
        return new Response(JSON.stringify(releases), { status: 200 });
      },
    });
    const listed = (tag: string, draft: boolean, id: number) => ({ id, tag_name: tag, draft, assets: [] });
    await expect(cleanOrphanDraft(lister([listed("v3.261222.0", true, 5)]), "v3.261222.1")).rejects.toThrow(
      "draft of another version",
    );
    await cleanOrphanDraft(lister([listed("v3.261222.1", true, 77)]), "v3.261222.1");
    expect(calls.at(-1)).toBe(`DELETE https://api.github.com/repos/${REPOSITORY}/releases/77`);
  });
});

describe("post-publication verification (client transport)", () => {
  async function published(version: string, mutate?: (c: Catalog) => void) {
    const k = testKey();
    const { raw } = writeRelease(dir, version);
    const catalog = nextCatalog({ publicKey: k.publicKey, epoch: 1 }, null, pinFor(raw, version), Date.now(), 90);
    mutate?.(catalog);
    const envelope = signCatalog(catalog, k.key);
    const urls: string[] = [];
    const get = async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify(envelope));
    };
    return { k, get, urls };
  }

  it("downloads the literal catalog URL and refuses a catalog not signed by the anchor key", async () => {
    const p = await published("3.261222.1");
    const other = testKey();
    await expect(
      verifyPublished(
        { publicKey: other.publicKey, epoch: 1 },
        { ...identity("3.261222.1"), epoch: 1 },
        [platform],
        p.get,
      ),
    ).rejects.toThrow("signature invalid");
    expect(p.urls).toEqual([
      "https://github.com/filipexyz/ravi/releases/download/v3.261222.1/ravi-next-catalog-linux-x64-gnu.json",
    ]);
  });

  it("refuses an unexpected generation and a channel head that selects another version", async () => {
    const p = await published("3.261222.1");
    await expect(
      verifyPublished(
        { publicKey: p.k.publicKey, epoch: 1 },
        { ...identity("3.261222.1"), epoch: 2 },
        [platform],
        p.get,
      ),
    ).rejects.toThrow("generation 1, expected 2");
    const q = await published("3.261222.2", (c) => {
      c.releases.push({ ...c.releases[0], version: "3.261222.3", sha256: "f".repeat(64) });
      c.heads.next = "3.261222.3";
    });
    await expect(
      verifyPublished(
        { publicKey: q.k.publicKey, epoch: 1 },
        { ...identity("3.261222.2"), epoch: 1 },
        [platform],
        q.get,
      ),
    ).rejects.toThrow("head selects 3.261222.3");
  });
});

describe("anchor fingerprint", () => {
  it("is SHA-256 over the raw public key, 64 lowercase hex, the client's format (literal vectors)", () => {
    const bytes00to1f = Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString("hex");
    expect(anchorFingerprint({ publicKey: bytes00to1f })).toBe(
      "630dcd2966c4336691125448bbb25b4ff412a49c732db2c8abc1b8581bd710dd",
    );
    expect(formatFingerprint(anchorFingerprint({ publicKey: bytes00to1f }))).toBe(
      "630dcd29 66c43366 91125448 bbb25b4f f412a49c 732db2c8 abc1b858 1bd710dd",
    );
    expect(anchorFingerprint({ publicKey: "00".repeat(32) })).toBe(
      "66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925",
    );
    expect(anchorFingerprint({ publicKey: "ab".repeat(32) })).toBe(
      "9a2db2e23f1504cd056606553ac049c5e718e8f9ce9233876df1a7a1821af885",
    );
    expect(() => formatFingerprint("SHA256:x")).toThrow("invalid fingerprint");
    expect(() => anchorFingerprint({ publicKey: "zz" })).toThrow("invalid trust anchor public key");
  });
});

describe("keygen", () => {
  it("refuses root and a key directory open to group, or to others", () => {
    expect(() => checkKeyDir(dir, 0)).toThrow("root");
    chmodSync(dir, 0o750);
    expect(() => checkKeyDir(dir)).toThrow("group or others");
    chmodSync(dir, 0o705);
    expect(() => checkKeyDir(dir)).toThrow("group or others");
    chmodSync(dir, 0o700);
    expect(() => checkKeyDir(dir)).not.toThrow();
  });

  it("writes the private key 0600 and a key-only anchor; refuses to overwrite either", () => {
    chmodSync(dir, 0o700);
    const keys = join(dir, "keys");
    mkdirSync(keys, { mode: 0o700 });
    const anchorPath = join(dir, "release", "trust-anchor.json");
    const r = generate(keys, anchorPath);
    expect(statSync(r.keyPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(anchorPath, "utf8"))).toEqual({ publicKey: r.publicKey, epoch: 1 });
    expect(r.fingerprint).toBe(anchorFingerprint({ publicKey: r.publicKey }));
    expect(Object.keys(r)).not.toContain("pem");
    expect(() => generate(keys, join(dir, "other.json"))).toThrow("refusing to overwrite");
    expect(loadSigningKey({ [KEY_ENV]: readFileSync(r.keyPath, "utf8") }, () => {}, true).publicKey).toBe(r.publicKey);
  });

  it("checks every destination before the private key exists: an existing anchor leaves no orphan key", () => {
    chmodSync(dir, 0o700);
    const keys = join(dir, "keys2");
    mkdirSync(keys, { mode: 0o700 });
    const anchorPath = join(dir, "existing-anchor.json");
    writeFileSync(anchorPath, "{}");
    expect(() => generate(keys, anchorPath)).toThrow("refusing to overwrite");
    expect(existsSync(join(keys, "ravi-release-signing.pem"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// In-memory GitHub (REST subset used by publish/promote/expiry) with fault
// injection: "lost" applies the write and then drops the answer, "before" drops
// the request without applying it, a number answers that HTTP status unapplied.
type FakeAsset = { id: number; name: string; size: number; digest: string; data: Uint8Array };
type FakeRelease = {
  id: number;
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  assets: FakeAsset[];
  target: string;
  order: number;
};
type Fault = { method: string; path: RegExp; kind: "lost" | "before" | number; after?: string };
class FakeGitHub {
  releases: FakeRelease[] = [];
  tags = new Map<string, string>();
  latest: number | null = null;
  faults: Fault[] = [];
  calls: string[] = [];
  createBody?: (view: Record<string, unknown>) => unknown;
  private seq = 100;
  api(): Api {
    return { repo: REPOSITORY, attempts: 3, pause: async () => {}, http: (url, init) => this.handle(url, init) };
  }
  add(tag: string, opts: Partial<FakeRelease> & { files?: Record<string, string> } = {}) {
    const id = ++this.seq;
    const assets = Object.entries(opts.files ?? {}).map(([name, text]) => this.asset(name, Buffer.from(text)));
    const r: FakeRelease = {
      id,
      tag_name: tag,
      draft: false,
      prerelease: true,
      assets,
      target: commit,
      order: id,
      ...opts,
    };
    this.releases.push(r);
    if (!r.draft) this.tags.set(tag, r.target);
    return r;
  }
  private asset(name: string, data: Uint8Array): FakeAsset {
    return { id: ++this.seq, name, size: data.length, digest: `sha256:${sha(Buffer.from(data))}`, data };
  }
  private view(r: FakeRelease) {
    return {
      id: r.id,
      tag_name: r.tag_name,
      draft: r.draft,
      prerelease: r.prerelease,
      upload_url: `https://uploads.github.com/repos/${REPOSITORY}/releases/${r.id}/assets{?name,label}`,
      assets: r.assets.map((a) => ({ id: a.id, name: a.name, size: a.size, digest: a.digest })),
    };
  }
  private async handle(url: string, init: RequestInit = {}): Promise<Response> {
    const method = init.method ?? "GET";
    const u = new URL(url);
    const path = u.pathname.replace(`/repos/${REPOSITORY}`, "");
    this.calls.push(`${method} ${path}`);
    const fault = this.faults.findIndex(
      (f) =>
        f.method === method &&
        f.path.test(path) &&
        (!f.after || this.calls.slice(0, -1).some((c) => c.startsWith(f.after!))),
    );
    let lost = false;
    if (fault >= 0) {
      const [f] = this.faults.splice(fault, 1);
      if (f.kind === "before") throw new Error("socket hang up");
      if (typeof f.kind === "number") return new Response("{}", { status: f.kind });
      lost = true;
    }
    const answer = this.apply(method, path, u, init);
    if (lost) throw new Error("ETIMEDOUT after the write");
    return answer;
  }
  private apply(method: string, path: string, u: URL, init: RequestInit): Response {
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const byId = (id: string) => this.releases.find((r) => r.id === Number(id));
    let m: RegExpMatchArray | null;
    if (method === "GET" && path === "/releases") {
      const page = Number(u.searchParams.get("page") ?? 1);
      const sorted = [...this.releases].sort((a, b) => b.order - a.order);
      return json(sorted.slice((page - 1) * 100, page * 100).map((r) => this.view(r)));
    }
    if (method === "GET" && path === "/releases/latest") {
      const r = this.latest === null ? null : byId(String(this.latest));
      return r ? json(this.view(r)) : json({ message: "Not Found" }, 404);
    }
    if (method === "POST" && path === "/releases") {
      const body = JSON.parse(String(init.body));
      const r = this.add(body.tag_name, {
        draft: body.draft,
        prerelease: body.prerelease,
        target: body.target_commitish,
      });
      return json(this.createBody ? this.createBody(this.view(r)) : this.view(r), 201);
    }
    if ((m = path.match(/^\/releases\/(\d+)\/assets$/)) && method === "POST" && u.host === "uploads.github.com") {
      const r = byId(m[1]);
      if (!r) return json({}, 404);
      const a = this.asset(u.searchParams.get("name")!, init.body as Uint8Array);
      r.assets.push(a);
      return json({ id: a.id, name: a.name, size: a.size, digest: a.digest }, 201);
    }
    if ((m = path.match(/^\/releases\/assets\/(\d+)$/)) && method === "GET") {
      const a = this.releases.flatMap((r) => r.assets).find((x) => x.id === Number(m![1]));
      return a ? new Response(a.data, { status: 200 }) : json({}, 404);
    }
    if ((m = path.match(/^\/releases\/(\d+)$/))) {
      const r = byId(m[1]);
      if (!r) return json({ message: "Not Found" }, 404);
      if (method === "GET") return json(this.view(r));
      if (method === "DELETE") {
        this.releases = this.releases.filter((x) => x !== r);
        return new Response(null, { status: 204 });
      }
      if (method === "PATCH") {
        const body = JSON.parse(String(init.body));
        if (body.draft === false && r.draft) {
          r.draft = false;
          // GitHub keeps an existing tag where it is
          if (!this.tags.has(r.tag_name)) this.tags.set(r.tag_name, r.target);
        }
        if (body.prerelease === false) r.prerelease = false;
        if (body.make_latest === "true") this.latest = r.id;
        return json(this.view(r));
      }
    }
    if ((m = path.match(/^\/git\/ref\/tags\/(.+)$/)) && method === "GET") {
      const target = this.tags.get(decodeURIComponent(m[1]));
      return target ? json({ object: { sha: target } }) : json({ message: "Not Found" }, 404);
    }
    return json({ message: `unhandled ${method} ${path}` }, 404);
  }
}

describe("publication (phase 1): never completes a foreign draft, decides by the remote state", () => {
  const assets = (): Asset[] =>
    ["ravi-next-3.261222.1-linux-x64-gnu.json", "ravi-next-catalog-linux-x64-gnu.json", "ravi-trust-anchor.json"].map(
      (name) => ({ name, data: Buffer.from(`bytes of ${name}`) }),
    );

  it("publishes a pre-release, never latest, with exactly the assets, and checks the tag", async () => {
    const gh = new FakeGitHub();
    const out = await publishRelease(gh.api(), "v3.261222.1", commit, assets(), "body");
    expect(out.state).toBe("published");
    const r = gh.releases[0];
    expect([r.draft, r.prerelease, gh.latest]).toEqual([false, true, null]);
    expect(r.assets.map((a) => a.name).sort()).toEqual(
      assets()
        .map((a) => a.name)
        .sort(),
    );
    expect(gh.tags.get("v3.261222.1")).toBe(commit);
  });

  it("refuses when a release or a draft of the tag exists before creation, without writing", async () => {
    const gh = new FakeGitHub();
    gh.add("v3.261222.1", { draft: true });
    expect((await publishRelease(gh.api(), "v3.261222.1", commit, assets(), "b")).state).toBe("refused");
    expect(gh.calls.filter((c) => !c.startsWith("GET"))).toEqual([]);
  });

  it("PATCH applied without an answer: re-reads and reports published", async () => {
    const gh = new FakeGitHub();
    gh.faults.push({ method: "PATCH", path: /^\/releases\/\d+$/, kind: "lost" });
    const out = await publishRelease(gh.api(), "v3.261222.1", commit, assets(), "b");
    expect(out.state).toBe("published");
    expect(out.reason).toContain("published at");
  });

  it("PATCH never applied: the draft is preserved and reported as such", async () => {
    const gh = new FakeGitHub();
    gh.faults.push({ method: "PATCH", path: /^\/releases\/\d+$/, kind: "before" });
    const out = await publishRelease(gh.api(), "v3.261222.1", commit, assets(), "b");
    expect(out.state).toBe("draft-preserved");
    expect(gh.releases[0].draft).toBe(true);
  });

  it("creation lost after being applied: draft preserved, nothing uploaded; creation never applied: nothing created", async () => {
    const lost = new FakeGitHub();
    lost.faults.push({ method: "POST", path: /^\/releases$/, kind: "lost" });
    expect((await publishRelease(lost.api(), "v3.261222.1", commit, assets(), "b")).state).toBe("draft-preserved");
    expect(lost.releases[0].assets).toEqual([]);
    const none = new FakeGitHub();
    none.faults.push({ method: "POST", path: /^\/releases$/, kind: "before" });
    expect((await publishRelease(none.api(), "v3.261222.1", commit, assets(), "b")).state).toBe("nothing-created");
  });

  it("an upload answered 502 stops before publishing: draft preserved", async () => {
    const gh = new FakeGitHub();
    gh.faults.push({ method: "POST", path: /^\/releases\/\d+\/assets$/, kind: 502 });
    expect((await publishRelease(gh.api(), "v3.261222.1", commit, assets(), "b")).state).toBe("draft-preserved");
    expect(gh.calls.some((c) => c.startsWith("PATCH"))).toBe(false);
    // stops at the first failed upload: no further asset is sent
    expect(gh.calls.filter((c) => /^POST \/releases\/\d+\/assets$/.test(c))).toHaveLength(1);
  });

  it("refuses a tag that already points at another commit, before any write", async () => {
    const gh = new FakeGitHub();
    gh.tags.set("v3.261222.1", "e".repeat(40));
    const out = await publishRelease(gh.api(), "v3.261222.1", commit, assets(), "b");
    expect(out.state).toBe("refused");
    expect(out.reason).toContain("already points at eeee");
    expect(gh.calls.filter((c) => !c.startsWith("GET"))).toEqual([]);
  });

  it("a published release whose tag points elsewhere is UNKNOWN, never published", async () => {
    const gh = new FakeGitHub();
    const files = Object.fromEntries(assets().map((a) => [a.name, Buffer.from(a.data).toString()]));
    const r = gh.add("v3.261222.1", { draft: false, prerelease: true, files });
    gh.tags.set("v3.261222.1", "e".repeat(40));
    const out = await reconcile(gh.api(), "v3.261222.1", commit, r.id, assets(), "after publish");
    expect(out.state).toBe("unknown");
    expect(out.reason).toContain("points at eeee");
  });

  it("matches the asset set by name, size and (when GitHub reports it) digest", () => {
    const expected = assets();
    const remote = expected.map((a) => ({
      name: a.name,
      size: a.data.length,
      digest: `sha256:${sha(Buffer.from(a.data))}`,
    }));
    expect(assetsMatch(remote, expected)).toBe(true);
    expect(
      assetsMatch(
        remote.map((a) => ({ ...a, digest: null })),
        expected,
      ),
    ).toBe(true);
    expect(
      assetsMatch(
        remote.map((a, i) => (i ? a : { ...a, digest: null, size: a.size + 1 })),
        expected,
      ),
    ).toBe(false);
    expect(
      assetsMatch(
        remote.map((a, i) => (i ? a : { ...a, digest: `sha256:${"0".repeat(64)}` })),
        expected,
      ),
    ).toBe(false);
    expect(assetsMatch([...remote, { name: "extra", size: 1, digest: null }], expected)).toBe(false);
    expect(assetsMatch(remote.slice(1), expected)).toBe(false);
  });

  it("an unreadable state after the PATCH is UNKNOWN (exit 3), never success", async () => {
    const gh = new FakeGitHub();
    gh.faults.push({ method: "PATCH", path: /^\/releases\/\d+$/, kind: "lost" });
    for (let i = 0; i < 3; i++)
      gh.faults.push({ method: "GET", path: /^\/releases\/\d+$/, kind: "before", after: "PATCH" });
    const out = await publishRelease(gh.api(), "v3.261222.1", commit, assets(), "b");
    expect(out.state).toBe("unknown");
    expect(gh.releases[0].draft).toBe(false);
  });
});

describe("promotion (phase 2): only the stable head, confirmed by /releases/latest", () => {
  function stable() {
    const k = testKey();
    const anchor: Anchor = { publicKey: k.publicKey, epoch: 1 };
    const gh = new FakeGitHub();
    let prev: Envelope | null = null;
    const release = (version: string) => {
      const pin = pinFor(writeRelease(dir, version, "latest").raw, version, "latest");
      const env = signCatalog(nextCatalog(anchor, prev, pin, Date.now(), 90), k.key);
      prev = env;
      return gh.add(`v${version}`, { files: { [catalogName("latest", platform)]: JSON.stringify(env) } });
    };
    return { anchor, gh, release };
  }

  it("promotes the stable head and confirms it as latest", async () => {
    const s = stable();
    s.release("3.261222.1");
    const out = await promote(s.gh.api(), s.anchor, "v3.261222.1", commit, 1, [platform]);
    expect(out.state).toBe("confirmed");
    expect(s.gh.releases[0].prerelease).toBe(false);
  });

  it("promotion applied without an answer is confirmed by reading /releases/latest", async () => {
    const s = stable();
    s.release("3.261222.1");
    s.gh.faults.push({ method: "PATCH", path: /^\/releases\/\d+$/, kind: "lost" });
    expect((await promote(s.gh.api(), s.anchor, "v3.261222.1", commit, 1, [platform])).state).toBe("confirmed");
  });

  it("re-running A's promotion after B (higher generation) is refused without editing anything", async () => {
    const s = stable();
    s.release("3.261222.1");
    s.release("3.261222.2");
    const out = await promote(s.gh.api(), s.anchor, "v3.261222.1", commit, 1, [platform]);
    expect(out.state).toBe("refused");
    expect(out.reason).toContain("newer stable release already exists (v3.261222.2");
    expect(s.gh.calls.some((c) => c.startsWith("PATCH"))).toBe(false);
  });

  it("reports what it observed: another latest is not-promoted, an unreadable latest is unknown", async () => {
    const s = stable();
    s.release("3.261222.1");
    const other = s.gh.add("v3.260101.1", { prerelease: false });
    s.gh.latest = other.id;
    s.gh.faults.push({ method: "PATCH", path: /^\/releases\/\d+$/, kind: "before" });
    const notPromoted = await promote(s.gh.api(), s.anchor, "v3.261222.1", commit, 1, [platform]);
    expect(notPromoted.state).toBe("not-promoted");
    expect(notPromoted.reason).toContain("latest is v3.260101.1");
    // one failed read before acting, three after
    for (let i = 0; i < 4; i++) s.gh.faults.push({ method: "GET", path: /^\/releases\/latest$/, kind: "before" });
    expect((await promote(s.gh.api(), s.anchor, "v3.261222.1", commit, 1, [platform])).state).toBe("unknown");
  });
});

describe("expiry alert (per channel, 21-day threshold)", () => {
  it("alerts below 21 days, not at 21 or 22", () => {
    const now = 1_000_000;
    expect(needsRenewal(daysLeft(now + 20 * DAY, now))).toBe(true);
    expect(needsRenewal(daysLeft(now + 21 * DAY, now))).toBe(false);
    expect(needsRenewal(daysLeft(now + 22 * DAY, now))).toBe(false);
    expect(VALIDITY.renewBeforeDays).toBe(21);
  });

  it("measures EACH channel's newest release: a fresh next does not hide an expiring stable", async () => {
    const k = testKey();
    const anchor: Anchor = { publicKey: k.publicKey, epoch: 1 };
    const now = Date.now();
    const pinL = pinFor(writeRelease(dir, "3.261222.1", "latest").raw, "3.261222.1", "latest");
    const stableEnv = signCatalog({ ...nextCatalog(anchor, null, pinL, now, 90), expiresAt: now + 20 * DAY }, k.key);
    const pinN = pinFor(writeRelease(dir, "3.261222.2").raw, "3.261222.2");
    const nextEnv = signCatalog(nextCatalog(anchor, stableEnv, pinN, now, 90), k.key);
    const envs: Record<string, Envelope> = { "v3.261222.1": stableEnv, "v3.261222.2": nextEnv };
    const releases: PublishedRelease[] = [
      { tag: "v3.261222.2", draft: false, assets: [catalogName("next", platform)] },
      { tag: "v3.261222.1", draft: false, assets: [catalogName("latest", platform)] },
    ];
    const report = await expiryReport(anchor, releases, async (tag) => envs[tag], now, [platform]);
    expect(report.map((r) => [r.channel, r.tag, r.ok])).toEqual([
      ["latest", "v3.261222.1", false],
      ["next", "v3.261222.2", true],
    ]);
    expect(Math.round(report[0].daysLeft!)).toBe(20);
  });
});

describe("plan: what the approver compares", () => {
  it("digests the whole signer checkout, changes with any byte, and refuses a link", () => {
    mkdirSync(join(dir, "release/signer"), { recursive: true });
    writeFileSync(join(dir, "release/signer/a.ts"), "a");
    writeFileSync(join(dir, "release/trust-anchor.json"), "{}");
    const one = signerDigest(dir, ["release/signer/", "release/trust-anchor.json"]);
    expect(one.files).toBe(2);
    expect(signerDigest(dir, ["release/signer/", "release/trust-anchor.json"]).digest).toBe(one.digest);
    writeFileSync(join(dir, "release/signer/a.ts"), "b");
    expect(signerDigest(dir, ["release/signer/", "release/trust-anchor.json"]).digest).not.toBe(one.digest);
    symlinkSync("/etc/hostname", join(dir, "release/signer/evil.ts"));
    expect(() => signerDigest(dir, ["release/signer/"])).toThrow("is a link");
  });

  it("names the newest commit that touched any signer path", async () => {
    const api: Api = {
      repo: REPOSITORY,
      attempts: 1,
      pause: async () => {},
      http: async (url: string) => {
        const p = decodeURIComponent(new URL(url).searchParams.get("path")!);
        const date = p === "src/utils/account-home.ts" ? "2026-12-20T00:00:00Z" : "2026-12-01T00:00:00Z";
        return new Response(
          JSON.stringify([
            {
              sha: p === "src/utils/account-home.ts" ? "b".repeat(40) : "a".repeat(40),
              commit: { committer: { date } },
            },
          ]),
        );
      },
    };
    expect(await lastSignerCommit(api, commit, ["release/signer/", "src/utils/account-home.ts"])).toBe("b".repeat(40));
  });
});

describe("guards added by the eab6fef review", () => {
  it("starts at an anchor floor above 1 when there is no predecessor", () => {
    const k = testKey();
    const anchor: Anchor = { publicKey: k.publicKey, epoch: 7 };
    const pin = pinFor(writeRelease(dir, "3.261222.1").raw, "3.261222.1");
    expect(nextCatalog(anchor, null, pin, 1000, 90).epoch).toBe(7);
    expect(expectedEpoch(anchor, null)).toBe(7);
  });

  it("writes the envelope file as the exact JSON bytes plus one LF", () => {
    const k = testKey();
    const envelope = signCatalog(
      nextCatalog(
        { publicKey: k.publicKey, epoch: 1 },
        null,
        pinFor(writeRelease(dir, "3.261222.1").raw, "3.261222.1"),
        1000,
        90,
      ),
      k.key,
    );
    expect(envelopeFile(envelope).equals(Buffer.from(JSON.stringify(envelope) + "\n"))).toBe(true);
  });

  it("compare-and-swap catches a change of the catalog digests alone (same tag and generation)", () => {
    const base = { tag: "v3.261222.1", channel: "next" as Channel, epoch: 1, catalogs: {}, digests: { a: "1" } };
    expect(samePredecessor(base, { ...base, digests: { a: "2" } })).toBe(false);
  });

  it("a pre-release counts as a predecessor, the channel filter applies, and another key names the release and the runbook", async () => {
    const k = testKey();
    const anchor: Anchor = { publicKey: k.publicKey, epoch: 1 };
    const env = signCatalog(
      nextCatalog(anchor, null, pinFor(writeRelease(dir, "3.261222.1").raw, "3.261222.1"), 1000, 90),
      k.key,
    );
    const rel = { tag: "v3.261222.1", draft: false, prerelease: true, assets: [catalogName("next", platform)] };
    expect((await selectPredecessor(anchor, [rel], [platform], async () => env))?.epoch).toBe(1);
    expect(await selectPredecessor(anchor, [rel], [platform], async () => env, "latest")).toBeNull();
    const other = testKey();
    await expect(
      selectPredecessor({ publicKey: other.publicKey, epoch: 1 }, [rel], [platform], async () => env),
    ).rejects.toThrow(/o release v3\.261222\.1 .*não autentica.*runbook §9/);
  });

  it("post-publication check refuses a divergent commit alone", async () => {
    const k = testKey();
    const { raw } = writeRelease(dir, "3.261222.1");
    const envelope = signCatalog(
      nextCatalog({ publicKey: k.publicKey, epoch: 1 }, null, pinFor(raw, "3.261222.1"), Date.now(), 90),
      k.key,
    );
    const get = async () => new Response(JSON.stringify(envelope));
    await expect(
      verifyPublished(
        { publicKey: k.publicKey, epoch: 1 },
        { ...identity("3.261222.1"), commit: "d".repeat(40), epoch: 1 },
        [platform],
        get,
      ),
    ).rejects.toThrow("head selects 3.261222.1");
  });
});

describe("05d0daa review: identity before promotion, publisher diagnosis, extra assets", () => {
  const assets = (): Asset[] =>
    ["ravi-next-3.261222.1-linux-x64-gnu.json", "ravi-trust-anchor.json"].map((name) => ({
      name,
      data: Buffer.from(`bytes of ${name}`),
    }));
  function stable() {
    const k = testKey();
    const anchor: Anchor = { publicKey: k.publicKey, epoch: 1 };
    const gh = new FakeGitHub();
    const pin = pinFor(writeRelease(dir, "3.261222.1", "latest").raw, "3.261222.1", "latest");
    const env = signCatalog(nextCatalog(anchor, null, pin, Date.now(), 90), k.key);
    const r = gh.add("v3.261222.1", { files: { [catalogName("latest", platform)]: JSON.stringify(env) } });
    return { anchor, gh, r };
  }

  it("the publisher's UNKNOWN case (tag elsewhere) is never promoted, automatically or by the manual command: zero PATCH", async () => {
    const s = stable();
    s.gh.tags.set("v3.261222.1", "e".repeat(40));
    const out = await promote(s.gh.api(), s.anchor, "v3.261222.1", commit, 1, [platform]);
    expect(out.state).toBe("refused");
    expect(out.reason).toContain("points at eeee");
    expect(s.gh.calls.filter((c) => c.startsWith("PATCH"))).toEqual([]);
  });

  it("an already promoted release is confirmed without editing (latest read before acting)", async () => {
    const s = stable();
    s.r.prerelease = false;
    s.gh.latest = s.r.id;
    expect((await promote(s.gh.api(), s.anchor, "v3.261222.1", commit, 1, [platform])).state).toBe("confirmed");
    expect(s.gh.calls.filter((c) => c.startsWith("PATCH"))).toEqual([]);
  });

  it("mixed reads of latest (valid, then failures) end UNKNOWN and report the last valid read", async () => {
    const s = stable();
    const other = s.gh.add("v3.260101.1", { prerelease: false });
    s.gh.latest = other.id;
    s.gh.faults.push({ method: "PATCH", path: /^\/releases\/\d+$/, kind: "before" });
    const pauses: number[] = [];
    const base = s.gh.api();
    let patched = false;
    let after = 0;
    // after the edit: the first read of latest is valid, the next two fail
    const api: Api = {
      ...base,
      pause: async (ms: number) => {
        pauses.push(ms);
      },
      http: async (url, init) => {
        if (init?.method === "PATCH") patched = true;
        if (patched && url.endsWith("/releases/latest") && ++after > 1) throw new Error("ECONNRESET");
        return base.http(url, init);
      },
    };
    const out = await promote(api, s.anchor, "v3.261222.1", commit, 1, [platform]);
    expect(out.state).toBe("unknown");
    expect(out.reason).toContain("última leitura válida: latest is v3.260101.1");
    expect(pauses).toEqual([1000, 3000]);
  });

  it("exit codes: unknown is 3 for the publisher and the promotion; every other failure is 1", () => {
    expect(PUBLISH_EXIT).toEqual({ published: 0, "draft-preserved": 1, "nothing-created": 1, refused: 1, unknown: 3 });
    expect(PROMOTE_EXIT).toEqual({ confirmed: 0, "not-promoted": 1, refused: 1, unknown: 3 });
  });

  it("the reconciliation pauses 1 s then 3 s between its reads", async () => {
    const gh = new FakeGitHub();
    gh.faults.push({ method: "PATCH", path: /^\/releases\/\d+$/, kind: "lost" });
    for (let i = 0; i < 3; i++)
      gh.faults.push({ method: "GET", path: /^\/releases\/\d+$/, kind: "before", after: "PATCH" });
    const pauses: number[] = [];
    const out = await publishRelease(
      {
        ...gh.api(),
        pause: async (ms: number) => {
          pauses.push(ms);
        },
      },
      "v3.261222.1",
      commit,
      assets(),
      "b",
    );
    expect(out.state).toBe("unknown");
    expect(pauses).toEqual([1000, 3000]);
  });

  it("an upload url of another repository or release is UNKNOWN and nothing is uploaded", async () => {
    for (const bad of [
      `https://uploads.github.com/repos/evil/ravi/releases/{id}/assets{?name,label}`,
      `https://uploads.github.com/repos/${REPOSITORY}/releases/1/assets{?name,label}`,
      `https://uploads.github.com/repos/${REPOSITORY}/../x/releases/{id}/assets{?name,label}`,
    ]) {
      const gh = new FakeGitHub();
      gh.createBody = (view) => ({ ...view, upload_url: bad.replace("{id}", String(view.id)) });
      const out = await publishRelease(gh.api(), "v3.261222.1", commit, assets(), "b");
      expect(out.state).toBe("unknown");
      expect(gh.calls.filter((c) => c.includes("/assets"))).toEqual([]);
    }
  });

  it("a 201 with an unreadable body is UNKNOWN (a draft may exist), a tag read failing is UNKNOWN before any write", async () => {
    const gh = new FakeGitHub();
    gh.createBody = () => "not json";
    expect((await publishRelease(gh.api(), "v3.261222.1", commit, assets(), "b")).state).toBe("unknown");
    for (const [kind, times] of [
      [403, 1],
      [500, 3],
    ] as const) {
      const ref = new FakeGitHub();
      for (let i = 0; i < times; i++) ref.faults.push({ method: "GET", path: /^\/git\/ref\/tags\//, kind });
      const out = await publishRelease(ref.api(), "v3.261222.1", commit, assets(), "b");
      expect(out.state).toBe("unknown");
      expect(ref.calls.filter((c) => !c.startsWith("GET"))).toEqual([]);
    }
  });

  it("a definite refusal of the creation re-reads the list before saying nothing was created", async () => {
    const gh = new FakeGitHub();
    gh.faults.push({ method: "POST", path: /^\/releases$/, kind: 422 });
    const out = await publishRelease(gh.api(), "v3.261222.1", commit, assets(), "b");
    expect(out.state).toBe("nothing-created");
    expect(gh.calls.filter((c) => c === "GET /releases").length).toBeGreaterThanOrEqual(2);
  });

  it("verify downloads the two tools and the anchor and refuses a hash that differs", async () => {
    const k = testKey();
    const { raw } = writeRelease(dir, "3.261222.1");
    const envelope = signCatalog(
      nextCatalog({ publicKey: k.publicKey, epoch: 1 }, null, pinFor(raw, "3.261222.1"), Date.now(), 90),
      k.key,
    );
    const files: Record<string, string> = { "ravi-bootstrap.js": "boot", "ravi-trust-anchor.json": "{}" };
    const urls: string[] = [];
    const get = async (url: string) => {
      urls.push(url);
      const name = url.slice(url.lastIndexOf("/") + 1);
      return new Response(name in files ? files[name] : JSON.stringify(envelope));
    };
    // catalog fetch works but ReleaseStore.stage would need the package: verify only the extras path
    const extras = [
      { name: "ravi-bootstrap.js", sha256: sha(Buffer.from("boot")) },
      { name: "ravi-trust-anchor.json", sha256: sha(Buffer.from("{}")) },
    ];
    await expect(
      verifyPublished(
        { publicKey: k.publicKey, epoch: 1 },
        { ...identity("3.261222.1"), epoch: 1 },
        [],
        get,
        Date.now(),
        extras,
      ),
    ).resolves.toHaveLength(2);
    expect(urls).toEqual(
      extras.map((e) => `https://github.com/filipexyz/ravi/releases/download/v3.261222.1/${e.name}`),
    );
    const wrong = [{ name: "ravi-bootstrap.js", sha256: sha(Buffer.from("other")) }];
    await expect(
      verifyPublished(
        { publicKey: k.publicKey, epoch: 1 },
        { ...identity("3.261222.1"), epoch: 1 },
        [],
        get,
        Date.now(),
        wrong,
      ),
    ).rejects.toThrow("ravi-bootstrap.js: published sha256");
  });
});

describe("the three extra assets of the post-publication check", () => {
  const anchorBytes = Buffer.from('{"publicKey":"ab","epoch":1}\n');
  const files = {
    "ravi-bootstrap.js": "boot",
    "ravi-stage-from-dir.js": "stage",
    "ravi-trust-anchor.json": anchorBytes.toString(),
  };
  const env = { BOOTSTRAP_SHA256: sha(Buffer.from("boot")), STAGE_SHA256: sha(Buffer.from("stage")) };
  const serve =
    (over: Record<string, string | null> = {}) =>
    async (url: string) => {
      const name = url.slice(url.lastIndexOf("/") + 1);
      const body = name in over ? over[name] : (files as Record<string, string>)[name];
      return body === null || body === undefined ? new Response(null, { status: 404 }) : new Response(body);
    };
  const expected = { ...identity("3.261222.1"), epoch: 1 };
  const anchor = { publicKey: "ab".repeat(32), epoch: 1 };

  it("builds the real list: both tools from the attested hashes, the anchor from the bytes of main's anchor", () => {
    expect(extraAssets(env, anchorBytes)).toEqual([
      { name: "ravi-bootstrap.js", sha256: env.BOOTSTRAP_SHA256 },
      { name: "ravi-stage-from-dir.js", sha256: env.STAGE_SHA256 },
      { name: "ravi-trust-anchor.json", sha256: sha(anchorBytes) },
    ]);
  });

  it("accepts the three matching assets and refuses each one missing or different, and a missing expected hash", async () => {
    const list = extraAssets(env, anchorBytes);
    await expect(verifyPublished(anchor, expected, [], serve(), Date.now(), list)).resolves.toHaveLength(3);
    for (const name of Object.keys(files)) {
      await expect(verifyPublished(anchor, expected, [], serve({ [name]: null }), Date.now(), list)).rejects.toThrow();
      await expect(
        verifyPublished(anchor, expected, [], serve({ [name]: "tampered" }), Date.now(), list),
      ).rejects.toThrow(`${name}: published sha256`);
    }
    await expect(
      verifyPublished(
        anchor,
        expected,
        [],
        serve(),
        Date.now(),
        extraAssets({ BOOTSTRAP_SHA256: env.BOOTSTRAP_SHA256 }, anchorBytes),
      ),
    ).rejects.toThrow("invalid expected sha256 for ravi-stage-from-dir.js");
  });
});

describe("keygen failures leave nothing behind", () => {
  const fs = require("node:fs") as typeof import("node:fs");
  const io = (over: Partial<KeygenIo>): KeygenIo => ({ ...nodeIo, ...over });
  const setup = () => {
    chmodSync(dir, 0o700);
    const keys = join(dir, "k");
    mkdirSync(keys, { mode: 0o700 });
    writeFileSync(join(keys, "unrelated.txt"), "keep");
    return {
      keys,
      keyPath: join(keys, "ravi-release-signing.pem"),
      anchorPath: join(dir, "release", "trust-anchor.json"),
    };
  };
  const failures = (which: "key" | "anchor"): Array<[string, Partial<KeygenIo>, string]> => [
    [
      "write fails after the file was created",
      {
        writeSync: (fd, data, w) => {
          if (w === which) throw new Error(`EIO write ${w}`);
          return fs.writeSync(fd, data);
        },
      },
      `EIO write ${which}`,
    ],
    [
      "writes only part of the file",
      { writeSync: (fd, data, w) => fs.writeSync(fd, w === which ? data.subarray(0, 7) : data) },
      "short write",
    ],
    [
      "fsync fails",
      {
        fsyncSync: (fd, w) => {
          if (w === which) throw new Error(`EIO fsync ${w}`);
          fs.fsyncSync(fd);
        },
      },
      `EIO fsync ${which}`,
    ],
    [
      "close fails",
      {
        closeSync: (fd, w) => {
          fs.closeSync(fd);
          if (w === which) throw new Error(`EIO close ${w}`);
        },
      },
      `EIO close ${which}`,
    ],
  ];
  for (const which of ["key", "anchor"] as const) {
    for (const [name, over, message] of failures(which)) {
      it(`${which}: ${name}: no private key and no anchor remain, other files untouched, and a new attempt works`, () => {
        const t = setup();
        expect(() => generate(t.keys, t.anchorPath, io(over))).toThrow(message);
        expect(readdirSync(t.keys)).toEqual(["unrelated.txt"]);
        expect(existsSync(t.anchorPath)).toBe(false);
        const r = generate(t.keys, t.anchorPath);
        expect(JSON.parse(readFileSync(t.anchorPath, "utf8")).publicKey).toBe(r.publicKey);
      });
    }
  }

  it("an anchor that appears before its exclusive open is not ours: kept, our key removed, retry works once it is gone", () => {
    const t = setup();
    const alien = io({
      beforeOpen: (w, path) => {
        if (w === "anchor") writeFileSync(path, "alien");
      },
    });
    expect(() => generate(t.keys, t.anchorPath, alien)).toThrow(/EEXIST|exists/);
    expect(readFileSync(t.anchorPath, "utf8")).toBe("alien");
    expect(readdirSync(t.keys)).toEqual(["unrelated.txt"]);
    rmSync(t.anchorPath);
    expect(generate(t.keys, t.anchorPath).keyPath).toBe(t.keyPath);
  });

  it("a private key that appears before its exclusive open is not ours: kept, nothing created", () => {
    const t = setup();
    const alien = io({
      beforeOpen: (w, path) => {
        if (w === "key") writeFileSync(path, "alien");
      },
    });
    expect(() => generate(t.keys, t.anchorPath, alien)).toThrow(/EEXIST|exists/);
    expect(readFileSync(t.keyPath, "utf8")).toBe("alien");
    expect(existsSync(t.anchorPath)).toBe(false);
  });
});

export const _names = { catalogName };
