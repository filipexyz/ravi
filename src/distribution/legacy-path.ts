// The `ravi` a legacy user types: after the first hop it must run the managed release,
// not the global npm/Bun package. Only the link the user's PATH resolves is replaced,
// and only when it is a symlink into a global `ravi.bot` package (Bun `~/.bun/bin/ravi`,
// npm `<prefix>/bin/ravi`, Homebrew's npm prefix). The global package itself is never
// touched, so scripts that call its absolute path keep running the legacy CLI (see
// design/first-migration-legacy.md). The original target is recorded for the return.
import { which as bunWhich } from "bun";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { safeRealpathSync } from "../fs/safe-realpath.js";
import { check } from "./artifact.js";
import { distributionRoot, flush } from "./releases.js";

export type PathLink = { link: string; target: string; resolved: string };

const LEGACY_BIN = /\/node_modules\/ravi\.bot\/bin\/ravi$/;
const recordPath = (state: string) => join(distributionRoot(state), "legacy-path.json");
export const managedLauncher = (state: string) => join(distributionRoot(state), "current", "bin", "ravi");

// Where `ravi` resolves for this user, when that is a link to a global legacy package.
export function legacyPathLink(which: (name: string) => string | null = (name) => bunWhich(name)): PathLink | null {
  const found = which("ravi");
  if (!found) return null;
  const info = lstatSync(found, { throwIfNoEntry: false });
  if (!info?.isSymbolicLink()) return null;
  const resolved = safeRealpathSync(found);
  return LEGACY_BIN.test(resolved) ? { link: found, target: readlinkSync(found), resolved } : null;
}

// The temporary name is random and created exclusively (symlink(2) fails on an existing name):
// a name another user planted in a shared bin directory is never removed or reused.
export function swap(link: string, target: string, suffix: () => string = () => randomBytes(12).toString("hex")) {
  let tmp = "";
  for (let attempt = 0; ; attempt++) {
    tmp = join(dirname(link), `.ravi-link-${suffix()}`);
    try {
      symlinkSync(target, tmp);
      break;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 4)
        throw new Error(`could not prepare ${link}`, { cause });
    }
  }
  try {
    renameSync(tmp, link);
  } catch (cause) {
    unlinkSync(tmp);
    throw new Error(`could not replace ${link}`, { cause });
  }
  flush(dirname(link));
}

// R records, BEFORE the hop, which link the user's PATH resolves (R's PATH, not the supervisor's).
export function recordLegacyPath(state: string, link: PathLink) {
  const record = recordPath(state);
  if (existsSync(record)) {
    const prior = JSON.parse(readFileSync(record, "utf8")) as PathLink;
    check(prior.link === link.link, "another PATH link is already recorded");
    return;
  }
  writeFileSync(record + ".tmp", JSON.stringify(link) + "\n", { mode: 0o600, flag: "w" });
  flush(record + ".tmp");
  renameSync(record + ".tmp", record);
  flush(dirname(record));
}

// The supervisor swaps the recorded link once B is active and BEFORE the transaction closes, so
// there is no moment with a closed journal and a `ravi` that still runs the legacy CLI on B's state.
// Only a link still pointing where it was recorded (or already managed) is touched.
export function relinkRecordedPath(state: string): "relinked" | "absent" | "changed" {
  const record = recordPath(state);
  if (!existsSync(record)) return "absent";
  const prior = JSON.parse(readFileSync(record, "utf8")) as PathLink;
  const managed = managedLauncher(state);
  check(existsSync(managed), "managed launcher missing");
  const info = lstatSync(prior.link, { throwIfNoEntry: false });
  if (!info?.isSymbolicLink()) return "changed";
  const now = readlinkSync(prior.link);
  if (now === managed) return "relinked";
  if (now !== prior.target) return "changed";
  swap(prior.link, managed);
  return "relinked";
}

// B5: checked by the supervisor BEFORE A stops. The recorded link must resolve into THIS A's package
// (not a project's node_modules/.bin or another prefix) and its directory must be writable, so the
// swap after B activates cannot fail for permissions or move another installation's command.
export function requireRecordedPathEligible(state: string, legacyRoot: string) {
  const record = recordPath(state);
  if (!existsSync(record)) return;
  const prior = JSON.parse(readFileSync(record, "utf8")) as PathLink;
  check(
    prior.resolved === safeRealpathSync(join(legacyRoot, "bin", "ravi")),
    "the ravi command on PATH belongs to another installation",
  );
  const info = lstatSync(prior.link, { throwIfNoEntry: false });
  check(info?.isSymbolicLink() && readlinkSync(prior.link) === prior.target, "the ravi command on PATH changed");
  try {
    accessSync(dirname(prior.link), constants.W_OK);
  } catch (cause) {
    throw new Error(`GitHub distribution refused: cannot replace ${prior.link} (no write permission)`, { cause });
  }
}

/**
 * B5: the PATH step of committing a first hop. `ok: false` means the move failed (no inode, no
 * permission...): the caller must NOT commit, and leaves the move pending for R's recovery. A link
 * the operator changed meanwhile is their decision: committed, said, never overwritten.
 */
export function settleFirstHopPath(
  state: string,
  relink: (state: string) => "relinked" | "absent" | "changed" = relinkRecordedPath,
): { ok: true; outcome: "relinked" | "absent" | "changed" } | { ok: false; reason: string } {
  try {
    return { ok: true, outcome: relink(state) };
  } catch (cause) {
    const detail =
      cause instanceof Error ? ((cause.cause as Error | undefined)?.message ?? cause.message) : String(cause);
    return pathStepFailed(detail);
  }
}

// The step's refusal is a plain value, not a surface response: built here so the catch above only reports the cause.
function pathStepFailed(reason: string): { ok: false; reason: string } {
  return { ok: false, reason };
}

/** Where the recorded link resolves now: the managed launcher, its original target, or something else. */
export function recordedPathState(state: string): "managed" | "original" | "other" | "none" {
  const record = recordPath(state);
  if (!existsSync(record)) return "none";
  const prior = JSON.parse(readFileSync(record, "utf8")) as PathLink;
  const info = lstatSync(prior.link, { throwIfNoEntry: false });
  if (!info?.isSymbolicLink()) return "other";
  const now = readlinkSync(prior.link);
  return now === managedLauncher(state) ? "managed" : now === prior.target ? "original" : "other";
}

// Idempotent: R calls it again after the hop is confirmed (a no-op when the supervisor already did).
export function relinkToManaged(state: string, link: PathLink) {
  recordLegacyPath(state, link);
  relinkRecordedPath(state);
}

// Return to A: restore the recorded link only if it still points to the managed launcher.
export function restoreLegacyPath(state: string): "restored" | "absent" | "changed" {
  const record = recordPath(state);
  if (!existsSync(record)) return "absent";
  const prior = JSON.parse(readFileSync(record, "utf8")) as PathLink;
  const info = lstatSync(prior.link, { throwIfNoEntry: false });
  if (!info?.isSymbolicLink() || readlinkSync(prior.link) !== managedLauncher(state)) {
    if (info?.isSymbolicLink() && readlinkSync(prior.link) === prior.target) unlinkSync(record);
    return info?.isSymbolicLink() && readlinkSync(prior.link) === prior.target ? "restored" : "changed";
  }
  swap(prior.link, prior.target);
  unlinkSync(record);
  return "restored";
}
