import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authenticateCatalog,
  digest,
  installCatalog,
  REPOSITORY,
  trustFileNames,
  type Anchor,
  type Platform,
} from "./artifact.js";

const platform: Platform = "linux-x64-gnu";
const names = trustFileNames(platform);
const commit = "a".repeat(40);
const pin = (n: number) => ({
  channel: "next" as const,
  version: `3.261221.${n}`,
  commit,
  platform,
  sha256: n.toString(16).padStart(64, "0"),
});

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ type: "spki", format: "der" });
  return { hex: Buffer.from(der.subarray(der.length - 32)).toString("hex"), privateKey };
}

// Catalog of generation `epoch` that authorizes versions 1..epoch, head = epoch.
function catalog(key: KeyObject, epoch: number, expiresAt = 10_000) {
  const releases = Array.from({ length: epoch }, (_, i) => pin(i + 1));
  const payload = JSON.stringify({
    repository: REPOSITORY,
    heads: { next: `3.261221.${epoch}` },
    releases,
    epoch,
    expiresAt,
  });
  return { payload, signature: sign(null, Buffer.from(payload), key).toString("hex") };
}

let home: string;
const write = (name: string, value: unknown) => writeFileSync(join(home, name), JSON.stringify(value), { mode: 0o600 });
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ravi-anchor-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("key trust anchor (public key + generation floor, no catalog hash)", () => {
  it("accepts B and then C signed by the same key without touching the anchor", () => {
    const k = keypair();
    const anchor: Anchor = { publicKey: k.hex, epoch: 1 };
    write(names.anchor, anchor);
    const before = readFileSync(join(home, names.anchor), "utf8");
    expect(installCatalog(catalog(k.privateKey, 1), platform, 50, home).changed).toBe(true);
    const c = installCatalog(catalog(k.privateKey, 2), platform, 50, home);
    expect(c.changed).toBe(true);
    expect(c.catalog.heads.next).toBe("3.261221.2");
    expect(readFileSync(join(home, names.anchor), "utf8")).toBe(before);
    expect(
      authenticateCatalog(anchor, JSON.parse(readFileSync(join(home, names.catalog), "utf8")), platform, 50).epoch,
    ).toBe(2);
  });

  it("refuses an older generation than the installed catalog, and one below the anchor floor", () => {
    const k = keypair();
    write(names.anchor, { publicKey: k.hex, epoch: 1 });
    installCatalog(catalog(k.privateKey, 3), platform, 50, home);
    expect(() => installCatalog(catalog(k.privateKey, 2), platform, 50, home)).toThrow("older than the installed");
    expect(() => authenticateCatalog({ publicKey: k.hex, epoch: 3 }, catalog(k.privateKey, 2), platform, 50)).toThrow(
      "epoch mismatch",
    );
  });

  it("refuses a different catalog under the same generation", () => {
    const k = keypair();
    write(names.anchor, { publicKey: k.hex, epoch: 1 });
    installCatalog(catalog(k.privateKey, 2), platform, 50, home);
    expect(installCatalog(catalog(k.privateKey, 2), platform, 50, home).changed).toBe(false);
    expect(() => installCatalog(catalog(k.privateKey, 2, 20_000), platform, 50, home)).toThrow("same generation");
  });

  it("refuses a catalog signed by another key", () => {
    const k = keypair();
    const other = keypair();
    write(names.anchor, { publicKey: k.hex, epoch: 1 });
    expect(() => installCatalog(catalog(other.privateKey, 1), platform, 50, home)).toThrow("signature invalid");
  });

  it("refuses an expired catalog", () => {
    const k = keypair();
    write(names.anchor, { publicKey: k.hex, epoch: 1 });
    expect(() => installCatalog(catalog(k.privateKey, 1, 100), platform, 150, home)).toThrow("expired");
  });

  it("keeps the pinned anchor exact and refuses to install catalogs under it", () => {
    const k = keypair();
    const one = catalog(k.privateKey, 1);
    const pinned: Anchor = { publicKey: k.hex, epoch: 1, catalogSha256: digest(Buffer.from(one.payload)) };
    expect(authenticateCatalog(pinned, one, platform, 50).epoch).toBe(1);
    expect(() => authenticateCatalog(pinned, catalog(k.privateKey, 2), platform, 50)).toThrow("not pinned");
    write(names.anchor, pinned);
    expect(() => installCatalog(one, platform, 50, home)).toThrow("pinned trust anchor");
  });

  it("refuses malformed anchors", () => {
    const k = keypair();
    for (const bad of [
      { publicKey: k.hex, epoch: 0 },
      { publicKey: "x", epoch: 1 },
      { publicKey: k.hex, epoch: 1, extra: 1 },
    ]) {
      expect(() => authenticateCatalog(bad as Anchor, catalog(k.privateKey, 1), platform, 50)).toThrow(
        "invalid trust anchor",
      );
    }
  });
});
