---
id: console/operations
title: "Console operation registry"
kind: feature
domain: console
capability: operations
feature: registry
tags:
  - agents
  - mcp
  - ravi-pages
owners:
  - ravi-console
status: draft
normative: true
---

# Console operation registry

## Intent

One list of what an agent may do in the Console as one person, shared by the
Page chat agent (`console/pages/chat-rooms`) and the Console mode of
mcp.ravi.so (`console/mcp-bridges`). It is the first implemented slice of the
action registry (`console/action-registry`) and reuses the Pages connectors
catalog for ids, schemas and dispatch. Code: `src/server/console/operations/`.

## Rules

1. Operations: `ravi.projects.list`, `ravi.pages.sites.list`,
   `ravi.pages.published.list`, `ravi.pages.theme.get`,
   `ravi.bases.views.describe|query|rows.get`, `ravi.bases.charts.data`,
   `ravi.bases.views.rows.create|update|archive`, `ravi.knowledge.search` (Page chat
   only, open to guests), `ravi.pages.read` (page text, at most 20 000
   characters per read, marked untrusted) and `ravi.cloud_agents.runs.start`
   (write) / `ravi.cloud_agents.runs.get` (read), which run the cloud agents
   service as the person (`console/managed-runtime/claude-managed-agents`; not in this tree yet, arrives with the cloud modules port) and
   keep its error codes. A cloud run token never gets `runs.start`.
   `ravi.pages.ship` (write, MCP only) publishes a page; see rule 11. The
   MCP-only handler operations of rule 12 complete the list.
2. Nothing that changes an existing page's visibility, invites, sharing or
   passwords, or deletes, archives, restores or purges anything but a Bases
   row through a view, is in the registry (K13); the one publish is `ravi.pages.ship` (rule 11,
   approved by the product owner on 2026-10-20). The one archive is `ravi.bases.views.rows.archive`: a write
   like the other Bases row writes, reversible by a manager's restore, needing
   the view's `archive` grant and `confirmed: true`; its confirmation card
   names the row and the action ("arquivar a linha"). It takes
   `expectedVersion` and no idempotency key (a retry after success is
   `not_found`). No operation is `destructive`.
3. Every operation runs as an `OperationActor` (organization, user, org role,
   surface, and in a Page chat the site and the Pages session id). The person's
   own project access, Bases view grants and marked pages decide; the actor's
   role is read by the Console, never taken from a client.
4. A write runs only with `confirmed: true`, which only the confirmation path of
   each surface sets; otherwise `operation_confirmation_required` (409) and
   nothing changes. On MCP a confirmation is single-use (`rmc2`,
   `console/mcp-bridges` "Writes: confirmation"): a second use is
   `confirmation_used` and runs nothing. `runOperation` takes an optional
   `beforeDispatch` hook that runs after every refusal that comes before the
   operation (surface, role, confirmation, rate limit) and right before it;
   MCP spends its token there, so a run refused before anything ran keeps it.
5. Bases writes get an idempotency key derived from the surface, user,
   operation and a seed (the tool call or confirmation token); agents never
   send one.
6. On MCP the project comes from one of two fields
   (`src/server/console/operations/registry.ts`): an operation whose catalog
   input names no project (`PROJECT_SCOPED_IDS`) gets a required `project`
   (slug or id); an operation whose own schema already has an optional
   `projectRef` (the Pages lists) gets `projectRef` required instead, because MCP
   has no site to fall back to. `ravi.projects.list` takes no project (it lists
   the projects the actor can see, only the bound one when the actor is bound).
   In a Page chat neither field is required: an explicit reference is resolved
   first, and the site's project is the default only when none is given; either
   way the person must be able to read the project, and a bound actor stays in
   its project.
7. Guests see and run only guest operations; `listOperationsForActor` can be
   narrowed to an allow-list (a Page's `uses`).
8. Each actor may run 120 operations per minute per surface
   (`operation_rate_limited`). The refusals before dispatch (unknown operation,
   guest, role with no action, missing confirmation) write
   `operations.run.denied`, and every dispatched run writes
   `operations.run.allowed` or `operations.run.denied` with its outcome. Two
   refusals write no audit event: the rate limit (`operation_rate_limited`) and a
   failure of the caller's step that runs right before dispatch.
9. Errors: `operation_not_found` 404, `operation_forbidden` 403,
   `operation_confirmation_required` 409, `payload_invalid` 400,
   `operation_rate_limited` 429, `operation_unavailable` 503.
10. `describeOperationChange` builds the confirmation card's lines from the
    validated input, never from the model's own description.
11. `ravi.pages.ship` publishes one HTML page on a route of the project's
    default host, as the person, like `ravi pages ship`. Input: `project`,
    `title`, exactly one of `body` (a fragment, wrapped in an HTML5 document
    with the title and `lang="pt-BR"` unless the kit set one) or `html` (a full
    document, at most 200 000 characters), optional `route` (default `/`),
    `visibility` (`private` default, `protected_link`, `public`; never
    `password`) and `theme`. It is offered on MCP only, never in a Page chat,
    and runs only after the surface's confirmation; the card names the
    project, title, route (and that it replaces what the route shows),
    visibility and the start of the page. The person needs an owner, admin or
    developer org role and write access to the project; a cloud run token
    stays in its project. It creates the project's default host
    (`<org>-<project>`) when there is none, runs the page kit as the person,
    refuses `ravi.bases.*` uses on a public route, then uploads and finalizes
    through the Pages publish service as an actor of type `user` (so the
    unread-comments gate applies). The idempotency key comes from the
    confirmation seed (the token id), so a publish the Console finished after
    the client gave up is not applied twice; the confirmation itself is
    single-use, and a replay is `confirmation_used`.
    Publish errors leave as `operation_forbidden` (with `reason`),
    `payload_invalid` (with `fieldErrors`) or `operation_unavailable`, the
    codes the MCP Worker turns into tool errors. Output: `url`, `route`, the
    route's effective `visibility`, `title`, `host`, `siteSlug`, `artifactId`,
    `releaseId`, `createdHost`, and `uses`/`warnings` when present.
    Files mode (2026-10-23, approved by the product owner): instead of `body`/`html`, the
    input lists `files` (1 to 1000 of `{path, sha256, sizeBytes,
    contentType?}`, one of them the `entrypoint`, default `index.html`), and
    takes no `theme`: the files are published as uploaded, without the page
    kit. The bytes never go through the tool call. The preview (the
    operation's `prepareConfirmation`) checks role, project write access and
    a cloud run's project, refuses as `payload_invalid` on `files` a path
    whose decoded form would decode again differently (`100%25.css`,
    `a%2520.css`: the confirmed call finalizes the manifest the session
    keeps, decoded, and the finalize decodes it once more, so such a path
    could never publish), opens an upload session for the files without a
    site, keyed by the confirmation token id, and returns an `envio` line
    as a step for the caller (`callerSteps`, shown after the card lines of
    a token preview and never in a confirmation form) with an upload link (`/api/public/pages/mcp-uploads/<token>`, signed
    with `HMAC(Worker key, "ravi.mcp.console.pages-upload-link.v1")`,
    expiring with the preview). `GET` on the link answers fresh PUT URLs and
    headers for that session, only while it is open and for its creator,
    plus a `relayUrl` per file: `PUT <link>/<path>` stores the file through
    the Console (up to 4 MiB, size and sha256 checked against the preview)
    for agents whose network reaches the Console but not the storage host;
    uploads only stage bytes. The token carries the run input `{project,
    title, route, visibility, staged: true}`; the confirmed call finds the
    session by the same key, creates the default host if needed and
    finalizes the session's own manifest on the route. A session that is
    gone, or files that are missing or differ, are `payload_invalid` on
    `files` with what to do: the confirm call spent its single-use token, so
    the agent asks for a new preview and upload link, uploads again and has
    the person confirm again; nothing publishes `files` without a preview.
    Files extension (MCP 2026-07-28, `console/mcp-bridges` "Files"): for a
    client that declared `io.modelcontextprotocol/files` `upload`, the
    input schema (`pagesShipJsonSchema(surface, {filesExtension: true})`)
    takes `files` as up to 10 FileInput items marked `x-mcp-file` (`id`,
    `mimeType`, `size`, `digest` sha-256 base64url, no inline `data`) plus
    `paths` aligned by index, converted to the manifest above before
    validation. The order is confirmation (no upload link in the card),
    then an upload session opened at the confirmed call (75-minute TTL,
    15 past the 60-minute stage `upload` token, keyed by that token's
    `jti`) and returned as
    `upload_required` targets, then a retry that consumes that token and
    finalizes, as a background task when the client declared tasks. These
    clients never get the upload link; every other client keeps it.
12. Handler operations (2026-10-20, approved by the product owner): areas outside the
    Pages connectors catalog live in their own module under
    `src/server/console/operations/` as `OperationHandler`s, listed in
    `handlers.ts`, each calling the existing Console service the CLI uses,
    as the person, with the CLI route's own feature, role and project
    checks. All are MCP only, never for guests, never `destructive`; writes
    are confirmed like every write and describe their card from the input.
    - Bases (`bases-admin.ts`): reads `ravi.bases.list|get`,
      `ravi.bases.views.list|version`, `ravi.bases.views.rows.history`,
      `ravi.bases.charts.list|get`; writes (managers, as the service
      decides) `ravi.bases.create`, `ravi.bases.properties.create|update`,
      `ravi.bases.views.create|update`, `ravi.bases.charts.create|update`.
      `properties.update` never takes `confirm`: a type change only returns
      the migration report; applying it stays in the Console and CLI. No
      create or update takes an agent column (`type: "agent"`): it runs an
      agent on every row.
    - Pages comments (`library-bugs.ts`): `ravi.pages.comments.list` (read)
      and `ravi.pages.comments.mark_read` (write, the person's own read
      state only).
    - Library: `ravi.library.search|show` (read), `ravi.library.propose`
      (write; never publishes or reviews).
    - Bugs and feedback: `ravi.bugs.list|get` (the person's own reports),
      `ravi.bugs.create`, `ravi.bugs.comment`, `ravi.feedback.submit`.
    - Knowledge, meetings, calendar (`knowledge-meetings.ts`), all reads:
      `ravi.knowledge.retrieve`, `ravi.knowledge.sources.list`,
      `ravi.meetings.list|get|transcript`, `ravi.calendar.events.list|get`
      (the person's own calendar).
    - Cloud agents (`cloud-agents.ts`, `cloud-questions.ts`): reads
      `ravi.cloud_agents.agents.list|get`, `ravi.cloud_agents.runs.list|events`,
      `ravi.cloud_agents.schedules.list`; writes
      `ravi.cloud_agents.runs.message|stop`,
      `ravi.cloud_agents.approvals.decide`,
      `ravi.cloud_agents.questions.answer` (only the person the run acts
      for). Runs (these and `ravi.cloud_agents.runs.get`) are read or acted
      on only by the person the run acts for, or an org owner or admin.
    - Product operations (`agent-product.ts`; Mail, Bases, Pages and the
      inbox are open modules, so they exist in every distribution), all
      project-bound: reads `ravi.mail.messages.list|get` (the project's
      mailboxes; subjects and bodies are untrusted); writes
      `ravi.bases.rows.agent_fill` (stores one agent column's value of one
      row, with project write access; a row changed since the request is
      `agent_stale`), `ravi.mail.send` (plain text from a project
      mailbox; owners, admins and developers with project write access),
      `ravi.pages.comments.reply` and `ravi.inbox.notify` (a member who
      can read the project). A cloud run always asks the person first for
      mail, replies and notifications.
    - `ravi.channels.deliver` (`cloud-delivery.ts`, the cloud-agents
      module): posts into the chat session a cloud run was started from,
      and only from such a run; project-bound; always asks.
    - External agents (`cloud-actions.ts`; not in this tree yet, arrives with the cloud modules port): `ravi.actions.cursor.launch`
      and `ravi.actions.devin.start` start a Cursor background agent or a
      Devin session with the organization's key, from a project the
      person can write; project-bound; always wait for a person's
      approval in a cloud run. Their `preflight` is rule 13's.
    - A handler marked `projectBound` resolves every project through
      `resolveOperationProject` and checks each object addressed by id
      against it; only those reach a cloud run token. Calendar, bugs,
      feedback, Library, the cloud agents writes, Bases view create and
      update (a view grants who reads data) and comments mark_read (it
      clears the publish gate that waits for a person) are not project
      bound: a cloud run is neither offered them nor allowed to call them.
    - Writes whose service takes an idempotency key derive it from the
      confirmation seed, and versioned updates refuse a stale version;
      `bugs.create`, `feedback.submit`, `library.propose` and
      `runs.message` have no key; a confirmation is single-use on MCP, so a
      replay is refused rather than repeated, but a call the Console finished
      after the client gave up cannot be told from one that did not run.
    - Text other people wrote (transcripts, comments, run events, Library
      items, bugs, row history) is returned with `contentTrust: "untrusted"`
      and capped at 20 000 characters per call, with a cursor.
    - Service errors reach the client as their CLI code (lowercase) with the
      message as `reason`; 403 is `operation_forbidden`, 5xx
      `operation_unavailable`.
    - Out on purpose: mailbox management (creating, routing or deleting
      mailboxes and mail), the meetings bot and calendar recording
      decisions, defining Bases agent columns (creating or changing a
      property of `type: "agent"` runs an agent on every row, which costs
      money; filling one value is `ravi.bases.rows.agent_fill`), cloud
      agent deploy, schedules writes and the org's Anthropic key, Library
      publish and review, the active theme, and anything that needs a
      local installation (reading the agent inbox, watches, runtime
      traces). `operations-parity.fixture.json` is the list of what is in;
      this list and it never name the same thing.
13. MCP fields of a definition (`types.ts`), read only by the MCP Console
    mode (`console/mcp-bridges`):
    - `mcpDescription?: string`: what MCP clients read when the
      description the operation shares with the Page chat agent speaks of
      the Page chat (the catalog operations: "a Bases view shared with this
      Pages site"). Every MCP description, this one or `description`,
      starts with the action in the imperative and its object and names
      the nouns a person searches the area by (`console/mcp-bridges` "Tool
      descriptions"). The Page chat keeps `description`.
    - `mcpTask?: "cloud_run" | "background"`: on a 2026-07-28 request that
      declared the tasks extension, from a person's bridge, the confirmed
      call answers with a task instead of waiting. `ravi.cloud_agents.runs.start`
      is `cloud_run` (the task reads the run through
      `ravi.cloud_agents.runs.get`); `ravi.pages.ship` is `background`, only
      on the files-extension retry. No other operation has one.
    - `preflight?(actor, input) => Promise<{message, path, refusal} | null>`:
      a check that runs after `validateInput` and before the confirmation,
      and names a Console page (`path`, an app path inside the organization)
      where the person can fix what is missing; `refusal` is the error
      payload (status 409) when the person came back and it is still
      missing. It throws when the call cannot go on and this person cannot
      fix it. Only `ravi.actions.cursor.launch` and
      `ravi.actions.devin.start` have one (the organization's Cursor or
      Devin key): the launch's own role, feature and project checks, then
      whether the key is set, without reading its value. Owners and admins
      (`organization.cloud_agents.manage`) get the page; other roles that
      may launch get `cloud_secret_missing` at once. It is consulted only
      for a 2026-07-28 request from a person's bridge that declared URL
      elicitation; every other call keeps today's `cloud_secret_missing`
      when the confirmed call runs.
    - `mcpFiles?`: the operation's files-extension flow (only
      `ravi.pages.ship`). `inputSchema(surface, {filesExtension: true})`
      gives the variant whose `files` items are file inputs (`x-mcp-file`
      on the items) with `paths` aligned by index; `filesIn(input)` says
      whether a call sends file inputs, the manifest form or neither;
      `needsUpload` whether any file has bytes to upload;
      `toOperationInput` turns file inputs into the manifest (digest
      base64url to hex) and refuses inline `data`; `precheck(actor, input)`
      runs the checks that need no bytes before the person is asked,
      the manifest as the upload session checks it included;
      `toOperationInput` also refuses `files` or `paths` sent as JSON
      text; `openUpload({actor, input, seed, expiresAtMs,
      sessionExpiresAtMs})` opens the upload session expiring at
      `sessionExpiresAtMs` (later than the token's `expiresAtMs`) and
      returns the staged input and one target per file. Its run takes
      `beforeCommit` (with `beforeDispatch`): a hook called right before
      the staged publish's default host and finalize, so a cancelled task
      changes nothing.
14. Surface `mcp_skills` (`OperationSurface`): the Library skills served over
    MCP, `ravi.library.skills.list|get|read`
    (`src/server/console/operations/library-skills.ts`). Class `read`, not for
    guests, registered statically next to the other handler operations. An
    operation of this surface is never offered on `mcp` or `page_chat`, so it
    never appears in `tools/list` and `tools/call` refuses it
    (`operation_not_found`); the MCP Console mode runs it with
    `actor.surface = "mcp_skills"`, so the rate limit of rule 8 counts it on its
    own surface and every run is audited. What it serves: `console/library`
    "Skills over MCP".
