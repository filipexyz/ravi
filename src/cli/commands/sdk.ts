import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import { resolveCallerPath } from "../caller-cwd.js";
import "reflect-metadata";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { Command, CommandAccess, Group, Option, Returns } from "../decorators.js";
import { fail } from "../context.js";
import { getRegistry } from "../registry-snapshot.js";
import { ContractError, contractFail } from "../agent-contract.js";
import {
  dartSdkSources,
  snapshotSpecJson,
  swiftSdkSources,
  typeScriptSdkSources,
} from "../../sdk/committed-artifacts.js";
import { compareSdkSource, type EmittedSdk } from "../../sdk/client-codegen/index.js";
import {
  compareSwiftSdkSource,
  type EmittedSwiftSdk,
  type GeneratedSwiftSdkFile,
} from "../../sdk/swift-codegen/index.js";
import { compareDartSdkSource, type EmittedDartSdk, type GeneratedDartSdkFile } from "../../sdk/dart-codegen/index.js";

/** OpenAPI JSON as committed (fixed `info.version`; see `src/sdk/committed-artifacts.ts`). */
function buildSpecJson(): string {
  return snapshotSpecJson(getRegistry());
}

function writeFileSafe(target: string, body: string): string {
  // The caller's turn must be allowed to write there (a limited person only in its workspace).
  const absolute = resolve(resolveCallerPath(target, "write"));
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, body, "utf8");
  return absolute;
}

function failSdkCommand(error: unknown): never {
  if (error instanceof ContractError) throw error;
  fail(error instanceof Error ? error.message : String(error));
}

const DEFAULT_CLIENT_OUT_DIR = "packages/ravi-os-sdk/src";
const DEFAULT_TYPESCRIPT_SDK_VERSION = "0.2.1";
const DEFAULT_SWIFT_SDK_VERSION = "0.1.0";
const DEFAULT_DART_SDK_VERSION = "0.1.0";
const DEFAULT_OPENAPI_SNAPSHOT_PATH = "docs/openapi.json";
const GENERATED_FILES = ["client.ts", "schemas.ts", "types.ts", "version.ts", "streaming.generated.ts"] as const;
const DEFAULT_SWIFT_OUT_DIR = "packages/ravi-os-swift-sdk/Sources/RaviSDK";
const GENERATED_SWIFT_FILES = [
  "RaviClient.generated.swift",
  "RaviTypes.generated.swift",
  "RaviSchemas.generated.swift",
  "RaviVersion.generated.swift",
  "RaviStreaming.generated.swift",
] as const;
const DEFAULT_DART_OUT_DIR = "packages/ravi-os-dart-sdk/lib/src";
const GENERATED_DART_FILES = [
  "ravi_client.generated.dart",
  "ravi_types.generated.dart",
  "ravi_schemas.generated.dart",
  "ravi_version.generated.dart",
  "ravi_streaming.generated.dart",
] as const;

type GeneratedFileName = (typeof GENERATED_FILES)[number];
type GeneratedSwiftFileName = (typeof GENERATED_SWIFT_FILES)[number];
type GeneratedDartFileName = (typeof GENERATED_DART_FILES)[number];

const sdkWrittenFileReturnSchema = z.object({
  file: z.string(),
  path: z.string(),
  bytes: z.number(),
});

const sdkDriftReturnSchema = z.object({
  file: z.string(),
  reason: z.string(),
  path: z.string(),
});

const openApiEmitReturnSchema = z.union([
  z.object({
    status: z.literal("stdout"),
    bytes: z.number(),
  }),
  z.object({
    status: z.literal("written"),
    path: z.string(),
    bytes: z.number(),
  }),
]);

const openApiCheckReturnSchema = z.object({
  path: z.string(),
  drift: z.boolean(),
  liveBytes: z.number(),
  storedBytes: z.number(),
});

const sdkGenerateReturnSchema = z.object({
  status: z.literal("written"),
  dir: z.string(),
  files: z.array(sdkWrittenFileReturnSchema),
});

const sdkCheckReturnSchema = z.object({
  dir: z.string(),
  drift: z.array(sdkDriftReturnSchema),
  files: z.array(z.string()),
});

function generatedSources(version: string, stamp = false): EmittedSdk {
  return typeScriptSdkSources(getRegistry(), version, stamp);
}

function generatedSourceMap(emitted: EmittedSdk): Record<GeneratedFileName, string> {
  return {
    "client.ts": emitted.client,
    "schemas.ts": emitted.schemas,
    "types.ts": emitted.types,
    "version.ts": emitted.version,
    "streaming.generated.ts": emitted.streaming,
  };
}

function generatedSwiftSources(version: string, stamp = false): EmittedSwiftSdk {
  return swiftSdkSources(getRegistry(), version, stamp);
}

function generatedSwiftSourceMap(emitted: EmittedSwiftSdk): Record<GeneratedSwiftFileName, string> {
  return {
    "RaviClient.generated.swift": emitted.client,
    "RaviTypes.generated.swift": emitted.types,
    "RaviSchemas.generated.swift": emitted.schemas,
    "RaviVersion.generated.swift": emitted.version,
    "RaviStreaming.generated.swift": emitted.streaming,
  };
}

function generatedDartSources(version: string, stamp = false): EmittedDartSdk {
  return dartSdkSources(getRegistry(), version, stamp);
}

function generatedDartSourceMap(emitted: EmittedDartSdk): Record<GeneratedDartFileName, string> {
  return {
    "ravi_client.generated.dart": emitted.client,
    "ravi_types.generated.dart": emitted.types,
    "ravi_schemas.generated.dart": emitted.schemas,
    "ravi_version.generated.dart": emitted.version,
    "ravi_streaming.generated.dart": emitted.streaming,
  };
}

@Group({
  name: "sdk.openapi",
  description: "OpenAPI 3.1 emitter for the Ravi CLI registry",
  scope: "open",
})
export class SdkOpenApiCommands {
  @Command({ name: "emit", description: "Emit OpenAPI 3.1 spec from the CLI registry" })
  @CommandAccess({ kind: "mutate", resource: "sdk.openapi", action: "emit", risk: "low" })
  @Returns(openApiEmitReturnSchema)
  emit(
    @Option({
      flags: "--out <path>",
      description: `Write spec JSON to this path (default: ${DEFAULT_OPENAPI_SNAPSHOT_PATH})`,
    })
    out?: string,
    @Option({ flags: "--stdout", description: "Print spec JSON to stdout" }) toStdout?: boolean,
    @Option({ flags: "--json", description: "Print the result payload as JSON" }) asJson?: boolean,
  ) {
    try {
      const json = buildSpecJson();
      if (toStdout && out) {
        fail("Pick exactly one destination: --out <path> or --stdout.");
      }

      if (toStdout) {
        process.stdout.write(`${json}\n`);
        return { status: "stdout", bytes: json.length };
      }

      const target = out?.trim() ? out : DEFAULT_OPENAPI_SNAPSHOT_PATH;
      const absolute = writeFileSafe(target, `${json}\n`);
      const payload = { status: "written" as const, path: absolute, bytes: json.length };
      if (asJson) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        console.log(`Wrote OpenAPI spec to ${absolute} (${json.length} bytes)`);
      }
      return payload;
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }

  @Command({ name: "check", description: "Diff a stored OpenAPI spec against the live registry" })
  @CommandAccess({ kind: "read", resource: "sdk.openapi", action: "check", risk: "low" })
  @Returns(openApiCheckReturnSchema)
  check(
    @Option({ flags: "--against <path>", description: "Path to the stored spec to diff against" }) against?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    try {
      const target = against?.trim();
      if (!target) fail("--against <path> is required.");
      const absolute = resolve(resolveCallerPath(target, "read"));
      let stored: string;
      try {
        stored = readFileSync(absolute, "utf8");
      } catch (error) {
        fail(`Cannot read ${absolute}: ${error instanceof Error ? error.message : String(error)}`);
      }
      const live = `${buildSpecJson()}\n`;
      const drift = stored !== live && stored.trimEnd() !== live.trimEnd();
      const payload = {
        path: absolute,
        drift,
        liveBytes: live.length,
        storedBytes: stored.length,
      };
      if (drift) {
        contractFail(
          "sdk openapi check",
          "OPENAPI_DRIFT",
          `OpenAPI drift detected: ${absolute} differs from the live registry.`,
          {
            ...{
              asJson,
              details: {
                ...payload,
                suggestedAction: "Re-run 'ravi sdk openapi emit --out <path>' to refresh the snapshot",
              },
            },
            diagnostic: errorDiagnostic(`OpenAPI drift detected: ${absolute} differs from the live registry.`, {
              operation: "sdk openapi check",
            }),
          },
        );
      }
      if (asJson) {
        console.log(JSON.stringify(payload, null, 2));
        return payload;
      }
      console.log(`OpenAPI snapshot is current: ${absolute}`);
      return payload;
    } catch (error) {
      failSdkCommand(error);
    }
  }
}

@Group({
  name: "sdk.client",
  description: "TypeScript client codegen for @ravi-os/sdk",
  scope: "open",
})
export class SdkClientCommands {
  @Command({
    name: "generate",
    description: "Generate the four @ravi-os/sdk source files from the live registry",
  })
  @CommandAccess({ kind: "mutate", resource: "sdk.client", action: "generate", risk: "high" })
  @Returns(sdkGenerateReturnSchema)
  generate(
    @Option({
      flags: "--out <path>",
      description: "Target directory for the generated files",
      defaultValue: DEFAULT_CLIENT_OUT_DIR,
    })
    out: string = DEFAULT_CLIENT_OUT_DIR,
    @Option({ flags: "--version <semver>", description: "SDK semver baked into version.ts" })
    version?: string,
    @Option({ flags: "--json", description: "Print the result payload as JSON" })
    asJson?: boolean,
    @Option({
      flags: "--stamp",
      description:
        "Write the real registry hash and git SHA into version.ts (npm release build only; never commit a stamped file)",
    })
    stamp?: boolean,
  ) {
    try {
      const sources = generatedSources(version?.trim() || DEFAULT_TYPESCRIPT_SDK_VERSION, stamp === true);
      const sourceMap = generatedSourceMap(sources);
      const written: { file: GeneratedFileName; path: string; bytes: number }[] = [];
      for (const file of GENERATED_FILES) {
        const target = resolve(out, file);
        writeFileSafe(target, sourceMap[file]);
        written.push({ file, path: target, bytes: sourceMap[file].length });
      }
      const payload = { status: "written" as const, dir: resolve(out), files: written };
      if (asJson) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        for (const w of written) {
          console.log(`Wrote ${w.file} (${w.bytes} bytes) -> ${w.path}`);
        }
      }
      return payload;
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }

  @Command({
    name: "check",
    description: "Compare on-disk @ravi-os/sdk sources to a fresh emit; exit 1 on drift",
  })
  @CommandAccess({ kind: "read", resource: "sdk.client", action: "check", risk: "low" })
  @Returns(sdkCheckReturnSchema)
  check(
    @Option({
      flags: "--out <path>",
      description: "Directory containing the generated files",
      defaultValue: DEFAULT_CLIENT_OUT_DIR,
    })
    out: string = DEFAULT_CLIENT_OUT_DIR,
    @Option({ flags: "--version <semver>", description: "SDK semver baked into version.ts" })
    version?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    try {
      const sources = generatedSources(version?.trim() || DEFAULT_TYPESCRIPT_SDK_VERSION);
      const sourceMap = generatedSourceMap(sources);
      const drift: { file: GeneratedFileName; reason: string; path: string }[] = [];
      const dir = resolve(resolveCallerPath(out, "read"));
      for (const file of GENERATED_FILES) {
        const target = resolve(dir, file);
        let stored: string;
        try {
          stored = readFileSync(target, "utf8");
        } catch (error) {
          drift.push({
            file,
            path: target,
            reason: `missing on disk (${error instanceof Error ? error.message : String(error)})`,
          });
          continue;
        }
        const comparison = compareSdkSource(file, stored, sourceMap[file]);
        if (!comparison.equal) {
          drift.push({
            file,
            path: target,
            reason: comparison.reason ?? "byte mismatch",
          });
        }
      }
      const payload = { dir, drift, files: GENERATED_FILES };
      if (drift.length > 0) {
        contractFail(
          "sdk client check",
          "SDK_CLIENT_DRIFT",
          `${drift.length} TypeScript SDK artifact(s) differ from the live registry.`,
          {
            ...{
              asJson,
              details: {
                ...payload,
                suggestedAction: "Re-run 'ravi sdk client generate' to refresh the generated client",
              },
            },
            diagnostic: errorDiagnostic(`${drift.length} TypeScript SDK artifact(s) differ from the live registry.`, {
              operation: "sdk client check",
            }),
          },
        );
      }
      if (asJson) {
        console.log(JSON.stringify(payload, null, 2));
        return payload;
      }
      console.log(`SDK client artifacts are current at ${dir}.`);
      return payload;
    } catch (error) {
      failSdkCommand(error);
    }
  }
}

@Group({
  name: "sdk.swift",
  description: "Swift client codegen for native Ravi apps",
  scope: "open",
})
export class SdkSwiftCommands {
  @Command({
    name: "generate",
    description: "Generate the Ravi Swift SDK source files from the live registry",
  })
  @CommandAccess({ kind: "mutate", resource: "sdk.swift", action: "generate", risk: "high" })
  @Returns(sdkGenerateReturnSchema)
  generate(
    @Option({
      flags: "--out <path>",
      description: "Target directory for the generated Swift files",
      defaultValue: DEFAULT_SWIFT_OUT_DIR,
    })
    out: string = DEFAULT_SWIFT_OUT_DIR,
    @Option({ flags: "--version <semver>", description: "SDK semver baked into RaviVersion.generated.swift" })
    version?: string,
    @Option({ flags: "--json", description: "Print the result payload as JSON" })
    asJson?: boolean,
    @Option({
      flags: "--stamp",
      description:
        "Write the real registry hash and git SHA into RaviVersion.generated.swift (package builds only; never commit a stamped file)",
    })
    stamp?: boolean,
  ) {
    try {
      const sources = generatedSwiftSources(version?.trim() || DEFAULT_SWIFT_SDK_VERSION, stamp === true);
      const sourceMap = generatedSwiftSourceMap(sources);
      const written: { file: GeneratedSwiftFileName; path: string; bytes: number }[] = [];
      for (const file of GENERATED_SWIFT_FILES) {
        const target = resolve(out, file);
        writeFileSafe(target, sourceMap[file]);
        written.push({ file, path: target, bytes: sourceMap[file].length });
      }
      const payload = { status: "written" as const, dir: resolve(out), files: written };
      if (asJson) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        for (const w of written) {
          console.log(`Wrote ${w.file} (${w.bytes} bytes) -> ${w.path}`);
        }
      }
      return payload;
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }

  @Command({
    name: "check",
    description: "Compare on-disk Ravi Swift SDK sources to a fresh emit; exit 1 on drift",
  })
  @CommandAccess({ kind: "read", resource: "sdk.swift", action: "check", risk: "low" })
  @Returns(sdkCheckReturnSchema)
  check(
    @Option({
      flags: "--out <path>",
      description: "Directory containing the generated Swift files",
      defaultValue: DEFAULT_SWIFT_OUT_DIR,
    })
    out: string = DEFAULT_SWIFT_OUT_DIR,
    @Option({ flags: "--version <semver>", description: "SDK semver baked into RaviVersion.generated.swift" })
    version?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    try {
      const sources = generatedSwiftSources(version?.trim() || DEFAULT_SWIFT_SDK_VERSION);
      const sourceMap = generatedSwiftSourceMap(sources);
      const drift: { file: GeneratedSwiftFileName; reason: string; path: string }[] = [];
      const dir = resolve(resolveCallerPath(out, "read"));
      for (const file of GENERATED_SWIFT_FILES) {
        const target = resolve(dir, file);
        let stored: string;
        try {
          stored = readFileSync(target, "utf8");
        } catch (error) {
          drift.push({
            file,
            path: target,
            reason: `missing on disk (${error instanceof Error ? error.message : String(error)})`,
          });
          continue;
        }
        const comparison = compareSwiftSdkSource(file as GeneratedSwiftSdkFile, stored, sourceMap[file]);
        if (!comparison.equal) {
          drift.push({
            file,
            path: target,
            reason: comparison.reason ?? "byte mismatch",
          });
        }
      }
      const payload = { dir, drift, files: GENERATED_SWIFT_FILES };
      if (drift.length > 0) {
        contractFail(
          "sdk swift check",
          "SDK_SWIFT_DRIFT",
          `${drift.length} Swift SDK artifact(s) differ from the live registry.`,
          {
            ...{
              asJson,
              details: {
                ...payload,
                suggestedAction: "Re-run 'ravi sdk swift generate' to refresh the generated client",
              },
            },
            diagnostic: errorDiagnostic(`${drift.length} Swift SDK artifact(s) differ from the live registry.`, {
              operation: "sdk swift check",
            }),
          },
        );
      }
      if (asJson) {
        console.log(JSON.stringify(payload, null, 2));
        return payload;
      }
      console.log(`Swift SDK artifacts are current at ${dir}.`);
      return payload;
    } catch (error) {
      failSdkCommand(error);
    }
  }
}

@Group({
  name: "sdk.dart",
  description: "Dart client codegen for ravi_sdk",
  scope: "open",
})
export class SdkDartCommands {
  @Command({
    name: "generate",
    description: "Generate the Ravi Dart SDK source files from the live registry",
  })
  @CommandAccess({ kind: "mutate", resource: "sdk.dart", action: "generate", risk: "high" })
  @Returns(sdkGenerateReturnSchema)
  generate(
    @Option({
      flags: "--out <path>",
      description: "Target directory for the generated Dart files",
      defaultValue: DEFAULT_DART_OUT_DIR,
    })
    out: string = DEFAULT_DART_OUT_DIR,
    @Option({ flags: "--version <semver>", description: "SDK semver baked into ravi_version.generated.dart" })
    version?: string,
    @Option({ flags: "--json", description: "Print the result payload as JSON" })
    asJson?: boolean,
    @Option({
      flags: "--stamp",
      description:
        "Write the real registry hash and git SHA into ravi_version.generated.dart (package builds only; never commit a stamped file)",
    })
    stamp?: boolean,
  ) {
    try {
      const sources = generatedDartSources(version?.trim() || DEFAULT_DART_SDK_VERSION, stamp === true);
      const sourceMap = generatedDartSourceMap(sources);
      const written: { file: GeneratedDartFileName; path: string; bytes: number }[] = [];
      for (const file of GENERATED_DART_FILES) {
        const target = resolve(out, file);
        writeFileSafe(target, sourceMap[file]);
        written.push({ file, path: target, bytes: sourceMap[file].length });
      }
      const payload = { status: "written" as const, dir: resolve(out), files: written };
      if (asJson) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        for (const w of written) {
          console.log(`Wrote ${w.file} (${w.bytes} bytes) -> ${w.path}`);
        }
      }
      return payload;
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }

  @Command({
    name: "check",
    description: "Compare on-disk Ravi Dart SDK sources to a fresh emit; exit 1 on drift",
  })
  @CommandAccess({ kind: "read", resource: "sdk.dart", action: "check", risk: "low" })
  @Returns(sdkCheckReturnSchema)
  check(
    @Option({
      flags: "--out <path>",
      description: "Directory containing the generated Dart files",
      defaultValue: DEFAULT_DART_OUT_DIR,
    })
    out: string = DEFAULT_DART_OUT_DIR,
    @Option({ flags: "--version <semver>", description: "SDK semver baked into ravi_version.generated.dart" })
    version?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    try {
      const sources = generatedDartSources(version?.trim() || DEFAULT_DART_SDK_VERSION);
      const sourceMap = generatedDartSourceMap(sources);
      const drift: { file: GeneratedDartFileName; reason: string; path: string }[] = [];
      const dir = resolve(resolveCallerPath(out, "read"));
      for (const file of GENERATED_DART_FILES) {
        const target = resolve(dir, file);
        let stored: string;
        try {
          stored = readFileSync(target, "utf8");
        } catch (error) {
          drift.push({
            file,
            path: target,
            reason: `missing on disk (${error instanceof Error ? error.message : String(error)})`,
          });
          continue;
        }
        const comparison = compareDartSdkSource(file as GeneratedDartSdkFile, stored, sourceMap[file]);
        if (!comparison.equal) {
          drift.push({
            file,
            path: target,
            reason: comparison.reason ?? "byte mismatch",
          });
        }
      }
      const payload = { dir, drift, files: GENERATED_DART_FILES };
      if (drift.length > 0) {
        contractFail(
          "sdk dart check",
          "SDK_DART_DRIFT",
          `${drift.length} Dart SDK artifact(s) differ from the live registry.`,
          {
            ...{
              asJson,
              details: {
                ...payload,
                suggestedAction: "Re-run 'ravi sdk dart generate' to refresh the generated client",
              },
            },
            diagnostic: errorDiagnostic(`${drift.length} Dart SDK artifact(s) differ from the live registry.`, {
              operation: "sdk dart check",
            }),
          },
        );
      }
      if (asJson) {
        console.log(JSON.stringify(payload, null, 2));
        return payload;
      }
      console.log(`Dart SDK artifacts are current at ${dir}.`);
      return payload;
    } catch (error) {
      failSdkCommand(error);
    }
  }
}
