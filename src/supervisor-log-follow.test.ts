import { afterEach, describe, expect, it } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { followSupervisorLog } from "./managed-runtime-rebind.js";
import { formatUpdateProgress, terminalProgressLine, UPDATE_PROGRESS_CODES } from "./update-budget.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function log(initial = "") {
  const dir = mkdtempSync(join(tmpdir(), "ravi-supervisor-log-"));
  dirs.push(dir);
  const path = join(dir, "supervisor.log");
  writeFileSync(path, initial);
  return path;
}

describe("followSupervisorLog (30/12/2026: a 7 minute rollback printed nothing to the terminal)", () => {
  it("shows only progress events appended after it started, never the rest of the private log", async () => {
    const path = log("ravi update progress: boot-wait: an earlier run\n");
    const seen: string[] = [];
    const stop = followSupervisorLog(path, (text) => seen.push(text), 10);
    appendFileSync(
      path,
      `${formatUpdateProgress("boot-wait", "waiting for Ravi 3.2's daemon to report ready (15 s so far)")}\n`,
    );
    appendFileSync(
      path,
      "ravi update rollback: state restored; the target's files are in /home/u/.ravi/updates/snapshots/x\n",
    );
    appendFileSync(path, "[PM2] Starting /home/u/.ravi/distribution/releases/abc/package/dist/bundle/index.js\n");
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The last line arrives without its newline and in two writes: it is shown once, on stop.
    appendFileSync(path, formatUpdateProgress("restore", "restoring 3 state file(s), 1.2 GiB"));
    stop();
    stop();
    const text = seen.join("");
    expect(text).not.toContain("an earlier run");
    expect(text).toContain("ravi update: waiting for Ravi 3.2's daemon to report ready (15 s so far)\n");
    expect(text).toContain("ravi update: restoring 3 state file(s), 1.2 GiB\n");
    expect(text).not.toContain("/home/u");
    expect(text).not.toContain("[PM2]");
    expect(text.match(/restoring 3/g)?.length).toBe(1);
  });

  it("drops unknown codes and replaces anything that looks like a path, even inside a progress event", () => {
    expect(terminalProgressLine("ravi update progress: secret: token=abc")).toBeNull();
    expect(terminalProgressLine("ravi update: plain line")).toBeNull();
    const shown = terminalProgressLine(formatUpdateProgress("restore", "from /Users/x/.ravi/updates and ~/.ravi"));
    expect(shown).toBe("ravi update: from <path> and <path>");
    expect(terminalProgressLine(`${formatUpdateProgress("restore", "a")}\u001b[2J`)).toBe("ravi update: a[2J");
    expect(UPDATE_PROGRESS_CODES.length).toBeGreaterThan(0);
  });

  it("does nothing without a log path or with a log it cannot open", () => {
    const seen: string[] = [];
    followSupervisorLog(undefined, (text) => seen.push(text))();
    followSupervisorLog("/nonexistent/ravi/supervisor.log", (text) => seen.push(text))();
    expect(seen).toEqual([]);
  });

  it("stops at the first read error without recursing, and a second stop does nothing", async () => {
    const path = log();
    let calls = 0;
    const stop = followSupervisorLog(
      path,
      () => {
        calls += 1;
        throw new Error("terminal closed");
      },
      5,
    );
    appendFileSync(path, `${formatUpdateProgress("boot-wait", "one")}\n${formatUpdateProgress("boot-wait", "two")}\n`);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(() => stop()).not.toThrow();
    expect(() => stop()).not.toThrow();
    expect(calls).toBe(1);
  });
});
