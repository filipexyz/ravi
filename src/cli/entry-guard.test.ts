import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardedEntry } from "../distribution/journal.js";
import { assertRuntimeMaintenanceInactive } from "../runtime-maintenance.js";
import type { RuntimeBootObservation } from "../runtime-process-identity.js";
import { type EntryGuardChecks, guardEntryStates } from "./entry-guard.js";
import { pendingFence, pendingJournal } from "./entry-guard.fixture.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function stateDirectory(name: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `ravi-entry-guard-${name}-`)));
  roots.push(root);
  return root;
}

const boot = (): RuntimeBootObservation => ({
  bundlePath: join(tmpdir(), "not-a-release", "dist", "bundle", "index.js"),
  runningVersion: "0.0.0",
  bundle: null,
  envFile: "/nonexistent/.env",
  env: null,
  capturedAt: Date.now(),
});

function enter(launcherState: string, effectiveState: string, checks?: EntryGuardChecks): void {
  guardEntryStates(
    {
      launcherState,
      effectiveState,
      currentState: () => effectiveState,
      boot: boot(),
      pid: process.pid,
      registration: () => undefined,
    },
    checks,
  );
}

const refused = (run: () => void) => {
  try {
    run();
    return false;
  } catch {
    return true;
  }
};

const realMaintenance: EntryGuardChecks["assertMaintenanceInactive"] = assertRuntimeMaintenanceInactive;

/** Mutants: the guard as it would be if a later change looked at one directory only. */
const neverChecksLauncherFence: EntryGuardChecks = {
  guardedEntry: (state, ...rest) => guardedEntry(state, ...rest),
  assertMaintenanceInactive: () => {},
};
const onlyLauncherForJournal = (launcherState: string): EntryGuardChecks => ({
  guardedEntry: (state, ...rest) => {
    if (state === launcherState) guardedEntry(state, ...rest);
  },
  assertMaintenanceInactive: realMaintenance,
});
const onlyEffectiveForJournal = (launcherState: string): EntryGuardChecks => ({
  guardedEntry: (state, ...rest) => {
    if (state !== launcherState) guardedEntry(state, ...rest);
  },
  assertMaintenanceInactive: realMaintenance,
});

describe("daemon and runner entry guard over the launcher and the effective state directory", () => {
  it("(a) a managed .env that redirects the state directory is still accepted when neither directory has a transaction", () => {
    const launcher = stateDirectory("launcher");
    const effective = stateDirectory("effective");
    expect(() => enter(launcher, effective)).not.toThrow();
    // Same directory: one guard, exactly as before the redirect was considered.
    expect(() => enter(effective, effective)).not.toThrow();
  });

  it("(b) a pending transaction journal in the effective directory refuses the entry", () => {
    const launcher = stateDirectory("launcher");
    const effective = stateDirectory("effective");
    pendingJournal(effective);
    expect(() => enter(launcher, effective)).toThrow("release blocked by state transaction");
    expect(() => enter(effective, effective)).toThrow("release blocked by state transaction");
  });

  it("(c) a pending transaction journal only in the launcher directory refuses the entry, even when the .env redirects", () => {
    const launcher = stateDirectory("launcher");
    const effective = stateDirectory("effective");
    pendingJournal(launcher);
    expect(() => enter(launcher, effective)).toThrow("release blocked by state transaction");
    // Without a redirect the launcher directory IS the effective one and the same journal refuses it too.
    expect(() => enter(launcher, launcher)).toThrow("release blocked by state transaction");
  });

  it("(c) a pending thread fence only in the launcher directory refuses the entry as well", () => {
    const launcher = stateDirectory("launcher");
    const effective = stateDirectory("effective");
    pendingFence(launcher);
    expect(() => enter(launcher, effective)).toThrow("RUNTIME_MAINTENANCE_ACTIVE");
  });

  it("refuses when the effective directory moved between the two runs of the guard", () => {
    const launcher = stateDirectory("launcher");
    const effective = stateDirectory("effective");
    expect(() =>
      guardEntryStates({
        launcherState: launcher,
        effectiveState: effective,
        currentState: () => launcher,
        boot: boot(),
        pid: process.pid,
        registration: () => undefined,
      }),
    ).toThrow("Runtime state directory changed at entry");
  });

  it("(d) a guard that looks at only one of the two directories fails (b) or (c)", () => {
    // The scenarios (b) and (c), each by itself, against the real guard: both are refused.
    const scenarios = {
      effectiveJournal: () => {
        const l = stateDirectory("l");
        const e = stateDirectory("e");
        pendingJournal(e);
        return { l, e };
      },
      launcherJournal: () => {
        const l = stateDirectory("l");
        const e = stateDirectory("e");
        pendingJournal(l);
        return { l, e };
      },
      launcherFence: () => {
        const l = stateDirectory("l");
        const e = stateDirectory("e");
        pendingFence(l);
        return { l, e };
      },
    };
    const outcome = (scenario: keyof typeof scenarios, checks: (launcher: string) => EntryGuardChecks | undefined) => {
      const { l, e } = scenarios[scenario]();
      return refused(() => enter(l, e, checks(l)));
    };
    for (const scenario of Object.keys(scenarios) as Array<keyof typeof scenarios>) {
      expect(
        outcome(scenario, () => undefined),
        `real guard, ${scenario}`,
      ).toBe(true);
    }

    // Each mutant lets one scenario through, so that scenario's test would fail on it.
    expect(outcome("effectiveJournal", onlyLauncherForJournal), "looks at the launcher only").toBe(false);
    expect(outcome("launcherJournal", onlyEffectiveForJournal), "looks at the effective one only").toBe(false);
    expect(
      outcome("launcherFence", () => neverChecksLauncherFence),
      "never checks the launcher's fence",
    ).toBe(false);
  });
});
