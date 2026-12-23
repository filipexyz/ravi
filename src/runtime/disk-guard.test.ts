import { describe, expect, it } from "bun:test";
import { evaluateHeavyDiskCommand, findHeavyDiskCommand } from "./disk-guard.js";
import {
  DEFAULT_DISK_CRITICAL_FREE_BYTES,
  DEFAULT_DISK_WARN_FREE_BYTES,
  type DiskHeadroom,
  GIB,
  classifyDiskFree,
  parseFreeGib,
  readDiskHeadroom,
  resolveDiskThresholds,
} from "./disk-space.js";

const thresholds = { warnFreeBytes: DEFAULT_DISK_WARN_FREE_BYTES, criticalFreeBytes: DEFAULT_DISK_CRITICAL_FREE_BYTES };

function headroom(freeBytes: number): DiskHeadroom {
  return {
    path: "/state",
    freeBytes,
    totalBytes: 460 * GIB,
    band: classifyDiskFree(freeBytes, thresholds),
    thresholds,
  };
}

describe("disk bands", () => {
  it("classifies by absolute free space with the 15/5 GiB defaults", () => {
    expect(classifyDiskFree(200 * GIB, thresholds)).toBe("ok");
    expect(classifyDiskFree(15 * GIB, thresholds)).toBe("ok");
    expect(classifyDiskFree(14 * GIB, thresholds)).toBe("warn");
    expect(classifyDiskFree(5 * GIB, thresholds)).toBe("warn");
    expect(classifyDiskFree(226 * 1024 ** 2, thresholds)).toBe("critical");
  });

  it("reads the bands from settings and falls back when they are invalid or inverted", () => {
    const settings: Record<string, string> = { "disk.warn_free_gib": "20", "disk.critical_free_gib": "2.5" };
    expect(resolveDiskThresholds((key) => settings[key] ?? null)).toEqual({
      warnFreeBytes: 20 * GIB,
      criticalFreeBytes: 2.5 * GIB,
    });
    expect(resolveDiskThresholds(() => null)).toEqual(thresholds);
    expect(resolveDiskThresholds((key) => (key === "disk.warn_free_gib" ? "abc" : null))).toEqual(thresholds);
    // A critical band at or above the warn band would never warn first.
    const inverted: Record<string, string> = { "disk.warn_free_gib": "3", "disk.critical_free_gib": "4" };
    expect(resolveDiskThresholds((key) => inverted[key] ?? null)).toEqual(thresholds);
    expect(parseFreeGib("0")).toBeNull();
    expect(parseFreeGib("-1")).toBeNull();
  });

  it("returns null when the disk cannot be read, so the guard never invents a band", () => {
    const value = readDiskHeadroom("/nope", {
      noCache: true,
      thresholds,
      read: () => {
        throw new Error("EACCES");
      },
    });
    expect(value).toBeNull();
  });
});

describe("heavy commands under a critical disk", () => {
  it("finds the commands that write a lot, behind wrappers and in compound lines", () => {
    expect(findHeavyDiskCommand("bun install")).toBe("bun install");
    expect(findHeavyDiskCommand("cd /x && bun test src/watch/")).toBe("bun test");
    expect(findHeavyDiskCommand("nice -n 10 bun run test")).toBe("bun run test");
    expect(findHeavyDiskCommand("FOO=1 timeout 300 npm ci")).toBe("npm ci");
    expect(findHeavyDiskCommand("git -C /repo worktree add /tmp/wt origin/dev")).toBe("git worktree add");
    expect(findHeavyDiskCommand("git clone https://example.invalid/x.git")).toBe("git clone");
    expect(findHeavyDiskCommand("terraform init")).toBe("terraform init");
    expect(findHeavyDiskCommand("go mod download")).toBe("go mod download");
    expect(findHeavyDiskCommand("echo hi; /opt/homebrew/bin/brew install jq")).toBe("brew install");
  });

  it("reads quotes like the shell: quoted text is one word and never a command", () => {
    // A quoted path with spaces is the value of -C, not two words.
    expect(findHeavyDiskCommand('git -C "/tmp/my repo" worktree add /tmp/wt')).toBe("git worktree add");
    expect(findHeavyDiskCommand("git -C '/tmp/my repo' worktree add /tmp/wt")).toBe("git worktree add");
    // Operators inside quotes are text.
    expect(findHeavyDiskCommand("echo 'status; bun install'")).toBeNull();
    expect(findHeavyDiskCommand('echo "a && npm ci" | tee /tmp/x')).toBeNull();
    expect(findHeavyDiskCommand('git commit -m "run bun install later"')).toBeNull();
    // The same words outside quotes still run.
    expect(findHeavyDiskCommand("echo status; bun install")).toBe("bun install");
    // Command substitution runs, even inside double quotes.
    expect(findHeavyDiskCommand('echo "$(bun install)"')).toBe("bun install");
    expect(findHeavyDiskCommand("echo `npm ci`")).toBe("npm ci");
    expect(findHeavyDiskCommand("echo '$(bun install)'")).toBeNull();
    // Redirections are not the background operator.
    expect(findHeavyDiskCommand("bun test src/x 2>&1 | tail")).toBe("bun test");
    expect(findHeavyDiskCommand("npm 2>&1 ci")).toBe("npm ci");
    expect(findHeavyDiskCommand("bun > /tmp/log install")).toBe("bun install");
    expect(findHeavyDiskCommand("bun &>/tmp/log test")).toBe("bun test");
    expect(findHeavyDiskCommand("(cd /x && bun install)")).toBe("bun install");
    expect(findHeavyDiskCommand("if bun install; then echo ok; fi")).toBe("bun install");
    expect(findHeavyDiskCommand("ls # bun install")).toBeNull();
  });

  it("refuses only the docker compose and buildx operations that write a lot", () => {
    expect(findHeavyDiskCommand("docker compose ps")).toBeNull();
    expect(findHeavyDiskCommand("docker compose down")).toBeNull();
    expect(findHeavyDiskCommand("docker compose logs -f api")).toBeNull();
    expect(findHeavyDiskCommand("docker compose -f x.yml up -d")).toBe("docker compose up");
    expect(findHeavyDiskCommand("docker compose pull")).toBe("docker compose pull");
    expect(findHeavyDiskCommand("docker buildx build .")).toBe("docker buildx build");
    expect(findHeavyDiskCommand("docker buildx ls")).toBeNull();
    expect(findHeavyDiskCommand("docker-compose build")).toBe("docker-compose build");
    expect(findHeavyDiskCommand("docker-compose down")).toBeNull();
    expect(findHeavyDiskCommand("docker build -t x .")).toBe("docker build");
  });

  it("leaves reads and light commands alone", () => {
    expect(findHeavyDiskCommand("git status && git worktree list")).toBeNull();
    expect(findHeavyDiskCommand("git worktree remove /tmp/wt")).toBeNull();
    expect(findHeavyDiskCommand("bun src/ci/run-quality-gate.ts")).toBeNull();
    expect(findHeavyDiskCommand("bun run lint")).toBeNull();
    expect(findHeavyDiskCommand("go mod tidy")).toBeNull();
    expect(findHeavyDiskCommand("ls -la && df -h")).toBeNull();
    expect(findHeavyDiskCommand("echo 'bun install'")).toBeNull();
  });

  it("sees through the documented test supervisor with the same result as the direct command", () => {
    const supervisor = "python3 scripts/supervise-tests.py";
    for (const direct of [
      "bun test src/x",
      "bun --no-env-file test src/x",
      "bun test --timeout 20000 --preload ./p.ts src/x",
      "bun run test",
      "bun install",
    ]) {
      expect(findHeavyDiskCommand(`${supervisor} ${direct}`)).toBe(findHeavyDiskCommand(direct));
      expect(findHeavyDiskCommand(`${supervisor} ${direct}`)).not.toBeNull();
    }
    expect(findHeavyDiskCommand(`${supervisor} bun test src/x`)).toBe("bun test");
    expect(findHeavyDiskCommand(`${supervisor} bun --no-env-file test src/x`)).toBe("bun test");
    expect(findHeavyDiskCommand("cd /r && python3 /r/scripts/supervise-tests.py bun test src/x 2>&1 | tail")).toBe(
      "bun test",
    );
    expect(findHeavyDiskCommand("nice -n 10 python3.12 -I scripts/supervise-tests.py bun test src/x")).toBe("bun test");
    expect(findHeavyDiskCommand(`FOO=1 timeout 300 ${supervisor} bun test src/x`)).toBe("bun test");
    expect(
      evaluateHeavyDiskCommand(`${supervisor} bun test src/x`, { headroom: () => headroom(226 * 1024 ** 2) })?.heavy,
    ).toBe("bun test");
    expect(evaluateHeavyDiskCommand(`${supervisor} bun test src/x`, { headroom: () => headroom(10 * GIB) })).toBeNull();
  });

  it("does not generalize past the supervisor: python and other scripts stay unclassified", () => {
    expect(findHeavyDiskCommand("python3 scripts/other.py bun test src/x")).toBeNull();
    expect(findHeavyDiskCommand("python3 -c 'print(1)' bun test")).toBeNull();
    expect(findHeavyDiskCommand("python3 -m supervise-tests bun test")).toBeNull();
    expect(findHeavyDiskCommand("python3 -X dev scripts/supervise-tests.py bun test")).toBeNull();
    expect(findHeavyDiskCommand("python3 scripts/supervise-tests.py.bak bun test")).toBeNull();
    expect(findHeavyDiskCommand("python scripts/supervise-tests.py bun test")).toBeNull();
    expect(findHeavyDiskCommand("echo python3 scripts/supervise-tests.py bun test")).toBeNull();
    expect(findHeavyDiskCommand("python3 scripts/supervise-tests.py")).toBeNull();
    // Light commands under the supervisor stay light, like the direct command.
    expect(findHeavyDiskCommand("python3 scripts/supervise-tests.py bun --version")).toBeNull();
    expect(findHeavyDiskCommand("python3 scripts/supervise-tests.py bun run lint")).toBeNull();
    expect(findHeavyDiskCommand("python3 scripts/supervise-tests.py ls")).toBeNull();
    expect(findHeavyDiskCommand("python3 scripts/check-test-supervisor.py")).toBeNull();
    // Quoted text is not a command.
    expect(findHeavyDiskCommand("echo 'python3 scripts/supervise-tests.py bun test'")).toBeNull();
  });

  it("refuses a heavy command only when the disk is critical", () => {
    const refusal = evaluateHeavyDiskCommand("bun install", { headroom: () => headroom(226 * 1024 ** 2) });
    expect(refusal?.heavy).toBe("bun install");
    expect(refusal?.reason).toContain("Disk space is critical");
    expect(refusal?.reason).toContain("`bun install`");
    expect(evaluateHeavyDiskCommand("bun install", { headroom: () => headroom(10 * GIB) })).toBeNull();
    expect(evaluateHeavyDiskCommand("bun install", { headroom: () => headroom(200 * GIB) })).toBeNull();
    expect(evaluateHeavyDiskCommand("ls", { headroom: () => headroom(1) })).toBeNull();
    // An unreadable disk lets the command run.
    expect(evaluateHeavyDiskCommand("bun install", { headroom: () => null })).toBeNull();
  });
});
