import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ManagedRuntimeSupervisorOutcome,
  runManagedRuntimeRebindSupervisor,
} from "../../managed-runtime-rebind.js";
import type { Pm2Process } from "../../pm2.js";
import { reconcileManagedRuntime, supervisorExitReason, updateSuggestedAction } from "./update.js";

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

describe("the CLI never calls an unfinished supervisor an update", () => {
  const target = { bundlePath: "/opt/ravi/new/dist/bundle/index.js", cwd: "/opt/ravi/new", version: "3.0.1" };
  const previous: Pm2Process[] = [
    {
      name: "ravi",
      pm_id: 1,
      pid: 101,
      status: "online",
      cpu: 0,
      memory: 0,
      execPath: "/opt/ravi/old/dist/bundle/index.js",
      cwd: "/opt/ravi/old",
      args: ["daemon", "run"],
      createdAt: 2,
    },
  ];
  const reporter = { json: true, line() {}, log() {}, ok() {}, warn() {} };
  const supervising =
    (outcome: Partial<ManagedRuntimeSupervisorOutcome>): typeof runManagedRuntimeRebindSupervisor =>
    async () => ({
      converged: false,
      refusal: null,
      result: null,
      logPath: "/state/updates/supervisor.log",
      ...outcome,
    });

  test("a wait that ended with the supervisor still running fails with UPDATE_STILL_RUNNING", async () => {
    const error = await reconcileManagedRuntime(previous, target, reporter, null, supervising({ timedOut: true })).then(
      () => ({}) as { code?: string; message?: string },
      (cause: unknown) => cause as { code?: string; message?: string },
    );
    expect(error.code).toBe("UPDATE_STILL_RUNNING");
    expect(error.message).toContain("is still running");
    expect(error.message).not.toContain("Ravi updated");
  });

  test("a result written before the wait ended is the outcome, not UPDATE_STILL_RUNNING", async () => {
    const error = await reconcileManagedRuntime(
      previous,
      target,
      reporter,
      null,
      supervising({
        timedOut: true,
        result: { outcome: "rolled-back", message: "Rolled back to 3.0.0.", commands: [] } as never,
      }),
    ).then(
      () => ({}) as { code?: string },
      (cause: unknown) => cause as { code?: string },
    );
    expect(error.code).toBe("UPDATE_ROLLED_BACK");
  });

  test("a rollback whose previous daemon was still booting is UPDATE_STILL_RUNNING with the runner command", async () => {
    const rollbackResult = (rollbackStep: "boot" | "start") =>
      ({
        outcome: "rollback-failed",
        rollbackStep,
        message: "Ravi 3.0.1 did not converge, and its daemon did not report ready within 150 s.",
        commands: ["ravi daemon status", "ravi channels start"],
      }) as never;
    const booting = await reconcileManagedRuntime(
      previous,
      target,
      reporter,
      null,
      supervising({ result: rollbackResult("boot") }),
    ).then(
      () => ({}) as { code?: string; message?: string },
      (cause: unknown) => cause as { code?: string; message?: string },
    );
    expect(booting.code).toBe("UPDATE_STILL_RUNNING");
    expect(booting.message).toContain("ravi channels start");
    const broken = await reconcileManagedRuntime(
      previous,
      target,
      reporter,
      null,
      supervising({ result: rollbackResult("start") }),
    ).then(
      () => ({}) as { code?: string },
      (cause: unknown) => cause as { code?: string },
    );
    expect(broken.code).toBe("UPDATE_ROLLBACK_FAILED");
  });
});

test("UPDATE_STILL_RUNNING tells an agent to wait for the outcome, not to retry", () => {
  const action = updateSuggestedAction("UPDATE_STILL_RUNNING");
  expect(action).toContain("supervisor-result.json");
  expect(action).toContain("Do not repeat the update");
  expect(action).not.toContain("retry");
  expect(updateSuggestedAction("UPDATE_FAILED")).toBe("Verify the requested release and retry.");
});
