// Module contract for the Console (see `.ravi/specs/console/modules/SPEC.md`).
//
// Every area of the Console declares a `modules/<id>/module.json`: which
// services it provides and requires, which feature keys, tables, jobs and
// Pages connectors it owns, and which source files belong to it. This file
// loads those manifests, reads the facts they describe from the code
// (Drizzle schema, feature catalog, Vercel and Worker crons, Pages connector
// catalog, imports) and checks that the two agree. It does not change runtime
// behavior: nothing in `src/` reads the manifests yet.
//
// The TypeScript sources are read by `readers.ts`, which parses them with the
// TypeScript compiler; this file keeps the manifests, the checks and the
// generated outputs.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import {
  SCHEMA_FILE,
  moduleSpecifiers,
  parseSource,
  readConnectorIds,
  readFeatureKeys,
  readSchema,
  readTableReferences,
  resolveSpecifier,
  syntaxErrorLines,
  valueModuleSpecifiers,
} from "./readers";

export { SCHEMA_FILE, readSchema };

export const MODULES_DIR = "modules";
export const REGISTRY_FILE = join(MODULES_DIR, "registry.generated.json");
export const FEATURE_CATALOG_FILE = "src/server/console/feature-access.ts";
export const CONNECTOR_CATALOG_FILE = "src/server/console/pages/connectors/catalog.ts";
export const VERCEL_FILE = "vercel.json";
/** Cloudflare Worker configs (`wrangler.<name>.toml` at the root, `wrangler*.toml` under `workers/<name>/`); their crons are jobs too. */
export const WORKER_CONFIG_PATTERN = /^wrangler(?:\.[a-z0-9-]+)?\.toml$/;

export type Distribution = "oss" | "cloud";

export type ServiceRequirement = string | { version: string; optional?: boolean };

/**
 * A scheduled job: a Vercel cron that calls `path`, or a Worker cron declared
 * in the `worker` config file. Exactly one of the two.
 */
export type ModuleJob = { id: string; schedule: string; path?: string; worker?: string };

/** A cron found in the code: `vercel.json` (path) or a Worker config (worker). */
export type Cron = { schedule: string; path?: string; worker?: string };

export type ModuleManifest = {
  id: string;
  version: string;
  distribution: Distribution;
  description: string;
  /**
   * `extensionPoint: true`: another module may implement it; the provider keeps a default.
   * `contributionPoint: true`: any number of modules may contribute to it; the distribution lists them (see CONTRIBUTION_POINT_TYPES).
   */
  provides: Record<string, { version: string; extensionPoint?: boolean; contributionPoint?: boolean }>;
  /** Extension points this module implements: service -> "<file>#<export>". */
  implements: Record<string, string>;
  /** Contributions to contribution points: point -> ["<file>#<export>", ...], in the order the point lists them. */
  contributes: Record<string, string[]>;
  /** Events: names this module emits, and consumers it registers ("<file>#<export>"). */
  events: { emits: string[]; consumes: Record<string, string> };
  requires: Record<string, ServiceRequirement>;
  features: string[];
  tables: { prefix?: string[]; names?: string[] };
  fkTargets: string[];
  jobs: ModuleJob[];
  connectors: string[];
  sources: string[];
};

export type Severity = "error" | "report";

export type Finding = {
  check: string;
  severity: Severity;
  module?: string;
  message: string;
};

export type RepoFacts = {
  tables: string[];
  /** table -> tables it references through a foreign key */
  foreignKeys: Map<string, Set<string>>;
  features: string[];
  connectors: string[];
  crons: Cron[];
  /** repo-relative source file -> repo-relative files it imports */
  imports: Map<string, string[]>;
  /** repo-relative source file -> the files it loads when its module is evaluated (static value imports; see `valueModuleSpecifiers`) */
  valueImports?: Map<string, string[]>;
  /** repo-relative source file -> tables it names: `schema.<const>`, a constant imported from the schema (under any alias), `db.query.<const>`, or a raw SQL statement */
  tableUses: Map<string, string[]>;
  /** repo-relative source file -> tables it inserts into (`<db>.insert(<table>)`, or `insert into <table>` in SQL text) */
  tableInserts?: Map<string, string[]>;
  /** repo-relative source file -> lines where it reaches the schema through a key the reader cannot resolve (`schema[name]`, `export * from` the schema) */
  dynamicTableAccess?: Map<string, number[]>;
  /** repo-relative source file -> lines where the parser had to recover from a syntax error */
  syntaxErrors?: Map<string, number[]>;
  /** Lines of `schema.ts` with a `pgTable` the reader could not parse. */
  unparsedTables?: number[];
};

const ID_PATTERN = /^[a-z][a-z0-9-]*$/;
const SERVICE_PATTERN = /^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+$/;
const RANGE_PATTERN = /^\^(\d+)(?:\.\d+){0,2}$/;

// ---------------------------------------------------------------- manifests

export function loadManifests(root: string): ModuleManifest[] {
  const dir = join(root, MODULES_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(dir, entry.name, "module.json"))
    .filter((file) => existsSync(file))
    .map((file) => normalizeManifest(JSON.parse(readFileSync(file, "utf8")) as Partial<ModuleManifest>))
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function normalizeManifest(raw: Partial<ModuleManifest>): ModuleManifest {
  return {
    id: raw.id ?? "",
    version: raw.version ?? "",
    distribution: raw.distribution ?? ("" as Distribution),
    description: raw.description ?? "",
    provides: raw.provides ?? {},
    implements: raw.implements ?? {},
    contributes: raw.contributes ?? {},
    events: { emits: raw.events?.emits ?? [], consumes: raw.events?.consumes ?? {} },
    requires: raw.requires ?? {},
    features: raw.features ?? [],
    tables: raw.tables ?? {},
    fkTargets: raw.fkTargets ?? [],
    jobs: raw.jobs ?? [],
    connectors: raw.connectors ?? [],
    sources: raw.sources ?? [],
  };
}

export function requirementVersion(requirement: ServiceRequirement): string {
  return typeof requirement === "string" ? requirement : requirement.version;
}

export function requirementOptional(requirement: ServiceRequirement): boolean {
  return typeof requirement !== "string" && requirement.optional === true;
}

export function ownsTable(manifest: ModuleManifest, table: string): boolean {
  if (manifest.tables.names?.includes(table)) return true;
  return (manifest.tables.prefix ?? []).some((prefix) => table.startsWith(prefix));
}

// ---------------------------------------------------------------- repo facts

export function readRepoFacts(root: string): RepoFacts {
  const { tables, foreignKeys, tableByConst, unparsed } = readSchema(readFileSync(join(root, SCHEMA_FILE), "utf8"));
  const files = listSourceFiles(root);
  const known = new Set(files);
  const imports = new Map<string, string[]>();
  const valueImports = new Map<string, string[]>();
  const tableUses = new Map<string, string[]>();
  const tableInserts = new Map<string, string[]>();
  const dynamicTableAccess = new Map<string, number[]>();
  const syntaxErrors = new Map<string, number[]>();
  // One parse per file feeds every reader.
  for (const file of files) {
    const sf = parseSource(file, readFileSync(join(root, file), "utf8"));
    const targets = moduleSpecifiers(sf).map((specifier) => resolveSpecifier(file, specifier, known));
    imports.set(file, [...new Set(targets.filter((target): target is string => target !== null))].sort());
    const loaded = valueModuleSpecifiers(sf).map((specifier) => resolveSpecifier(file, specifier, known));
    valueImports.set(file, [...new Set(loaded.filter((target): target is string => target !== null))].sort());
    const errors = syntaxErrorLines(sf);
    if (errors.length > 0) syntaxErrors.set(file, errors);
    if (file === SCHEMA_FILE) continue;
    const references = readTableReferences(sf, tableByConst);
    if (references.tables.length > 0) tableUses.set(file, references.tables);
    if (references.inserts.length > 0) tableInserts.set(file, references.inserts);
    if (references.dynamic.length > 0) dynamicTableAccess.set(file, references.dynamic);
  }
  return {
    tables,
    foreignKeys,
    features: readFeatureKeys(readFileSync(join(root, FEATURE_CATALOG_FILE), "utf8")),
    connectors: readConnectorIds(readFileSync(join(root, CONNECTOR_CATALOG_FILE), "utf8")),
    crons: [...readVercelCrons(root), ...readWorkerCrons(root)],
    imports,
    valueImports,
    tableUses,
    tableInserts,
    dynamicTableAccess,
    syntaxErrors,
    unparsedTables: unparsed,
  };
}

/** The file name the unit-level readers parse a source as when the caller gives none. */
const ANONYMOUS_SOURCE = "source.ts";

/** Tables a source names, outside comments (see `readTableReferences`); `file` picks the parser and resolves relative imports. */
export function tableUsesIn(source: string, tableByConst: Map<string, string>, file: string = ANONYMOUS_SOURCE): string[] {
  return readTableReferences(parseSource(file, source), tableByConst).tables;
}

/** Tables a source inserts into: `<db>.insert(<table>)` in any spelling the reader resolves, or `insert into <table>` in SQL text. */
export function tableInsertsIn(source: string, tableByConst: Map<string, string>, file: string = ANONYMOUS_SOURCE): string[] {
  return readTableReferences(parseSource(file, source), tableByConst).inserts;
}

/** The usage ledger: the one table only the `usage` module writes (see the SPEC, "Usage"). */
export const LEDGER_TABLE = "usage_events";

/** Whether a source writes the ledger directly instead of calling `recordUsage`. */
export function writesLedger(source: string, tableByConst: Map<string, string>, file: string = ANONYMOUS_SOURCE): boolean {
  return tableInsertsIn(source, tableByConst, file).includes(LEDGER_TABLE);
}

/** The source files that insert into the ledger. */
export function ledgerWriters(facts: Pick<RepoFacts, "tableInserts">): string[] {
  return [...(facts.tableInserts ?? [])].filter(([, inserted]) => inserted.includes(LEDGER_TABLE)).map(([file]) => file).sort();
}

function readVercelCrons(root: string): Cron[] {
  const config = JSON.parse(readFileSync(join(root, VERCEL_FILE), "utf8")) as { crons?: Array<{ path: string; schedule: string }> };
  return (config.crons ?? []).map((cron) => ({ path: cron.path, schedule: cron.schedule }));
}

/**
 * Every `crons = [...]` of each Worker config: the root `wrangler.<name>.toml`
 * files and any `workers/<name>/wrangler*.toml`, in every section (the
 * top-level `[triggers]` and per-environment ones), with either quote.
 */
function readWorkerCrons(root: string): Cron[] {
  const configs = readdirSync(root).filter((name) => WORKER_CONFIG_PATTERN.test(name));
  const workersDir = join(root, "workers");
  if (existsSync(workersDir)) {
    for (const worker of readdirSync(workersDir, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
      for (const name of readdirSync(join(workersDir, worker.name)).filter((file) => WORKER_CONFIG_PATTERN.test(file))) {
        configs.push(`workers/${worker.name}/${name}`);
      }
    }
  }
  return configs.sort().flatMap((file) => workerCrons(file, readFileSync(join(root, file), "utf8")));
}

/** The crons a Worker config declares, in any section and with either quote. */
export function workerCrons(file: string, source: string): Cron[] {
  return [...source.matchAll(/^\s*crons\s*=\s*\[([^\]]*)\]/gm)].flatMap((list) =>
    [...list[1]!.matchAll(/(["'])([^"']+)\1/g)].map((match) => ({ worker: file, schedule: match[2]! })),
  );
}

const SOURCE_ROOTS = ["src", "scripts", "workers"];
const SOURCE_FILE = /\.(ts|tsx|mts)$/;

export function listSourceFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (SOURCE_FILE.test(entry.name)) files.push(relative(root, path));
    }
  };
  for (const dir of SOURCE_ROOTS) if (existsSync(join(root, dir))) walk(join(root, dir));
  return files.sort();
}

/**
 * Every file under the source roots, of any type and hidden files included: what the prune can delete. A cloud module's glob can claim a shell
 * script or a Python file (`scripts/runtime-appliance/**`), and the open image copies `scripts` and `src` whole, so
 * the prune has to see them, not only the TypeScript the contract checks read.
 */
export function listPrunableFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const path = join(dir, entry.name);
      // Hidden directories are not walked; a hidden file a glob claims (a `.keep`) is pruned with the rest.
      if (entry.isDirectory()) {
        if (!entry.name.startsWith(".")) walk(path);
      } else files.push(relative(root, path));
    }
  };
  for (const dir of SOURCE_ROOTS) if (existsSync(join(root, dir))) walk(join(root, dir));
  return files.sort();
}

/** The module specifiers a source file names (static, re-exported, dynamic, `require`d and type imports), outside comments. */
export function importSpecifiers(source: string, file: string = ANONYMOUS_SOURCE): string[] {
  return moduleSpecifiers(parseSource(file, source));
}

// ---------------------------------------------------------------- glob

const compiledGlobs = new Map<string, RegExp>();

/** Minimal glob: `**` matches any path segments, `*` any characters but `/`. Compiled once per glob. */
export function globToRegExp(glob: string): RegExp {
  const compiled = compiledGlobs.get(glob);
  if (compiled) return compiled;
  let pattern = "";
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i]!;
    if (char === "*" && glob[i + 1] === "*") {
      pattern += ".*";
      i++;
      if (glob[i + 1] === "/") i++;
    } else if (char === "*") pattern += "[^/]*";
    else pattern += char.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  const regExp = new RegExp(`^${pattern}$`);
  compiledGlobs.set(glob, regExp);
  return regExp;
}

export function moduleOfFile(manifests: ModuleManifest[], file: string): ModuleManifest | null {
  for (const manifest of manifests) {
    if (manifest.sources.some((glob) => globToRegExp(glob).test(file))) return manifest;
  }
  return null;
}

// ---------------------------------------------------------------- checks

export function checkContract(manifests: ModuleManifest[], facts: RepoFacts): Finding[] {
  return [
    ...checkManifestShape(manifests),
    ...checkServiceGraph(manifests),
    ...checkTableOwnership(manifests, facts),
    ...checkForeignKeys(manifests, facts),
    ...checkUniqueOwnership(manifests, "features", facts.features, (m) => m.features),
    ...checkUniqueOwnership(manifests, "connectors", facts.connectors, (m) => m.connectors),
    ...checkJobs(manifests, facts),
    ...checkSourceOwnership(manifests, facts),
    ...checkUnassignedSources(manifests, facts),
    ...checkRequiresCoverage(manifests, facts),
    ...checkCloudImports(manifests, facts),
    ...checkExtensions(manifests, facts),
    ...checkContributions(manifests, facts),
    ...checkGeneratedRootCycles(facts),
    ...checkCloudTableUses(manifests, facts),
    ...checkSyntax(facts),
  ];
}

/** A file the parser had to recover from is not read past that line: the contract cannot vouch for what it hides. */
function checkSyntax(facts: RepoFacts): Finding[] {
  return [...(facts.syntaxErrors ?? [])].flatMap(([file, lines]) =>
    lines.map((line): Finding => ({ check: "syntax", severity: "error", message: `${file}:${line} has a syntax error the contract cannot read past` })),
  );
}

function checkManifestShape(manifests: ModuleManifest[]): Finding[] {
  const findings: Finding[] = [];
  const seen = new Set<string>();
  for (const m of manifests) {
    const fail = (message: string) => findings.push({ check: "manifest", severity: "error", module: m.id, message });
    if (!ID_PATTERN.test(m.id)) fail(`invalid module id "${m.id}"`);
    if (seen.has(m.id)) fail(`duplicate module id "${m.id}"`);
    seen.add(m.id);
    if (!SEMVER_PATTERN.test(m.version)) fail(`version "${m.version}" is not x.y.z`);
    if (m.distribution !== "oss" && m.distribution !== "cloud") fail(`distribution must be "oss" or "cloud"`);
    if (!m.description) fail("description is empty");
    for (const [service, spec] of Object.entries(m.provides)) {
      if (!SERVICE_PATTERN.test(service)) fail(`provided service "${service}" is not <module>/<service>`);
      else if (!service.startsWith(`${m.id}/`)) fail(`provided service "${service}" must be namespaced under "${m.id}/"`);
      if (!SEMVER_PATTERN.test(spec.version)) fail(`provided service "${service}" version "${spec.version}" is not x.y.z`);
    }
    for (const [service, requirement] of Object.entries(m.requires)) {
      if (!SERVICE_PATTERN.test(service)) fail(`required service "${service}" is not <module>/<service>`);
      if (!RANGE_PATTERN.test(requirementVersion(requirement))) fail(`required service "${service}" range must be ^major`);
    }
    for (const target of m.fkTargets) if (target === m.id) fail("fkTargets must not list the module itself");
  }
  return findings;
}

function satisfies(range: string, version: string): boolean {
  const major = RANGE_PATTERN.exec(range)?.[1];
  return major !== undefined && version.split(".")[0] === major;
}

/** Every required service resolves, cloud never satisfies oss, and the graph has no cycle. */
function checkServiceGraph(manifests: ModuleManifest[]): Finding[] {
  const findings: Finding[] = [];
  const providers = new Map<string, ModuleManifest>();
  for (const m of manifests) {
    for (const service of Object.keys(m.provides)) {
      const other = providers.get(service);
      if (other) findings.push({ check: "services", severity: "error", module: m.id, message: `service "${service}" is also provided by "${other.id}"` });
      providers.set(service, m);
    }
  }
  const edges = new Map<string, Set<string>>(manifests.map((m) => [m.id, new Set<string>()]));
  for (const m of manifests) {
    for (const [service, requirement] of Object.entries(m.requires)) {
      const provider = providers.get(service);
      const optional = requirementOptional(requirement);
      if (!provider) {
        if (!optional) findings.push({ check: "services", severity: "error", module: m.id, message: `requires "${service}", which no module provides` });
        continue;
      }
      if (provider.id === m.id) {
        findings.push({ check: "services", severity: "error", module: m.id, message: `requires its own service "${service}"` });
        continue;
      }
      if (!satisfies(requirementVersion(requirement), provider.provides[service]!.version)) {
        findings.push({ check: "services", severity: "error", module: m.id, message: `requires "${service}" ${requirementVersion(requirement)}, provided as ${provider.provides[service]!.version}` });
      }
      if (m.distribution === "oss" && provider.distribution === "cloud" && !optional) {
        findings.push({ check: "services", severity: "error", module: m.id, message: `oss module requires cloud service "${service}" without marking it optional` });
      }
      edges.get(m.id)!.add(provider.id);
    }
  }
  const cycle = findCycle(edges);
  if (cycle) findings.push({ check: "services", severity: "error", message: `requires graph has a cycle: ${cycle.join(" -> ")}` });
  return findings;
}

export function findCycle(edges: Map<string, Set<string>>): string[] | null {
  const state = new Map<string, "visiting" | "done">();
  const stack: string[] = [];
  const visit = (node: string): string[] | null => {
    if (state.get(node) === "done") return null;
    if (state.get(node) === "visiting") return [...stack.slice(stack.indexOf(node)), node];
    state.set(node, "visiting");
    stack.push(node);
    for (const next of [...(edges.get(node) ?? [])].sort()) {
      const cycle = visit(next);
      if (cycle) return cycle;
    }
    stack.pop();
    state.set(node, "done");
    return null;
  };
  for (const node of [...edges.keys()].sort()) {
    const cycle = visit(node);
    if (cycle) return cycle;
  }
  return null;
}

export function tableOwners(manifests: ModuleManifest[], facts: RepoFacts): Map<string, ModuleManifest[]> {
  return new Map(facts.tables.map((table) => [table, manifests.filter((m) => ownsTable(m, table))]));
}

/** Each table in the schema has exactly one owner, and every declared name exists. */
function checkTableOwnership(manifests: ModuleManifest[], facts: RepoFacts): Finding[] {
  const findings: Finding[] = [];
  for (const line of facts.unparsedTables ?? []) {
    findings.push({ check: "tables", severity: "error", message: `${SCHEMA_FILE}:${line} declares a pgTable this contract cannot read; use export const <name> = pgTable("<sql name>", ...)` });
  }
  for (const [table, owners] of tableOwners(manifests, facts)) {
    if (owners.length === 0) findings.push({ check: "tables", severity: "error", message: `table "${table}" has no owning module` });
    if (owners.length > 1) findings.push({ check: "tables", severity: "error", message: `table "${table}" is owned by ${owners.map((m) => m.id).join(", ")}` });
  }
  const tables = new Set(facts.tables);
  for (const m of manifests) {
    for (const name of m.tables.names ?? []) {
      if (!tables.has(name)) findings.push({ check: "tables", severity: "error", module: m.id, message: `declares table "${name}", which is not in the schema` });
    }
  }
  return findings;
}

/**
 * A foreign key may only point into the module itself or into a module listed
 * in `fkTargets`, and every `fkTargets` entry must be a module whose service
 * the owner requires. Open modules must not reference cloud tables.
 */
function checkForeignKeys(manifests: ModuleManifest[], facts: RepoFacts): Finding[] {
  const findings: Finding[] = [];
  const owners = tableOwners(manifests, facts);
  const byId = new Map(manifests.map((m) => [m.id, m]));
  const requiredModules = (m: ModuleManifest) => new Set(Object.keys(m.requires).map((service) => service.split("/")[0]!));
  for (const m of manifests) {
    const required = requiredModules(m);
    for (const target of m.fkTargets) {
      if (!byId.has(target)) findings.push({ check: "foreign-keys", severity: "error", module: m.id, message: `fkTargets lists unknown module "${target}"` });
      else if (!required.has(target)) findings.push({ check: "foreign-keys", severity: "error", module: m.id, message: `fkTargets lists "${target}" but no service of it is in requires` });
    }
  }
  for (const [table, targets] of facts.foreignKeys) {
    const owner = owners.get(table)?.[0];
    if (!owner) continue;
    for (const target of targets) {
      const targetOwner = owners.get(target)?.[0];
      if (!targetOwner || targetOwner.id === owner.id) continue;
      if (owner.distribution === "oss" && targetOwner.distribution === "cloud") {
        findings.push({ check: "foreign-keys", severity: "report", module: owner.id, message: `oss table "${table}" references cloud table "${target}" (${targetOwner.id})` });
      } else if (!owner.fkTargets.includes(targetOwner.id)) {
        findings.push({ check: "foreign-keys", severity: "error", module: owner.id, message: `table "${table}" references "${target}" (${targetOwner.id}), which is not in fkTargets` });
      }
    }
  }
  return findings;
}

/** Each key in the code is owned by exactly one module, and each declared key exists. */
function checkUniqueOwnership(
  manifests: ModuleManifest[],
  check: string,
  keys: string[],
  declared: (m: ModuleManifest) => string[],
): Finding[] {
  const findings: Finding[] = [];
  const known = new Set(keys);
  for (const key of keys) {
    const owners = manifests.filter((m) => declared(m).includes(key));
    if (owners.length === 0) findings.push({ check, severity: "error", message: `"${key}" has no owning module` });
    if (owners.length > 1) findings.push({ check, severity: "error", message: `"${key}" is declared by ${owners.map((m) => m.id).join(", ")}` });
  }
  for (const m of manifests) {
    for (const key of declared(m)) if (!known.has(key)) findings.push({ check, severity: "error", module: m.id, message: `declares "${key}", which the code does not define` });
  }
  return findings;
}

/** The scheduled jobs declared by the modules are exactly the crons in vercel.json and the Worker configs. */
function checkJobs(manifests: ModuleManifest[], facts: RepoFacts): Finding[] {
  const findings: Finding[] = [];
  const declared = manifests.flatMap((m) => m.jobs.map((job) => ({ module: m.id, ...job })));
  const key = (job: Cron) => `${job.path ?? job.worker} ${job.schedule}`;
  const where = (job: Cron) => job.worker ?? VERCEL_FILE;
  const crons = new Set(facts.crons.map(key));
  const jobs = new Set(declared.map(key));
  for (const cron of facts.crons) {
    if (!jobs.has(key(cron))) findings.push({ check: "jobs", severity: "error", message: `cron ${key(cron)} in ${where(cron)} is not declared by any module` });
  }
  for (const job of declared) {
    if ((job.path === undefined) === (job.worker === undefined)) {
      findings.push({ check: "jobs", severity: "error", module: job.module, message: `job "${job.id}" needs exactly one of path (Vercel) or worker (wrangler config)` });
    } else if (!crons.has(key(job))) {
      findings.push({ check: "jobs", severity: "error", module: job.module, message: `job "${job.id}" (${key(job)}) is not in ${where(job)}` });
    }
  }
  const claims = new Map<string, string[]>();
  for (const job of declared) claims.set(key(job), [...(claims.get(key(job)) ?? []), `${job.module}/${job.id}`]);
  for (const [cron, owners] of claims) {
    if (owners.length > 1) findings.push({ check: "jobs", severity: "error", message: `cron ${cron} is declared by ${owners.join(", ")}` });
  }
  const ids = new Set<string>();
  for (const job of declared) {
    const id = `${job.module}/${job.id}`;
    if (ids.has(id)) findings.push({ check: "jobs", severity: "error", module: job.module, message: `duplicate job id "${job.id}"` });
    ids.add(id);
  }
  return findings;
}

/** A source file belongs to at most one module. */
function checkSourceOwnership(manifests: ModuleManifest[], facts: RepoFacts): Finding[] {
  const findings: Finding[] = [];
  for (const file of facts.imports.keys()) {
    const owners = manifests.filter((m) => m.sources.some((glob) => globToRegExp(glob).test(file)));
    if (owners.length > 1) findings.push({ check: "sources", severity: "error", message: `"${file}" is claimed by ${owners.map((m) => m.id).join(", ")}` });
  }
  for (const m of manifests) {
    for (const glob of m.sources) {
      const pattern = globToRegExp(glob);
      if (![...facts.imports.keys()].some((file) => pattern.test(file))) {
        findings.push({ check: "sources", severity: "error", module: m.id, message: `source glob "${glob}" matches no file` });
      }
    }
  }
  return findings;
}

/**
 * Files no module claims are reported, not failed, one line per directory
 * (two path segments), so the unowned part of the code stays visible.
 */
function checkUnassignedSources(manifests: ModuleManifest[], facts: RepoFacts): Finding[] {
  const files = [...facts.imports.keys()];
  const unassigned = files.filter((file) => !moduleOfFile(manifests, file)).sort();
  if (unassigned.length === 0) return [];
  const groups = new Map<string, string[]>();
  for (const file of unassigned) {
    const parts = file.split("/");
    const group = parts.length > 2 ? `${parts.slice(0, 2).join("/")}/` : `${parts[0]}/*`;
    groups.set(group, [...(groups.get(group) ?? []), file]);
  }
  return [
    { check: "unassigned", severity: "report", message: `${unassigned.length} of ${files.length} source files belong to no module` },
    ...[...groups]
      .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
      .map(([group, members]): Finding => ({
        check: "unassigned",
        severity: "report",
        message: `${group}: ${members.length} file(s), e.g. ${members[0]}`,
      })),
  ];
}

/**
 * `requires` is declarative: the code may still import a module whose
 * service it does not require. Each undeclared module pair is reported, so
 * the gap (and every pair that imports both ways) stays visible until imports
 * go through declared services.
 */
function checkRequiresCoverage(manifests: ModuleManifest[], facts: RepoFacts): Finding[] {
  const imported = new Map<string, { from: ModuleManifest; to: ModuleManifest; files: string[] }>();
  for (const [file, targets] of facts.imports) {
    const from = moduleOfFile(manifests, file);
    if (!from) continue;
    for (const target of targets) {
      const to = moduleOfFile(manifests, target);
      if (!to || to.id === from.id) continue;
      const pair = `${from.id} ${to.id}`;
      const entry = imported.get(pair) ?? { from, to, files: [] };
      if (!entry.files.includes(file)) entry.files.push(file);
      imported.set(pair, entry);
    }
  }
  const findings: Finding[] = [];
  for (const [, { from, to, files }] of [...imported].sort((a, b) => a[0].localeCompare(b[0]))) {
    const required = Object.keys(from.requires).some((service) => service.split("/")[0] === to.id);
    if (required) continue;
    const bothWays = imported.has(`${to.id} ${from.id}`) ? ", imported both ways" : "";
    findings.push({
      check: "requires-coverage",
      severity: "report",
      module: from.id,
      message: `imports ${to.id} but requires none of its services (${files.length} file(s), e.g. ${files.sort()[0]}${bothWays})`,
    });
  }
  return findings;
}

/**
 * Cloud modules whose cut has landed: open or unassigned code that imports
 * their code or names their tables fails `modules:check` instead of being
 * reported. Billing left the open code in plan A3a, metrics and platform in A3b, cloud-agents in A3b PR 6,
 * and the managed runtime and channels, the last two cloud modules the open code still touched, in A3c.
 */
export const CUT_MODULES: ReadonlySet<string> = new Set(["billing", "channels", "cloud-agents", "managed-runtime", "metrics", "platform"]);

/**
 * Cut modules the open build also deletes (`modules:prune`) before the typecheck, so open code that still
 * reaches one fails to compile. A module joins when no file that stays imports it. Billing, cloud-agents and
 * platform joined together in A3b PR 6: cloud-agents used billing for credits, and billing's manage console read
 * `src/server/admin/organizations.ts`, which only cloud-agents' catalog admin still imported (all three leave).
 * The managed runtime and channels joined together in A3c: the Console API router, the last open file that
 * imported the managed runtime, reaches its endpoints through `core/console-api` since PR 1b, and channels'
 * code is imported only by the managed runtime's.
 */
export const PRUNED_MODULES: ReadonlySet<string> = new Set(["billing", "channels", "cloud-agents", "managed-runtime", "metrics", "platform"]);

/** The files the open distribution deletes: every file (of any type) a pruned cloud module's globs claim. */
export function prunedSourceFiles(manifests: ModuleManifest[], files: string[]): string[] {
  const pruned = manifests.filter((manifest) => manifest.distribution === "cloud" && PRUNED_MODULES.has(manifest.id));
  return files.filter((file) => pruned.some((manifest) => manifest.sources.some((glob) => globToRegExp(glob).test(file))));
}

/**
 * The files whose tests the open distribution runs against its own composition root: those no cloud module owns (an open
 * module's, the core's, or nobody's). A cloud module's tests assume the cloud wiring and stay out.
 */
export function openOwnedFiles(manifests: ModuleManifest[], files: string[]): string[] {
  return files.filter((file) => moduleOfFile(manifests, file)?.distribution !== "cloud");
}

/**
 * Code outside cloud modules must not import cloud code: the open
 * distribution has to build without it. Reported, not failed, until the
 * coupling is cut (plan A3a for billing, A3b/A3c for the rest).
 */
function checkCloudImports(manifests: ModuleManifest[], facts: RepoFacts): Finding[] {
  const findings: Finding[] = [];
  // A module whose cut has landed fails instead of reporting (see CUT_MODULES).
  for (const [file, targets] of facts.imports) {
    const owner = moduleOfFile(manifests, file);
    if (owner?.distribution === "cloud" || GENERATED_ROOTS.includes(file)) continue;
    for (const target of targets) {
      const targetOwner = moduleOfFile(manifests, target);
      if (targetOwner?.distribution !== "cloud") continue;
      findings.push({
        check: "cloud-imports",
        severity: CUT_MODULES.has(targetOwner.id) ? "error" : "report",
        module: targetOwner.id,
        message: `${file} (${owner?.id ?? "unassigned"}) imports ${target}`,
      });
    }
  }
  return findings;
}

/**
 * Code outside cloud modules must not read or write cloud tables. Reported,
 * not failed, until each cut lands.
 */
function checkCloudTableUses(manifests: ModuleManifest[], facts: RepoFacts): Finding[] {
  const findings: Finding[] = [];
  const owners = tableOwners(manifests, facts);
  for (const [file, tables] of facts.tableUses) {
    const owner = moduleOfFile(manifests, file);
    if (owner?.distribution === "cloud") continue;
    for (const table of tables) {
      const tableOwner = owners.get(table)?.[0];
      if (tableOwner?.distribution !== "cloud") continue;
      // The core is cut (plan A3a): a core file naming a cloud table fails.
      const severity: Severity = owner?.id === "core" || CUT_MODULES.has(tableOwner.id) ? "error" : "report";
      findings.push({ check: "cloud-tables", severity, module: tableOwner.id, message: `${file} (${owner?.id ?? "unassigned"}) uses table "${table}"` });
    }
  }
  // A computed key on the schema object (or handing the object on whole: `export * from` it, `export { schema } from` the
  // database module) can name any table, cloud ones included: no cloud module is installed in the open distribution, so
  // code outside them must name its tables.
  for (const [file, lines] of facts.dynamicTableAccess ?? []) {
    const owner = moduleOfFile(manifests, file);
    if (owner?.distribution === "cloud") continue;
    for (const line of lines) {
      findings.push({ check: "cloud-tables", severity: "error", message: `${file}:${line} (${owner?.id ?? "unassigned"}) reaches the schema through a key the contract cannot resolve` });
    }
  }
  return findings;
}

/** "<file>#<export>" -> parts. */
export function parseEntryPoint(ref: string): { file: string; exportName: string } | null {
  const match = /^([^#]+)#([A-Za-z_$][\w$]*)$/.exec(ref);
  return match ? { file: match[1]!, exportName: match[2]! } : null;
}

/**
 * Implementations target an extension point and live in the implementer's own
 * files; one implementation per extension point. Consumed events are emitted
 * by some module.
 */
function checkExtensions(manifests: ModuleManifest[], facts: RepoFacts): Finding[] {
  const findings: Finding[] = [];
  const providers = new Map<string, { module: ModuleManifest; extensionPoint: boolean }>();
  for (const m of manifests) {
    for (const [service, spec] of Object.entries(m.provides)) providers.set(service, { module: m, extensionPoint: spec.extensionPoint === true });
  }
  const files = new Set(facts.imports.keys());
  const entry = (m: ModuleManifest, ref: string, what: string) => {
    const parsed = parseEntryPoint(ref);
    if (!parsed) {
      findings.push({ check: "extensions", severity: "error", module: m.id, message: `${what} "${ref}" is not "<file>#<export>"` });
      return;
    }
    if (!files.has(parsed.file)) findings.push({ check: "extensions", severity: "error", module: m.id, message: `${what} file "${parsed.file}" does not exist` });
    else if (moduleOfFile(manifests, parsed.file)?.id !== m.id) findings.push({ check: "extensions", severity: "error", module: m.id, message: `${what} file "${parsed.file}" is not one of the module's sources` });
  };
  for (const m of manifests) {
    for (const [service, spec] of Object.entries(m.provides)) {
      if (spec.extensionPoint === true && !EXTENSION_POINT_TYPES[service]) {
        findings.push({ check: "extensions", severity: "error", module: m.id, message: `extension point "${service}" has no service type in EXTENSION_POINT_TYPES (scripts/modules/contract.ts), so the composition root cannot type it` });
      }
    }
  }
  const implementers = new Map<string, string[]>();
  for (const m of manifests) {
    for (const [service, ref] of Object.entries(m.implements)) {
      const provider = providers.get(service);
      if (!provider) findings.push({ check: "extensions", severity: "error", module: m.id, message: `implements "${service}", which no module provides` });
      else if (!provider.extensionPoint) findings.push({ check: "extensions", severity: "error", module: m.id, message: `implements "${service}", which is not an extension point` });
      implementers.set(service, [...(implementers.get(service) ?? []), m.id]);
      entry(m, ref, `implementation of "${service}"`);
    }
  }
  for (const [service, ids] of implementers) {
    if (ids.length > 1) findings.push({ check: "extensions", severity: "error", message: `"${service}" is implemented by ${ids.join(", ")}` });
  }
  const emitted = new Set(manifests.flatMap((m) => m.events.emits));
  for (const m of manifests) {
    for (const [event, ref] of Object.entries(m.events.consumes)) {
      if (!emitted.has(event)) findings.push({ check: "extensions", severity: "error", module: m.id, message: `consumes "${event}", which no module emits` });
      entry(m, ref, `consumer of "${event}"`);
    }
  }
  return findings;
}

/**
 * Contributions target a contribution point and live in the contributor's own files, in the order the point lists them.
 * A contribution point has a type, a generated root and an accessor of its own (`CONTRIBUTION_POINT_TYPES`).
 */
function checkContributions(manifests: ModuleManifest[], facts: RepoFacts): Finding[] {
  const findings: Finding[] = [];
  const fail = (m: ModuleManifest, message: string) => findings.push({ check: "contributions", severity: "error", module: m.id, message });
  const providers = new Map<string, { contributionPoint: boolean }>();
  for (const m of manifests) {
    for (const [service, spec] of Object.entries(m.provides)) providers.set(service, { contributionPoint: spec.contributionPoint === true });
  }
  const files = new Set(facts.imports.keys());
  for (const m of manifests) {
    for (const [service, spec] of Object.entries(m.provides)) {
      if (spec.contributionPoint !== true) continue;
      if (spec.extensionPoint === true) fail(m, `"${service}" is both an extension point and a contribution point`);
      if (!CONTRIBUTION_POINT_TYPES[service]) {
        fail(m, `contribution point "${service}" has no type, root and accessor in CONTRIBUTION_POINT_TYPES (scripts/modules/contract.ts), so no root can list its contributions`);
      }
    }
  }
  for (const m of manifests) {
    for (const [point, refs] of Object.entries(m.contributes)) {
      const provider = providers.get(point);
      if (!provider) fail(m, `contributes to "${point}", which no module provides`);
      else if (!provider.contributionPoint) fail(m, `contributes to "${point}", which is not a contribution point`);
      if (!Array.isArray(refs) || refs.length === 0) {
        fail(m, `contributes to "${point}" with no contribution`);
        continue;
      }
      const seen = new Set<string>();
      for (const ref of refs) {
        if (seen.has(ref)) fail(m, `contributes "${ref}" to "${point}" twice`);
        seen.add(ref);
        const parsed = parseEntryPoint(ref);
        if (!parsed) fail(m, `contribution "${ref}" to "${point}" is not "<file>#<export>"`);
        else if (!files.has(parsed.file)) fail(m, `contribution file "${parsed.file}" to "${point}" does not exist`);
        else if (moduleOfFile(manifests, parsed.file)?.id !== m.id) fail(m, `contribution file "${parsed.file}" to "${point}" is not one of the module's sources`);
      }
    }
  }
  return findings;
}

/**
 * For each generated root that is in a cycle of static value imports, the shortest cycle through it, as `root -> a -> ... -> root`.
 * A root is in such a cycle when something it loads (a contribution, a consumer) loads, directly or not, the file that reads the root.
 */
export function rootCycles(valueImports: ReadonlyMap<string, readonly string[]>, roots: readonly string[]): string[][] {
  const cycles: string[][] = [];
  for (const root of roots) {
    if (!valueImports.has(root)) continue;
    const parent = new Map<string, string>();
    const queue = [root];
    let found: string[] | null = null;
    search: for (let head = 0; head < queue.length; head++) {
      const node = queue[head]!;
      for (const next of valueImports.get(node) ?? []) {
        if (next === root) {
          const path = [node];
          for (let current = node; current !== root; ) {
            current = parent.get(current)!;
            path.push(current);
          }
          found = [...path.reverse(), root];
          break search;
        }
        if (!parent.has(next)) {
          parent.set(next, node);
          queue.push(next);
        }
      }
    }
    if (found) cycles.push(found);
  }
  return cycles;
}

/**
 * A generated root names the code of its distribution, and the file that reads it is loaded first. If anything the root loads
 * loads that file back, one of them is read before it is initialized (`ReferenceError: Cannot access ... before initialization`,
 * reproduced on the operations root in the review of the A3b design). A contribution that needs heavy cloud code loads it with
 * `import()` inside the function that uses it.
 */
function checkGeneratedRootCycles(facts: RepoFacts): Finding[] {
  return rootCycles(facts.valueImports ?? new Map(), GENERATED_ROOTS).map(
    (cycle): Finding => ({
      check: "root-cycles",
      severity: "error",
      message: `generated root ${cycle[0]} is in a cycle of static value imports: ${cycle.join(" -> ")}; load what needs the cloud code with import() inside the function that uses it`,
    }),
  );
}

// ---------------------------------------------------------------- composition root

export const COMPOSITION_ROOT = "src/server/console/modules/installed.generated.ts";

/** The type of the service of each extension point, and the file it comes from, for the composition root. */
export const EXTENSION_POINT_TYPES: Readonly<Record<string, { name: string; from: string }>> = {
  "core/entitlements": { name: "EntitlementsService", from: "@/server/console/entitlements" },
  "core/platform-operators": { name: "PlatformOperatorsService", from: "@/server/console/operators" },
};

export type ContributionPointSpec = {
  /** The type of one contribution, as the generated root declares it. */
  contribution: string;
  /** Where the types the contribution names come from. */
  types: ReadonlyArray<{ name: string; from: string }>;
  /** The generated root the point lives in: the one file that reads the contributions of this point imports it. */
  root: string;
  /** The function of the root that returns the contributions. It builds the list when called, never when the root loads. */
  accessor: string;
};

/**
 * The contribution points: a list that many modules add to (operations, bridges, panels), where the distribution decides which
 * are installed. Each point has its own generated root, so a module that emits an event does not load the operations, and server
 * code does not enter a client bundle. Every root is read on the first call, not at load, and none may be in a cycle of static
 * value imports (`modules:check`).
 */
export const CONTRIBUTION_POINT_TYPES: Readonly<Record<string, ContributionPointSpec>> = {
  "core/operations": {
    contribution: "readonly OperationHandler[]",
    types: [{ name: "OperationHandler", from: "@/server/console/operations/types" }],
    root: "src/server/console/operations/installed.generated.ts",
    accessor: "installedOperations",
  },
  "mcp/agent-bridges": {
    contribution: "AgentBridge",
    types: [{ name: "AgentBridge", from: "@/server/mcp/agent-bridges" }],
    root: "src/server/mcp/installed.generated.ts",
    accessor: "installedAgentBridges",
  },
  "core/org-settings-panels": {
    contribution: "OrgSettingsPanel",
    types: [{ name: "OrgSettingsPanel", from: "@/features/modules/org-settings-panels" }],
    root: "src/features/modules/installed-ui.generated.tsx",
    accessor: "installedOrgSettingsPanels",
  },
  "core/console-api": {
    contribution: "readonly ConsoleApiRoute[]",
    types: [{ name: "ConsoleApiRoute", from: "@/server/console/console-api/types" }],
    root: "src/server/console/console-api/installed.generated.ts",
    accessor: "installedConsoleApiRoutes",
  },
};

/** Every generated root: the one of services and events, and one per contribution point. */
export const GENERATED_ROOTS: readonly string[] = [COMPOSITION_ROOT, ...Object.values(CONTRIBUTION_POINT_TYPES).map((point) => point.root)];

/**
 * The root of one contribution point for a distribution: the contributions of the installed modules, in module order and then in
 * the order each module declares them. The committed copy is the cloud distribution; the open build regenerates it with `oss`.
 */
export function renderContributionRoot(manifests: ModuleManifest[], distribution: Distribution, point: string): string {
  const spec = CONTRIBUTION_POINT_TYPES[point];
  if (!spec) throw new Error(`"${point}" is not in CONTRIBUTION_POINT_TYPES`);
  const installed = manifests.filter((m) => distribution === "cloud" || m.distribution === "oss");
  const imports = new Map<string, Set<string>>();
  const alias = (m: ModuleManifest, exportName: string) => `${m.id.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())}_${exportName}`;
  const contributions: string[] = [];
  for (const m of installed) {
    for (const ref of m.contributes[point] ?? []) {
      const parsed = parseEntryPoint(ref)!;
      const from = `@/${parsed.file.replace(/^src\//, "").replace(/\.tsx?$/, "")}`;
      imports.set(from, (imports.get(from) ?? new Set()).add(`${parsed.exportName} as ${alias(m, parsed.exportName)}`));
      contributions.push(alias(m, parsed.exportName));
    }
  }
  const typeImports = new Map<string, Set<string>>();
  for (const type of spec.types) typeImports.set(type.from, (typeImports.get(type.from) ?? new Set()).add(type.name));
  const lines = [
    `// Generated by \`bun run modules:generate\` for the ${distribution} distribution. Do not edit.`,
    `// The contributions of the installed modules to "${point}". See .ravi/specs/console/modules. The open build regenerates this file with --distribution oss.`,
    `// The list is built when ${spec.accessor}() is called, never when this module loads: the first call is the first use.`,
    "",
    ...[...typeImports].sort(([a], [b]) => a.localeCompare(b)).map(([from, names]) => `import type { ${[...names].sort().join(", ")} } from "${from}";`),
    ...[...imports].sort(([a], [b]) => a.localeCompare(b)).map(([from, names]) => `import { ${[...names].sort().join(", ")} } from "${from}";`),
    "",
    `export function ${spec.accessor}(): ReadonlyArray<${spec.contribution}> {`,
    contributions.length === 0 ? "  return [];" : `  return [${contributions.join(", ")}];`,
    "}",
    "",
  ];
  return lines.join("\n");
}

/**
 * The composition root of one distribution: the only file that names the
 * installed modules' implementations and event consumers. The committed copy
 * is the cloud distribution; the open build regenerates it with `oss`.
 */
export function renderCompositionRoot(manifests: ModuleManifest[], distribution: Distribution): string {
  const installed = manifests.filter((m) => distribution === "cloud" || m.distribution === "oss");
  const imports = new Map<string, Set<string>>();
  const alias = (m: ModuleManifest, exportName: string) => `${m.id.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())}_${exportName}`;
  const reference = (m: ModuleManifest, ref: string) => {
    const parsed = parseEntryPoint(ref)!;
    const spec = `@/${parsed.file.replace(/^src\//, "").replace(/\.tsx?$/, "")}`;
    imports.set(spec, (imports.get(spec) ?? new Set()).add(`${parsed.exportName} as ${alias(m, parsed.exportName)}`));
    return alias(m, parsed.exportName);
  };
  const typeImports = new Map<string, Set<string>>([["@/server/console/events", new Set(["ConsoleEventConsumers"])]]);
  for (const type of Object.values(EXTENSION_POINT_TYPES)) typeImports.set(type.from, (typeImports.get(type.from) ?? new Set()).add(type.name));
  const services: string[] = [];
  for (const m of installed) {
    for (const [service, ref] of Object.entries(m.implements).sort()) services.push(`  ${JSON.stringify(service)}: ${reference(m, ref)},`);
  }
  const consumers = new Map<string, string[]>();
  for (const m of installed) {
    for (const [event, ref] of Object.entries(m.events.consumes).sort()) consumers.set(event, [...(consumers.get(event) ?? []), reference(m, ref)]);
  }
  const features = installed.flatMap((m) => m.features).sort();
  const lines = [
    `// Generated by \`bun run modules:generate\` for the ${distribution} distribution. Do not edit.`,
    "// See .ravi/specs/console/modules. The open build regenerates this file with --distribution oss.",
    "",
    ...[...typeImports].sort(([a], [b]) => a.localeCompare(b)).map(([from, names]) => `import type { ${[...names].sort().join(", ")} } from "${from}";`),
    ...[...imports].sort(([a], [b]) => a.localeCompare(b)).map(([spec, names]) => `import { ${[...names].sort().join(", ")} } from "${spec}";`),
    "",
    `export const INSTALLED_DISTRIBUTION: "oss" | "cloud" = ${JSON.stringify(distribution)};`,
    "",
    `export const INSTALLED_MODULES: readonly string[] = ${JSON.stringify(installed.map((m) => m.id))};`,
    "",
    `export const INSTALLED_FEATURES: readonly string[] = ${JSON.stringify(features)};`,
    "",
    `export const INSTALLED_SERVICES: { ${Object.entries(EXTENSION_POINT_TYPES)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([service, type]) => `readonly ${JSON.stringify(service)}?: ${type.name}`)
      .join("; ")} } = {`,
    ...services,
    "};",
    "",
    "export const INSTALLED_CONSUMERS: ConsoleEventConsumers = {",
    ...[...consumers].sort(([a], [b]) => a.localeCompare(b)).map(([event, refs]) => `  ${JSON.stringify(event)}: [${refs.join(", ")}],`),
    "};",
    "",
  ];
  return lines.join("\n");
}

// ---------------------------------------------------------------- registry

export type Registry = {
  generatedBy: string;
  modules: Array<{
    id: string;
    version: string;
    distribution: Distribution;
    provides: Record<string, { version: string; extensionPoint: boolean; contributionPoint?: true }>;
    implements: Record<string, string>;
    contributes: Record<string, string[]>;
    events: { emits: string[]; consumes: Record<string, string> };
    requires: Record<string, { version: string; optional: boolean }>;
    features: string[];
    /** The declaration (prefixes and names), not the resolved list: a new table under an existing prefix leaves the registry unchanged. */
    tables: { prefix: string[]; names: string[] };
    jobs: ModuleJob[];
    connectors: string[];
  }>;
  distributions: Record<Distribution, string[]>;
};

/**
 * The merged view of the manifests that later steps generate code from. It
 * depends on the manifests only, so it changes only when a manifest does.
 */
export function buildRegistry(manifests: ModuleManifest[]): Registry {
  return {
    generatedBy: "bun run modules:generate",
    modules: manifests.map((m) => ({
      id: m.id,
      version: m.version,
      distribution: m.distribution,
      provides: Object.fromEntries(
        Object.keys(m.provides)
          .sort()
          .map((service) => [
            service,
            { version: m.provides[service]!.version, extensionPoint: m.provides[service]!.extensionPoint === true, ...(m.provides[service]!.contributionPoint === true ? { contributionPoint: true as const } : {}) },
          ]),
      ),
      implements: sortedRecord(m.implements),
      // The order of the contributions is the order the point lists them: not sorted.
      contributes: Object.fromEntries(Object.keys(m.contributes).sort().map((point) => [point, [...m.contributes[point]!]])),
      events: { emits: [...m.events.emits].sort(), consumes: sortedRecord(m.events.consumes) },
      requires: Object.fromEntries(
        Object.keys(m.requires)
          .sort()
          .map((service) => [service, { version: requirementVersion(m.requires[service]!), optional: requirementOptional(m.requires[service]!) }]),
      ),
      features: [...m.features].sort(),
      tables: { prefix: [...(m.tables.prefix ?? [])].sort(), names: [...(m.tables.names ?? [])].sort() },
      jobs: [...m.jobs].sort((a, b) => a.id.localeCompare(b.id)),
      connectors: [...m.connectors].sort(),
    })),
    distributions: {
      oss: manifests.filter((m) => m.distribution === "oss").map((m) => m.id),
      cloud: manifests.map((m) => m.id),
    },
  };
}

function sortedRecord(record: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]!]));
}

export function renderRegistry(registry: Registry): string {
  return `${JSON.stringify(registry, null, 2)}\n`;
}
