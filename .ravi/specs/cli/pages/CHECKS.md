# Pages agent-first CLI contract / CHECKS

## Checks

- `pages ship` without a positional slug MUST publish onto the project
  default host (a listed site with `isDefault`, otherwise the project-owned
  slug `<orgSlug>-<projectSlug>`, created once with `isDefault` when that
  slug can be computed) and the requested `--route` (default `/`). `--title`
  alone MUST NOT become a new host slug. A positional slug remains a legacy
  extra host: it MAY create or reuse that slug and MUST warn. Slugs `ravi`
  and `ravi-*` MUST NOT be created.
- `pages ship` without `--route` (block `pages ship without --route does
  not replace a published home` in `src/cli/commands/pages.test.ts`), with
  no kit call and no upload in every refusal:
  - a non-blank positional legacy host MUST exit 2 `PAGES_ROUTE_REQUIRED`
    before any Console call; an empty or blank positional host goes through
    the default-host guard (an occupied home exits 2 `PAGES_HOME_EXISTS`
    with no write);
  - a default host record missing one of id and slug, or with one padded,
    MUST exit 2 `PAGES_ROUTE_REQUIRED` without listing; one missing both
    MUST fail with `PAYLOAD_INVALID` without listing;
  - `/` listed on the default host, by site id alone or slug alone, MUST exit
    2 `PAGES_HOME_EXISTS`, and neither the JSON nor the text output carries
    the listed title;
  - a listing without a pages/items list, or a row that is not an object,
    lacks a path, names no host or has a blank or padded host field, MUST
    exit 1 `PAGES_PUBLISHED_LISTING_INVALID` with the fixed reason;
  - a listing request that fails (`SERVER_UNAVAILABLE`) or whose body cannot
    be decoded (`PAYLOAD_INVALID`) MUST surface that code;
  - a valid empty listing, `/` on another host, an explicit `--route /` and
    a default host created by the same ship MUST publish (the last two
    without listing).
- `pages ship` without `--execute` MUST ensure the host (the project default
  host, or the explicit legacy slug) then publish+activate. It MUST NOT exit 3 with
  `WRITE_REQUIRES_EXECUTE` and MUST talk to Console when args are valid.
  `--execute` MUST be accepted as an unused no-op. `--body` MUST be wrapped
  in a simple HTML5 document. Success JSON MUST include
  `{url, site, slug, route, visibility, artifactId}`.
- `pages create` without `--execute` MUST exit 3 with `WRITE_REQUIRES_EXECUTE`
  before any Console call. With `--execute` it MUST write the host record.
- `pages publish` without `--execute` MUST exit 3 with
  `WRITE_REQUIRES_EXECUTE` before any Console call. With `--execute` it MUST
  upload/publish.
- `pages domains` without `--execute` MUST exit 3 before credential reads,
  project resolution or any Console/provider request.
- `pages password set` without `--execute` MUST exit 3 BEFORE the hidden
  password prompt and before any Console call; its plan MUST NOT contain a
  password key or raw route path and MUST use `routePresent` metadata.
- `pages password remove` MUST reject a missing replacement `--visibility`
  with `PAYLOAD_INVALID` even without `--execute`; with a valid visibility and
  no `--execute` it MUST exit 3 without calling Console or exposing the raw
  route path.
- `pages update`/`pages visibility` switching a site to `public` without
  `--execute` MUST exit 3; switching to `private` or `protected_link` MUST
  write immediately without any brake. Without `--route`, `pages visibility`
  MUST keep PATCHing only site `defaultVisibility`.
- `pages visibility <site> public --route /` without `--execute` MUST exit 3
  and MUST NOT call Console. With `--execute` it MUST call the authorized
  route-visibility update (no artifact upload) and success JSON/human output
  MUST report the effective visibility of that route. Help/`--help` MUST
  mention `--route`.
- `pages chat set <site> --enabled true` without `--execute` MUST exit 3
  before any Console call and its plan MUST NOT contain the instructions
  text. With `--execute` it MUST PATCH `/pages/:siteRef/chat` with only the
  set fields. `--text true`, `--reply-policy always` and
  `--ravi-agent <installationId>/<agentId>` MUST brake the same way.
  `--enabled false`, `--text false`, `--reply-policy mention`, `--voice`,
  `--name`, `--language`, `--instructions`, `--text-model` and the clear
  flags MUST apply immediately. `pages chat show` text output MUST show the
  text chat, reply policy, text model and Ravi agent. Invalid values MUST
  exit 2 before the brake (`bun test src/pages/chat.test.ts` and the
  `pages chat` block of `src/cli/commands/pages.test.ts`).
- A Console failure whose message matches a site not-found MUST surface as the
  `SITE_NOT_FOUND` envelope (exit 1) with suggestedAction `ravi pages list
  --json`; a route not-found MUST surface as `ROUTE_NOT_FOUND` (exit 1) with
  suggestedAction `ravi pages published --json`.
- A `ContractError` thrown by the remaining brakes or a not-found mapping MUST
  pass through `runPagesCommand`'s CloudAuthError funnel untouched.
- A 400 Console response carrying `DOMAIN_SETUP_REQUIRED` MUST preserve that
  code through cloud-auth mapping and render the sanitized TXT/CNAME instruction
  with exit 1; other provider messages MUST remain redacted. Through the remote
  gateway, `pages domains` keeps that message and the projected
  `error.domainSetup`; any other op keeps the generic line.
- `pages domains` without `--execute` prints `CNAME <hostname> = cname.ravi.page`
  and puts it in `plan.dnsSetup`, locally and through the gateway.
- `pages list --fields a,b,c --json` and `pages published --fields a,b,c
  --json` MUST return items containing only the requested fields.
- Unbraked ops (`ship`, `create`, `publish`, visibility reductions and
  `password status`) MUST keep immediate behavior and be declared as unbraked
  in the spec.
- The dry-run plan of `pages domains` MUST work without saved Console scope,
  showing `(Console scope default)` placeholders instead of resolved refs.
- `ravi skills show pages` and `ravi skills show ravi-system-pages` MUST
  resolve to the same skill. The default gate `pages` MUST load
  `ravi-system-pages` for `ravi pages` and `pages.password`.
- `pages assertion audiences set` and `remove` without `--execute` MUST exit 3
  before credentials or Console. `list` MUST stay read-only. The contract is
  `pages/assertion-audiences`.
- The `pages` skill MUST teach `ravi pages ship … --json` as the only happy
  path to get a URL, without required `--execute`, and MUST NOT teach
  `create` + `publish` choreography. The happy path MUST be project → default
  host → route, MUST say not to create one host per page, and MUST tell the
  caller to list routes before publish. `create`/`publish` MAY appear only under
  an advanced/compat or legacy section.
- `pages ship --dir` MUST upload a temp copy: the caller's folder keeps its
  bytes after a ship whose kit rewrote HTML, and a second ship sends the same
  source to the kit. A source folder that contains the temp root MUST NOT
  copy it into itself.
- `pages ship --body` MUST send the kit a wrapper whose `<html>` has no
  `lang`, upload the `lang` the kit set, and otherwise upload
  `lang="pt-BR"`; `--html` and `--dir` files MUST keep their `lang` as
  written (`bun test src/pages/ship.test.ts`).
- `pages ship` MUST post the copy's HTML files to `/api/cli/pages/kit`, write
  back only `changed` files it sent, merge kit `uses` after `--uses`, refuse
  a public route whose merged uses carry `ravi.bases.*` (exit 2, nothing
  uploaded), and send `publish.presentation` unchanged. A request over
  4 MiB MUST skip the kit with warning `KIT_TOO_LARGE`, and a file the
  Console returns with `changed: false` and no `html` MUST keep its bytes.
  A 422 MUST exit 2 with `KIT_INVALID` and `path:line:column severity code
  message` lines (the Console's `KIT_TOO_LARGE` included); only
  `KIT_WIDGET_UNAUDITED` errors MUST exit 2 with that code and the Console
  audit URL in `suggestedAction`; a
  bare 404/405 MUST ship unchanged with warning `KIT_UNAVAILABLE`; a 200
  MUST turn every diagnostic and every `warnings[]` entry (string or
  object, unknown codes included) into a printed warning, dropping none
  (`bun test src/pages/kit.test.ts` and the `pages ship page kit` block of
  `src/cli/commands/pages.test.ts`).
- `pages outdated --json` MUST GET `/api/cli/pages/outdated?project=` and
  text output MUST be a host / route / behind table.
- `bun test src/cli/commands/pages.test.ts` SHOULD pass after any change to
  the pages contract surface.
