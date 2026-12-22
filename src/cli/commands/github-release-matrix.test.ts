import { afterEach, beforeEach, expect, test } from "bun:test";
import { sleep, spawn } from "bun";
import { generateKeyPairSync, sign } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  describeRelease,
  MemoryPublisher,
  packMatrix,
  planCheckout,
  type Matrix,
} from "../../../scripts/github-release-matrix.js";
import { packTree, PLATFORMS } from "../../../scripts/pack-github-release.js";
import { digest, EXTERNALS, REPOSITORY, stem, type Platform } from "../../distribution/artifact.js";

const now = Date.UTC(2026, 11, 20);
const expires = now + 60_000;
const source = {
  repository: REPOSITORY,
  branch: "main",
  version: "3.261220.1",
  approvedSha: "a".repeat(40),
  checkoutSha: "a".repeat(40),
};
const main = describeRelease(source);
const dev = describeRelease({
  ...source,
  branch: "dev",
  version: "3.261220.2",
  approvedSha: "b".repeat(40),
  checkoutSha: "b".repeat(40),
});
const first = PLATFORMS[0];
let temp: string;
beforeEach(() => {
  const fixtures = process.env.RAVI_MATRIX_TMP ?? tmpdir();
  if (process.env.RAVI_MATRIX_TMP) {
    expect(process.env.HOME).toBe(dirname(fixtures));
    expect(process.env.TMPDIR).toBe(fixtures);
  }
  temp = mkdtempSync(join(fixtures, "ravi-release-matrix-"));
});
afterEach(() => {
  if (temp) rmSync(temp, { recursive: true, force: true });
});

// Inert bytes only. The wrapper is copied as data. No loader, launcher or native code runs.
function tree(platform: Platform, version: string) {
  const dir = mkdtempSync(join(temp, platform + "-"));
  function file(path: string, data: string | Buffer, executable = false) {
    const dest = join(dir, path);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, data, { flag: "wx", mode: executable ? 0o700 : 0o600 });
  }
  const [os, arch] = platform.split("-");
  const header = Buffer.alloc(128);
  if (os === "darwin") {
    header.writeUInt32LE(0xfeedfacf);
    header.writeUInt32LE(arch === "arm64" ? 0x0100000c : 0x01000007, 4);
  } else {
    header.writeUInt32BE(0x7f454c46);
    header[4] = 2;
    header[5] = 1;
    header.writeUInt16LE(arch === "arm64" ? 183 : 62, 18);
  }
  file("bin/ravi", readFileSync(join(import.meta.dir, "../../../bin/ravi")), true);
  for (const path of [
    "bundle/index.js",
    "bundle/bridge-stdio.js",
    "bundle/bridge-hook.js",
    "bundle/codex-hook.js",
    "bundle/app-script-runner.js",
    "bundle/watch-local-state.js",
    "bundle/watch-local-state.md",
    "tui/index.js",
  ]) {
    file("dist/" + path, "// fixture " + path + "\n");
  }
  file("dist/bundle/internal-plugins.json", "{}");
  const side = "dist/sidecars/whatsapp/";
  const sidecar = os + "-" + (arch === "x64" ? "amd64" : arch) + "/ravi-whatsapp-sidecar";
  file(side + sidecar, header, true);
  file(side + "SHA256SUMS", digest(header) + "  " + sidecar + "\n");
  for (const name of ["SOURCE.md", "LICENSE-GPL-3.0", "THIRD_PARTY_NOTICES.md"]) file(side + name, "fixture");
  const dependencies = Object.fromEntries(EXTERNALS.map((name) => [name, "1.0.0"]));
  file("package.json", JSON.stringify({ name: "ravi.bot", version, dependencies }));
  const native = ["@opentui/core-", "@anthropic-ai/claude-agent-sdk-"].map((prefix) => prefix + os + "-" + arch);
  for (const name of [...EXTERNALS, ...native]) {
    const dir = "node_modules/" + name + "/";
    file(dir + "package.json", JSON.stringify({ name, version: "1.0.0" }));
    if (native.includes(name)) file(dir + "native.bin", header, true);
    else file(dir + "index.js", "// fixture");
  }
  return dir;
}

function build(descriptor = main) {
  const roots = new Map(PLATFORMS.map((p) => [p, tree(p, descriptor.version)] as const));
  const out = mkdtempSync(join(temp, "assets-"));
  const pins = packMatrix(descriptor, roots, out);
  return { descriptor, roots, out, pins };
}

// Private KeyObject never leaves this closure. The verifier receives public pins
// from the approved plan separately from the (potentially changed) envelopes.
function authority() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  function approve(catalogs: Matrix<string>) {
    return new Map(
      [...catalogs].map(
        ([platform, payload]) =>
          [
            platform,
            {
              publicKey: key,
              epoch: Number(JSON.parse(payload).epoch),
              catalogSha256: digest(Buffer.from(payload)),
            },
          ] as const,
      ),
    );
  }
  function seal(catalogs: Matrix<string>) {
    return new Map(
      [...catalogs].map(
        ([platform, payload]) =>
          [
            platform,
            {
              payload,
              signature: sign(null, Buffer.from(payload), privateKey).toString("hex"),
            },
          ] as const,
      ),
    );
  }
  return { approve, seal };
}

function ready(publisher = new MemoryPublisher(), descriptor = main, signer = authority()) {
  const candidate = build(descriptor);
  const { out, pins } = candidate;
  const catalogs = publisher.plan(out, descriptor, pins, expires, now);
  const anchors = signer.approve(catalogs);
  const signed = signer.seal(catalogs);
  const publish = (interruptAfter?: number) => publisher.publish(out, descriptor, anchors, signed, now, interruptAfter);
  return { ...candidate, publisher, signer, catalogs, anchors, signed, publish };
}

test("immutable source, exact branch, version and approved checkout", () => {
  expect(Object.isFrozen(main)).toBe(true);
  expect(Reflect.set(main, "channel", "next")).toBe(false);
  expect(main).toMatchObject({ tag: "v3.261220.1", branch: "main", channel: "latest", prerelease: false });
  expect(dev).toMatchObject({ tag: "v3.261220.2", branch: "dev", channel: "next", prerelease: true });
  expect(() => describeRelease({ ...source, repository: "other/ravi" })).toThrow("unapproved source");
  expect(() => describeRelease({ ...source, branch: "latest" })).toThrow("unrecognized build branch");
  expect(() => describeRelease({ ...source, checkoutSha: dev.commit })).toThrow("unapproved source");
  expect(() => describeRelease({ ...source, checkoutSha: "aaa", approvedSha: "aaa" })).toThrow("unapproved source");
  for (const version of ["3.260229.1", "3.261220.0", "v3.261220.1", "3.261220.1-next"]) {
    expect(() => describeRelease({ ...source, version })).toThrow("invalid");
  }
  expect(() => packMatrix({ ...main, channel: "next" }, new Map(), temp)).toThrow("unapproved release descriptor");
});

test("four targets, eight assets, deterministic bytes regardless of worker order", () => {
  const { out, pins, publisher, catalogs, signer, signed, publish } = ready();
  expect(PLATFORMS).toEqual(["darwin-arm64", "darwin-x64", "linux-arm64-gnu", "linux-x64-gnu"]);
  const second = build();
  expect(second.pins).toEqual(pins);
  const reversed = [...pins]
    .reverse()
    .map((p) => ({ sha256: p.sha256, platform: p.platform, commit: p.commit, version: p.version, channel: p.channel }));
  expect(publisher.plan(second.out, main, reversed, expires, now)).toEqual(catalogs);
  expect(signer.seal(catalogs)).toEqual(signed);
  expect(readdirSync(out).sort()).toEqual(pins.flatMap((p) => [stem(p) + ".bin", stem(p) + ".json"]).sort());
  expect(publish()).toBe("published");
  expect(publish()).toBe("unchanged");
  const stored = publisher.assets(main.tag);
  expect(stored.size).toBe(8);
  for (const [name, bytes] of stored) {
    expect(bytes).toEqual(readFileSync(join(out, name)));
    expect(bytes).toEqual(readFileSync(join(second.out, name)));
    bytes.fill(0);
    expect(publisher.assets(main.tag).get(name)).toEqual(readFileSync(join(out, name)));
  }
});

// Optional reproducibility receipt contains no keys, signatures or installable files.
function report(tag: string, publisher: MemoryPublisher, catalogs: Matrix<string>) {
  if (process.env.RAVI_MATRIX_REPORT !== "1") return;
  for (const [name, bytes] of publisher.assets(tag)) console.log(digest(bytes) + "  " + tag + "/" + name);
  for (const [platform, payload] of catalogs) {
    console.log(digest(Buffer.from(payload)) + "  " + tag + "/catalog-" + platform + ".json");
  }
}

test("promotion keeps both heads, prior pins and global tag uniqueness", () => {
  const a = ready();
  a.publish();
  const b = ready(a.publisher, dev, a.signer);
  b.publish();
  report(main.tag, a.publisher, a.catalogs);
  report(dev.tag, b.publisher, b.catalogs);
  expect(a.publisher.head("latest")).toEqual(main);
  expect(a.publisher.head("next")).toEqual(dev);
  expect(a.publisher.assets(dev.tag).size).toBe(8);
  expect(() => a.publish()).toThrow("stale or skipped epoch");
  const c = ready(a.publisher, describeRelease({ ...source, version: "3.261220.3" }), a.signer);
  c.publish();
  for (const [i, platform] of PLATFORMS.entries()) {
    const catalog = JSON.parse(c.catalogs.get(platform)!);
    expect(catalog.epoch).toBe(3);
    expect(catalog.heads).toEqual({ latest: c.descriptor.version, next: dev.version });
    expect(catalog.releases).toEqual([a.pins[i], b.pins[i], c.pins[i]]);
  }
  const conflict = describeRelease({ ...source, branch: "dev" });
  const same = build(conflict);
  expect(() => a.publisher.plan(same.out, conflict, same.pins, expires, now)).toThrow("tag already published");
  expect(a.publisher.head("latest")).toEqual(c.descriptor);
  expect(a.publisher.head("next")).toEqual(dev);
});

test("refuses duplicate, missing and mixed pins and an asset from an unrelated job", () => {
  const { out, pins } = build();
  const pub = new MemoryPublisher();
  const plan = (p = pins) => pub.plan(out, main, p, expires, now);
  expect(() => plan(pins.slice(1))).toThrow("expected four pins");
  expect(() => plan([pins[1], ...pins.slice(1)])).toThrow("mixed release pins");
  for (const change of [{ commit: dev.commit }, { version: dev.version }, { channel: dev.channel }]) {
    expect(() => plan([{ ...pins[0], ...change }, ...pins.slice(1)])).toThrow("mixed release pins");
  }
  writeFileSync(join(out, "unexpected.bin"), "foreign", { flag: "wx" });
  expect(() => plan()).toThrow("unexpected asset set");
  expect(pub.head("latest")).toBeUndefined();
});

test("independent pins reject altered bytes, foreign signer, bad epoch and expiration", () => {
  const { publisher, out, anchors, signed, catalogs, publish } = ready();
  const call = (keys = anchors, messages = signed, time = now) => publisher.publish(out, main, keys, messages, time);
  expect(() => call(authority().approve(catalogs))).toThrow("signature invalid");
  expect(() => call(anchors, authority().seal(catalogs))).toThrow("signature invalid");
  const changed = new Map(signed);
  changed.set(first, { ...signed.get(first)!, payload: catalogs.get(first)! + " " });
  expect(() => call(anchors, changed)).toThrow("catalog not pinned");
  const wrongEpoch = new Map(anchors);
  wrongEpoch.set(first, { ...anchors.get(first)!, epoch: 2 });
  expect(() => call(wrongEpoch)).toThrow("epoch mismatch");
  expect(() => call(anchors, signed, expires)).toThrow("expired");
  expect(() => call(anchors, signed, NaN)).toThrow("invalid clock");
  changed.delete(first);
  expect(() => call(anchors, changed)).toThrow("incomplete matrix");
  expect(publisher.assets(main.tag).size).toBe(0);
  expect(publish()).toBe("published");
});

test("even valid signatures cannot mix catalogs or erase the other channel", () => {
  const a = ready();
  a.publish();
  const { publisher, out, signer, catalogs } = ready(a.publisher, dev, a.signer);
  function attempt(change: (c: { heads: { latest?: string }; expiresAt: number; releases: typeof a.pins }) => void) {
    const changed = new Map(catalogs);
    const catalog = JSON.parse(changed.get(first)!);
    change(catalog);
    changed.set(first, JSON.stringify(catalog));
    return publisher.publish(out, dev, signer.approve(changed), signer.seal(changed), now);
  }
  expect(() =>
    attempt((c) => {
      delete c.heads.latest;
    }),
  ).toThrow("catalog differs from release history");
  expect(() =>
    attempt((c) => {
      c.expiresAt++;
    }),
  ).toThrow("catalog differs from release history");
  expect(() =>
    attempt((c) => {
      c.releases[1].commit = main.commit;
    }),
  ).toThrow("unexpected matrix head");
  expect(() =>
    attempt((c) => {
      c.releases[0].platform = PLATFORMS[1];
    }),
  ).toThrow("invalid release authorization");
  expect(publisher.head("latest")).toEqual(main);
  expect(publisher.head("next")).toBeUndefined();
});

test("publication rechecks manifest, payload and missing assets after approval", () => {
  const { out, pins, publish, publisher } = ready();
  for (const ext of [".json", ".bin"]) {
    const path = join(out, stem(pins[3]) + ext);
    const original = readFileSync(path);
    const changed = Buffer.from(original);
    changed[0] ^= 1;
    writeFileSync(path, changed);
    expect(() => publish()).toThrow(ext === ".json" ? "manifest does not match" : "file digest mismatch");
    rmSync(path);
    expect(() => publish()).toThrow();
    expect(publisher.assets(main.tag).size).toBe(0);
    writeFileSync(path, original, { flag: "wx" });
  }
  expect(publish()).toBe("published");
});

test("a failed draft never exposes partial assets or moves either head, then retry succeeds", () => {
  const a = ready();
  a.publish();
  const b = ready(a.publisher, dev, a.signer);
  for (const count of [1, 4, 7, 8]) {
    expect(() => b.publish(count)).toThrow("simulated publication interruption");
    expect(a.publisher.assets(dev.tag).size).toBe(0);
    expect(a.publisher.assets(main.tag).size).toBe(8);
    expect(a.publisher.head("latest")).toEqual(main);
    expect(a.publisher.head("next")).toBeUndefined();
  }
  expect(b.publish()).toBe("published");
  expect(b.publish()).toBe("unchanged");
});

test("two plans at one epoch cannot both commit and a tag cannot acquire new bytes", () => {
  const a = ready();
  const other = ready(a.publisher, dev, a.signer);
  const replacement = ready(new MemoryPublisher(), main, a.signer);
  const root = replacement.roots.get(first)!;
  writeFileSync(join(root, "README.md"), "different", { flag: "wx" });
  const changed = mkdtempSync(join(temp, "changed-"));
  const pins = packMatrix(main, replacement.roots, changed);
  const different = replacement.publisher.plan(changed, main, pins, expires, now);
  a.publish();
  expect(() => other.publish()).toThrow("stale or skipped epoch");
  expect(() => a.publisher.publish(changed, main, a.signer.approve(different), a.signer.seal(different), now)).toThrow(
    "catalog differs from release history",
  );
  expect(a.publish()).toBe("unchanged");
  expect(a.publisher.head("next")).toBeUndefined();
});

test("resume after a linked payload, orphan staging and complete pair without replacing anything", () => {
  const { out, pins, roots } = build();
  const index = join(out, stem(pins[1]) + ".json");
  const payload = join(out, stem(pins[1]) + ".bin");
  const expected = readFileSync(index);
  const orphan = mkdtempSync(join(out, ".pack-"));
  writeFileSync(join(orphan, "payload"), "unfinished", { flag: "wx" });
  rmSync(index);
  const before = lstatSync(payload).ino;
  expect(packMatrix(main, roots, out)).toEqual(pins);
  expect(lstatSync(payload).ino).toBe(before);
  expect(readFileSync(index)).toEqual(expected);
  const indexInode = lstatSync(index).ino;
  expect(packMatrix(main, roots, out)).toEqual(pins);
  expect(lstatSync(index).ino).toBe(indexInode);
  expect(readFileSync(join(orphan, "payload"), "utf8")).toBe("unfinished");
  expect(new MemoryPublisher().plan(out, main, pins, expires, now).size).toBe(4);
});

test("preflight rejects same-size conflicts and links without completing a divergent pair", () => {
  const { out, pins, roots } = build();
  const index = join(out, stem(pins[0]) + ".json");
  const payload = join(out, stem(pins[0]) + ".bin");
  const unrelated = join(temp, "unrelated");
  const bad = Buffer.alloc(lstatSync(index).size, 0x61);
  rmSync(payload);
  writeFileSync(index, bad);
  expect(() => packMatrix(main, roots, out)).toThrow("existing asset conflict");
  expect(existsSync(payload)).toBe(false);
  expect(readFileSync(index)).toEqual(bad);
  rmSync(index);
  writeFileSync(unrelated, "original", { flag: "wx" });
  symlinkSync(unrelated, payload);
  expect(() => packMatrix(main, roots, out)).toThrow("existing asset conflict");
  expect(readFileSync(unrelated, "utf8")).toBe("original");
  expect(existsSync(index)).toBe(false);
  expect(readdirSync(out).some((name) => name.startsWith(".pack-"))).toBe(false);
});

test("bad package identity or native target leaves no public pair", () => {
  const root = tree(first, main.version);
  const out = mkdtempSync(join(temp, "bad-package-"));
  const target = { version: main.version, channel: main.channel, commit: main.commit, platform: first };
  expect(() => packTree(root, out, { ...target, version: dev.version })).toThrow("package identity mismatch");
  const sidecar = join(root, "dist/sidecars/whatsapp/darwin-arm64/ravi-whatsapp-sidecar");
  writeFileSync(sidecar, Buffer.alloc(128));
  expect(() => packTree(root, out, target)).toThrow("invalid sidecar platform");
  expect(readdirSync(out)).toEqual([]);
});

function verificationDirs() {
  return readdirSync(temp).filter((name) => name.startsWith(".ravi-verify-"));
}

// Only the verifier runs in this child. Its second policy lookup is a deterministic
// barrier after the first platform passed verification, before normal cleanup.
function startVerifier(f: ReturnType<typeof ready>, mode: "interrupt" | "wait") {
  const script = join(temp, "verifier.ts");
  const verifier = join(import.meta.dir, "../../../scripts/pack-github-release.ts");
  writeFileSync(
    script,
    `
    import { existsSync, writeFileSync } from "node:fs";
    import { verifyMatrix } from ${JSON.stringify(verifier)};
    const pins = ${JSON.stringify(f.pins)};
    const d = ${JSON.stringify(f.descriptor)};
    let calls = 0;
    const verified = verifyMatrix(${JSON.stringify(f.out)}, d.branch, d.commit, d.version, platform => {
      if (++calls === 2) {
        writeFileSync("ready", "verified one", { flag: "wx" });
        if (${JSON.stringify(mode)} === "interrupt") process.exit(73);
        const deadline = Date.now() + 10000;
        while (!existsSync("resume")) {
          if (Date.now() > deadline) process.exit(74);
          Bun.sleepSync(10);
        }
      }
      return { repository: d.repository, heads: { [d.channel]: d.version },
        releases: pins.filter(p => p.platform === platform) };
    });
    if (verified.assets.length !== 8 || calls !== 4) process.exit(75);
  `,
    { flag: "wx" },
  );
  return spawn([process.execPath, "--no-install", "--no-env-file", "--config=/dev/null", script], {
    cwd: temp,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "inherit",
    env: {
      HOME: temp,
      TMPDIR: temp,
      PATH: temp,
      BUN_CONFIG_INSTALL_AUTO: "disable",
      BUN_INSTALL_CACHE_DIR: join(temp, "cache"),
    },
  });
}

test("M2 abrupt verifier exit leaves only private scratch and a retry authenticates the same eight assets", async () => {
  const f = ready();
  const before = readdirSync(f.out).sort();
  const child = startVerifier(f, "interrupt");
  expect(await child.exited).toBe(73);
  expect(readFileSync(join(temp, "ready"), "utf8")).toBe("verified one");
  const left = verificationDirs();
  expect(left).toHaveLength(1);
  expect(readdirSync(f.out).sort()).toEqual(before);
  expect(f.publish()).toBe("published");
  expect(f.publish()).toBe("unchanged");
  expect(f.publisher.assets(main.tag).size).toBe(8);
  expect(verificationDirs()).toEqual(left);
});

test("M2 concurrent verifier remains intact while another validates a read-only asset directory", async () => {
  const f = ready(new MemoryPublisher(), dev);
  chmodSync(f.out, 0o500);
  const child = startVerifier(f, "wait");
  try {
    const deadline = Date.now() + 5000;
    while (!existsSync(join(temp, "ready")) && child.exitCode === null && Date.now() < deadline) await sleep(10);
    expect(existsSync(join(temp, "ready"))).toBe(true);
    expect(child.exitCode).toBeNull();
    const dirs = verificationDirs();
    expect(dirs).toHaveLength(1);
    const active = join(temp, dirs[0]);
    const identity = lstatSync(active).ino;
    expect(f.publisher.plan(f.out, dev, f.pins, expires, now)).toEqual(f.catalogs);
    expect(f.publish()).toBe("published");
    expect(f.publisher.assets(dev.tag).size).toBe(8);
    expect(readdirSync(f.out)).toHaveLength(8);
    expect(verificationDirs()).toEqual(dirs);
    expect(lstatSync(active).ino).toBe(identity);
    expect(child.exitCode).toBeNull();
  } finally {
    writeFileSync(join(temp, "resume"), "go", { flag: "wx" });
    await child.exited;
    chmodSync(f.out, 0o700);
  }
  expect(child.exitCode).toBe(0);
  expect(verificationDirs()).toEqual([]);
});

test("M2 legacy residue blocks in place; repack trusted roots into fresh output under the original approval", () => {
  const f = ready();
  const old = mkdtempSync(join(f.out, ".verify-"));
  mkdirSync(join(old, "package"));
  const partial = join(old, "package", "partial");
  writeFileSync(partial, "possibly live", { flag: "wx" });
  const id = lstatSync(old).ino;
  const reason = "legacy verification directory may be active";
  expect(() => f.publisher.plan(f.out, main, f.pins, expires, now)).toThrow(reason);
  expect(() => f.publish()).toThrow(reason);
  expect(f.publisher.head("latest")).toBeUndefined();
  expect(verificationDirs()).toEqual([]);
  const fresh = mkdtempSync(join(temp, "retry-"));
  expect(packMatrix(main, f.roots, fresh)).toEqual(f.pins);
  expect(f.publisher.publish(fresh, main, f.anchors, f.signed, now)).toBe("published");
  expect(() => f.publish()).toThrow(reason);
  expect(lstatSync(old).ino).toBe(id);
  expect(readFileSync(partial, "utf8")).toBe("possibly live");
  expect(readdirSync(f.out)).toHaveLength(9);
});

test("M2 symlinks mimicking private workspaces never grant access or trigger cleanup", () => {
  const f = ready();
  const target = mkdtempSync(join(temp, "foreign-"));
  writeFileSync(join(target, "sentinel"), "untouched", { flag: "wx" });
  for (const name of [".verify-ABC123", ".pack-ABC123", ".ravi-verify-ABC123"]) {
    const link = join(f.out, name);
    symlinkSync(target, link);
    expect(() => f.publish()).toThrow("unexpected asset set");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(target, "sentinel"), "utf8")).toBe("untouched");
    rmSync(link);
  }
  expect(f.publisher.head("latest")).toBeUndefined();
  expect(verificationDirs()).toEqual([]);
});

test("M2 arbitrary extras and fake stage contents fail closed, including beside a legacy directory", () => {
  const f = ready();
  const legacy = mkdtempSync(join(f.out, ".verify-"));
  for (const name of [".verify-ABC123", ".pack-ABC123", "foreign.bin"]) {
    const extra = join(f.out, name);
    writeFileSync(extra, "foreign", { flag: "wx" });
    expect(() => f.publish()).toThrow("unexpected asset set");
    expect(readFileSync(extra, "utf8")).toBe("foreign");
    rmSync(extra);
  }
  const stage = mkdtempSync(join(f.out, ".pack-"));
  writeFileSync(join(stage, "unexpected"), "foreign", { flag: "wx" });
  expect(() => f.publish()).toThrow("unexpected asset set");
  expect(existsSync(legacy)).toBe(true);
  expect(f.publisher.assets(main.tag).size).toBe(0);
  expect(verificationDirs()).toEqual([]);
});

test("checkout uses the approved SHA and monotonicity is per channel", () => {
  expect(planCheckout(source)).toMatchObject({ ref: source.approvedSha, branch: "main", prerelease: false });
  expect(planCheckout({ ...source, branch: "dev" })).toMatchObject({ ref: source.approvedSha, prerelease: true });
  expect(() => planCheckout({ ...source, approvedSha: "0".repeat(40) })).toThrow("unapproved source");
  const latest = ready(new MemoryPublisher(), describeRelease({ ...source, version: "3.261220.10" }));
  latest.publish();
  expect(() => ready(latest.publisher, describeRelease({ ...source, version: "3.261220.9" }), latest.signer)).toThrow(
    "channel version regression",
  );
  const other = ready(latest.publisher, dev, latest.signer);
  other.publish();
  expect(latest.publisher.head("latest")?.version).toBe("3.261220.10");
  expect(latest.publisher.head("next")?.version).toBe(dev.version);
});
