/**
 * A named pipe must never park the daemon.
 *
 * Under Bun `realpathSync` (and a plain `open`) BLOCK the process on a FIFO. Every probe here runs
 * in a CHILD process with a hard timeout, so a regression fails this test in seconds instead of
 * freezing the test runner (or the shard) forever.
 */

import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

setDefaultTimeout(20_000);

const ROOT = join(import.meta.dir, "..", "..");
const CHILD_TIMEOUT_MS = 3000;

let dir: string;
let fifo: string;
let linkToFifo: string;
let regular: string;

function mkfifo(path: string): void {
  const result = spawnSync("mkfifo", [path]);
  if (result.status !== 0) throw new Error(`mkfifo failed: ${String(result.stderr)}`);
}

/** Run a script in a child `bun`; `blocked` is true when it did not finish in time. */
function probe(
  script: string,
  extraEnv: Record<string, string> = {},
): { blocked: boolean; stdout: string; stderr: string } {
  const result = spawnSync("bun", ["-e", script], {
    cwd: ROOT,
    timeout: CHILD_TIMEOUT_MS,
    killSignal: "SIGKILL",
    env: { ...process.env, FIFO: fifo, LINK: linkToFifo, REGULAR: regular, DIR: dir, ...extraEnv },
  });
  return {
    blocked: result.status === null || result.signal === "SIGKILL" || Boolean(result.error),
    stdout: result.stdout.toString().trim(),
    stderr: result.stderr.toString().trim(),
  };
}

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "ravi-fifo-")));
  fifo = join(dir, "pipe");
  linkToFifo = join(dir, "link-to-pipe");
  regular = join(dir, "regular.txt");
  mkfifo(fifo);
  symlinkSync(fifo, linkToFifo);
  writeFileSync(regular, "hello");
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("safeRealpathSync", () => {
  it("returns a FIFO path without blocking (the plain realpath parks the process)", () => {
    const control = probe(`import { realpathSync } from "node:fs"; console.log(realpathSync(process.env.FIFO))`);
    // The premise holds under macOS (where the daemon runs); the Linux CI runner's realpath does not park on a pipe, so the
    // control is only recorded there. The assertion that matters is on the safe helper below.
    if (process.platform === "darwin") expect(control.blocked).toBe(true);
    const result = probe(
      `import { safeRealpathSync } from "./src/fs/safe-realpath.ts"; console.log(safeRealpathSync(process.env.FIFO))`,
    );
    expect(result.blocked).toBe(false);
    expect(result.stdout).toBe(fifo);
  });

  it("resolves a RELATIVE link target from the real directory, not the lexical one (security: ~/.aws/credentials escape)", async () => {
    const { safeRealpathSync, safeRealpath } = await import("./safe-realpath.js");
    // physical: dir/a/b/c/f -> ../../secret  == dir/a/secret
    mkdirSync(join(dir, "a", "b", "c"), { recursive: true });
    mkdirSync(join(dir, "q1", "q2", "q3", "q4"), { recursive: true });
    writeFileSync(join(dir, "a", "secret"), "REAL");
    // a decoy where the LEXICAL reading would land: dir/q1/q2/secret
    writeFileSync(join(dir, "q1", "q2", "secret"), "DECOY");
    symlinkSync(join(dir, "a", "b", "c"), join(dir, "q1", "q2", "q3", "q4", "e"));
    symlinkSync("../../secret", join(dir, "a", "b", "c", "f"));
    const viaDirLink = join(dir, "q1", "q2", "q3", "q4", "e", "f");
    const expected = realpathSync(viaDirLink);
    expect(expected).toBe(join(realpathSync(dir), "a", "secret"));
    expect(safeRealpathSync(viaDirLink)).toBe(expected);
    expect(await safeRealpath(viaDirLink)).toBe(expected);
  });

  it("walks a '..' after a directory-symlink inside a link target physically, like realpathSync", async () => {
    const { safeRealpathSync, safeRealpath } = await import("./safe-realpath.js");
    mkdirSync(join(dir, "real1", "inner"), { recursive: true });
    writeFileSync(join(dir, "real1", "marker"), "M");
    symlinkSync(join(dir, "real1", "inner"), join(dir, "dl"));
    const chain = join(dir, "chain");
    symlinkSync("dl/../marker", chain); // OS: dl -> real1/inner, '..' -> real1, so real1/marker
    const expected = realpathSync(chain);
    expect(expected).toBe(join(realpathSync(dir), "real1", "marker"));
    expect(safeRealpathSync(chain)).toBe(expected);
    expect(await safeRealpath(chain)).toBe(expected);
  });

  it("walks a '..' in the INPUT path after a directory-symlink physically (the shell and open do; the native call folds it textually)", async () => {
    const { safeRealpathSync, safeRealpath } = await import("./safe-realpath.js");
    mkdirSync(join(dir, "in1", "deep"), { recursive: true });
    writeFileSync(join(dir, "in1", "wanted"), "W");
    symlinkSync(join(dir, "in1", "deep"), join(dir, "inlink"));
    const viaDotDot = `${dir}/inlink/../wanted`; // not path.join: that folds the ".." textually
    const expected = join(realpathSync(dir), "in1", "wanted");
    expect(safeRealpathSync(viaDotDot)).toBe(expected);
    expect(await safeRealpath(viaDotDot)).toBe(expected);
  });

  it("fails with ENOTDIR when a '..' in a link target follows a regular file", async () => {
    const { safeRealpathSync, safeRealpath } = await import("./safe-realpath.js");
    writeFileSync(join(dir, "plain"), "P");
    writeFileSync(join(dir, "wanted2"), "W");
    symlinkSync("plain/../wanted2", join(dir, "bad-target"));
    expect(() => safeRealpathSync(join(dir, "bad-target"))).toThrow(/ENOTDIR/);
    await expect(safeRealpath(join(dir, "bad-target"))).rejects.toThrow(/ENOTDIR/);
  });

  it("fails with ENOTDIR for 'plain/.' and 'plain/' in a link target too", async () => {
    const { safeRealpathSync, safeRealpath } = await import("./safe-realpath.js");
    writeFileSync(join(dir, "plain3"), "P");
    symlinkSync("plain3/.", join(dir, "dot-target"));
    symlinkSync("plain3/", join(dir, "slash-target"));
    for (const name of ["dot-target", "slash-target"]) {
      expect(() => safeRealpathSync(join(dir, name))).toThrow(/ENOTDIR/);
      await expect(safeRealpath(join(dir, name))).rejects.toThrow(/ENOTDIR/);
    }
  });

  it("differential: agrees with the native realpath on everything that is not a pipe (case, links, '.', trailing slash, missing parts, NFC/NFD)", async () => {
    const { safeRealpathSync, safeRealpath } = await import("./safe-realpath.js");
    const root = join(dir, "Diff");
    mkdirSync(join(root, "MixedCase", "Inner"), { recursive: true });
    mkdirSync(join(root, "a", "b", "c"), { recursive: true });
    mkdirSync(join(root, "q1", "q2", "q3", "q4"), { recursive: true });
    writeFileSync(join(root, "MixedCase", "Inner", "CaseFile.TXT"), "C");
    writeFileSync(join(root, "a", "secret"), "S");
    writeFileSync(join(root, "plain"), "P");
    writeFileSync(join(root, "caf\u0065\u0301.txt"), "N"); // stored decomposed (NFD)
    symlinkSync(join(root, "a", "b", "c"), join(root, "q1", "q2", "q3", "q4", "e"));
    symlinkSync("../../secret", join(root, "a", "b", "c", "f"));
    symlinkSync("MixedCase/Inner", join(root, "rel-dirlink"));
    symlinkSync(join(root, "MixedCase"), join(root, "abs-dirlink"));
    symlinkSync("plain", join(root, "to-plain"));
    symlinkSync("to-plain", join(root, "chain"));
    const corpus = [
      root,
      `${root}/`,
      `${root}/MixedCase/Inner/CaseFile.TXT`,
      `${root}/mixedcase/inner/casefile.txt`,
      `${root}/MIXEDCASE/INNER/CASEFILE.TXT`,
      root.toUpperCase(),
      root.toLowerCase(),
      `${root}/rel-dirlink/CaseFile.TXT`,
      `${root}/REL-DIRLINK/casefile.txt`,
      `${root}/abs-dirlink/Inner`,
      `${root}/q1/q2/q3/q4/e/f`,
      `${root}/q1/q2/q3/q4/e`,
      `${root}/chain`,
      `${root}/to-plain`,
      `${root}/./plain`,
      `${root}/MixedCase/../plain`,
      `${root}/MixedCase/Inner/..`,
      `${root}/plain/`,
      `${root}/plain/x`,
      `${root}/missing`,
      `${root}/MixedCase/missing/file`,
      `${root}/caf\u00e9.txt`, // queried composed (NFC)
      `${root}/caf\u0065\u0301.txt`,
      relative(process.cwd(), join(root, "MixedCase", "Inner", "CaseFile.TXT")),
    ];
    const outcome = (run: () => string): string => {
      try {
        return `ok:${run()}`;
      } catch (error) {
        return `err:${(error as NodeJS.ErrnoException).code ?? "?"}`;
      }
    };
    // Not in the corpus on purpose: `plain/.` — the native call folds the '.' textually and answers `plain`, the kernel (open) answers
    // ENOTDIR; the walk follows the kernel (covered by the link-target test above).
    const divergences: string[] = [];
    for (const path of corpus) {
      const expected = outcome(() => realpathSync.native(path));
      const sync = outcome(() => safeRealpathSync(path));
      let asyncOutcome: string;
      try {
        asyncOutcome = `ok:${await safeRealpath(path)}`;
      } catch (error) {
        asyncOutcome = `err:${(error as NodeJS.ErrnoException).code ?? "?"}`;
      }
      if (sync !== expected) divergences.push(`sync ${path}\n  native: ${expected}\n  safe:   ${sync}`);
      if (asyncOutcome !== expected)
        divergences.push(`async ${path}\n  native: ${expected}\n  safe:   ${asyncOutcome}`);
    }
    expect(divergences).toEqual([]);
  });

  it("a link that points through itself ends in ELOOP, not in a stack overflow", async () => {
    const { safeRealpathSync } = await import("./safe-realpath.js");
    symlinkSync("selfloop/../x", join(dir, "selfloop"));
    let code: string | undefined;
    try {
      safeRealpathSync(join(dir, "selfloop"));
    } catch (error) {
      code = (error as NodeJS.ErrnoException).code;
    }
    expect(code).toBe("ELOOP");
  });

  it("follows a symlink to a FIFO by hand and returns the FIFO, not a hang", () => {
    const result = probe(
      `import { safeRealpathSync } from "./src/fs/safe-realpath.ts"; console.log(safeRealpathSync(process.env.LINK))`,
    );
    expect(result.blocked).toBe(false);
    expect(result.stdout).toBe(fifo);
  });

  it("resolves regular files, directories and symlinks like realpathSync", async () => {
    const { safeRealpathSync } = await import("./safe-realpath.js");
    const link = join(dir, "link-to-regular");
    symlinkSync(regular, link);
    expect(safeRealpathSync(regular)).toBe(realpathSync(regular));
    expect(safeRealpathSync(link)).toBe(realpathSync(regular));
    expect(safeRealpathSync(dir)).toBe(realpathSync(dir));
    expect(safeRealpathSync(join(dir, "."))).toBe(realpathSync.native(dir));
  });

  it("throws ENOENT for a missing path and ELOOP for a symlink cycle", async () => {
    const { safeRealpathSync } = await import("./safe-realpath.js");
    expect(() => safeRealpathSync(join(dir, "missing"))).toThrow(/ENOENT/);
    const a = join(dir, "loop-a");
    const b = join(dir, "loop-b");
    symlinkSync(b, a);
    symlinkSync(a, b);
    let code: string | undefined;
    try {
      safeRealpathSync(a);
    } catch (error) {
      code = (error as NodeJS.ErrnoException).code;
    }
    expect(code).toBe("ELOOP");
  });
});

describe("readRegularFileSync and assertRegularFile", () => {
  it("refuses a FIFO with NOT_A_REGULAR_FILE instead of parking on open", () => {
    const result = probe(`
      import { readRegularFileSync } from "./src/fs/safe-realpath.ts";
      try { readRegularFileSync(process.env.FIFO, "utf8"); console.log("READ"); }
      catch (error) { console.log(error.code); }
    `);
    expect(result.blocked).toBe(false);
    expect(result.stdout).toBe("NOT_A_REGULAR_FILE");
  });

  it("refuses a FIFO swapped in after the path was checked (the descriptor is what is judged)", () => {
    const swapped = join(dir, "swapped");
    writeFileSync(swapped, "now a regular file");
    process.env.SWAPPED = swapped;
    const first = probe(`
      import { assertRegularFile } from "./src/fs/safe-realpath.ts";
      assertRegularFile(process.env.SWAPPED); console.log("CHECKED");
    `);
    expect(first.stdout).toBe("CHECKED");
    rmSync(swapped);
    mkfifo(swapped);
    const second = probe(`
      import { readRegularFileSync } from "./src/fs/safe-realpath.ts";
      try { readRegularFileSync(process.env.SWAPPED); console.log("READ"); }
      catch (error) { console.log(error.code); }
    `);
    expect(second.blocked).toBe(false);
    expect(second.stdout).toBe("NOT_A_REGULAR_FILE");
  });

  it("judges the OPEN descriptor on its own: openRegularFileSync refuses a FIFO without the stat pre-check (kills 'no fstat')", () => {
    const result = probe(`
      import { closeSync } from "node:fs";
      import { openRegularFileSync } from "./src/fs/safe-realpath.ts";
      try { closeSync(openRegularFileSync(process.env.FIFO)); console.log("OPENED"); }
      catch (error) { console.log(error.code); }
    `);
    expect(result.blocked).toBe(false);
    expect(result.stdout).toBe("NOT_A_REGULAR_FILE");
  });

  it("openRegularFileSync returns a readable descriptor for a regular file and refuses a directory", async () => {
    const { openRegularFileSync } = await import("./safe-realpath.js");
    const fd = openRegularFileSync(regular);
    expect(readFileSync(fd, "utf8")).toBe("hello");
    closeSync(fd);
    expect(() => openRegularFileSync(dir)).toThrow(/not a regular file/);
  });

  it("refuses a socket by stat BEFORE opening it: NOT_A_REGULAR_FILE, not the open error (kills 'no stat pre-check')", async () => {
    const sockPath = join(dir, "sock");
    const server = createServer();
    await new Promise<void>((resolveListen) => server.listen(sockPath, resolveListen));
    try {
      const result = probe(
        `
        import { readRegularFileSync } from "./src/fs/safe-realpath.ts";
        try { readRegularFileSync(process.env.SOCK); console.log("READ"); }
        catch (error) { console.log(error.code); }
      `,
        { SOCK: sockPath },
      );
      expect(result.blocked).toBe(false);
      expect(result.stdout).toBe("NOT_A_REGULAR_FILE");
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it("reads a regular file, with or without an encoding", async () => {
    const { readRegularFileSync } = await import("./safe-realpath.js");
    expect(readRegularFileSync(regular, "utf8")).toBe("hello");
    expect(readRegularFileSync(regular).toString()).toBe("hello");
  });

  it("refuses a directory", async () => {
    const { assertRegularFile } = await import("./safe-realpath.js");
    const sub = join(dir, "sub");
    mkdirSync(sub);
    expect(() => assertRegularFile(sub)).toThrow(/not a regular file/);
  });
});

describe("the callers of the daemon never park on a FIFO", () => {
  it("resolveCallerPath refuses a FIFO and a symlink to one (the permission check does not park either)", () => {
    for (const variable of ["FIFO", "LINK"]) {
      const result = probe(`
        import { resolveCallerPath } from "./src/cli/caller-cwd.ts";
        try { resolveCallerPath(process.env.${variable}, "read"); console.log("RESOLVED"); }
        catch (error) { console.log(error.code); }
      `);
      expect(result.blocked).toBe(false);
      expect(result.stdout).toBe("NOT_A_REGULAR_FILE");
    }
  });

  it("resolveCallerPath still resolves a regular file and a directory", () => {
    const result = probe(`
      import { resolveCallerPath } from "./src/cli/caller-cwd.ts";
      console.log(resolveCallerPath(process.env.REGULAR, "read") === process.env.REGULAR, resolveCallerPath(process.env.DIR, "read") === process.env.DIR);
    `);
    expect(result.stdout).toBe("true true");
  });

  it("the permission canonicalizer (canonicalCase) does not park on a FIFO", () => {
    const result = probe(`
      import { canonicalCase } from "./src/permissions/provider-config-paths.ts";
      console.log(canonicalCase(process.env.FIFO));
    `);
    expect(result.blocked).toBe(false);
    expect(result.stdout).toBe(fifo);
  });

  it("a cloud run --file pointing at a FIFO is refused with a message, not a hang", () => {
    const result = probe(`
      import { prepareCloudRunFiles } from "./src/cloud-agents/run-inputs.ts";
      const out = prepareCloudRunFiles([process.env.FIFO], { cwd: process.env.DIR, stateDir: "/nonexistent-ravi-state" });
      console.log(typeof out === "string" ? "REFUSED" : "SENT");
    `);
    expect(result.blocked).toBe(false);
    expect(result.stdout).toBe("REFUSED");
  });

  it("an artifact package with a FIFO inside is not parked on while it is walked", () => {
    const pkg = join(dir, "pkg");
    mkdirSync(pkg);
    writeFileSync(join(pkg, "index.html"), "<p>ok</p>");
    mkfifo(join(pkg, "trap"));
    process.env.PKG = pkg;
    const result = probe(`
      import { realpathSync } from "node:fs";
      import { safeRealpathSync } from "./src/fs/safe-realpath.ts";
      const out = safeRealpathSync(process.env.PKG + "/trap");
      console.log(out === realpathSync(process.env.PKG) + "/trap");
    `);
    expect(result.blocked).toBe(false);
    expect(result.stdout).toBe("true");
  });
});
