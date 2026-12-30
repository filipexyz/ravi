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

test("names the no-op update and the exact import step instead of printing only the active release", async () => {
  const { noNewerReleaseNotice } = await import("./update.js");
  const lines = noNewerReleaseNotice("next", "3.261222.4");
  expect(lines[0]).toBe("Nenhuma versão mais nova importada; a ativa é 3.261222.4 (canal next).");
  expect(lines.join("\n")).toContain("https://github.com/filipexyz/ravi/releases");
  expect(lines.join("\n")).toContain("ravi-stage-from-dir.js <diretório> --version <versão>");
  expect(lines.at(-1)).toBe("Depois rode de novo: ravi update --next");
});
