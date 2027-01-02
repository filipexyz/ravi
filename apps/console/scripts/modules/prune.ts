// `bun run modules:prune`: deletes every file the pruned cloud modules' globs claim, of any type (`PRUNED_MODULES`:
// cut modules that no remaining file imports), the way the open distribution drops them. CI runs it, after composing the open root and
// before the typecheck: open code that still imports one of those files then fails to compile, which is the
// proof that the cut holds. It changes the working tree; run it on a throwaway checkout.
//
// Flags: --dry-run lists the files without deleting them.

import { rmSync } from "node:fs";
import { join } from "node:path";
import { listPrunableFiles, loadManifests, prunedSourceFiles } from "./contract";

const root = process.cwd();
const files = prunedSourceFiles(loadManifests(root), listPrunableFiles(root));
const dryRun = process.argv.includes("--dry-run");

for (const file of files) {
  if (dryRun) console.log(file);
  else rmSync(join(root, file));
}
console.log(`${dryRun ? "would remove" : "removed"} ${files.length} file(s) of pruned cloud modules`);
