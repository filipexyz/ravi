// Fault injection for update and migration rehearsals (lab only). A cut fires when the
// operator placed `<state>/updates/test-cut.json` = {"point": <point>, "mode": "fail"|"kill"}
// before the run. It fires once: the file is removed before acting, so a resumed run continues.
// "fail" throws (the supervisor's own failure handling runs); "kill" ends the process with
// SIGKILL (nothing runs after it, as in a power loss of the supervisor). Without the file it is
// a no-op; it never reads the environment, so nothing inherited can trigger it.
//
// LAB BUILDS ONLY. A cut is honored only when the running bundle carries the lab marker
// (`dist/bundle/lab-cuts`, written by the lab build and accepted only by
// `pack-github-release.ts candidate-lab`; the production pack refuses a tree that has it). A
// production artifact ignores a valid `test-cut.json`. An unreadable file is "no cut", with one
// log line.
import { existsSync, lstatSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";

export const LAB_CUTS_MARKER = "lab-cuts";

/** True only in a lab build: the marker sits next to the running bundle. */
export function labCutsEnabled(bundleDir: string = import.meta.dir): boolean {
  return existsSync(join(bundleDir, LAB_CUTS_MARKER));
}

function readCut(stateDir: string): { point?: string; mode?: string } | null {
  const file = join(stateDir, "updates", "test-cut.json");
  try {
    // B20: the metadata read is inside the same guard as the content: EACCES on the directory is no cut.
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > 256) return null;
    const cut = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return cut && typeof cut === "object" && !Array.isArray(cut) ? (cut as { point?: string; mode?: string }) : null;
  } catch {
    // no-cause: a lab file that cannot be read or parsed is no cut at all.
    console.error("ravi: updates/test-cut.json cannot be read or is not valid JSON; ignored");
    return null;
  }
}

export const UPDATE_TEST_CUT_POINTS = ["before-stop-a", "after-stop-a", "after-snapshot", "after-start-b"] as const;
export type UpdateTestCutPoint = (typeof UPDATE_TEST_CUT_POINTS)[number];

export class UpdateTestCutError extends Error {
  constructor(readonly point: UpdateTestCutPoint) {
    super(`injected update cut at ${point}`);
    this.name = "UpdateTestCutError";
  }
}

export function updateTestCut(
  stateDir: string,
  point: UpdateTestCutPoint,
  kill: () => void = () => process.kill(process.pid, "SIGKILL"),
  enabled: boolean = labCutsEnabled(),
): void {
  if (!enabled) return;
  const cut = readCut(stateDir);
  if (!cut || cut.point !== point) return;
  unlinkSync(join(stateDir, "updates", "test-cut.json"));
  console.error(`ravi update: injected cut at ${point} (${cut.mode})`);
  if (cut.mode === "kill") kill();
  throw new UpdateTestCutError(point);
}

// "b-boot": the daemon of the release under test refuses to boot, every time, while the file is
// there (it is NOT consumed), as a candidate that never comes up. Checked at the daemon entry,
// before the state is touched. A legacy predecessor never reads it.
export function bootTestCut(
  stateDir: string,
  exit: (code: number) => void = (code) => process.exit(code),
  enabled: boolean = labCutsEnabled(),
): void {
  if (!enabled) return;
  const cut = readCut(stateDir);
  if (!cut || cut.point !== "b-boot") return;
  console.error("ravi daemon: injected boot failure (b-boot)");
  exit(1);
}
