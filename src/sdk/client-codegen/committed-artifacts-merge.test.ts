import "reflect-metadata";
import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Arg, Command, Group, Option, Returns } from "../../cli/decorators.js";
import { buildRegistry, getRegistry, type RegistrySnapshot } from "../../cli/registry-snapshot.js";
import { compareSdkSource, type GeneratedSdkFile } from "./index.js";
import { compareDartSdkSource, type GeneratedDartSdkFile } from "../dart-codegen/index.js";
import { compareSwiftSdkSource, type GeneratedSwiftSdkFile } from "../swift-codegen/index.js";
import {
  dartSdkSources,
  snapshotSpecJson,
  swiftSdkSources,
  typeScriptSdkSources,
  versionIdentity,
} from "../committed-artifacts.js";

// A small registry spread over the alphabet, so the two branches below add their
// commands in different places of every generated file, like two real pull requests.
@Group({ name: "accounts", description: "Accounts", scope: "open" })
class Accounts {
  @Command({ name: "list", description: "List accounts" })
  @Returns(z.object({ ids: z.array(z.string()) }))
  list(@Option({ flags: "--limit <n>", description: "Max rows" }) limit?: string) {
    void limit;
  }

  @Command({ name: "show", description: "Show one account" })
  @Returns(z.object({ id: z.string(), name: z.string() }))
  show(@Arg("id", { description: "Account id" }) id: string) {
    void id;
  }
}

@Group({ name: "billing", description: "Billing", scope: "open" })
class Billing {
  @Command({ name: "charge", description: "Charge an account" })
  @Returns(z.object({ ok: z.boolean() }))
  charge(@Arg("id") id: string, @Option({ flags: "--amount <n>", description: "Amount" }) amount?: string) {
    void id;
    void amount;
  }
}

@Group({ name: "notes", description: "Notes", scope: "open" })
class Notes {
  @Command({ name: "add", description: "Add a note" })
  @Returns(z.object({ id: z.string() }))
  add(@Arg("text") text: string) {
    void text;
  }

  @Command({ name: "list", description: "List notes" })
  @Returns(z.object({ notes: z.array(z.object({ id: z.string(), text: z.string() })) }))
  list() {}
}

@Group({ name: "zeta", description: "Zeta", scope: "open" })
class Zeta {
  @Command({ name: "ping", description: "Ping" })
  @Returns(z.object({ pong: z.literal(true) }))
  ping() {}
}

// Branch A: a new group with a new command, near the top of the alphabet.
@Group({ name: "billing.refunds", description: "Refunds", scope: "open" })
class BranchARefunds {
  @Command({ name: "issue", description: "Issue a refund" })
  @Returns(z.object({ refundId: z.string(), status: z.enum(["pending", "done"]) }))
  issue(@Arg("chargeId") chargeId: string, @Option({ flags: "--reason <text>", description: "Why" }) reason?: string) {
    void chargeId;
    void reason;
  }
}

// Branch B: a new group with a new command, near the bottom of the alphabet.
@Group({ name: "reports", description: "Reports", scope: "open" })
class BranchBReports {
  @Command({ name: "export", description: "Export a report" })
  @Returns(z.object({ url: z.string(), rows: z.number() }))
  export(@Arg("name") name: string, @Option({ flags: "--format <f>", description: "csv or json" }) format?: string) {
    void name;
    void format;
  }
}

// Branch C: one more command in the existing group "accounts".
@Group({ name: "accounts", description: "Accounts", scope: "open" })
class BranchCAccounts {
  @Command({ name: "close", description: "Close an account" })
  @Returns(z.object({ closed: z.boolean() }))
  close(@Arg("id") id: string) {
    void id;
  }
}

// Branch D: one more command in the existing group "notes".
@Group({ name: "notes", description: "Notes", scope: "open" })
class BranchDNotes {
  @Command({ name: "archive", description: "Archive a note" })
  @Returns(z.object({ archived: z.boolean() }))
  archive(@Arg("id") id: string, @Option({ flags: "--force", description: "Skip checks" }) force?: boolean) {
    void id;
    void force;
  }
}

const BASE = [Accounts, Billing, Notes, Zeta];

/** Every committed generated file, keyed by its path in the repository. */
function committedFiles(registry: RegistrySnapshot): Record<string, string> {
  const ts = typeScriptSdkSources(registry, "0.2.1");
  const swift = swiftSdkSources(registry, "0.1.0");
  const dart = dartSdkSources(registry, "0.1.0");
  const spec = `${snapshotSpecJson(registry)}\n`;
  return {
    "docs/openapi.json": spec,
    "openapi.json": spec,
    "ts/client.ts": ts.client,
    "ts/schemas.ts": ts.schemas,
    "ts/types.ts": ts.types,
    "ts/version.ts": ts.version,
    "ts/streaming.generated.ts": ts.streaming,
    "swift/RaviClient.generated.swift": swift.client,
    "swift/RaviTypes.generated.swift": swift.types,
    "swift/RaviSchemas.generated.swift": swift.schemas,
    "swift/RaviVersion.generated.swift": swift.version,
    "swift/RaviStreaming.generated.swift": swift.streaming,
    "dart/ravi_client.generated.dart": dart.client,
    "dart/ravi_types.generated.dart": dart.types,
    "dart/ravi_schemas.generated.dart": dart.schemas,
    "dart/ravi_version.generated.dart": dart.version,
    "dart/ravi_streaming.generated.dart": dart.streaming,
  };
}

const workDir = mkdtempSync(join(tmpdir(), "ravi-generated-merge-"));
afterAll(() => {
  if (!process.env.KEEP_MERGE_DIR) rmSync(workDir, { recursive: true, force: true });
  else console.log(workDir);
});

/** Three-way merge with git's own algorithm, as a merge of the two branches would do. */
function mergeThreeWay(name: string, base: string, ours: string, theirs: string): { conflicts: number; text: string } {
  const safe = name.replace(/[^a-z0-9.]+/gi, "_");
  const paths = ["ours", "base", "theirs"].map((side) => join(workDir, `${safe}.${side}`));
  writeFileSync(paths[0]!, ours);
  writeFileSync(paths[1]!, base);
  writeFileSync(paths[2]!, theirs);
  const result = spawnSync("git", ["merge-file", "-p", paths[0]!, paths[1]!, paths[2]!], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status === null || result.status < 0) {
    throw new Error(`git merge-file failed: ${result.stderr}`);
  }
  return { conflicts: result.status, text: result.stdout };
}

function expectCleanMerge(label: string, baseClasses: Function[], branchOne: Function[], branchTwo: Function[]) {
  describe(label, () => {
    const base = committedFiles(buildRegistry(baseClasses as never));
    const one = committedFiles(buildRegistry([...baseClasses, ...branchOne] as never));
    const two = committedFiles(buildRegistry([...baseClasses, ...branchTwo] as never));
    const both = committedFiles(buildRegistry([...baseClasses, ...branchOne, ...branchTwo] as never));

    for (const file of Object.keys(base)) {
      it(`${file} merges without conflict and equals the file generated from both branches`, () => {
        const merged = mergeThreeWay(`${label}-${file}`, base[file]!, one[file]!, two[file]!);
        expect(merged.conflicts).toBe(0);
        expect(merged.text).toBe(both[file]!);
      });
    }

    it("each branch really changes the generated files (the merge above is not trivial)", () => {
      for (const file of ["openapi.json", "ts/client.ts", "ts/schemas.ts", "swift/RaviClient.generated.swift"]) {
        expect(one[file]).not.toBe(base[file]);
        expect(two[file]).not.toBe(base[file]);
      }
    });
  });
}

expectCleanMerge("two pull requests that add new groups", BASE, [BranchARefunds], [BranchBReports]);
expectCleanMerge("two pull requests that add commands to existing groups", BASE, [BranchCAccounts], [BranchDNotes]);

describe("the real Ravi registry: two pull requests that each add one command", () => {
  // Two commands of the real registry, far apart in the sorted order, play "added by pull request one" and "added
  // by pull request two": the base is the registry without both. Commands next to each other in the sorted order
  // still conflict, as two hand-written insertions in the same place of any file would.
  const full = getRegistry();
  const names = full.commands
    .filter((cmd) => !cmd.cliOnly)
    .map((cmd) => cmd.fullName)
    .sort();
  const without = (drop: string[]): RegistrySnapshot => ({
    ...full,
    commands: full.commands.filter((cmd) => !drop.includes(cmd.fullName)),
  });
  const pairs: Array<[number, number]> = [
    [0.1, 0.6],
    [0.3, 0.85],
    [0.5, 0.52],
  ];
  const fullFiles = committedFiles(full);

  for (const [first, second] of pairs) {
    const one = names[Math.floor(names.length * first)]!;
    const two = names[Math.floor(names.length * second)]!;
    it(`${one} and ${two}: every generated file merges clean into the file generated with both`, () => {
      expect(Math.abs(names.indexOf(one) - names.indexOf(two))).toBeGreaterThan(1);
      const base = committedFiles(without([one, two]));
      const withOne = committedFiles(without([two]));
      const withTwo = committedFiles(without([one]));
      for (const file of Object.keys(base)) {
        const merged = mergeThreeWay(`real-${file}`, base[file]!, withOne[file]!, withTwo[file]!);
        expect({ file, conflicts: merged.conflicts }).toEqual({ file, conflicts: 0 });
        expect(merged.text === fullFiles[file]).toBe(true);
      }
    }, 120_000);
  }
});

describe("committed generated files: the drift check still catches a branch that did not regenerate", () => {
  const base = committedFiles(buildRegistry(BASE));
  const branchA = committedFiles(buildRegistry([...BASE, BranchARefunds]));

  it("OpenAPI snapshot", () => {
    // `ravi sdk openapi check` compares the stored file with the live output byte for byte.
    expect(base["openapi.json"]).not.toBe(branchA["openapi.json"]);
  });

  it("TypeScript, Swift and Dart sources", () => {
    const ts: GeneratedSdkFile[] = ["client.ts", "schemas.ts", "types.ts"];
    for (const file of ts) {
      expect(compareSdkSource(file, base[`ts/${file}`]!, branchA[`ts/${file}`]!).equal).toBe(false);
    }
    const swift: GeneratedSwiftSdkFile[] = ["RaviClient.generated.swift", "RaviSchemas.generated.swift"];
    for (const file of swift) {
      expect(compareSwiftSdkSource(file, base[`swift/${file}`]!, branchA[`swift/${file}`]!).equal).toBe(false);
    }
    const dart: GeneratedDartSdkFile[] = ["ravi_client.generated.dart", "ravi_schemas.generated.dart"];
    for (const file of dart) {
      expect(compareDartSdkSource(file, base[`dart/${file}`]!, branchA[`dart/${file}`]!).equal).toBe(false);
    }
  });
});

describe("version identity", () => {
  it("committed files carry fixed values; only the release stamp writes the real hash", () => {
    const registry = buildRegistry(BASE);
    expect(versionIdentity(registry, false)).toEqual({ registryHash: "unstamped", gitSha: "unknown" });
    const stamped = versionIdentity(registry, true);
    expect(stamped.registryHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    const tsStamped = typeScriptSdkSources(registry, "0.2.1", true).version;
    expect(tsStamped).toContain(`export const REGISTRY_HASH = "${stamped.registryHash}";`);
    expect(swiftSdkSources(registry, "0.1.0", true).version).toContain(
      `public let RAVI_REGISTRY_HASH = "${stamped.registryHash}"`,
    );
    expect(dartSdkSources(registry, "0.1.0", true).version).toContain(
      `const raviRegistryHash = "${stamped.registryHash}";`,
    );
  });

  it("a stamped version file committed by mistake is reported as drift", () => {
    const registry = buildRegistry(BASE);
    const committed = typeScriptSdkSources(registry, "0.2.1").version;
    const stamped = typeScriptSdkSources(registry, "0.2.1", true).version;
    expect(compareSdkSource("version.ts", stamped, committed).equal).toBe(false);
    expect(
      compareSwiftSdkSource(
        "RaviVersion.generated.swift",
        swiftSdkSources(registry, "0.1.0", true).version,
        swiftSdkSources(registry, "0.1.0").version,
      ).equal,
    ).toBe(false);
    expect(
      compareDartSdkSource(
        "ravi_version.generated.dart",
        dartSdkSources(registry, "0.1.0", true).version,
        dartSdkSources(registry, "0.1.0").version,
      ).equal,
    ).toBe(false);
  });

  it("the committed snapshot keeps a fixed info.version", () => {
    const spec = JSON.parse(snapshotSpecJson(buildRegistry(BASE))) as { info: { version: string } };
    expect(spec.info.version).toBe("snapshot");
  });

  it("the committed snapshots in the repository are fixed too", () => {
    for (const file of ["docs/openapi.json", "openapi.json"]) {
      const text = readFileSync(join(import.meta.dir, "..", "..", "..", file), "utf8");
      expect(text).toContain('"version": "snapshot"');
    }
  });
});
