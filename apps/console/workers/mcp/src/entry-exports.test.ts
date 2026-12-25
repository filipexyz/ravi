import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import * as entry from "./index";

/**
 * Why this test exists: workerd refuses to start a Worker whose entry module exports anything but the default handler, classes
 * and functions ("Incorrect type for map entry 'X': the provided value is not of type 'function or ExportedHandler'"). Two
 * exported numbers in `index.ts` once passed every unit test, the typecheck and `wrangler deploy --dry-run`, and would have
 * taken mcp.borda.example.test down at deploy. Constants, types and helpers belong in other modules; `bun run mcp:worker:start-check`
 * starts the entry in workerd for real.
 *
 * The public list of Durable Object bindings (`../durable-objects.toml`) ships with the Worker and a deployment copies it
 * into its own configuration, so it must agree with the code in both directions: every binding the Worker declares in
 * `env.ts`, every Durable Object class the entry exports and every class a migration creates, no more and no less.
 */
const WORKER = join(import.meta.dir, "..");
const PUBLIC_CONFIG = join(WORKER, "durable-objects.toml");
const DEPLOYMENT_CONFIG = join(WORKER, "..", "..", "wrangler.mcp.toml");
const ENV_SOURCE = join(import.meta.dir, "env.ts");

interface Binding {
  name?: unknown;
  class_name?: unknown;
}
interface Migration {
  [key: string]: unknown;
}
interface DurableObjectsConfig {
  durable_objects?: { bindings?: Binding[] };
  migrations?: Migration[];
}

/** The migration keys this test knows how to fold; any other (a rename, a transfer) has to be taught here first. */
const MIGRATION_KEYS = new Set(["tag", "new_sqlite_classes", "new_classes", "deleted_classes"]);

function parseConfig(text: string): DurableObjectsConfig {
  return Bun.TOML.parse(text) as DurableObjectsConfig;
}

/** The members of `McpWorkerEnv` typed as `DurableObjectNamespace`: the binding names the Worker reads. */
function namespaceBindingsIn(envSource: string): string[] {
  const body = envSource.match(/export interface McpWorkerEnv\s*\{([\s\S]*?)\n\}/)?.[1];
  if (body === undefined) throw new Error("env.ts does not declare `export interface McpWorkerEnv`");
  return [...body.matchAll(/^\s*([A-Za-z0-9_]+)\??\s*:\s*DurableObjectNamespace\s*;/gm)].map((match) => match[1]!).sort();
}

/** The classes the entry exports that are Durable Objects: an exported class with a `fetch` or `alarm` handler. */
function durableObjectClassesIn(exports: Record<string, unknown>): string[] {
  return Object.entries(exports)
    .filter(([name, value]) => name !== "default" && isClass(value))
    .filter(([, value]) => {
      const prototype = (value as { prototype?: Record<string, unknown> }).prototype;
      return typeof prototype?.fetch === "function" || typeof prototype?.alarm === "function";
    })
    .map(([name]) => name)
    .sort();
}

function isClass(value: unknown): boolean {
  return typeof value === "function" && Function.prototype.toString.call(value).startsWith("class ");
}

function difference(left: readonly string[], right: readonly string[]): string[] {
  const other = new Set(right);
  return [...new Set(left)].filter((item) => !other.has(item)).sort();
}

/** Every way the public configuration disagrees with the Worker; empty when they agree. */
function durableObjectsProblems(
  config: DurableObjectsConfig,
  envBindings: readonly string[],
  exports: Record<string, unknown>,
): string[] {
  const problems: string[] = [];
  const bindings = config.durable_objects?.bindings ?? [];
  if (bindings.length === 0) problems.push("no [[durable_objects.bindings]]");
  const names: string[] = [];
  const classNames: string[] = [];
  for (const [index, binding] of bindings.entries()) {
    if (typeof binding.name !== "string" || typeof binding.class_name !== "string") {
      problems.push(`binding ${index + 1} needs a string name and class_name`);
      continue;
    }
    if (names.includes(binding.name)) problems.push(`binding ${binding.name} is listed twice`);
    names.push(binding.name);
    classNames.push(binding.class_name);
  }

  for (const name of difference(names, envBindings)) problems.push(`binding ${name} is not a DurableObjectNamespace in env.ts`);
  for (const name of difference(envBindings, names)) problems.push(`env.ts declares ${name} but no binding names it`);

  const live = new Set<string>();
  const tags = new Set<string>();
  const migrations = config.migrations ?? [];
  if (migrations.length === 0) problems.push("no [[migrations]]");
  for (const [index, migration] of migrations.entries()) {
    for (const key of Object.keys(migration)) if (!MIGRATION_KEYS.has(key)) problems.push(`migration ${index + 1} uses ${key}, which this test does not fold`);
    const tag = migration.tag;
    if (typeof tag !== "string" || tag.length === 0) problems.push(`migration ${index + 1} has no tag`);
    else if (tags.has(tag)) problems.push(`migration tag ${tag} is used twice`);
    else tags.add(tag);
    const list = (key: string): string[] => {
      const value = migration[key];
      if (value === undefined) return [];
      if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
        problems.push(`migration ${index + 1}: ${key} is not a list of class names`);
        return [];
      }
      return value as string[];
    };
    for (const name of [...list("new_sqlite_classes"), ...list("new_classes")]) {
      if (live.has(name)) problems.push(`migration ${index + 1} creates ${name}, which already exists`);
      live.add(name);
    }
    for (const name of list("deleted_classes")) {
      if (!live.delete(name)) problems.push(`migration ${index + 1} deletes ${name}, which no earlier migration created`);
    }
  }
  for (const name of difference(classNames, [...live])) problems.push(`class ${name} is bound but no migration creates it`);
  for (const name of difference([...live], classNames)) problems.push(`a migration creates ${name} but no binding uses it`);

  const exported = durableObjectClassesIn(exports);
  for (const name of classNames) if (!isClass(exports[name])) problems.push(`class ${name} is bound but the entry does not export it as a class`);
  for (const name of difference(exported, classNames)) problems.push(`the entry exports Durable Object ${name} but no binding uses it`);
  return problems;
}

describe("the Worker's entry module", () => {
  it("exports only the default handler, classes and functions", () => {
    const refused = Object.entries(entry)
      .filter(([name, value]) => (name === "default" ? !isExportedHandler(value) : typeof value !== "function"))
      .map(([name, value]) => `${name} (${typeof value})`);
    expect(refused).toEqual([]);
  });

  it("agrees with the public Durable Object configuration: bindings, migrations and exported classes", () => {
    const config = parseConfig(readFileSync(PUBLIC_CONFIG, "utf8"));
    const envBindings = namespaceBindingsIn(readFileSync(ENV_SOURCE, "utf8"));
    expect(envBindings).toEqual(["RAVI_MCP_RATE_LIMIT_BRIDGE", "RAVI_MCP_RATE_LIMIT_CLIENT"]);
    expect(durableObjectClassesIn(entry as Record<string, unknown>)).toEqual(["BridgeRateLimitDO", "ClientRateLimitDO"]);
    expect(durableObjectsProblems(config, envBindings, entry as Record<string, unknown>)).toEqual([]);
  });

  // The full deployment configuration is not part of the open tree; where it is present it must match the public one.
  it.skipIf(!existsSync(DEPLOYMENT_CONFIG))("the full deployment configuration binds the same classes under the same names and migrations", () => {
    const pick = (config: DurableObjectsConfig) => ({
      bindings: (config.durable_objects?.bindings ?? []).map(({ name, class_name }) => ({ name, class_name })),
      migrations: config.migrations ?? [],
    });
    expect(pick(parseConfig(readFileSync(DEPLOYMENT_CONFIG, "utf8")))).toEqual(pick(parseConfig(readFileSync(PUBLIC_CONFIG, "utf8"))));
  });
});

describe("the check of the public Durable Object configuration", () => {
  // Each case starts from the real files and changes one thing, the way a deployment would drift from the code.
  const realConfig = () => parseConfig(readFileSync(PUBLIC_CONFIG, "utf8"));
  const realEnv = () => namespaceBindingsIn(readFileSync(ENV_SOURCE, "utf8"));
  const realExports = () => ({ ...(entry as Record<string, unknown>) });

  it("refuses a binding renamed in the configuration", () => {
    const config = realConfig();
    config.durable_objects!.bindings![1]!.name = "RAVI_MCP_RATE_LIMIT_CLIENTS";
    expect(durableObjectsProblems(config, realEnv(), realExports())).toEqual([
      "binding RAVI_MCP_RATE_LIMIT_CLIENTS is not a DurableObjectNamespace in env.ts",
      "env.ts declares RAVI_MCP_RATE_LIMIT_CLIENT but no binding names it",
    ]);
  });

  it("refuses a binding the Worker declares that the configuration leaves out", () => {
    const env = [...realEnv(), "RAVI_MCP_NEW_NAMESPACE"].sort();
    expect(durableObjectsProblems(realConfig(), env, realExports())).toEqual(["env.ts declares RAVI_MCP_NEW_NAMESPACE but no binding names it"]);
  });

  it("refuses a configuration without its migration", () => {
    const config = realConfig();
    delete config.migrations;
    expect(durableObjectsProblems(config, realEnv(), realExports())).toEqual([
      "no [[migrations]]",
      "class BridgeRateLimitDO is bound but no migration creates it",
      "class ClientRateLimitDO is bound but no migration creates it",
    ]);
  });

  it("refuses a migration that creates a class no binding uses, or leaves a bound class out", () => {
    const config = realConfig();
    config.migrations![0]!.new_sqlite_classes = ["BridgeRateLimitDO", "OtherDO"];
    expect(durableObjectsProblems(config, realEnv(), realExports())).toEqual([
      "class ClientRateLimitDO is bound but no migration creates it",
      "a migration creates OtherDO but no binding uses it",
    ]);
  });

  it("refuses a migration key it cannot fold", () => {
    const config = realConfig();
    config.migrations!.push({ tag: "v2", renamed_classes: [{ from: "BridgeRateLimitDO", to: "BridgeDO" }] });
    expect(durableObjectsProblems(config, realEnv(), realExports())).toEqual(["migration 2 uses renamed_classes, which this test does not fold"]);
  });

  it("refuses a Durable Object class the entry exports that the configuration does not bind", () => {
    class ThirdRateLimitDO {
      async fetch(): Promise<Response> {
        return new Response(null);
      }
    }
    const exports = { ...realExports(), ThirdRateLimitDO };
    expect(durableObjectsProblems(realConfig(), realEnv(), exports)).toEqual([
      "the entry exports Durable Object ThirdRateLimitDO but no binding uses it",
    ]);
  });

  it("refuses a bound class the entry does not export", () => {
    const exports = realExports();
    delete exports.ClientRateLimitDO;
    expect(durableObjectsProblems(realConfig(), realEnv(), exports)).toEqual([
      "class ClientRateLimitDO is bound but the entry does not export it as a class",
    ]);
  });
});

/** An `ExportedHandler`: an object whose handlers (`fetch`, `scheduled`, …) are functions, with at least `fetch`. */
function isExportedHandler(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const handlers = Object.values(value as Record<string, unknown>);
  return typeof (value as { fetch?: unknown }).fetch === "function" && handlers.every((handler) => typeof handler === "function");
}
