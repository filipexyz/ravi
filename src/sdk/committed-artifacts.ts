/**
 * What the generators write into the repository, as opposed to what a live
 * endpoint or a release build gets.
 *
 * The committed snapshots (`docs/openapi.json`, `openapi.json`) and SDK
 * version files (TypeScript, Swift, Dart) used to carry three values that
 * depend on the whole registry or on the commit: the OpenAPI `info.version`
 * (hash of the spec), `REGISTRY_HASH` and `GIT_SHA`. Each is one line, and
 * every pull request that adds a command (or, for `GIT_SHA`, that regenerates
 * at all) rewrote it, so two open pull requests always conflicted there and
 * had to be republished after each merge into `dev`, which reopened the CI
 * queue for all of them.
 *
 * The committed files now carry fixed values for those lines, so a generated
 * file only changes where a command changed. The drift checks
 * (`ravi sdk openapi check`, `ravi sdk client|swift|dart check`) compare the
 * same function the generators write, byte for byte, so a pull request that
 * forgot to regenerate is still caught. The live gateway endpoint keeps the
 * spec hash, and a package build stamps the real registry hash and git SHA
 * into what it ships (`ravi sdk client|swift|dart generate --stamp`; the npm
 * release does it for `@ravi-os/sdk` after its commit step). A stamped file is
 * never committed: the drift check reports it as drift.
 */

import { execSync } from "node:child_process";
import type { RegistrySnapshot } from "../cli/registry-snapshot.js";
import { computeRegistryHash, UNSTAMPED_GIT_SHA, UNSTAMPED_REGISTRY_HASH } from "./client-codegen/registry-hash.js";
import { emitAll, type EmittedSdk } from "./client-codegen/emit-files.js";
import { emitAllDart, type EmittedDartSdk } from "./dart-codegen/emit-files.js";
import { emitJson, SNAPSHOT_INFO_VERSION } from "./openapi/emit.js";
import { emitAllSwift, type EmittedSwiftSdk } from "./swift-codegen/emit-files.js";

/** OpenAPI JSON exactly as committed to `docs/openapi.json` and `openapi.json`. */
export function snapshotSpecJson(registry: RegistrySnapshot): string {
  return emitJson(registry, { fixedVersion: SNAPSHOT_INFO_VERSION });
}

export interface VersionIdentity {
  registryHash: string;
  gitSha: string;
}

/**
 * Registry hash and git SHA for a generated version file. Without `stamp`
 * (every committed file) they are fixed values; with `stamp` (the npm release
 * build, after its commit) they are the real ones.
 */
export function versionIdentity(registry: RegistrySnapshot, stamp: boolean): VersionIdentity {
  if (!stamp) return { registryHash: UNSTAMPED_REGISTRY_HASH, gitSha: UNSTAMPED_GIT_SHA };
  return { registryHash: computeRegistryHash(registry), gitSha: detectGitSha() };
}

function detectGitSha(): string {
  try {
    return execSync("git rev-parse --short=12 HEAD", {
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
  } catch {
    // no-cause: Outside a git checkout the SHA is informational only; "unknown" is the documented value.
    return UNSTAMPED_GIT_SHA;
  }
}

/** TypeScript SDK sources (`packages/ravi-os-sdk/src`). `stamp` only for the npm release build. */
export function typeScriptSdkSources(registry: RegistrySnapshot, sdkVersion: string, stamp = false): EmittedSdk {
  return emitAll(registry, { version: { sdkVersion, ...versionIdentity(registry, stamp) } });
}

/** Swift SDK sources (`packages/ravi-os-swift-sdk/Sources/RaviSDK`). `stamp` only when building a package. */
export function swiftSdkSources(registry: RegistrySnapshot, sdkVersion: string, stamp = false): EmittedSwiftSdk {
  return emitAllSwift(registry, { version: { sdkVersion, ...versionIdentity(registry, stamp) } });
}

/** Dart SDK sources (`packages/ravi-os-dart-sdk/lib/src`). `stamp` only when building a package. */
export function dartSdkSources(registry: RegistrySnapshot, sdkVersion: string, stamp = false): EmittedDartSdk {
  return emitAllDart(registry, { version: { sdkVersion, ...versionIdentity(registry, stamp) } });
}
