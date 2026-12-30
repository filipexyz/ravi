import { afterEach, describe, expect, it } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { followSupervisorLog } from "./managed-runtime-rebind.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("followSupervisorLog (30/12/2026: a 7 minute rollback printed nothing to the terminal)", () => {
  it("echoes only what the supervisor appends after the CLI started following, and the rest on stop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-supervisor-log-"));
    dirs.push(dir);
    const path = join(dir, "supervisor.log");
    writeFileSync(path, "older run\n");
    const seen: string[] = [];
    const stop = followSupervisorLog(path, (text) => seen.push(text), 10);
    appendFileSync(path, "ravi update: waiting for Ravi 3.2's daemon to report ready (15 s so far)\n");
    await new Promise((resolve) => setTimeout(resolve, 50));
    appendFileSync(path, "ravi update rollback: restoring 3 state file(s)\n");
    stop();
    const text = seen.join("");
    expect(text).not.toContain("older run");
    expect(text).toContain("(15 s so far)");
    expect(text).toContain("restoring 3 state file(s)");
  });

  it("does nothing without a log path or with a log it cannot open", () => {
    const seen: string[] = [];
    followSupervisorLog(undefined, (text) => seen.push(text))();
    followSupervisorLog("/nonexistent/ravi/supervisor.log", (text) => seen.push(text))();
    expect(seen).toEqual([]);
  });
});
