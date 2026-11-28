import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { writeUserOnlyFile } from "./secret-backends.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ravi-user-only-file-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("writes the file user-only, through a temporary file that does not stay", () => {
  const path = join(dir, "store", "status.json");
  writeUserOnlyFile(path, "{}\n");
  expect(readFileSync(path, "utf8")).toBe("{}\n");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readdirSync(join(dir, "store"))).toEqual(["status.json"]);
});

test("a failed write leaves no temporary file behind", () => {
  // A non-empty directory where the file should go: the rename fails.
  const path = join(dir, "status.json");
  mkdirSync(path);
  writeFileSync(join(path, "keep"), "");
  expect(() => writeUserOnlyFile(path, "{}\n")).toThrow();
  expect(readdirSync(dir)).toEqual(["status.json"]);
});
