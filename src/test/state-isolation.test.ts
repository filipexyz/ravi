import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { hasReviewContext, RAVI_RUNTIME_CONTEXT_ENV_KEYS } from "./review-context.js";
import { canonicalPath, isWithin, needsIsolatedState } from "./state-isolation.js";

const repoRoot = join(import.meta.dir, "..", "..");
const sandboxes: string[] = [];

function sandbox(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  sandboxes.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Independent fixture contract. Keep the producer's order so a missing marker
// cannot silently disappear from the cases when the preload inventory changes.
const expectedMarkers = [
  // MANAGED_RAVI_RUNTIME_ENV_KEYS in runtime-request-context.ts
  "RAVI_CONTEXT_KEY",
  "RAVI_TURN_HELD_BELOW_AGENT",
  "RAVI_TURN_OWNER_AUTHORITY",
  "RAVI_SESSION_KEY",
  "RAVI_SESSION_NAME",
  "RAVI_AGENT_ID",
  "RAVI_CHANNEL",
  "RAVI_ACCOUNT_ID",
  "RAVI_CHAT_ID",
  "RAVI_INSTANCE_ID",
  "RAVI_CANONICAL_CHAT_ID",
  "RAVI_ACTOR_TYPE",
  "RAVI_CONTACT_ID",
  "RAVI_ACTOR_AGENT_ID",
  "RAVI_PLATFORM_IDENTITY_ID",
  "RAVI_RAW_SENDER_ID",
  "RAVI_NORMALIZED_SENDER_ID",
  "RAVI_SENDER_ID",
  "RAVI_SENDER_NAME",
  "RAVI_SENDER_PHONE",
  "RAVI_GROUP_ID",
  "RAVI_GROUP_NAME",
  "RAVI_THREAD_ID",
  "RAVI_THREAD_HANDOFF_ID",
  "RAVI_THREAD_SLUG",
  "RAVI_TASK_ID",
  "RAVI_TASK_PROFILE_ID",
  "RAVI_PARENT_TASK_ID",
  "RAVI_TASK_SESSION",
  "RAVI_TASK_WORKSPACE",
  // Automation, task actor, scoped authority, worker sessions and gateways
  "RAVI_TRIGGER_ID",
  "RAVI_AUTOMATION_PRINCIPAL",
  "RAVI_TASK_ACTOR",
  "RAVI_TURN_SCOPED_AUTHORITY",
  "RAVI_SESSION_CALLBACK_URL",
  "RAVI_SESSION_TOKEN",
  "RAVI_GATEWAY_URL",
  "RAVI_GATEWAY_INTERNAL",
  "RAVI_HOST_CLI_GATEWAY",
  "RAVI_SLACK_GATEWAY_URL",
];

describe("managed test context", () => {
  it("checks a synthetic entry point before loading it, independently of launcher arguments", () => {
    const home = sandbox("ravi-review-entry-");
    const entry = join(home, "synthetic.ts");
    writeFileSync(entry, 'console.log("fixture ran")');
    writeFileSync(join(home, ".env"), "SYNTHETIC_FILE=unused");
    const allowed = {
      HOME: home,
      TMPDIR: home,
      PATH: home,
      LANG: "C",
      LC_ALL: "C",
      TZ: "UTC",
      NODE_ENV: "test",
      NATS_SERVER_BIN: join(home, "unused"),
    };
    for (const key of [
      null,
      "RAVI_CONTEXT_KEY",
      "SYNTHETIC_UNKNOWN",
      "RAVI_STATE_DIR",
      "NATS_URL",
      "RAVI_IDENTITYD_CAPABILITY_FD",
      "RAVI_IDENTITYD_RUNTIME_SOCKET",
      "RAVI_INTELLIGENCE_REQUIRE_CAPABILITY_FD",
      "RAVI_MODEL_BROKER_REQUIRED",
    ]) {
      const result = spawnSync(
        process.execPath,
        ["--no-env-file", "--preload", join(repoRoot, "src/test/review-preload.ts"), entry],
        {
          cwd: home,
          env: { ...allowed, ...(key ? { [key]: "synthetic-value" } : {}) },
          encoding: "utf8",
        },
      );
      expect(result.stdout + result.stderr).not.toContain("synthetic-value");
      if (key) {
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("REVIEW_CONTEXT_REFUSED");
        expect(result.stdout).not.toContain("fixture ran");
      } else {
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain("fixture ran");
      }
    }
  });

  it("accepts a synthetic fixture without a turn", () => {
    expect(hasReviewContext({ RAVI_STATE_DIR: "/fixture/state", NODE_ENV: "test" })).toBe(false);
  });

  it("refuses each turn marker before reading any value, even with disposable services", () => {
    const actualMarkers: string[] = [...RAVI_RUNTIME_CONTEXT_ENV_KEYS];
    expect(actualMarkers.sort()).toEqual([...expectedMarkers].sort());
    for (const key of expectedMarkers) {
      const env = { RAVI_STATE_DIR: "/fixture/state", NATS_URL: "disabled" };
      Object.defineProperty(env, key, {
        get() {
          throw new Error("values must not be read");
        },
      });
      expect(hasReviewContext(env)).toBe(true);
    }
  });
});

describe("needsIsolatedState", () => {
  it("replaces an unset, blank or real state directory and keeps an explicit isolated one", () => {
    const home = sandbox("ravi-iso-home-");
    mkdirSync(join(home, ".ravi", "nested"), { recursive: true });
    mkdirSync(join(home, "ravi-ci-state"));
    expect(needsIsolatedState({}, home)).toBe(true);
    expect(needsIsolatedState({ RAVI_STATE_DIR: "   " }, home)).toBe(true);
    expect(needsIsolatedState({ RAVI_STATE_DIR: join(home, ".ravi") }, home)).toBe(true);
    expect(needsIsolatedState({ RAVI_STATE_DIR: join(home, ".ravi", "nested") }, home)).toBe(true);
    // CI's shape: a directory inside the home that is not the real state.
    expect(needsIsolatedState({ RAVI_STATE_DIR: join(home, "ravi-ci-state") }, home)).toBe(false);
    expect(needsIsolatedState({ RAVI_STATE_DIR: sandbox("ravi-iso-other-") }, home)).toBe(false);
  });

  it("sees through a symlink that points into the real state", () => {
    const home = sandbox("ravi-iso-home-");
    mkdirSync(join(home, ".ravi"));
    const alias = join(home, "innocent-looking");
    symlinkSync(join(home, ".ravi"), alias);
    expect(needsIsolatedState({ RAVI_STATE_DIR: alias }, home)).toBe(true);
  });
});

describe("the bunfig preload", () => {
  it("leaves this process with a state directory outside the real one", () => {
    const dir = process.env.RAVI_STATE_DIR;
    expect(dir).toBeTruthy();
    expect(isWithin(canonicalPath(dir!), canonicalPath(join(homedir(), ".ravi")))).toBe(false);
  });

  const single = ["src/test/state-isolation.child.test.ts"];
  const multiple = [...single, "src/test/state-isolation.peer.test.ts"];

  /** A child `bun test` from the repo root, as a contributor or the ravi-stress container would run it. */
  function runChild(home: string, stateDir: string | undefined, turn: Record<string, string> = {}, files = single) {
    const marker = join(home, "marker.json");
    const env: Record<string, string> = { NATS_URL: "nats://ambient.invalid:4222", TMPDIR: home };
    env.HOME = home;
    Object.assign(env, turn);
    env.RAVI_STATE_ISOLATION_MARKER = marker;
    if (stateDir !== undefined) env.RAVI_STATE_DIR = stateDir;
    const result = spawnSync(process.execPath, ["--no-env-file", "test", ...files], {
      cwd: repoRoot,
      env,
      encoding: "utf8",
    });
    const output = `${result.stdout}\n${result.stderr}`;
    const reported = existsSync(marker)
      ? (JSON.parse(readFileSync(marker, "utf8")) as { dir: string; existed: boolean })
      : null;
    const events = existsSync(`${marker}.events`)
      ? readFileSync(`${marker}.events`, "utf8").trim().split("\n").sort()
      : [];
    return {
      exitCode: result.status,
      stderr: result.stderr,
      output,
      events,
      used: reported?.dir ?? null,
      existed: reported?.existed ?? null,
    };
  }

  for (const files of [single, multiple]) {
    it.each(expectedMarkers)(`refuses %s before loading any of ${files.length} test file(s)`, (key) => {
      for (const value of ["", "synthetic-turn"]) {
        const home = sandbox("ravi-iso-turn-");
        const child = runChild(home, join(home, "fixture"), { [key]: value }, files);
        expect(child.exitCode, child.output).toBe(1);
        expect(child.stderr).toContain("REVIEW_CONTEXT_REFUSED");
        expect(child.output).not.toContain(key);
        expect(child.output).not.toContain("synthetic-turn");
        expect(child.events).toEqual([]);
        expect(existsSync(join(home, "marker.json"))).toBe(false);
      }
    });

    it(`loads all ${files.length} module(s) and runs their tests in an isolated process without markers`, () => {
      const home = sandbox("ravi-iso-control-");
      const state = join(home, "fixture");
      mkdirSync(state);
      const child = runChild(home, state, {}, files);
      expect(child.exitCode, child.output).toBe(0);
      expect(child.used).toBe(state);
      expect(child.events).toEqual(
        files === single ? ["child-module", "child-test"] : ["child-module", "child-test", "peer-module", "peer-test"],
      );
    });
  }

  it("isolates a process that sets no RAVI_STATE_DIR, without touching its home", () => {
    const home = sandbox("ravi-iso-home-");
    const child = runChild(home, undefined);
    expect(child.exitCode, child.output).toBe(0);
    expect(child.used).toBeTruthy();
    expect(child.existed).toBe(true);
    expect(isWithin(canonicalPath(child.used!), canonicalPath(join(home, ".ravi")))).toBe(false);
    expect(existsSync(join(home, ".ravi"))).toBe(false);
    // The generated directory is removed when the child exits.
    expect(existsSync(child.used!)).toBe(false);
  });

  it("replaces a RAVI_STATE_DIR that points at the real state", () => {
    const home = sandbox("ravi-iso-home-");
    const real = join(home, ".ravi");
    const child = runChild(home, real);
    expect(child.exitCode, child.output).toBe(0);
    expect(child.used).toBeTruthy();
    expect(child.used).not.toBe(real);
    expect(child.existed).toBe(true);
    expect(existsSync(real)).toBe(false);
  });

  it("keeps the isolated directory the caller chose, as CI does", () => {
    const home = sandbox("ravi-iso-home-");
    const chosen = join(home, "ravi-ci-state");
    mkdirSync(chosen);
    const child = runChild(home, chosen);
    expect(child.exitCode, child.output).toBe(0);
    expect(canonicalPath(child.used!)).toBe(canonicalPath(chosen));
    expect(existsSync(chosen)).toBe(true);
  });
});
