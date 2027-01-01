---
id: console/modules
title: "Console Modules"
kind: capability
domain: console
capability: modules
capabilities:
  - architecture
  - codegen
  - distribution
tags:
  - console
  - architecture
  - modules
  - open-source
owners:
  - ravi-console
status: draft
normative: true
---

# Console Modules

> **CI job names.** The jobs this spec names ("Database tests", the Checks job, "Open distribution (cut modules removed)", `full-suite`) are the CI of the private repository the Console came from. In this repository (`.github/workflows/ci.yml`) the Console runs in two jobs. `console` ("Console app") is the open distribution: `modules:generate --distribution oss --check` on the committed tree, then `modules:prune`, typecheck, lint, `test:console`, `scripts/test-console-cwd.ts` and `scripts/test-console-db.ts` (the open suites). `console-cloud` ("Console app (cloud distribution)") composes the cloud root on the full tree and runs typecheck, lint, `test:console`, `scripts/test-console-cwd.ts` and `scripts/test-console-db.ts --distribution cloud` (every suite but `operators.db.test.ts`, which asserts the open composition). `standalone-e2e` builds the open image, packs the bundle and runs the installer on a clean runner when a change touches what it depends on.

## Intent

The Console is being opened under MIT and must run standalone. The open
distribution and the cloud distribution are the same core with different sets
of modules, never a fork. A module is a declared area of the Console: what it
provides, what it requires, and which tables, features, jobs, Pages connectors
and source files it owns. The contract makes the dependencies between areas
visible and checked, so the open distribution can build without cloud code.

Ravi Apps use the same vocabulary (`provides`/`requires`, `<module>/<service>`,
semver) but a different runtime: a Console module is first-party code composed
at build time inside the Console process; a Ravi App is third-party code
composed at runtime in its own process. Third-party code never becomes a
Console module.

## Manifest

Every module has `modules/<id>/module.json`:

- `id`: lowercase, unique.
- `version`: `x.y.z`.
- `distribution`: `oss` (part of the open distribution) or `cloud` (only in
  the cloud distribution).
- `description`: one sentence.
- `provides`: services the module offers, keyed `<id>/<service>` and namespaced
  under the module's own id, each with a `version`. `extensionPoint: true`
  marks a service another module may implement; the provider keeps a default.
  `contributionPoint: true` marks a list that any number of modules add to.
- `implements`: extension points this module implements, as
  `"<service>": "<file>#<export>"`.
- `contributes`: what this module adds to contribution points, as
  `"<point>": ["<file>#<export>", ...]`, in the order the point lists them.
- `events`: `emits`, the event names it emits, and `consumes`, the consumers
  it registers as `"<event>": "<file>#<export>"`.
- `requires`: services the module uses, keyed `<module>/<service>`, with a
  `^major` range or `{ "version": "^major", "optional": true }`.
- `features`: the `console.*` feature keys of `feature-access.ts` it owns.
- `tables`: the tables it owns, by `prefix` and/or exact `names`.
- `fkTargets`: the other modules its tables may reference by foreign key.
- `jobs`: its scheduled jobs (`id`, `schedule`, and either `path` for a
  `vercel.json` cron or `worker` for a cron of a Worker config: a root
  `wrangler.<name>.toml` or a `workers/<name>/wrangler*.toml`, in any of its
  sections).
- `connectors`: the `ravi.*` Pages connector ids it owns.
- `sources`: globs of the repo files that belong to it.

`modules/registry.generated.json` is the merged view of the manifests (with
service versions, requirement ranges and optional flags), written
by `bun run modules:generate` and committed. It depends on the manifests only:
a new table under a declared prefix does not change it, so pull requests that
add tables do not conflict on it. A consumer that needs the resolved list of a
module's tables resolves it from the schema (`readSchema` and `tableOwners` in
`scripts/modules/contract.ts`).

> **What runs in this repository.** The contract below is written for the full reader of `scripts/modules/contract.ts`
> (`checkContract`, `scripts/modules/check.ts` and `contract.test.ts`). Here `modules:check` is
> `generate.ts --distribution oss --check` only: it fails when a generated file is stale. The job "Console app"
> prunes the cloud modules from the oss tree, so open code that imports cloud code fails the typecheck; the job
> "Console app (cloud distribution)" typechecks, lints and tests the cloud tree and runs every database suite. The
> ownership, table, cron and cycle rules below are **not enforced here yet** (the reader is in the tree, unwired);
> wiring it is a follow-up before the hosted build moves to this repository.

## Composition root

`src/server/console/modules/installed.generated.ts` is the only file that names
the installed modules' implementations and event consumers. In this repository
the committed copy is the open (`oss`) distribution, and `modules:check` fails
when it is stale. The cloud distribution is composed with
`bun run modules:generate --distribution cloud`, which CI does in the job
"Console app (cloud distribution)" and a hosted build must do before `next build`.
CI builds the open distribution on every pull request (job "Open
distribution (cut modules removed)"): it generates the oss root, deletes the
files of the pruned cloud modules (`bun run modules:prune`), typechecks the app
and runs the tests without a database of the operations, the MCP server, the library, the organization settings panels and the
agent inbox, then the core and open-module tests, all against the oss root. The job "Database tests" runs the
`*.db.test.ts` suites on every pull request: all of them with the cloud root,
and the suites no cloud module owns again with the oss root and the pruned
modules deleted. The job "Checks" runs, with the cloud root, the tests without a
database of the operations, the MCP server, `cloud-agents`, the library, the organization settings panels and the
agent inbox. The core reaches a cloud module only
through this file:

- `core/entitlements` (`src/server/console/entitlements.ts`): plan and
  entitlement records of an organization, and the value of one entitlement
  (`valueFor`), where cost ceilings read their limits. The billing module
  implements it from its tables. Without billing, the default enables every
  feature of an installed module, reports the plan `self-hosted`, and gives
  no limits, so each ceiling applies its own defaults.
- `core/platform-operators` (`src/server/console/operators.ts`): who is a Ravi
  platform operator (the Ravi team, not an organization role) and how sign-in
  learns it. Three calls: `enrichIdentity` (before the sign-in sync stores the
  identity: adds what the grant reads, the identity provider's user metadata,
  and says whether it was resolved), `mirror` (after it stored the user: grants,
  keeps or revokes the role; an unresolved lookup keeps an existing grant) and
  `isOperator`. A platform module implements it from `platform_operators`;
  this tree ships none.
  Without the module, the default makes nobody an operator, adds nothing to the
  identity and mirrors nothing, so the manage pages answer 404 and the manage
  APIs 403 for everyone. The guards (`manage-page.ts`, `isConsoleManageBugsPath`)
  belong to the core and read the service.
- Events (`src/server/console/events.ts`) run in-process, in order, awaited
  inside the emitter's flow. An event with no consumer is dropped. Emitted
  today: `organization.created` (the billing module opens the account),
  `usage.recorded`, and `page.site.moved` (an admin moved a Page site to another
  organization and project: each module that keeps rows for the site moves them
  through the move's own transaction, so they commit or roll back with it; the
  metrics module moves the site's `usage_rollups`), and `project.moved` (an
  admin moved a project to another organization: the core moves the rows of the
  tables it lists, and each module that keeps rows scoped to the project moves
  them through the move's own transaction and adds its row counts to the report
  the move writes to its audit event and returns; billing moves `quota_usage`,
  the managed runtime moves its instances, leases, sessions, execution harnesses, harness apps and tool projections, and
  metrics moves `usage_rollups`), and `inbox.item.recorded` (a new item was
  recorded in the agent inbox, whoever recorded it: it is emitted from the
  transaction that wrote the item, with the row and that transaction, and a repeat
  of an item already there emits nothing; the cloud-agents module turns the item
  into trigger events through it). The inbox is the emitter, inside the transaction
  of whoever records the item (any module that calls `recordAgentInboxItem`, the
  cloud-agents module itself included: what it records comes back to its own
  consumer, which drops it as a self event), so a consumer must not throw: its
  failure would undo the item of whoever recorded it. The core's list of project-scoped tables
  (`projectMoveProjectScopedTables`, `src/server/admin/projects.ts`) names no
  table of a cut module: a repository test fails when any file outside the
  module that owns it names a cut module's table as a whole string literal,
  because a list of names builds SQL the readers cannot see. The six tables of
  managed-runtime left the list with the cut of that module (A3c) and move through this event
  (`moveProjectManagedRuntimeRows`, `src/server/console/managed-runtime-module.ts`); the metrics cost report reaches the
  managed runtime's events table through its schema reference, not through its name.

## Usage

Every module records usage through `recordUsage` (core,
`src/server/console/usage-records.ts`, which also holds the metric keys, event
types and record builders). Recording emits `usage.recorded` with the records
and, when the measured work runs in a transaction, that transaction, so the
records commit or roll back with it.

The ledger (`usage_events`) belongs to the open module `usage`, which consumes
`usage.recorded` and writes one row per idempotency key. It is open because
the open distribution needs it: page chat and meetings sum it to enforce their
cost ceilings (monthly spend, daily seconds, concurrent sessions), and page
chat attributes a conversation's close to the organization whose start marker
it finds there. Modules that read the ledger require `usage/ledger`. Pages,
knowledge and the others only emit, so they do not depend on the ledger and
the ledger can keep its foreign keys into pages and artifacts without a cycle.
Billing prices the ledger and metrics rolls it up (`usage_rollups`); both are
cloud.

## Rules

- Every table in `src/server/db/schema.ts` MUST be owned by exactly one module.
- Every feature key in the feature catalog, every Pages connector id and every
  cron (in `vercel.json` or in a Worker config) MUST be owned by exactly one
  module, and every key a manifest declares MUST exist in the code.
- A provided service MUST be namespaced under its module; no two modules may
  provide the same service.
- Every non-optional `requires` entry MUST resolve to a provider whose major
  version matches the range. The graph of `requires` MUST have no cycle.
- An `oss` module MUST NOT require a `cloud` service unless the requirement is
  optional.
- A foreign key from a module's table into another module's table MUST target a
  module listed in `fkTargets`, and every `fkTargets` entry MUST be a module
  whose service is in `requires`.
- A source file MUST NOT be claimed by two modules.
- An implementation MUST target a provided extension point, live in the
  implementer's own sources, and be the only implementation of it. A consumed
  event MUST be emitted by some module.
- A contribution MUST target a provided contribution point, name a `<file>#<export>` of the contributor's own sources, and not repeat; a contribution
  point MUST have an entry in `CONTRIBUTION_POINT_TYPES` and MUST NOT also be an extension point.
- The committed composition root, and the committed root of each contribution point, MUST be the oss rendering of the manifests in this repository; the cloud rendering is generated at build.
- A generated root MUST NOT be in a cycle of static value imports (see "Contribution points").
- The core (`core` module files) MUST NOT read or write cloud tables; it uses
  `core/entitlements` and events.
- `modules/registry.generated.json` MUST match the manifests.

## Contribution points

A contribution point is a list that any number of modules add to, where the distribution decides which are installed: today
`core/operations`, the operations a module offers on the MCP server and the Page chat, `mcp/agent-bridges`, the managed MCP
bridges a module has for the agent runs it starts, `core/org-settings-panels`, the panels a module adds to Organization
settings, and `core/console-api`, the endpoints a module adds to the Console API. It differs from an extension point
(one implementation, with a default in the core) and from an event (consumers reacting to something that happened).

- The provider declares `"core/operations": { "version": "1.0.0", "contributionPoint": true }` in `provides`; a module
  declares `"contributes": { "core/operations": ["<file>#<export>", ...] }`. Each contribution is a value of the type the point
  names (`CONTRIBUTION_POINT_TYPES` in `scripts/modules/contract.ts` gives, for each point, the type of a contribution, the
  generated root it lives in and the accessor of that root).
- Each point has its own generated root, so a module that emits an event does not load the operations and server code does not
  enter a client bundle. The root of `core/operations` is `src/server/console/operations/installed.generated.ts`, imported only by
  `operations/handlers.ts`. The committed copy is the oss distribution (an empty list); the cloud build regenerates it with
  `bun run modules:generate --distribution cloud`.
- The root exports a function (`installedOperations()`), and `handlers.ts` exposes `operationHandlers()`: the open operations
  first, then the contributed ones in the order the root lists them (module order, then declared order), built on the first call and kept.
  Two handlers with the same id throw, naming it, and a call that throws keeps nothing. The order of the operations is not a
  contract: the lists a deployed agent hashes (the ravi MCP tools it may call without asking, and the ones that always ask) are sorted.
- **No generated root is in a cycle of static value imports** (`modules:check`). A static value import is what runs when the module
  is evaluated: an import or re-export that brings a value, `export *`, a side-effect import, `require()` and every `import()` a
  top-level `await` or `for await` waits for, wherever it sits in the awaited expression (`await import()`,
  `await Promise.all([import()])`, `await import().then(...)`, `for await (const m of [import()])`); not `import type`, not an
  import whose specifiers are all `type`, not an `import()` nobody awaits at the top level, and not `import()` inside a function.
  A function the awaited expression defines is not followed, so `await new Promise((resolve) => resolve(import("x")))` counts
  nothing and `await import("a").then(() => import("b"))` counts only `"a"`: a limit of the reader, not a rule that those are safe.
  If something the root loads loads, directly or not, the file that reads the root, one of them is read before it is initialized
  (`ReferenceError: Cannot access ... before initialization`). A contribution that needs heavy cloud code loads it with `import()`
  inside the function that uses it, as `operations/cloud-runs.ts` does for `runs`, `errors`, `delivery` and `lifecycle`.
- The cloud-agents module contributes the operations of its own (`cloud-agents.ts`, `cloud-questions.ts`, `cloud-delivery.ts`,
  `cloud-actions.ts`) and the two a Page chat is also offered, `ravi.cloud_agents.runs.start` and `runs.get` (`cloud-runs.ts`). The
  registry knows none of them: it lists the catalog and `pages.read`/`pages.ship`, and dispatches the rest to the handlers. Both
  load the cloud code with `import()` inside `run`, which is what keeps the root out of a cycle with the registry. The two ids
  live in `operations/cloud-runs.ts`; the MCP server no longer names `runs.start`, since the cloud agents' bridge denies it
  (`deniedOperations` of `mcp/agent-bridges`). A test that gives an operation its own dependencies passes the handler in
  `OperationDeps.handlers`, which `runOperation` prefers over the registered one with the same id.
- `mcp/agent-bridges` (provided by the `mcp` module) is the second point: each contribution is an `AgentBridge` (`src/server/mcp/agent-bridges.ts`),
  its root is `src/server/mcp/installed.generated.ts`, read only by `agent-bridges.ts`, which builds a `Map` by `kind` on the first call
  (a kind contributed twice, or one that cannot match a stored kind, throws, and a call that throws keeps nothing). The cloud-agents
  module contributes `cloud-agents/mcp.ts#cloudAgentBridge`; the open distribution has none. The Console MCP keeps the security
  flow and asks the contribution for the runs of a call, the approvals and the denied and always-ask operations; what the `kind` of
  a bridge means, and the refusal of every kind no contribution serves, are in `.ravi/specs/console/mcp-bridges` ("Agent bridges").
  `mcp/write.ts` (bridge rotation) is loaded by the code the root loads, so it reads the metadata through `bridge-kind.ts`, which
  imports nothing, and never imports `agent-bridges.ts`: that would close a cycle through the root.
- `core/org-settings-panels` (provided by `core`) is the third point, and the one that lives in the client bundle: each contribution is
  a component (`OrgSettingsPanel`, `src/features/modules/org-settings-panels.tsx`) that decides for itself whether it shows (the cloud
  agents' `OrgSettingsCloudAgentsPanel` checks the `console.cloud_agents` feature), and its root is
  `src/features/modules/installed-ui.generated.tsx`, read only by `features/org/general-screen.tsx`, which renders the list where the
  cloud agents' panel used to be (after the meetings panels). The open distribution lists none, and the screen names no module.
  Server code stays out of the bundle: no file a contribution to this point loads by value is under `src/server` (a repository test
  in `scripts/modules/contract.test.ts` walks what each one loads), and `modules:check` sees a root in a cycle like any other.
- `core/console-api` (provided by `core`) is the fourth point (plan A3c): each contribution is a list of `ConsoleApiRoute`
  (`src/server/console/console-api/types.ts`), an endpoint, or a family of them, that a module adds to `/api/console/*` without the
  root router naming it. A route is a `GET` (its `handle` returns the payload; null is the root's 404) or a `POST` (it returns a status
  and a payload), and has `match(segments)`, the `feature` it needs and `handle`. The root router (`src/app/api/console/[[...segments]]/route.ts`) keeps what
  is not a module's: authentication, the body, the workspace, the errors and the serialization, and it answers, exactly as before, every
  request no route matches, which includes a path under a module's prefix that none of its routes names. Its root is
  `src/server/console/console-api/installed.generated.ts`, read only by `console-api/routes.ts`, whose `findConsoleApiRoute` gives the
  first route that matches, in the order of the manifests. The root router consults it after the workspace: a `GET` at the top of
  `routeRequest`, a `POST` before the feature of the segments, and `console-api/dispatch.ts` asserts the feature the route names, once,
  and runs the route. The feature is required and the module names it (the core does not guess it from the path: `consoleFeatureForSegments`
  knows none for `organizations/*`), so a route cannot be added without a gate, and a request is never checked twice, since each check is a
  query. No module adds a `DELETE`. The two request helpers the root and the
  routes share (`withIdempotencyHeader`, `queryInteger`) live in `console-api/request.ts`, since a route file of Next can only export
  HTTP methods. The managed-runtime module contributes the nine routes that serve its twelve endpoints
  (`src/server/console/managed-console-api.ts#MANAGED_RUNTIME_CONSOLE_API`: `projects/:project/managed-runtime/instances…`,
  `projects/:project/ravi-control/instances/:instance/chat…` and `organizations/:organization/control/installations`, all behind
  `console.managed_runtime`), with the conditions the root router's branches had, moved with them; the router imports none of the
  four service files they call, and a request no route claims, including every other path under those prefixes, is answered by the
  router as it always was. The routes of the module claim disjoint paths. The open distribution lists no route. The files of the point
  are the core's, with no module as owner (as the files of `core/operations` and `core/org-settings-panels`). A route is given the
  request, the segments and the workspace (and, for a write, the request id and the body), and nothing of the authentication state:
  a branch of the router that depends on `auth` (the impersonator guard and the trusted-post check of
  `pages/access/requests/:id/decide`, for instance) does not become a route while the contract of a route does not carry it, or the
  module would lose the guard in silence.
- The root of services and events (`modules/installed.generated.ts`) stays a set of constants: `events.ts`, `entitlements.ts` and
  `operators.ts` read it when a function is called, never at load, and the same check covers it.

## Coupling still reported (not failed)

These are the cuts the open distribution needs. `bun run modules:check` prints
them on every run; each moves from report to error when its cut lands.

- `cloud-imports`: open or unassigned code importing cloud module code.
  Billing (plan A3a), metrics, platform and cloud-agents (A3b), and the managed runtime and channels (A3c)
  are cut: importing their code from open or unassigned code fails, and so does naming their tables
  (`CUT_MODULES` in `scripts/modules/contract.ts`). Cloud modules may still use each other (cloud-agents uses billing for
  credits; billing's manage console reads platform's `admin/organizations.ts`; channels' code is the managed runtime's).
- `cloud-tables`: open or unassigned code naming a cloud table in any form the
  readers resolve (see "Not yet in the contract").
- `foreign-keys` from open tables into cloud tables: today only the optional
  `runtime_trace_*` columns into the managed runtime. The cut of the managed runtime (A3c) leaves them: the tables stay in the schema.
- `requires-coverage`: a module importing another module's code without
  requiring any of its services. `requires` is declarative today: the graph
  it forms is acyclic, but the imports are not, and pairs that import both ways
  are marked. Each pair goes away when the import moves to a declared service.
- `unassigned`: source files no module claims, per directory (routes in
  `src/app`, widgets, shared UI, scripts). Ownership of a file is what lets a
  distribution drop it; the routes move into modules with the catch-all
  routers of the plan.

## Pruning

A cut proves nothing until the cut files are gone. `bun run modules:prune`
deletes every file of the pruned cloud modules (`PRUNED_MODULES`), and
CI runs it before the typecheck of the open distribution: open code that still
imports one of them fails to compile. A module joins `PRUNED_MODULES` when it is
cut and no file that stays imports it, and every cut module is pruned (a test in
`scripts/modules/contract.test.ts` holds the two sets equal). Billing, cloud-agents, metrics and platform are
pruned: they joined together, because cloud-agents used billing for credits and billing's manage console
(`billing/manage.ts`) read `src/server/admin/organizations.ts`, which only cloud-agents' catalog admin still
imported, so one cannot leave without the others. What the open distribution is without them (the cloud-agents
routes and screens are 404, its operations and its Page chat tools do not exist, a bridge with a `kind` no
installed module serves is refused) is in A3b's design.

The managed runtime and channels (A3c) are cut and pruned together as well: the code of channels is imported only
by the managed runtime's, and the last open file that imported the managed runtime, the Console API router, reaches its
twelve endpoints through `core/console-api` (PR 1b), where the open root lists no route. What the open distribution
is without them:

- The internal runtime, event-plane, admin and channels routes (`/api/internal/{runtime,event-plane,channels}/**`,
  `/api/internal/admin/managed-runtime/**`) answer the 404 of Next, an HTML body, since there is no catch-all under
  `/api/internal/`. `src/lib/auth/public-paths.ts` still lists `/api/internal/runtime/**` and `/api/internal/event-plane/**`
  as public in the middleware: harmless, a public path that answers 404.
- The eleven project endpoints (`projects/:project/managed-runtime/**`, `projects/:project/ravi-control/**`) answer 403
  `{"error":"feature_unavailable"}`: the router asks for `console.managed_runtime` for those segments
  (`console-api-features.ts`), which the open entitlements do not grant, before anything is dispatched.
  `GET organizations/:organization/control/installations` answers the 200 list of organizations (the router's
  `organizations/*` branch), and its `POST` and `DELETE` a 404.
- The `/[org]/control` and `/[org]/channels` pages are the `notFound()` of the organization's catch-all. The features
  `console.managed_runtime`, `console.event_plane` and `console.channels` are `enabled: false` (`defaultEntitlementsService`).
- The agent inbox's outbox is written and has no consumer (its publisher script is the managed runtime's); `traces`
  keeps its optional `managed-runtime/fleet` requirement and its five foreign keys into tables that still exist in the
  schema (a foreign key from open to cloud is a report, never an error). An open build pointed at a database that already
  holds rows of the managed runtime (one migrated from the cloud) moves a project without them: the module that moves them
  is not installed and the open build drops `project.moved`. Nothing serves that setup today; if something ever does, the
  project move has to refuse, or move those rows, when it finds them.
- **What stays in the open tree, declared.** The prune deletes every file a pruned module's globs claim, of any type
  (`listPrunableFiles`: every file under `src`, `scripts` and `workers`, hidden files included, so
  `scripts/runtime-appliance/*.py|*.sh` and `scripts/runtime-hostd-smoke.py` go with the TypeScript; it does not walk
  hidden directories or `node_modules`). What stays is outside those roots and is not copied into the open image
  (`Dockerfile.selfhost` copies `.next`, `scripts`, `src`, `drizzle` and four config files): the cloud parts of
  `deploy/` (`managed-runtime-control/` and `event-plane-controller/`); `vercel.json`; the cloud manifests under
  `modules/`; and the written contracts of the cloud modules in `.ravi/specs/console/`. The standalone bundle
  (`deploy/standalone/bundle.sh`) keeps only the manifests with `"distribution": "oss"`. The open build reads the cloud
  manifests only to compose the open root and to know which files to prune; it ships none of the rest.

## The open image

The open distribution ships as one image, `Dockerfile.selfhost` (`DISTRIBUTION=oss`, the default: `modules:generate
--distribution oss`, `modules:prune`, then `next build`; `--build-arg DISTRIBUTION=cloud` builds the tree as it is, so run `bun scripts/modules/generate.ts --distribution cloud` before it: the committed root is the oss one).
The CI job "Open image" builds it and uploads the image that passed as the artifact `ravi-console-open-image`, so what
the job proves is what an installation runs. It is the first job that runs `next build` on the open tree: "Open
distribution" typechecks and runs tests only.

- **The installation's origin is not a build input.** The server reads `RAVI_CONSOLE_ORIGIN` (or the older
  `NEXT_PUBLIC_CONSOLE_URL`, which the hosted Console and the self-host pilot set at runtime) when it runs, through
  `src/lib/console-origin-config.ts`, the one file that names it. A static `process.env.NEXT_PUBLIC_*` is inlined by the
  bundler with the value the build saw, which would pin an image to one origin; the installer does not know its origin
  (an IP, a port) until it runs. With `RAVI_AUTH_MODE=oidc` an origin that is missing is an error and no link falls back
  to `console.ravi.bot`; the hosted distribution keeps that fallback. Every caller that needs an origin asks that file for
  it (`configuredConsoleOriginUrl`), and the rule for a scheme is written once there (`withDefaultScheme`: `http(s)://` in
  any case is kept, with the slashes `new URL` reads after it, and a value without one is https). The raw string is read
  only by the OIDC config, which validates it with a schema of its own: an https scheme and a host, no path. On a standalone
  installation a value without a scheme is a configuration error that fails closed (`getOidcConfig` throws and the proxy
  answers `auth=missing-config`), while the CLI discovery of the same value reads it as https: the installer writes the
  full origin. Wherever the OIDC config accepts a value the helper gives the same origin (`https:/host` is `https://host`
  for both), because the helper looks at the value the way `new URL` does: it ignores the C0 control characters and spaces
  at both ends and every tab and newline, so `ht<tab>tps://host` is https for both. A copy of the rule that wants `//` or
  matches the scheme case-sensitively reads `HTTPS://host:8443`, or `https:/host`, as the host `https`.
- **The proof is in the job.** The image is built with a probe origin in the build environment and the job fails when
  that string is anywhere in `.next`, the server entry, `src` or `scripts` of the image. A control string the bundle does
  contain is searched with the same command, so a grep that cannot see the bundle cannot pass for "nothing found". Then
  the image is started with a different origin in its environment each time (both names, one with a port, one with the
  scheme in uppercase, which has to answer in lowercase) and the CLI discovery route, which is public and needs no
  database, has to answer with each one: absence from the build is necessary, the answer is what shows that the running
  server reads the origin.
- **The scripts the installer runs in the image** (`scripts/migrate-with-lock.ts`, `scripts/bootstrap-single-tenant.ts`)
  must resolve every import against the pruned tree: the job bundles them inside the image.
- Out of this image, for now: Pages (one host per site, so it needs DNS), the Workers of Cloudflare and the owner agent.

## Current ownership choices

- The CLI login (`cli_sessions`, `cli_device_authorizations`) belongs to
  `ravi-link`, not `identity`. This breaks the `identity <-> ravi-link` cycle:
  identity no longer references local installations.
- `console_watches` belongs to `connectors`, which breaks the
  `connectors <-> ravi-link` cycle.
- `access` requires `pages` and `meetings` because `access_grants` has a
  foreign key per resource type. The plan inverts this later: access offers the
  grant engine and each module registers its resource type.
- The Pages usage ingest (`/api/internal/usage/events` and `pages/usage-ingest.ts`) belongs to `pages`, not to
  `billing`. The open Pages worker posts its usage events there, and the route only authenticates the worker with
  the Pages control token, validates the batch and calls core's `recordUsage`, which the usage ledger consumes:
  nothing in it is billing's. It was billing's until billing was pruned (A3b, PR 6), and the open build then
  answered 404 to the worker, which swallows it when it has no queue and retries each batch into the dead-letter
  queue when it has one. A route that an open worker posts to by default needs an open owner; the module contract
  test holds it for this one.
- The routes, screens and scripts of the managed runtime and of the hosted channels belong to those modules, not to
  nobody: `src/app/api/internal/{runtime,event-plane,channels}/**`, the admin and project `managed-runtime` routes,
  the `control` and `channels` pages, `managed-ravi-*`, and the runtime scripts (`scripts/event-plane-controller*`,
  `managed-provider-broker*`, `managed-runtime-control*`, `managed-runtime-readiness*`, `runtime-hostd*`,
  `runtime-appliance/`, `agent-inbox-outbox-publisher*`). The two modules are cut and pruned together (A3c, `CUT_MODULES` and
  `PRUNED_MODULES`): claiming those files is what lets the cut delete them and what makes the contract see their imports as the
  modules' own. `managed-runtime` requires `agent-inbox/inbox` because its outbox publisher and its
  `agent-inbox-event-plane*.ts` read the agent inbox.

## Not yet in the contract

- Tables created outside `schema.ts` have no owner: the workflow runtime
  (`@workflow/world-postgres`) creates its own tables in the same Postgres.
- The TypeScript sources are read with the TypeScript parser (`scripts/modules/readers.ts`: grammar only, no
  type information), not with text patterns, so comments, strings, regex literals, template text and JSX
  attribute strings are what the language says they are. What the readers cover:
  - Tables: `export const <name> = pgTable("<sql name>", ...)`, through any local name of the builder
    (`import { pgTable as table }`, a namespace import), aliases exported as `export { <const> as <alias> }` or
    `export const <alias> = <const>;`, and foreign keys by `.references(() => <const>.<column>)` or
    `foreignKey({ foreignColumns: [<const>.<column>] })`. Any other use of `pgTable`, `pgSchema` or
    `pgTableCreator` (a computed or concatenated name, `pgTable.withRLS(...)`, `pgSchema(...).table(...)`, a
    table that is not exported, the builder passed around as a value) fails `modules:check` with its line, so a
    table cannot hide from it.
  - Imports: static, re-exported (`export ... from`), `import x = require(...)`, `require(...)`, dynamic
    `import("...")` and the `import("...")` of a type. A specifier that is not a string literal names no file.
  - Table use: a table is named by `schema.<const>`, `schema["<const>"]`, `typeof schema.<const>` in a type,
    `db.query.<const>`, any local name for the schema object (`import * as s`, `import { schema as s }`,
    `const s = schema`, `const { <const> } = schema`, and the same through `await import("@/server/db")`), a
    constant imported by name from the schema file under any alias (also `import type` and
    `export { ... } from`), and raw SQL text (next bullet). A key written out (`schema.<const>`,
    `schema["<const>"]`, `const { <const> } = schema`, `typeof schema.<const>`) counts through anything the file
    calls `schema`: a parameter, a field (`this.schema`, `ctx.schema`, `x["schema"]`), an import from another module, a
    destructured name, the result of a call, a `let`, and an alias of one in its own scope. The reader cannot follow those
    through a barrel or an injected dependency, the database schema can travel through them, and the key has to be exactly a
    table constant, so the only false alarm is an object that holds a key spelled like one. Not counted: a `const schema = <literal>`
    (an object, array, string, `new` or function built on the spot, with no spread in it), which is a value of the file and
    not the database schema. A computed key (`schema[name]`) and a rest element (`const { ...rest } = schema`) are read
    the other way, by scope: only through a name that is the database schema (the import, the namespace, the
    destructuring of the database module, an alias of those), so a validation schema indexed by a variable does not fail
    the check, and an alias is an alias in its own scope only. Reaching the schema through such a key, or handing the
    schema object on whole (`export * from` or `export * as ns from` the schema file or the database module, and
    `export { schema } from` the database module), fails `modules:check` for code outside cloud modules.
  - Raw SQL: a table named after `from`, `join` or `into` counts when the text is the body of a `sql` template
    (`` sql`...` ``, `` Prisma.sql`...` ``) or has a statement verb (`select`, `insert`, `update`, `delete`, `merge`) in front
    of the keyword, in the same string or the same template (a placeholder reads as `?`); `truncate [table] <t>` and
    `update <t> set` carry their own verb. A sentence like `"could not read the plan from <table>"` or
    `"counts go into <table>"` names no table.
  - A file with a syntax error fails `modules:check` with the line: the contract does not read past it.
- Not covered: tables created outside `schema.ts` (the workflow runtime creates its own), a table reached
  through a variable that holds a table the reader cannot trace (for example one returned by a function), and
  SQL assembled from pieces at run time. The feature catalog and the Pages connector catalog are read from the
  code the same way (`key: "console.<name>"` properties and `export const <NAME>_ACTION_ID = "ravi.<id>"`).
- Known gaps in the readers, declared and not hidden (each is a follow-up of the review of the parser change, not a decision):
  - The schema object handed on by value: `Object.values(schema)`, `{ ...schema }`, `pick(schema, "<const>")`,
    `{ s: schema }`, `let s; s = schema`, `import("<schema file>").then(...)`, a local binding exported
    (`export { s }` outside the database module), a nested destructuring (`const { <const>: { id } } = schema`), and
    `typeof import("<schema file>").<const>` in a type. `db._.fullSchema.<const>` is not read either.
  - Raw SQL: a comment between the keyword and the table (`from /* x */ <table>`); a keyword fragment in a string of its own
    (`"from <table>"`, the second half of a statement split across two strings) outside a `sql` template; and a sentence that
    does have a statement verb in front of `from <table>` still reads as SQL.
  - A table name built at run time (concatenation, `join`, a template with a placeholder, `sql.identifier` or `sql.raw`
    with a dynamic name) is read neither by the string-literal test (it sees only the whole name) nor by the SQL readers.

Actions (the operation registry), menu sections, per-module migration chains,
per-module schema files and generated wiring are later steps. The manifests do
not change runtime behavior yet: nothing under `src/` reads them.
