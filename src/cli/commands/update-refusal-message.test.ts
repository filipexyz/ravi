import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { supervisorExitReason } from "./update.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function log(text: string) {
  const dir = mkdtempSync(join(tmpdir(), "ravi-supervisor-log-"));
  dirs.push(dir);
  const path = join(dir, "supervisor.log");
  writeFileSync(path, text);
  return path;
}

test("names the refusal the supervisor wrote before stopping anything", () => {
  const path = log(
    "cli bootstrap failed: GitHub distribution refused: predecessor lacks verified schema 3 recovery support\n" +
      "Cause: GitHub distribution refused: predecessor lacks verified schema 3 recovery support\n" +
      "operation: cli bootstrap\n",
  );
  expect(supervisorExitReason(path)).toBe(
    "GitHub distribution refused: predecessor lacks verified schema 3 recovery support",
  );
});

test("no log, or a log without a refusal, gives no reason instead of a guess", () => {
  expect(supervisorExitReason(null)).toBeNull();
  expect(supervisorExitReason(join(tmpdir(), "missing-supervisor.log"))).toBeNull();
  expect(supervisorExitReason(log("ravi update: snapshot taken\n"))).toBeNull();
});

const pin = (version: string, sha256: string) => ({
  channel: "next" as const,
  version,
  commit: "c".repeat(40),
  platform: "linux-x64-gnu" as const,
  sha256,
});
const A = pin("3.261222.4", "a".repeat(64));
const B = pin("3.261229.1", "b".repeat(64));
const catalog = (head: string) => ({ repository: "filipexyz/ravi", heads: { next: head }, releases: [A, B] });
const IMPORT_LINE =
  "  bun --no-install --no-env-file --config=/dev/null ravi-stage-from-dir.js <directory> --version <version>";

test("update notice: channel selection already active says no newer release is imported, with the verified import step", async () => {
  const { activeReleaseNotice } = await import("./update.js");
  const lines = activeReleaseNotice(catalog(A.version), {}, A, A.sha256);
  expect(lines[0]).toBe("No newer release is imported; the active release is 3.261222.4 (channel next).");
  expect(lines.join("\n")).toContain("https://github.com/filipexyz/ravi/releases");
  expect(lines.join("\n")).toContain("attestation and sha256 checks in docs/start/install.mdx");
  expect(lines).toContain(IMPORT_LINE);
  expect(lines.at(-1)).toBe("Then run again: ravi update --next");
});

test("update notice: --version equal to the active one while a newer release is imported names that release and never says nothing newer is imported", async () => {
  const { activeReleaseNotice } = await import("./update.js");
  const lines = activeReleaseNotice(catalog(B.version), { version: A.version }, A, A.sha256);
  expect(lines[0]).toBe("Version 3.261222.4 is already active.");
  expect(lines.join("\n")).toContain("channel head is 3.261229.1, which the imported catalog authorizes");
  expect(lines.join("\n")).toContain("ravi update --next");
  expect(lines.join("\n")).not.toContain("No newer release is imported");
  expect(lines.join("\n")).not.toContain("ravi-stage-from-dir.js");
});

test("update notice: --version equal to the active head says no newer release is imported", async () => {
  const { activeReleaseNotice } = await import("./update.js");
  const lines = activeReleaseNotice(catalog(A.version), { version: A.version }, A, A.sha256);
  expect(lines[0]).toContain("No newer release is imported");
});

test("update notice: silent when the selected release is not the active one (a switch happened)", async () => {
  const { activeReleaseNotice } = await import("./update.js");
  expect(activeReleaseNotice(catalog(B.version), {}, B, A.sha256)).toEqual([]);
  expect(activeReleaseNotice(catalog(B.version), {}, B, undefined)).toEqual([]);
});

test("update notice: the reporter receives the lines for --version equal to the active release with a newer head, and nothing after a switch", async () => {
  const { logActiveReleaseNotice } = await import("./update.js");
  const said: string[] = [];
  const reporter = { log: (line: string) => void said.push(line) };
  logActiveReleaseNotice(reporter, catalog(B.version), { version: A.version }, A, A.sha256);
  expect(said[0]).toBe("Version 3.261222.4 is already active.");
  expect(said.join("\n")).toContain("ravi update --next");
  said.length = 0;
  logActiveReleaseNotice(reporter, catalog(B.version), {}, B, A.sha256);
  expect(said).toEqual([]);
});
