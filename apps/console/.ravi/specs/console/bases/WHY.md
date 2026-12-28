---
id: console/bases
mode: why
---

# Why Bases Look Like This

## Postgres In Console, Not Local SQLite

Bases are shared by many humans and agents, and their value comes from who can
see what. Access policy belongs in the Console by the Console/OSS boundary, and
a shared base needs one authoritative store. A local read mirror is a later,
separate spec; making local SQLite the source of truth would force conflict
resolution between installations for every shared base.

## A JSON AST, Not SQL

An AST can be validated property by property, typed against the schema,
compiled to parameterized SQL, and written safely by agents. Accepting SQL, even
a subset, would make every view a possible injection or policy bypass and would
tie the contract to one engine. Every leaf is a total boolean so `not` is an
exact complement and an empty value never leaks rows through a negation.

## Views As The Access Boundary

Notion shares pages; Ravi needs to share data with people and Pages that are
not base editors. Putting the row filter, the column projection, and the access
list in the same record means there is exactly one place to read to answer "who
can see this row and this column". Viewer variables let one view serve every
viewer with their own rows instead of one view per person.

Request-time references are limited to projected columns, and an unknown and a
hidden column fail with the same error, so a caller cannot use filters, sorts,
or groupings as an oracle for columns the view hides. For the same reason,
non-managers get a generic `view_invalid` reason, and history shows them actors
and times only when the view projects the matching system column.

Writes through a view lock the row, then check the pre-image before the
version, so a caller cannot learn that a row outside the view exists from a
conflict response, even when the write races a move out of the view.

## Generated Pages For People, A Console Inspector For Operators

Every base wants a different end-user UI: a CRM board, an intake form, a
dashboard of charts, a calendar. A generic Console editor would fit none of
them, so agents build exactly the UI a person asks for as Ravi Pages on top of
a view, and the `bases` skill teaches them how. Because a Page can only call
the `ravi.bases.*` actions, and every action goes through a view, a generated
UI can never see or write more than the view grants its viewer, however the
Page is written. The UI stays cheap to change by conversation.

Operators need something else: one place to see what a project stores, what
each view exposes and to which host, and what the data looks like through a
view, without asking an agent. That screen is generic by nature. It reads
through the same API, decides nothing, adds no authority, and writes nothing,
so it is not a second implementation of the access rules. Reading rows only
through views keeps what the screen shows equal to the contract, and keeps a
screenshot from leaking a column no view exposes. Authoring stays in
conversation, where the `bases` skill applies its rules (viewer variables,
presets, the host disclosure); writes from the Console would also wake
triggers and blur who approved what, so each needs its own approved section.

## Capabilities From Project Roles

The Console already answers "can this person write in this project". Bases
reuse that answer instead of introducing base owners or a parallel role model,
so moving someone out of a project removes their direct base access at once.

## Existing Rails For Pages And Events

Pages already have a connector dialect with release `uses`, origin checks, and
viewer sessions, and agents already receive Console events through the Agent
Inbox. Bases plug into both instead of adding a `/_ravi/*` bridge, a Worker
deploy, or per-base NATS subjects. Inbox payloads carry ids and counts only, so
an installation never receives values it could not read through the API.

## Approvals As A Property, Decided By The Server

An approval is a decision about one row, so it lives on the row, versioned and
in the ledger, instead of in a separate workflow engine. Who decided and when
come from the authenticated caller and the clock, never from the request, so a
Page or an agent cannot forge a decision. Approver lists are checked on every
surface, managers included: being able to edit the schema is not the same as
being the person who signs off. Only humans decide; an agent can ask
(`pending`) but never approve, which keeps the accountable person in the loop.

Approval items are the one exception to "ids and counts only" in inbox
payloads. The state is the event itself (an agent waiting for a decision needs
to know which one came in), it is a closed enum rather than user content, and
the installation already reads it through the API. The note stays out.

## Agent Columns Filled By The Runtime, Not By Writes

An agent column is computed from other columns, so ordinary writes must not set
it: otherwise a Page or a person could plant a value that looks agent-made.
The inputs hash ties each fill to the inputs it was computed from, so a late
fill for old inputs is refused instead of overwriting a fresher request. The
Console only records requests and accepts fills; which agent runs, with which
model and prompt, is the local runtime's business (Console/OSS boundary), and
the `agent` label is a hint, never authorization. Changing inputs does not
re-run every row, which would turn a schema edit into an unbounded job.

## No Ledger Retention

The ledger is the history people ask for ("who changed this and when"), not a
log to rotate. Rows are bounded per base and entries carry only changed
values, so history stays small enough to keep. Purge remains the one way to
remove a row's entries. Only idempotency records, which are worthless after
their 24-hour window, are cleaned up by a job.

## View-As Evaluated By The Server

Operators need to answer "what does this person see through this view" without
borrowing their session. Evaluating the view on the server as that member,
with the same admission and `$viewer.*` code paths, keeps the answer equal to
what the member really gets; a browser re-implementation of the filter would
drift from the compiler. It is manager-only, refused to Pages and other
viewer-driven surfaces (a viewer must never read as someone else), and every
use is audited because it is a read of someone else's slice.

## A Fingerprint Instead Of Push For Pages

Pages refetch when data changes. A fingerprint over what the caller sees
through the view is one cheap aggregate query, goes through the same access
code as a read, and reveals nothing beyond "something you can see changed".
Pushing row events to browsers would need a new channel and per-viewer
filtering at the edge.

## Filtered Subscriptions Evaluated At Write Time

Agents that react to one view or one column should not wake for every write.
Evaluating the subscription's view filter for the subscribing user, in the
write transaction, means an installation is never told about a row its user
could not read through that view, and a broken view fails closed (delivers
nothing) instead of falling back to every row.

## Vega-Lite Subset For Charts

Agents already write Vega-Lite well, the grammar maps cleanly onto the Query AST
aggregation, and a declared subset keeps rendering bounded and aggregation on
the server. A proprietary chart format would need its own teaching material and
renderer for no gain.

## No External Backend Path In v1

The viewer assertion is scoped to the customer backend's audience. Reusing it to
call Console would turn a narrow 60-second identity proof into a Console API
credential. A backend-to-Console read path needs its own credential design.
