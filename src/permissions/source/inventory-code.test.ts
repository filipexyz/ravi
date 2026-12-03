import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scanPermissionCode } from "./inventory-code.js";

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
