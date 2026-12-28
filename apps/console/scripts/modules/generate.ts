// Generate from exactly the manifests on disk. The private checkout defaults to
// cloud. The open export supplies --distribution oss, including for --check.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  COMPOSITION_ROOT, CONTRIBUTION_POINT_TYPES, REGISTRY_FILE,
  buildRegistry, loadManifests, renderCompositionRoot, renderContributionRoot, renderRegistry,
  type Distribution, type ModuleManifest,
} from "./contract";

export function generatedFiles(manifests: ModuleManifest[], distribution: Distribution) {
  const result = new Map([
    [REGISTRY_FILE, renderRegistry(buildRegistry(manifests))],
    [COMPOSITION_ROOT, renderCompositionRoot(manifests, distribution)],
  ]);
  for (const [point, spec] of Object.entries(CONTRIBUTION_POINT_TYPES)) {
    result.set(spec.root, renderContributionRoot(manifests, distribution, point));
  }
  return result;
}

export function generate(root: string, distribution: Distribution, check = false) {
  const manifests = loadManifests(root);
  for (const [file, expected] of generatedFiles(manifests, distribution)) {
    const path = join(root, file);
    if (!check) writeFileSync(path, expected);
    else if (readFileSync(path, "utf8") !== expected) throw Error(`Stale generated file: ${file}`);
  }
}

if (import.meta.main) {
  const flag = process.argv.indexOf("--distribution");
  const distribution = flag >= 0 ? process.argv[flag + 1] : "cloud";
  if (distribution !== "oss" && distribution !== "cloud") {
    console.error("--distribution must be oss or cloud");
    process.exit(2);
  }
  generate(process.cwd(), distribution, process.argv.includes("--check"));
}
