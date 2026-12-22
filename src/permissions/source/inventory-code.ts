import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * Where code outside the permission source still reads or decides permission on its own: five families of
 * identifiers. The inventory counts the LINES that match, per file, over production sources (tests, test helpers and
 * `src/permissions/source/` itself are left out: the source is where those reads will live). It is the tool the
 * architecture test (PR 1a-iii) freezes as a baseline that may only go down, and the list each migration PR shrinks.
 */
export const PERMISSION_CODE_FAMILIES = [
  {
    id: "capability-evaluation",
    label: "Capability evaluation",
    pattern: /\b(canWithCapabilities|isWithheldByDeny|canWithCapabilityContext)\b/,
  },
  {
    id: "chat-grants",
    label: "Per-chat grants table and module",
    pattern: /permission_contact_chat_grants|contact-chat-grants/,
  },
  {
    id: "owner-admin-tags",
    label: "Owner and admin tags",
    pattern: /permission-owner|OWNER_CONTACT_TAG|permission\.admin|permission-admin|permission-superadmin/,
  },
  { id: "agent-ceiling", label: "Agent ceiling readers", pattern: /runtimePermissions/ },
  {
    // The raw names of what a turn is issued with. Asking the source whether a turn is held (`isTurnHeldBelowAgent`,
    // `isActorBreakGlassLimitedContext`) is the target state, so those calls are not counted.
    id: "turn-marks",
    label: "Turn marks",
    pattern:
      /actorBreakGlassWithheld|relayCallerUnrestricted|ownerAuthority|relayNarrowing|userOverlay|actorAuthorizationMode|turnCapabilityCount|turnCapabilities/,
  },
] as const;

export type PermissionCodeFamilyId = (typeof PERMISSION_CODE_FAMILIES)[number]["id"];

export interface PermissionCodeFamilyInventory {
  readonly id: PermissionCodeFamilyId;
  readonly label: string;
  readonly files: number;
  readonly lines: number;
  readonly byFile: readonly { readonly file: string; readonly lines: number }[];
}

/** What a "line" is in the counts, so nobody compares them with another list by accident. */
export const PERMISSION_CODE_COUNT_METHOD =
  "lines that match the family pattern in production .ts files, imports, exports and comments included; tests and src/permissions/source/ left out";

/** A checkout has a few thousand sources; more than this is not a Ravi tree and is refused before it is read. */
export const PERMISSION_CODE_MAX_FILES = 20_000;

export interface PermissionCodeInventory {
  readonly root: string;
  readonly method: string;
  readonly scannedFiles: number;
  readonly families: readonly PermissionCodeFamilyInventory[];
}

const SOURCE_DIR_EXCLUDED = `src${sep}permissions${sep}source${sep}`;

function isProductionSource(relPath: string): boolean {
  if (!relPath.endsWith(".ts")) return false;
  if (relPath.endsWith(".test.ts") || relPath.endsWith(".d.ts")) return false;
  if (relPath.startsWith(`src${sep}test${sep}`)) return false;
  if (relPath.startsWith(SOURCE_DIR_EXCLUDED)) return false;
  return true;
}

/**
 * Symlinks are never followed (`lstat`): a link can loop forever or lead out of the tree, and a source checkout has
 * none that matter here. A tree with more than `PERMISSION_CODE_MAX_FILES` sources is refused.
 */
function listSourceFiles(root: string, maxEntries: number): string[] {
  const out: string[] = [];
  let visited = 0;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === ".git") continue;
      const full = join(dir, entry);
      const info = lstatSync(full);
      if (info.isSymbolicLink()) continue;
      visited += 1;
      if (visited > maxEntries) {
        throw new Error(`The tree under ${root} has more than ${maxEntries} entries: not a Ravi checkout.`);
      }
      if (info.isDirectory()) walk(full);
      else if (isProductionSource(relative(root, full))) out.push(full);
    }
  };
  walk(join(root, "src"));
  return out.sort();
}

/** Scan a source tree. The root must contain `src/`; any read error is raised, never counted as zero. */
export function scanPermissionCode(root: string, options: { maxEntries?: number } = {}): PermissionCodeInventory {
  const files = listSourceFiles(root, options.maxEntries ?? PERMISSION_CODE_MAX_FILES);
  const counts = new Map<PermissionCodeFamilyId, Map<string, number>>(
    PERMISSION_CODE_FAMILIES.map((family) => [family.id, new Map<string, number>()]),
  );
  for (const file of files) {
    const rel = relative(root, file).split(sep).join("/");
    const lines = readFileSync(file, "utf8").split("\n");
    for (const family of PERMISSION_CODE_FAMILIES) {
      let n = 0;
      for (const line of lines) if (family.pattern.test(line)) n += 1;
      if (n > 0) counts.get(family.id)!.set(rel, n);
    }
  }
  return {
    root,
    method: PERMISSION_CODE_COUNT_METHOD,
    scannedFiles: files.length,
    families: PERMISSION_CODE_FAMILIES.map((family) => {
      const byFile = [...counts.get(family.id)!.entries()]
        .map(([file, lines]) => ({ file, lines }))
        .sort((a, b) => b.lines - a.lines || a.file.localeCompare(b.file));
      return {
        id: family.id,
        label: family.label,
        files: byFile.length,
        lines: byFile.reduce((sum, row) => sum + row.lines, 0),
        byFile,
      };
    }),
  };
}
