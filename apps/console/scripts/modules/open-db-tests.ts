// `bun scripts/modules/open-db-tests.ts`: prints, on one line, the database test files (`*.db.test.ts`) that no cloud
// module owns. CI runs them a second time with the open composition root and the pruned modules removed, as the
// open distribution is built: `files=$(bun scripts/modules/open-db-tests.ts)` and then `bun test $files`, the list on a line of its
// own so that a failing script stops the step (a failing `$(...)` inside `bun test $(...)` is ignored under `bash -e`, and
// `bun test` with no files runs the whole suite). A cloud module's suites assume the
// cloud wiring (its consumers, its service) and are left out. Run it after `modules:prune`, so deleted files are not listed.

import { listSourceFiles, loadManifests, openOwnedFiles } from "./contract";

const root = process.cwd();
const files = openOwnedFiles(
  loadManifests(root),
  listSourceFiles(root).filter((file) => file.endsWith(".db.test.ts")),
);
if (files.length === 0) {
  console.error("no database test file is owned by open code");
  process.exit(1);
}
console.log(files.join(" "));
