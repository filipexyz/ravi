import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PERMISSION_CODE_COUNT_METHOD, scanPermissionCode } from "./inventory-code.js";

let root: string;

function put(rel: string, body: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, body);
}

describe("scanPermissionCode", () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ravi-perm-code-inventory-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("counts the lines that match each family, per file, and sorts the biggest first", () => {
    put("src/a.ts", "canWithCapabilities(x)\nconst y = 1\nisWithheldByDeny(z)\ncanWithCapabilityContext(c)\n");
    put("src/b.ts", "import x from './contact-chat-grants.js'\nconst t = 'permission-owner'\nuserOverlay\n");
    put(
      "src/deep/c.ts",
      "canWithCapabilities(a); canWithCapabilities(b)\nruntimePermissions\nactorBreakGlassWithheld\n",
    );
    const inv = scanPermissionCode(root);
    const family = (id: string) => inv.families.find((f) => f.id === id)!;

    expect(inv.scannedFiles).toBe(3);
    expect(family("capability-evaluation")).toMatchObject({ files: 2, lines: 4 });
    expect(family("capability-evaluation").byFile[0]).toEqual({ file: "src/a.ts", lines: 3 });
    expect(family("chat-grants")).toMatchObject({ files: 1, lines: 1 });
    expect(family("owner-admin-tags")).toMatchObject({ files: 1, lines: 1 });
    expect(family("agent-ceiling")).toMatchObject({ files: 1, lines: 1 });
    expect(family("turn-marks")).toMatchObject({ files: 2, lines: 2 });
  });

  it("counts the raw mode and the raw capability narrowing of a turn too, not only the five marks", () => {
    put("src/mode.ts", "const g = m?.actorAuthorizationMode === 'user-overlay'\n");
    put("src/narrow.ts", "const n = m.turnCapabilityCount > 0 || m.turnCapabilities.length\n");
    const inv = scanPermissionCode(root);
    expect(inv.families.find((f) => f.id === "turn-marks")).toMatchObject({ files: 2, lines: 2 });
  });

  it("does not count asking the source whether a turn is held: only the raw names of the marks", () => {
    put(
      "src/asks.ts",
      "isTurnHeldBelowAgent(ctx)\nisActorBreakGlassLimitedContext(ctx)\nisRelayHeldBelowAgent(meta)\n",
    );
    put("src/reads.ts", "ctx.metadata?.relayNarrowing\nctx.metadata?.ownerAuthority\n");
    const inv = scanPermissionCode(root);
    expect(inv.families.find((f) => f.id === "turn-marks")).toMatchObject({ files: 1, lines: 2 });
  });

  it("leaves out tests, test helpers, declarations and the permission source itself", () => {
    put("src/real.ts", "canWithCapabilities(x)\n");
    put("src/real.test.ts", "canWithCapabilities(x)\n");
    put("src/test/helper.ts", "canWithCapabilities(x)\n");
    put("src/types.d.ts", "canWithCapabilities(x)\n");
    put("src/permissions/source/local.ts", "canWithCapabilities(x)\n");
    put("node_modules/pkg/src/x.ts", "canWithCapabilities(x)\n");
    put("src/note.md", "canWithCapabilities(x)\n");
    const inv = scanPermissionCode(root);
    expect(inv.scannedFiles).toBe(1);
    expect(inv.families.find((f) => f.id === "capability-evaluation")!.byFile).toEqual([
      { file: "src/real.ts", lines: 1 },
    ]);
  });

  it("never follows a symlink: a loop does not hang the scan and a link out of the tree is not read", () => {
    const outside = mkdtempSync(join(tmpdir(), "ravi-perm-code-outside-"));
    try {
      writeFileSync(join(outside, "secret.ts"), "canWithCapabilities(x)\n");
      put("src/real.ts", "canWithCapabilities(x)\n");
      symlinkSync(root, join(root, "src", "loop"));
      symlinkSync(outside, join(root, "src", "escape"));
      symlinkSync(join(outside, "secret.ts"), join(root, "src", "linked.ts"));
      const inv = scanPermissionCode(root);
      expect(inv.scannedFiles).toBe(1);
      expect(inv.families.find((f) => f.id === "capability-evaluation")!.byFile).toEqual([
        { file: "src/real.ts", lines: 1 },
      ]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("refuses a tree with more entries than a checkout can have, before reading it", () => {
    for (let i = 0; i < 6; i++) put(`src/f${i}.ts`, "canWithCapabilities(x)\n");
    expect(() => scanPermissionCode(root, { maxEntries: 3 })).toThrow("not a Ravi checkout");
  });

  it("says what a line is in the counts", () => {
    put("src/a.ts", "x\n");
    expect(scanPermissionCode(root).method).toBe(PERMISSION_CODE_COUNT_METHOD);
    expect(PERMISSION_CODE_COUNT_METHOD).toContain("imports");
  });

  it("raises when the tree has no src/ instead of reporting zero", () => {
    expect(() => scanPermissionCode(root)).toThrow();
  });

  it("scans this very repository: production files only, and the permission source is not counted", () => {
    const repo = join(import.meta.dir, "..", "..", "..");
    const inv = scanPermissionCode(repo);
    expect(inv.scannedFiles).toBeGreaterThan(500);
    for (const family of inv.families) {
      expect(family.lines).toBeGreaterThan(0);
      expect(family.byFile.some((row) => row.file.startsWith("src/permissions/source/"))).toBe(false);
      expect(family.byFile.some((row) => row.file.endsWith(".test.ts"))).toBe(false);
    }
  });
});
