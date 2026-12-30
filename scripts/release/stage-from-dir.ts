// Offline import of one authorized release into the Ravi release cache, for a
// machine that cannot (or should not) download from GitHub: a lab VM, an
// air-gapped host, a private release repository.
//
//   bun ravi-stage-from-dir.js <dir-with-assets> [--version <v>]
//
// Trust does not come from the files: the release must be authorized by a catalog
// signed with the key of the operator trust anchor already in the account home
// (~/.ravi-release-trust-<platform>.json, ~/.ravi-release-catalog-<platform>.json).
// The pin (sha256 of the manifest) comes from that catalog; the local .json and
// .bin go through the exact same ReleaseStore.stage() path as a download
// (manifest pinned, payload digest, unpack, verifyTree, atomic rename). Only the
// transport changes: the GitHub URL the store asks for is answered from <dir>.
// After this, `bootstrap --next --fresh --execute` and `ravi update --next`
// find the release in the cache and never touch the network for it.
import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { check, hostPlatform, REPOSITORY, stem, type Pin } from "../../src/distribution/artifact.js";
import { installCatalogExclusive } from "../../src/distribution/catalog-fetch.js";
import { choose, ReleaseStore } from "../../src/distribution/releases.js";
import { getRaviStateDir } from "../../src/utils/paths.js";

const args = process.argv.slice(2);
const dir = args[0];
const vi = args.indexOf("--version");
const version = vi > 0 ? args[vi + 1] : undefined;
check(dir && existsSync(dir) && (vi < 0 || (version && args.length === 3)) && (vi > 0 || args.length === 1),
  "usage: stage-from-dir <dir> [--version <v>]");

// A release directory carries its signed catalog. With a key anchor in the home it
// replaces the installed catalog (newer generation only, same signing key); the
// anchor itself is never written here.
const platform = hostPlatform();
const catalogs = ["next", "latest"].map(c => join(resolve(dir), `ravi-${c}-catalog-${platform}.json`)).filter(f => existsSync(f));
check(catalogs.length <= 1, "more than one catalog in the release directory");
// Same writer as ravi update: the generation is compared and replaced under the per-account catalog lock.
const installed = catalogs.length
  ? installCatalogExclusive(JSON.parse(readFileSync(catalogs[0], "utf8")), platform, Date.now(), undefined)
  : null;

const stateDir = resolve(getRaviStateDir());
const store = new ReleaseStore(stateDir);
let pin: Pin;
if (version) {
  const found = store.policy.releases.find(p => p.version === version.replace(/^v/, ""));
  check(found, "version not authorized by the signed catalog");
  pin = found;
} else {
  // Without --version the channel comes from the catalog file in the directory
  // (ravi-latest-catalog-* = stable, ravi-next-catalog-* = next), never a default.
  check(catalogs.length === 1, "pass --version <v> or a directory that holds its signed catalog");
  pin = choose(store.policy, undefined, basename(catalogs[0]).startsWith("ravi-latest-catalog-") ? { stable: true } : { next: true });
}
check(pin.platform === hostPlatform(), "release is for another platform");

const prefix = `https://github.com/${REPOSITORY}/releases/download/v${pin.version}/${stem(pin)}`;
const localGet = async (url: string) => {
  check([".json", ".bin", ".bin.gz"].some(ext => url === prefix + ext), "unexpected asset request " + url);
  const file = join(resolve(dir), basename(new URL(url).pathname));
  if (!existsSync(file)) return new Response(null, { status: 404 });
  return new Response(Bun.file(file).stream(), { status: 200 });
};
const staged = await store.stage(pin.sha256, localGet as never);
console.log(JSON.stringify({ staged: pin, cwd: staged.cwd, stateDir,
  catalog: installed ? { epoch: installed.catalog.epoch, changed: installed.changed } : null }));
