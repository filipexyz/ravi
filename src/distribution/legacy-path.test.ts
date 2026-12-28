import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  legacyPathLink,
  managedLauncher,
  recordLegacyPath,
  relinkRecordedPath,
  relinkToManaged,
  requireRecordedPathEligible,
  restoreLegacyPath,
  settleFirstHopPath,
  swap,
} from "./legacy-path.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function world() {
  const root = mkdtempSync(join(tmpdir(), "ravi-legacy-path-"));
  dirs.push(root);
  const pkg = join(root, "global/node_modules/ravi.bot/bin");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "ravi"), "#!/usr/bin/env bash\n");
  const bin = join(root, "bin");
  mkdirSync(bin);
  const link = join(bin, "ravi");
  symlinkSync("../global/node_modules/ravi.bot/bin/ravi", link);
  const state = join(root, ".ravi");
  mkdirSync(join(state, "distribution/current/bin"), { recursive: true });
  writeFileSync(managedLauncher(state), "#!/usr/bin/env bash\n");
  return { root, link, state, which: () => link };
}

test("finds the PATH link into a global legacy package and swaps only that link", () => {
  const { link, state, which } = world();
  const found = legacyPathLink(which)!;
  expect(found.target).toBe("../global/node_modules/ravi.bot/bin/ravi");
  relinkToManaged(state, found);
  expect(readlinkSync(link)).toBe(managedLauncher(state));
  relinkToManaged(state, found);
  expect(readlinkSync(link)).toBe(managedLauncher(state));
  expect(restoreLegacyPath(state)).toBe("restored");
  expect(readlinkSync(link)).toBe("../global/node_modules/ravi.bot/bin/ravi");
  expect(existsSync(join(state, "distribution/legacy-path.json"))).toBe(false);
  expect(restoreLegacyPath(state)).toBe("absent");
});

test("leaves alone a ravi that is not a link into a global legacy package", () => {
  const { root } = world();
  const plain = join(root, "plain-ravi");
  writeFileSync(plain, "#!/usr/bin/env bash\n");
  expect(legacyPathLink(() => plain)).toBeNull();
  const other = join(root, "other-ravi");
  symlinkSync(plain, other);
  expect(legacyPathLink(() => other)).toBeNull();
  expect(legacyPathLink(() => null)).toBeNull();
});

test("a link the user changed after the hop is not overwritten on the return", () => {
  const { root, link, state, which } = world();
  relinkToManaged(state, legacyPathLink(which)!);
  rmSync(link);
  symlinkSync(join(root, "elsewhere"), link);
  expect(restoreLegacyPath(state)).toBe("changed");
  expect(readlinkSync(link)).toBe(join(root, "elsewhere"));
});

test("the link swap never removes or reuses a temporary name someone else created", () => {
  const dir = mkdtempSync(join(tmpdir(), "ravi-legacy-swap-"));
  try {
    const link = join(dir, "ravi");
    symlinkSync("/old/target", link);
    // A planted name with the first suffix: left alone, the next random name is used.
    writeFileSync(join(dir, ".ravi-link-planted"), "not ours");
    const names = ["planted", "fresh"];
    swap(link, "/new/target", () => names.shift()!);
    expect(readlinkSync(link)).toBe("/new/target");
    expect(lstatSync(join(dir, ".ravi-link-planted")).isFile()).toBe(true);
    expect(existsSync(join(dir, ".ravi-link-fresh"))).toBe(false);
    // Only planted names, every time: it gives up without touching the link.
    expect(() => swap(link, "/other", () => "planted")).toThrow("could not prepare");
    expect(readlinkSync(link)).toBe("/new/target");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B5: the link is recorded before the hop and moved by the supervisor; the return compensates", () => {
  const { root, link, state, which } = world();
  const pkg = join(root, "global/node_modules/ravi.bot");
  recordLegacyPath(state, legacyPathLink(which)!);
  // Before A stops: this A's package, a writable directory.
  expect(() => requireRecordedPathEligible(state, pkg)).not.toThrow();
  // Nothing moved yet: a hop that fails before activation restores nothing and drops the record.
  expect(readlinkSync(link)).toBe("../global/node_modules/ravi.bot/bin/ravi");
  // B active, before the journal closes: moved. A supervisor killed right after leaves it moved,
  // and the return (recovery) moves it back.
  expect(relinkRecordedPath(state)).toBe("relinked");
  expect(readlinkSync(link)).toBe(managedLauncher(state));
  expect(relinkRecordedPath(state)).toBe("relinked");
  expect(restoreLegacyPath(state)).toBe("restored");
  expect(readlinkSync(link)).toBe("../global/node_modules/ravi.bot/bin/ravi");
});

test("B5: a link into another installation (a second prefix, a project's .bin) is refused before A stops", () => {
  const { root, link, state, which } = world();
  recordLegacyPath(state, legacyPathLink(which)!);
  const other = join(root, "other/node_modules/ravi.bot");
  mkdirSync(join(other, "bin"), { recursive: true });
  writeFileSync(join(other, "bin/ravi"), "#!/usr/bin/env bash\n");
  expect(() => requireRecordedPathEligible(state, other)).toThrow("belongs to another installation");
  expect(readlinkSync(link)).toBe("../global/node_modules/ravi.bot/bin/ravi");
});

test("B5: a directory the user cannot write is refused before A stops (EACCES)", () => {
  const { root, link, state, which } = world();
  recordLegacyPath(state, legacyPathLink(which)!);
  chmodSync(join(root, "bin"), 0o555);
  try {
    expect(() => requireRecordedPathEligible(state, join(root, "global/node_modules/ravi.bot"))).toThrow(
      "no write permission",
    );
  } finally {
    chmodSync(join(root, "bin"), 0o755);
  }
  expect(readlinkSync(link)).toBe("../global/node_modules/ravi.bot/bin/ravi");
});

test("B5: a link changed concurrently (after the record) is never overwritten", () => {
  const { root, link, state, which } = world();
  recordLegacyPath(state, legacyPathLink(which)!);
  rmSync(link);
  symlinkSync(join(root, "theirs"), link);
  expect(() => requireRecordedPathEligible(state, join(root, "global/node_modules/ravi.bot"))).toThrow("changed");
  expect(relinkRecordedPath(state)).toBe("changed");
  expect(readlinkSync(link)).toBe(join(root, "theirs"));
});

test("B5: a failed move (ENOSPC, EACCES) is reported as not settled, with its reason; a changed link is the operator's", () => {
  const { state } = world();
  const nospace = settleFirstHopPath(state, () => {
    throw new Error("could not prepare /bin/ravi", { cause: new Error("ENOSPC: no space left on device") });
  });
  expect(nospace).toEqual({ ok: false, reason: "ENOSPC: no space left on device" });
  expect(settleFirstHopPath(state, () => "changed")).toEqual({ ok: true, outcome: "changed" });
});
