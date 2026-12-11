import "reflect-metadata";
import { z } from "zod";
import { Arg, Command, CommandAccess, Group, Option } from "../decorators.js";
import { ContractError, contractDryRun, pickFields } from "../agent-contract.js";
import { buildCliOffsetPagination, paginateCliItems } from "../pagination.js";
import { cloudAuthErrorFromUnknown } from "../../cloud-auth/errors.js";
import type { ConsoleApiClient } from "../../cloud-auth/client.js";
import {
  createCloudProject,
  listCloudProjects,
  normalizeCloudProjectVisibility,
  type CloudProjectCreateResult,
  type CloudProjectListResult,
  type CloudProjectPayload,
  type CloudProjectsClientDeps,
} from "../../cloud-projects/client.js";
import { jsonObjectSchema, strictCliOffsetPaginationSchema } from "../return-schemas.js";
import { declareCommandReturns } from "./operational-return-schemas.js";

export interface ProjectsCommandDeps extends CloudProjectsClientDeps {
  client?: ConsoleApiClient;
}

/**
 * `ravi projects` are the organization's Console projects: the ids and slugs
 * that `--project` takes in `pages`, `bases`, `knowledge` and `meetings`.
 * `ravi cloud projects` stays as an alias (see cloud-projects.ts).
 */
/**
 * `execute:group:projects` and `projects_<command>` grants were given for the
 * removed local projects substrate; they must not reach the Console.
 */
const RETIRED_LOCAL_PROJECTS_GROUPS = ["projects"];

@Group({
  name: "projects",
  description: "List and create the organization's projects in Ravi Console",
  scope: "open",
})
export class ProjectsCommands {
  constructor(private readonly deps: ProjectsCommandDeps = defaultProjectsDeps()) {}

  /** The CLI path of this group; the `cloud projects` alias overrides it. */
  protected readonly commandPath: readonly string[] = ["ravi", "projects"];

  @Command({ name: "list", description: "List the organization's projects in Console" })
  @CommandAccess({
    kind: "read",
    resource: "cloud.projects",
    action: "list",
    risk: "low",
    retiredLegacyGroups: RETIRED_LOCAL_PROJECTS_GROUPS,
  })
  async list(
    @Option({ flags: "--console <url>", description: "Console base URL" }) consoleUrl?: string,
    @Option({ flags: "--limit <n>", description: "Maximum projects to return (default: 50)" }) limit?: string,
    @Option({ flags: "--offset <n>", description: "Number of projects to skip (default: 0)" }) offset?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({ flags: "--fields <a,b,c>", description: "Compact mode: keep only these fields of each item" })
    fields?: string,
  ) {
    return runCloudProjectsCommand(asJson, async () => {
      const result = await listCloudProjects({ console: consoleUrl }, this.deps);
      const page = paginateCliItems(result.projects, { limit, offset });
      const pagination = buildCliOffsetPagination({
        fields,
        baseCommand: [...this.commandPath, "list"],
        limit: page.limit,
        offset: page.offset,
        returned: page.items.length,
        total: page.total,
        options: [consoleUrl ? "--console" : null, consoleUrl],
      });
      const items = pickFields(page.items, fields);
      const payload = {
        ...result,
        total: page.total,
        pagination,
        projects: items,
        items,
      };
      printPayload(payload, asJson, () => printProjectList(payload));
      return payload;
    });
  }

  @Command({ name: "create", description: "Create a project in Console" })
  @CommandAccess({
    kind: "mutate",
    resource: "cloud.projects",
    action: "create",
    risk: "high",
    requiresConfirmation: true,
    retiredLegacyGroups: RETIRED_LOCAL_PROJECTS_GROUPS,
  })
  async create(
    @Arg("slug", { description: "Console project slug" }) slug: string,
    @Option({ flags: "--name <name>", description: "Project display name; defaults to the slug" }) name?: string,
    @Option({ flags: "--description <text>", description: "Project description" }) description?: string,
    @Option({ flags: "--visibility <visibility>", description: "Default visibility: private|protected_link|public" })
    visibility?: string,
    @Option({
      flags: "--default-page-site [slug]",
      description: "Also create a default Ravi Pages site; uses the project slug when omitted",
      // A bare flag reaches the gateway as `true` (commander); the inferred schema of an
      // optional-value flag is string-only, so this field declares what the CLI can send.
      schema: z.union([z.string(), z.literal(true)]).optional(),
    })
    defaultPageSite?: boolean | string,
    @Option({ flags: "--console <url>", description: "Console base URL" }) consoleUrl?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({
      flags: "--execute",
      description: "Actually create the Console project; default is a dry-run that only shows the plan (exit 3)",
    })
    execute?: boolean,
  ) {
    return runCloudProjectsCommand(asJson, async () => {
      // Validation runs BEFORE the brake: an invalid --visibility fails the
      // same way with or without --execute.
      const defaultVisibility = normalizeCloudProjectVisibility(visibility);
      if (execute !== true) {
        // Write brake (Manual v2 7.8): this creates a REAL remote resource in
        // Ravi Console (project + optional default Pages site), so dry-run by
        // default and exit 3 before any Console call.
        contractDryRun(
          `${this.commandPath.slice(1).join(" ")} create`,
          {
            slug,
            namePresent: Boolean(name?.trim()),
            descriptionPresent: Boolean(description?.trim()),
            defaultVisibility: defaultVisibility ?? "private",
            defaultPageSite: defaultPageSite ?? false,
          },
          { asJson },
        );
      }
      const result = await createCloudProject(
        {
          slug,
          name,
          description,
          defaultVisibility,
          defaultPageSite,
          console: consoleUrl,
        },
        this.deps,
      );
      printPayload(result, asJson, () => printCreatedProject(result));
      return result;
    });
  }
}

function defaultProjectsDeps(): ProjectsCommandDeps {
  return {};
}

const cloudProjectSchema = jsonObjectSchema;

declareCommandReturns(ProjectsCommands, {
  list: z.object({
    success: z.literal(true),
    consoleUrl: z.string(),
    total: z.number(),
    pagination: strictCliOffsetPaginationSchema,
    projects: z.array(cloudProjectSchema),
    items: z.array(cloudProjectSchema),
  }),
  create: z.object({
    success: z.literal(true),
    consoleUrl: z.string(),
    project: cloudProjectSchema,
    redirectTo: z.string().nullable(),
  }),
});

async function runCloudProjectsCommand<T>(_asJson: boolean | undefined, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    // Manual v2 contract: contractFail/contractDryRun already emitted their
    // envelope and carry the exit taxonomy (1/2/3). Never let the legacy
    // CloudAuthError funnel swallow them.
    if (error instanceof ContractError) throw error;
    throw cloudAuthErrorFromUnknown(error);
  }
}

function printPayload(payload: unknown, asJson: boolean | undefined, printHuman: () => void): void {
  if (asJson) {
    printJson(payload);
    return;
  }
  printHuman();
}

function printJson(payload: unknown): void {
  console.log(JSON.stringify(payload, null, 2));
}

function printProjectList(
  result: CloudProjectListResult & { pagination?: { limit: number; nextCommand: string | null; offset: number } },
): void {
  if (result.projects.length === 0) {
    console.log("No Console projects found.");
    return;
  }

  const pagination = result.pagination;
  console.log(
    `Console projects (${result.projects.length} returned of ${result.total}${
      pagination ? `, limit ${pagination.limit}, offset ${pagination.offset}` : ""
    })`,
  );
  for (const project of result.projects) {
    console.log(`  - ${projectLabel(project)}`);
  }
  if (pagination?.nextCommand) {
    console.log("\nNext page:");
    console.log(`  ${pagination.nextCommand}`);
  }
}

function printCreatedProject(result: CloudProjectCreateResult): void {
  console.log("✓ Console project created");
  printProjectFields(result.project);
  if (result.redirectTo) console.log(`  Console:    ${result.consoleUrl}${result.redirectTo}`);
}

function projectLabel(project: CloudProjectPayload): string {
  const slug = stringValue(project.slug) ?? stringValue(project.id) ?? "project";
  const name = stringValue(project.name);
  const visibility = stringValue(project.defaultVisibility);
  const artifacts = numberValue(project.artifactCount);
  return [
    slug,
    name && name !== slug ? name : null,
    visibility ? `visibility=${visibility}` : null,
    artifacts !== null ? `artifacts=${artifacts}` : null,
  ]
    .filter(Boolean)
    .join("  ");
}

function printProjectFields(project: CloudProjectPayload): void {
  const fields = [
    ["Project", stringValue(project.id)],
    ["Slug", stringValue(project.slug)],
    ["Name", stringValue(project.name)],
    ["Visibility", stringValue(project.defaultVisibility)],
  ] as const;

  for (const [label, value] of fields) {
    if (value) console.log(`  ${label.padEnd(10)} ${value}`);
  }
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
