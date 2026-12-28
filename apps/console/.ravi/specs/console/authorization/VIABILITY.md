# Configurable access in the Console: viability of the Fleet model

Superseded (28/11): roles became rows of `organization_roles` (migration 0074); see `SPEC.md`. Kept as the study
that led there.

Status: study, not normative. Written 2026-11-16 against `ravi-console` main
8358899 and `ravi-console-fleet` main f2e2d21 (`docs/authorization/*`).

Question: can the official Console (multi-tenant, WorkOS) adopt the
authorization model of the single-tenant Fleet Console, so that a member can be
given access to specific resources (one Bases view with row/column limits)
without inheriting every project?

Short answer: yes, adapted. Fleet's invariants carry over; its starting point
does not. Fleet assumes no legacy grants ("owner/admin confer no power",
bootstrap with twelve configuration grants). Every Console organization today
depends on owner/admin/developer reaching every project. Adopting Fleet as is
would cut access for all of them. The Console has to start from its current
rules compiled into the new policy, prove parity, and only then let
organizations narrow or widen grants.

## 1. Inventory of authorization checks

Layers, from the outside in. "Source" is where the decision reads its facts.

| Layer | Where | Source | Decides |
|---|---|---|---|
| Authentication | WorkOS AuthKit session (`lib/auth/session.ts`), CLI bearer (`server/cli/auth.ts`, device auth, session JTI), MCP worker HMAC (`server/mcp/internal-hmac.ts`), Pages viewer session | WorkOS, `cli_sessions`, `local_installations` | Who the caller is |
| Organization role | `workos-role.ts` maps claims (`member` → viewer, highest of several slugs); `workspace.ts` loads `organization_memberships.role` per request | DB membership mirrored from WorkOS | One of owner, admin, developer, viewer, billing |
| Organization actions | Now `authorization/catalog.ts` (25 organization actions). Before: literal role sets in channels, runtime traces, installations (3), connectors, calendar, meetings, projects, invites, members, settings, Pages (3), library (3), cloud agents (2), operations (3), mail (3), domains, watches, knowledge, GitHub | Organization role | Settings, members, publishing, cloud agents, mail, domains, ... |
| Project access | `project-access.ts` (`canAccessProject`, `findAccessibleProjectRecord`, `listAccessibleProjectRecords`), used by Bases scope, cloud agents, knowledge, Pages CLI, meetings, watches, read model | Organization role + `project_memberships` (active) | `project.read/write/admin` |
| Bases | `bases/access.ts` (effective project role, `base.manage`, view admission by `project_role`/`user`/`page_viewer` principals), `bases/scope.ts` (project read to enter), view `access.read/write`, `$viewer` filters | Project access + stored view access | Which views, rows, columns |
| Object shares | `access/grants.ts`: `access_grants` tuples in OpenFGA format, `viewer` on `page_site`, `page_route`, `meeting` | `access_grants` | Viewing one page or meeting |
| Pages visibility | Route visibility (public, private, protected_link, password), viewer sessions, viewer assertions | Pages tables | Who reaches a route |
| Feature gates | `feature-access.ts` catalog: roles × entitlements × plans per feature | Organization role + `feature_entitlements` | Whether a product area exists for the caller |
| Platform operators | `operators.ts` (`core/platform-operators`): decided by a platform module; this tree ships none, so nobody is an operator; manage routes | Platform module (none in this tree) | Internal operations, cross-org |
| CLI token scopes | `server/cli/config.ts` `DEFAULT_CLI_SCOPES`, `requireScope` in CLI routes and `cli/mcp.ts` | CLI session scopes | Ceiling for what a token may call |
| Delegation (`ravi link`) | `server/cli/actor.ts`: `x-ravi-actor-contact` → active binding → linked human; effective role = `lesserRole(installation owner, human)` | `ravi_actor_bindings`, memberships | Acting for a person |
| UI | `src/features/**` shows or hides controls by role | Workspace payload | Display only |

### Findings

1. **Bases admission needs project read (confirmed).** `resolveBasesProject`
   calls `findAccessibleProjectRecord(…, "read")` before any view is looked
   at. A view principal `{kind: "user", userId}` is therefore unreachable for a
   member without project read, and giving project read opens the whole
   project: Pages, meetings, knowledge, every base with an admitting view. This
   is the bottleneck for "a member sees only the rows of one view".
2. **Delegation is not an intersection.** `lesserRole` ranks roles in a total
   order (`billing` below `viewer`), while `workos-role.ts` ranks `billing`
   above `viewer`. The roles are not comparable: billing reads billing, viewer
   reads mail. With an installation owned by a billing member and a viewer
   human, the delegate becomes billing and gains what the human lacks
   (`console.billing`). Exposure through current CLI routes was not verified.
3. **Delegation uses the human's project memberships only.** The delegated
   request carries the human's user id, so project access is the human's. A
   project the installation owner cannot read is readable through that owner's
   installation when the human can read it. Fleet requires human ∩
   installation.
4. **The same grant was written in up to three places** (Pages publishing,
   installations, cloud write). Fixed by this cut: one catalog entry each.

## 2. Engine in a multi-tenant Console

Fleet uses Casbin in process with a fixed model (at least one allow, no deny),
bounded JSON policy documents, no decision cache, deny on any error.

- **Policy per organization.** One active policy head per organization, rows
  keyed by `organization_id`, revisions immutable. The enforcer is built from
  that organization's document only; principals and project ids are validated
  against the same organization when a draft is published and again at
  decision time (a principal from another organization never matches).
- **Cost without cache.** Per request: read the organization's head (one
  indexed row) and the subject's memberships (already read today), evaluate in
  memory. A compiled enforcer may be memoized by the immutable revision digest:
  that caches the policy text, not decisions, and the head is still read on
  every request, so publication and revocation take effect on the next request.
  Policy size is bounded by validation, so evaluation is microseconds.
- **Lists.** Filter before pagination (as `listAccessibleProjectRecords` already
  does with SQL). With per-project grants the filter becomes "projects in the
  allowed set", computed from the document before the query.
- **WorkOS.** Stays the identity provider and the source of organization
  membership and role. It is not the policy store: membership roles become
  principals of system roles in the document. WorkOS FGA (remote) is an
  alternative, but puts a network call in every decision and turns a WorkOS
  outage into a full denial; Fleet's in-process rule is the better fit.
- **Alternatives.** A plain TypeScript evaluator of the same bounded document
  would do (the model is "allow and no deny over exact matches"). Casbin is
  preferred only to keep policy documents and acceptance tests portable
  between Fleet and Console. Postgres RLS is not a fit for the decision layer:
  most decisions happen before a query (effects, streams, external calls).

## 3. Access to specific resources

Resources beyond project: `base`, `base_view`, `page_site`, `page_route`,
`meeting`.

- **Bases views.** The view is already the access contract (principals,
  `$viewer` filter, readable columns, writable columns, `write.set`). Do not
  copy view principals into another table. The change is in admission: the
  Bases surface admits a caller who is an active organization member and is
  named by a `user` principal of at least one view of the base, without
  project read. Such a caller sees only those bases and views, never the
  project's other surfaces, and never `base.manage`.
- **Pages and meetings.** Keep `access_grants` for per-object shares; it is
  already per-object, audited and expiring.
- **Unify or coexist.** Coexist under one decision point. `decide` answers in
  lanes: policy (organization and project actions, allow/deny), object share
  (`access_grants` or view principal), then resource ceilings. An explicit
  policy deny on a project wins over an object share in that project.

## 4. Migration without widening or cutting access

1. **This PR.** Single decision point; current rules as `legacy-roles/v1`;
   parity tests over every role and non-role; a guard against new role-name
   checks. No grant changes.
2. **Compiled policy in shadow.** For each organization, generate a document
   from current memberships: system roles with fixed UUIDs for owner, admin,
   developer, viewer, billing (grants = `legacy-roles/v1`) and project grants
   from `project_memberships`. Evaluate it next to the legacy decision on every
   request, enforce the legacy one, log differences. Exit criterion: zero
   differences per organization for an agreed period, plus an impact report
   (who gains, who loses) before any organization switches.
3. **Enforce per organization**, behind a flag, rollback as a new revision.
   WorkOS membership changes keep updating the system-role principals.
4. **Customization.** Custom roles, per-project grants, draft → simulate →
   review → publish with generation CAS, last manager protected.

## 5. Agents and `ravi link`

- Server side first: delegated requests decide with both subjects
  (installation owner and linked human) and allow only when both lanes allow.
  This fixes findings 2 and 3 and narrows access: it needs approval and an
  impact report on current bindings.
- Then the decision endpoint as in Fleet: `POST /api/cli/authorization/decision`
  with exact resource and typed action, verified CLI bearer and actor contact,
  no body principals, `cacheMaxAgeSeconds=0`, errors deny.
- Ravi runtime: map local operations that touch Console resources (Bases,
  Pages, knowledge) to one typed action and an exact resource; unmapped
  operations are denied by this provider; ask again before each effect. Agent
  attestation is a later identity contract; until then the agent lane is not
  claimed.

## 6. Recommendation

Adapt the Fleet model. Keep its invariants: typed bounded actions without
implication, allow-and-no-deny, deny on missing policy or error, versioned
documents with draft/simulate/publish and CAS, no decision cache, lists
filtered before pagination, delegation as intersection, resource ceilings on
top. Change its starting point: current Console roles become system roles in a
compiled policy, proven equal in shadow before enforcement. Keep WorkOS for
identity and membership, `access_grants` for object shares, and Bases views as
the row and column contract.

The product need does not have to wait for the policy engine: admitting
view-named members to the Bases surface without project read (phase 2 below)
delivers "this member sees and edits only what this view allows" on its own.

Phases:

| Phase | Change | Behavior |
|---|---|---|
| P0 | Single decision point, parity tests (this PR) | None |
| P1 | Delegation decides human ∩ installation | Narrows (needs approval) |
| P2 | Bases admission by view principal without project read | Widens only for members named in a view (needs approval) |
| P3 | Policy store per organization, compiled legacy policy in shadow | None (shadow) |
| P4 | Enforce per organization; custom roles and per-project grants in UI | Opt-in per organization |
| P5 | Decision endpoint for Ravi; runtime adapter | Narrows agent actions to typed catalog |

Risks:

- Cutting access during migration: shadow comparison and an impact report are
  gates, not suggestions.
- Two sources of truth (policy and memberships) drifting: WorkOS sync writes
  memberships; system roles read them; nobody edits system-role principals by
  hand.
- Stale decisions in streams and background jobs: recheck before each emission
  and each effect, as Fleet requires; report the remaining gaps one by one.
- Cross-organization leakage: validate principals and resources against the
  organization on publish and on decision; resolve nested ids to their
  canonical project in the database.
- UI disagreeing with the server: the UI should read capabilities computed by
  the server, not compare role names.
