---
id: console/operations
mode: checks
---

# Checks

- No operation id changes visibility, invites, or deletes; none is destructive. The only publish is `ravi.pages.ship`: MCP only, a confirmed write, private by default, refused for roles below developer, outside a cloud run's project, and for `ravi.bases.*` uses on a public route; a replayed MCP confirmation is `confirmation_used` and the idempotency key still comes from the confirmation's token id. The only archive is `ravi.bases.views.rows.archive`, a write that needs `confirmed: true` and the view's `archive` grant, and whose card says "arquivar a linha".
- `ravi.pages.ship` files mode publishes nothing at the preview: it opens an upload session (no site) and returns an upload link, as a step for the caller (`callerSteps`) and never a card line, that answers PUT URLs only for its creator's open session until the preview expires; the confirmed call finalizes that session's own manifest without the page kit, and `files` without a preview are `payload_invalid`. The preview refuses, as `payload_invalid` on `files` and before any session or link, a path whose decoded form would decode again differently (`100%25.css`, `a%2520.css`), in a file or in the entrypoint (`src/server/console/operations/pages-ship.test.ts`).
- A guest is offered only `ravi.knowledge.search`; an allow-list narrows the offer.
- MCP schemas of project-scoped operations require `project`; no schema exposes `idempotencyKey`.
- An unconfirmed write is refused with `operation_confirmation_required`, audited as denied, and runs nothing.
- The same seed gives the same idempotency key; a different seed a different one.
- `ravi.pages.read` in a Page chat without a URL reads the site's own host.
- Every handler operation is MCP only, not for guests, not destructive, and confirms exactly its writes; none has archive, delete, purge, restore, visibility, invite, share, password or publish in its id.
- A cloud run token is neither offered nor allowed calendar, bugs, feedback, Library, the cloud agents writes, Bases view create/update or comments mark_read; every project-bound handler refuses another project.
- A developer lists and reads only the cloud runs that act for them; an owner or admin reads every run.
- `ravi.bases.properties.update` refuses `confirm`; no Bases create or update accepts an agent column.
- On MCP a confirmation runs its write once; a second use is `confirmation_used` and runs nothing (`src/server/mcp/confirmations.db.test.ts`).
- `beforeDispatch` runs only after the surface, confirmation and rate-limit checks pass and right before the operation; when it throws, the operation does not run (`src/server/console/operations/registry.test.ts`).
- Only `ravi.pages.ship` carries `mcpFiles`; its schema variant exists only with `{filesExtension: true}`, and its run calls `beforeCommit` right before the default host and the finalize, so a refusal there publishes nothing and creates no host (`src/server/console/operations/pages-ship.test.ts`, `src/server/mcp/console-files.test.ts`).
- Only `ravi.cloud_agents.runs.start` (`cloud_run`) and `ravi.pages.ship` (`background`, with the files extension) may carry `mcpTask` (`src/server/mcp/console-tasks.test.ts`); only `ravi.actions.cursor.launch` and `ravi.actions.devin.start` carry `preflight`, and it is consulted only for a 2026-07-28 request that declared URL elicitation (`src/server/console/operations/cloud-actions-mcp.test.ts`; not in this tree yet, arrives with the cloud modules port). The preflight reads the key by presence only (no value, no last-use update), returns null when it is set, the project's secrets page for owners and admins, and `cloud_secret_missing` at once for other roles; the launch's role, feature and project checks come first (`src/server/console/operations/cloud-actions.test.ts`; not in this tree yet, arrives with the cloud modules port).
- `ravi.library.skills.list|get|read` have surface `mcp_skills` only, class `read`, no guests; they are never listed in `tools/list` and `tools/call` answers `operation_not_found` for them (`src/server/console/operations/library-skills.test.ts`).
- `ravi.pages.ship` lists the `x-mcp-file` variant only for clients that declared files upload, converts its digests to the stored hex, and never shows those clients an upload link (`src/server/console/operations/pages-ship.test.ts`).
- Every operation of `operations-parity.fixture.json` is named in this spec, and rule 12's "Out on purpose" list names none of them (`src/server/console/operations/spec-agreement.test.ts`). Every MCP description (`mcpDescription` or `description`) starts with an imperative action, names its area's nouns and never speaks of a Page chat's site; the catalog operations' Page chat descriptions are unchanged (`src/server/mcp/tool-descriptions.test.ts`).
