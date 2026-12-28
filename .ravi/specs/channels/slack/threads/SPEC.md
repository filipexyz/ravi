---
id: channels/slack/threads
title: "Slack Threads"
kind: feature
domain: channels
capability: slack
feature: threads
capabilities:
  - slack
  - sessions
tags:
  - socket-mode
  - threads
  - session-fork
  - permissions
applies_to:
  - src/channels/slack/
  - src/channels/slack/thread-lifecycle.ts
  - src/channels/slack/thread-lifecycle-store.ts
  - src/router/resolver.ts
  - src/runtime/runtime-session-continuity.ts
  - src/prompt-builder.ts
  - src/runtime/runtime-system-prompt.ts
  - src/cli/commands/sessions.ts
  - src/triggers/follow-owner.ts
owners:
  - dev
status: active
normative: true
---

# Slack Threads

## Intent

Slack threads are native branch points for Ravi sessions.

> Superseded in part by `tasks/attempts` (draft target model, 29/11/2026): a Slack thread becomes the Slack adapter's surface for an attempt (`adapter` + opaque `surface_ref`), and opening one creates an implicit task and attempt #1. The execution facts recorded in `slack_thread_lifecycle` (open/closed, return, parent) move to the attempt; the lifecycle row keeps only Slack delivery state. Slack stays the first adapter, not the model. Every rule below stands until migration phase 2 lands.

When a user replies in a Slack thread, Ravi MUST create or reuse a dedicated child session for that Slack `thread_ts`. The child session MUST remain separate from the channel-root session while inheriting the same agent, route, source identity, capabilities and permission boundary.

## Invariants

- A Slack channel or DM MUST remain the chat container.
- A Slack `thread_ts` MUST be modeled as thread context, not as the channel root.
- A Slack thread reply MUST route to a session whose key contains `:thread:<thread_ts>`.
- A Slack thread reply MUST NOT collapse back into a forced route session such as `ravi-hil`.
- If a route forces a parent session name and that parent exists, the thread child session key MUST be `<parent_session_key>:thread:<thread_ts>`.
- If no forced parent exists, the thread child session key SHOULD use the normal channel-derived parent key plus `:thread:<thread_ts>`.
- The child session MUST use the same agent and cwd as the route-resolved parent.
- The child session MUST receive the same resolved actor metadata as the inbound message: `actorType`, `contactId`, `platformIdentityId`, raw sender ids and identity provenance.
- Permission checks MUST evaluate the child thread turn with the same actor/source semantics as the parent channel turn.
- Runtime continuity MAY fork provider state from the parent session when the provider supports `supportsSessionFork`.
- Once the child session has its own resumable provider state, Ravi MUST prefer the child state over re-forking from the parent.
- Outbound responses from a thread child session MUST target the same Slack `thread_ts` by default.
- Presence for a thread turn SHOULD be anchored to the inbound Slack message in that thread.
- `thread.create` MUST publish the initial Slack root message through the durable
  native Slack outbound runner before creating the child session.
- A new programmatic root (including an automation surface) MUST commit its
  lifecycle and frozen outbound job in one transaction, or neither. Only the
  winning insert stages it. Publication is after commit. A restart uses the
  existing outbox and the original request key. A replay MUST NOT reconstruct
  an absent job, even when the lifecycle is still queued.
- Before a root is known, there is no child and no provider admission to retry.
  The existing startup/periodic reconciler MUST check a bounded rotating batch
  of queued, unbound actions within the outbound delivery window. Only an exact
  sent receipt with a valid platform message id may restore the root. Normal
  child creation then uses the recorded caller context, grants and stable
  bootstrap id. A display name or a delivery event MUST NOT grant authority.
  Final refusal or suppression ends creation as failed. A refusal settles the
  request only when the runner that recorded it still held the claim (release
  and refusal written together at the same instant); a refusal from a runner
  whose claim was taken over leaves the request queued, because the current
  owner can still confirm delivery, and a sent receipt always wins over it.
  A competing transition or incompatible evidence MUST NOT be overwritten.
  Pre-root requests MUST NOT cause a reviewer replacement for presumed provider
  inactivity.
- The parent name the root job was staged under is frozen at acceptance
  (`root_session_name`); renaming the parent changes only the displayed parent
  name, so a repeat still offers the saved job and an exact receipt still
  restores the root. Rows accepted before that column existed use the evidence
  staged for the same request id (the outbox job, then the receipt); a receipt
  for another session or destination stays a conflict.
- LIMIT: the reconciler never publishes, but the outbound transport may call
  Slack again for the same request after a send whose receipt was lost (same
  `clientMsgId`); this change does not prove a single remote post in that
  case. Suppression and orphan refusals are verified by request key and request
  id only, not by session or content.
- A broker acknowledgement, a claim, elapsed time or missing history MUST NOT
  authorize a send, bootstrap or inferred failure. In `sessions threads`,
  optional `rootIssue` distinguishes `refused`, `suppressed`, `conflict`,
  and after five minutes `retrying` (pending publication) or `unconfirmed`.
  Past the outbound stream window (seven days) unresolved requests are
  read-only, unconfirmed and never replayed by root reconciliation. Unknown
  delivery stays visible in the open listing so late proof can still arrive.
  Terminal failures appear with `--state all`. Never expose provider error text.
- A successful `thread.create` MUST use the root message `ts` as the Slack
  `thread_ts`, create or reuse the normal thread child session, attach the
  canonical thread chat and publish the same initial message as the child's
  first prompt.
- `thread.create --model <model>` MUST set the child session model override
  before its first prompt is published. Omitting `--model` MUST preserve normal
  inherited/default model resolution.
- Calling `thread.create` from an existing Slack thread MUST create a sibling
  root thread in the same Slack channel; Slack threads MUST NOT be nested.
- Thread creation and first-prompt publication MUST be idempotent across
  outbound retries and repeated delivery observations.
- An inbound reply that arrives before the programmatic first prompt MUST NOT
  cancel that prompt or emit a second `ravi.inbound.thread.created` event.
- Programmatic `ravi.inbound.thread.created` events MUST include the child
  `agentId`, matching the normalized manual-thread event contract.
- `thread.close` MUST be an internal Ravi lifecycle transition. It MUST NOT
  delete or mutate the Slack root message.
- Closing without a return value MUST be silent to the parent session. Closing
  with a return value MUST publish one structured completion event to the
  parent session and MUST NOT publish it twice.
- Closing an already closed thread MUST be idempotent.
- A later inbound Slack reply MAY reopen the same child session and lifecycle;
  it MUST NOT create a replacement fork.
- Reopening a thread MUST preserve any parent completion that is still pending
  delivery.
- A non-sentinel Slack session whose context can run the `sessions` group MUST
  get the "Slack Threads" system prompt section. A channel-root or DM session
  MUST be told to open a thread with `thread.create` for work that strays from
  the conversation, and to fall back to the current conversation when
  `thread.create` fails or is unavailable. A thread child session (key with
  `:thread:`) MUST be told to keep its work in the thread, to open a sibling
  thread for a different subject, and how to close with or without `--return`.
- The channel-root session MUST be able to orchestrate its threads:
  `thread.list` lists the threads whose parent is that session (open by
  default), and `thread.send` publishes new instructions to one of them as a
  `[System] Execute: [from: <parent>]` turn sourced in the Slack thread.
  `thread.send` MUST be refused from a thread child and for a thread whose
  first turn has not started, and MUST reopen a closed thread without dropping a
  pending parent completion.
- A thread child MUST be able to send progress to its parent with
  `thread.report` without closing the thread while it keeps working or waits
  (`--awaiting`); a report that ends the turn with nothing waited on is the
  thread's last word and the thread then closes by itself
  (`sessions/handoffs/SPEC.md`, "A thread that delivered MUST close by itself"). No `access session` grant is
  needed for `thread.report` or `thread.send`: the parent/child relation is the
  authority, and both stay within one agent.
- Threads MUST NOT reach each other through `thread.send`: it is refused from a
  thread child (`THREAD_NOT_CHANNEL_ROOT`), so the channel-root session is the
  only relay. The only exception is a plain `sessions send` between sibling
  threads, which stays possible when an `access session` grant allows it and is
  outside the relay contract. Its "Slack Threads" section MUST tell it to send a follow-up about
  an existing thread's subject to that thread with `thread.send` instead of
  opening another, and to relay what one thread reports needing from another.
  The thread variant MUST tell the child to ask for that relay with
  `thread.report`.
- Every parent notice (report or close return) MUST name the thread by the first
  line of its initial message, when it has one, and its child session name, and
  MUST include a Slack link when the workspace id is known. The link MUST be a
  `slack://channel?team=<team>&id=<channel>&thread_ts=<ts>` app link, since
  `https://app.slack.com` links always open the browser. It MUST be sourced
  at the channel root, never inside the thread.

- A programmatic thread requested by a human turn MUST use interactive admission via `_interactiveStart`. This fact MUST come from the persisted initiating context's canonical turn provenance, never its requester display name. Cron, observer and agent turns MUST retain background admission. Bootstrap MUST preserve a verified human requester according to `contacts/identity-graph/message-session-attribution`, while its producer turn origin remains unchanged and caller capabilities remain an upper bound.
- `sessions create-thread --provider <provider> --model <model>` MUST validate the effective pair before creating lifecycle or outbound records. Known incompatible models MUST fail with `THREAD_MODEL_PROVIDER_MISMATCH` and an explicit provider hint. Bare Codex model selectors on Pi MUST be refused; explicit Pi `provider/model` selectors remain available.

## Route Semantics

`route.session` means "root/base session" for Slack channel roots.

For Slack thread replies, `route.session` MUST NOT be interpreted as "always send this turn to exactly that runtime session". Instead, it is the parent session used to derive the child fork.

Example:

```text
route.session = ravi-hil
slack thread_ts = 1713000000.000100

parent session key = ravi-hil
child session key  = ravi-hil:thread:1713000000.000100
child session name = ravi-hil-t-1713000000000100
```

Programmatic creation follows the same mapping. The action caller can be the
channel-root session or one of its thread children, but the new Slack thread is
always rooted in the channel and its child session is derived from the
channel-root parent.

## Session Actions

```bash
ravi sessions create-thread "<initial message>" [--provider <provider>] [--model <model>] [--idempotency-key <key>]
ravi sessions close-thread [--return "<result>"]
ravi sessions report "<progress>"
ravi sessions threads [--all | --state open|closed|all] [--limit <1-500>] [--offset <n>] [--audit] [--json]
ravi sessions thread-send <thread> "<instructions>" [--steer | --immediate | --barrier <followup|steer|p0|p1|p2|p3>]
ravi sessions thread-configure <thread> [--provider <provider|clear>] [--model <model|clear>] [--effort <level|clear>] [--thinking <level|clear>] [--json]
```

- Both commands infer the current session and Slack surface from tool context.
- `create-thread` is available only when an executable Slack surface exists.
- `create-thread` asked for outside Slack by a channel-root session with no Slack chat of its own (a WhatsApp DM session, for example) MUST open the thread in the operator's own Slack DM and nowhere else: a Slack chat of type `dm` of the agent's shared DM session `agent:<agent>:main` whose OWN contact is an installation owner (permission source) and the operator's linked contact (the same check personal connectors use, `isOwnersDirectChat`); the main session's output chat is tried first, then its other Slack DMs. The owner DM guard does NOT prove it alone: a colleague's DM subscribed to the main session before the guard (19/11) or during the no-owner grace period stays subscribed, so a DM whose contact is not an owner, is another owner, or cannot be resolved is never a home. The thread's parent is that main session and receives the progress reports, in Slack; the initiator is the session that asked, and the COMPLETION is ONE text message in the asking direct chat (`origin`), sent through the durable channel outbound outbox with the key `slack-thread-completion:<requestId>:<closeSequence>`, never a prompt to a session (an agent could answer nothing and the person who asked would get nothing). It carries the result (or, for a close without one, a notice that the thread ended) and the thread link; when the Slack workspace of the thread is not recorded, it says the link is unavailable, why, and where the thread is. The return is recorded only once the message is handed off to the outbox; a refused hand-off leaves it pending and the next pass retries it, and the channel retries a send the platform refused for a while (for example a disconnected WhatsApp). Handed off is NOT delivered. Each close has ONE row (`slack_thread_completion_delivery`, keyed by request and close sequence, src/channels/slack/thread-completion-delivery.ts), written BEFORE the outbox hand-off with the message text frozen, so a retry publishes exactly the request the outbox holds and a reopened thread's next close never touches an earlier close. Its state only moves forward, each move one guarded UPDATE: `pending` to `held` (not confirmed after 15 minutes), `pending` or `held` to `delivered` (the receipt says sent) or `refused` (a final refusal or a policy suppression); `delivered` and `refused` are terminal and never move again (a refusal never becomes held). What the operator sees is DERIVED from the row on every lifecycle reconciliation, never kept beside it: a held or refused completion, or one delivered after a hold, is shown in the parent's inbox as ONE current item per close (an item identity written once, whatever its state later; a later state supersedes the pending item of the earlier one, so a late delivery withdraws the hold) and in the Slack thread as ONE notice message per close (posted by the first state that needs it and edited in place to the current state once its receipt says where it is; never edited before). Both writes are keyed by the close and the state, so a pass that dies anywhere is finished by the next pass and a repeat adds nothing. Never in the asking chat. The outbound consumer records a final refusal (`channel_outbound_final_failures`) in the SAME transaction that releases the claim, and consults it BEFORE any send: a redelivery of a refused job (an acknowledgement lost after the refusal) ends as that refusal without calling the transport. When that write fails the job is kept (nak) and the refusal is held in the runner's process; the redelivery writes it first and never calls the transport. LIMIT: when the runner that got the refusal ends before writing it (or another runner takes the job after the claim's lease), the completion may be reported held and ONE more attempt may reach the channel; a refusal the channel repeats (an unpaired device, an invalid argument: the real sidecar answers `not_paired` to every send without a paired device, from `ready()` in `SendText`; a manual run of the binary built from this branch answered it twice to the same 63,999-byte send, and `outbound-sticker.real-sidecar.test.ts` exercises the same path) is then recorded and the completion converges to `refused`, the hold notice edited and its inbox item replaced; if the channel recovered meanwhile, the completion is delivered and the hold withdrawn. Completions are reconciled by state, never by age: a refused completion, or one delivered after a hold, is repaired however late the next pass runs. The row records what each destination already shows and where the Slack notice is. The notice post asks the outbound consumer to keep its receipt (`retainReceipt`: the claim sets `retain_identity`, so the 14-day receipt pruning never removes it), and the platform message id is written into that receipt in the same operation that records the send: a pass that resumes after the outbox and the ordinary receipts were pruned, or that died between handing the post off and recording it on the row, still finds the post and where it is, edits it, and never posts again (one Slack post per close). LIMIT: a post whose job the outbox pruned before any consumer claimed it (14 days without a runner) can be posted once more. Rows are not pruned. `close-thread` reports `parentReturn.delivered` only when the channel sent it; a refusal is neither delivered nor pending. An asking chat whose connection (account or instance) is known neither from the turn nor from its chat record is no origin, and the request refuses with `THREAD_HOME_NOT_OPERATOR`; the completion is never sent to Slack in place of the asking chat. Each of the operator's Slack DMs is a home candidate in order: one on a disabled connection never hides a usable one. `THREAD_NO_SLACK_SURFACE` carries `refusalReason` (`no_slack_chat`, `home_missing`, `home_in_channel`, `no_owner`, `owner_unreadable`, `home_not_owners`, `connection_disabled`, `chat_incomplete`) and the next step of that cause; the remote gateway relays the copy of that reason. The composed message fits in 64,000 UTF-8 bytes (the WhatsApp transport refuses a text over 65,536 bytes for good): the title and the link lines are kept and only the result is cut, at a character boundary, with a note that the whole result is in the Slack thread. A resend after a restart (the platform accepted the text, the reply was lost before the receipt) carries the same WhatsApp message id, which the sidecar derives from the request's `clientId`, so the phone keeps one message; that the WhatsApp server and the recipient treat a repeated id as one message is proven only with a real number. Exactly one message per close; no progress report goes to the asking chat. Another root session of the agent (a contact's DM, a channel) is NEVER a home, whatever its recency: the thread would post the operator's request where someone else reads it. This holds ONLY for a turn the operator wrote in their own direct chat, decided by the verified sender of the turn (the connector turn classifier `resolveConnectorTurn`: speaker `owner`, conversation `dm`; a classifier failure counts as not the operator; the classifier's own reading of the sender is proven in `src/link/connector-turn.test.ts`, and this rule's tests prove the wiring of each of its outcomes), never by the text, and only when the asking chat is a DM: any other turn MUST refuse with `THREAD_HOME_NOT_OPERATOR` before any lifecycle row or outbound job. No home (main without a Slack chat, a main that answers in a channel, an installation with no owner or an unreadable owner set), a session with no Slack chat asked from no other channel, and a thread session with no Slack chat MUST refuse with `THREAD_NO_SLACK_SURFACE`, with the cause and the next step, never an unhandled error. A home on a Slack connection that is disabled or has no credential is no home; a Slack chat of any thread whose connection is disabled refuses with `THREAD_NO_SLACK_SURFACE`, the connection named and the next step, never a generic 500. A Slack turn keeps its own surface (its source chat and account) even when its chat has no canonical record. The thread starts from the asking turn's context, like any other thread. A session that has a Slack chat of its own keeps today's behavior: it opens threads from any turn it receives, without this operator check. Threads opened this way are listed under the main session (their parent), not under the asking session.
- The `create-thread` result MUST satisfy its declared return schema, which is strict. The gateway checks the result after the lifecycle and outbound records exist, so a field the handler returns and the schema leaves out turns a created thread into a 500. `origin` is `{ channel, canonicalChatId } | null`: the non-Slack direct chat that asked for the thread, where its completion returns, and `null` for a request from Slack or from a group.
- The `create-thread` handler MUST tie the payload it returns to that schema at compile time (`satisfies z.input<typeof sessionCreateThreadReturnSchema>`), so a key added to one side and not the other fails the build. The gateway removes an undeclared field from a `mutate` result instead of failing the call (`sdk/gateway/errors`); that keeps the caller from retrying, but it still drops the field, so the schema and the handler stay in step.
- `create-thread` MUST answer a repeated request with the request it already accepted, never a second thread. The request is the same when the caller sends the same `--idempotency-key` (the key is scoped to the parent session, and its request id is derived from both), or, with no key, when the same asker repeats the same message and runtime options (model, provider, effort, thinking) for the same parent within two minutes and that request is still `queued`, `root_delivered`, `starting` or `open`. Only that automatic match skips a request that `failed` or whose thread was `closed`: the caller asked for a new one. An explicit key names the request it created, so it always returns it, whatever state its thread is in now; `status` and `child.status` describe the acceptance, and `ravi sessions threads --all` the live state. The provider the caller did not pass is the parent's, resolved when the thread was asked for: it is not part of the request's identity for a key, so a retry still matches after the parent's provider override changed. A repeat is not validated against the runtime again either: the model was checked when the request was accepted, so a retry never fails with `THREAD_MODEL_INVALID` because the provider the parent lends changed since, and only a request this call would create is validated against the runtime it resolves now. A repeat answers from the stored request (`replayed: true`, same `requestId` and outbound `idempotencyKey`, origin and options as stored, not as the repeat carried them), changes no lifecycle row, and may offer only the already saved, matching pending job while the request is still `queued` and within the outbound delivery window. The job it publishes is the one the outbox already saved, not one rebuilt from the repeat: the saved fingerprint holds the parent's name at the time, so renaming the parent must not turn a repeat into a conflict. The same key with a different message or runtime options MUST refuse with `THREAD_IDEMPOTENCY_KEY_REUSED` before any change. That also holds for two first calls that race on one key: both can find no row, the insert keeps the first, and the second MUST refuse with the same error when its message or options differ from the stored request's, publishing nothing; when they agree it answers the stored request (`replayed: false`, because it found no row before it wrote) and the one saved job. A key longer than 200 characters MUST refuse with `USAGE_ERROR`. The explicit key is the contract for a caller that must repeat across more than two minutes; the window only covers the call whose outcome the caller lost.
- `close-thread` is available inside an open Slack thread child session or through the authorized explicit orphan-close path below.
- `--return` opts into the parent completion event; omission is intentionally
  silent.
- `report` is available only inside a Slack thread child session.
- `threads` lists the channel-root session's threads, from the root or any of
  its children. `thread-send` names a thread by child session name or key,
  request id or Slack `thread_ts`, and works only from the channel-root session.
- `thread-send` MUST queue the instruction behind the thread's current turn
  (delivery barrier `after_response`, source `default`): a thread that is
  generating text or running a tool keeps its turn, however long, and the
  instruction reaches it when the turn ends. An idle thread gets it at once.
  Taking the turn away is the caller's explicit choice: `--steer` (`after_tool`)
  lets the runtime abort a turn that is generating or whose tool has run for
  15 s, `--immediate` interrupts now, and `--barrier` names any barrier. `--steer`
  with `--immediate`, or an unknown barrier, MUST refuse with `USAGE_ERROR`
  before publishing. The result carries `delivery: { barrier, barrierSource }`.
  A thread can close itself, with its own `--return`, in the turn the instruction
  waited behind. Delivery is when the thread starts working on the instruction, so
  delivering a `thread.message` MUST reopen a thread whose record is `closed` by
  the thread itself (the close context belongs to the child session; card
  `reopened`), at the start of the turn that receives it (`beforeTurnStart`), as
  `thread-send` already does at publish when the thread is closed. A close by the
  parent, or by any path that is not the thread's own turn (no close context, a
  context that no longer exists, another session's), is the parent's decision and
  MUST stand: the queued instruction cannot be retracted and still runs, but it
  does not reopen the thread. A repeated close of a thread that is already closed
  is a no-op (`changed: false`) and does not record who asked: a parent that runs
  `close-thread` after the thread closed itself does not take the close, and a
  queued instruction delivered afterwards still reopens the thread (the card shows
  it). Recording the later closer is a known gap, not behavior to rely on. Only a
  parent's `thread.message` for that child
  reopens: a report, an attention notice, an instruction for another child, an
  open record and a replay or a capacity retry of an instruction that was already
  delivered (it is not a new delivery) leave the lifecycle alone. A failure to
  reopen or to update the card MUST NOT stop the turn. Without the reopen, the
  close that ends the work is a no-op (`changed: false`) and its result never
  reaches the parent. An instruction queued behind a turn cannot be retracted, and
  a later `--immediate` runs before it: a correction names what it corrects.
  Queued instructions live in memory until delivered; a graceful daemon restart
  snapshots them, a credential retry or the recovery of a turn that never ended
  stashes them with the turn (`runtime/session-continuity`), and a hard crash
  loses them.
- `report`, `close-thread` and `thread-send` refuse with typed codes, never a
  bare command failure: `THREAD_NOT_THREAD_CHILD`, `THREAD_IDENTITY_MISMATCH`
  (the session has an open thread's name under another key), and for
  `thread-send` `THREAD_NOT_CHANNEL_ROOT`, `THREAD_NOT_FOUND`,
  `THREAD_NOT_STARTED`, `THREAD_SESSION_MISSING`; also
  `THREAD_PARENT_MISSING` and `THREAD_PARENT_RETURN_PENDING`; `create-thread`
  refuses with `THREAD_MODEL_INVALID` and `THREAD_IDEMPOTENCY_KEY_REUSED`. The
  remote relay renders local copy for each code.
- Empty `report` and `thread-send` messages, including messages empty after
  literal line-break decoding and trimming, MUST refuse with `USAGE_ERROR`,
  exit `2`, before publishing or changing lifecycle state.
- The shared error path for `report`, `close-thread`, `thread-send`, and
  `thread-configure` MUST preserve the original throwable and nested causes.
  Typed refusals retain their code, exit, and suggested action; unexpected
  failures reach the shared CLI boundary for classification (`BUS_TIMEOUT`,
  `BUS_UNAVAILABLE`, `DISK_FULL`, `SQLITE_CAPACITY`, or `UNHANDLED_ERROR` with the
  cause in its headline; see `quality/error-contract`), rather than a
  message-only `COMMAND_FAILED`.
- A thread record can outlive its child session. `threads` MUST mark that
  thread with `childSessionMissing: true` and MUST NOT report it as unstarted.
- Renaming a session MUST update the thread registry's saved child and parent
  names, so an open thread stays bound to its child's current name.
  A rename MUST refuse a name that an open thread saves for another child
  session, even when that child session no longer exists.

## Runtime configuration by the parent

- `sessions thread-configure` MUST resolve and authorize the calling channel-root
  parent before looking up a child. An explicit `--session` MUST NOT impersonate
  a parent the caller cannot modify.
- The target MUST belong to that parent's persisted Slack lifecycle, be started
  (`open` or `closed`), and resolve to the recorded child of the same agent.
  Unknown, unrelated, missing, or mismatched children MUST NOT fall back to a
  generic session mutation or be recreated. A child MUST NOT configure siblings.
  A parent attached to several channels MUST use its persisted Slack thread
  binding, rather than its historical origin channel, as ownership evidence.
- This operation grants only configuration of `provider`, `model`, `effort`, and
  `thinking` for that child. It MUST NOT grant generic session access or modify
  authority, propagate agent defaults, or enable reset/delete/rename/history.
- One or more of `provider`, `model`, `effort`, and `thinking` are required;
  selecting the parent with `session` does not satisfy this requirement.
  CLI and published request schemas MUST represent the same inclusive
  requirement. Omitted fields preserve their current override; `clear` removes
  that field's override. Thinking accepts `off|normal|verbose|clear`, ignoring
  surrounding whitespace and case; effort uses the canonical runtime effort
  levels.
- The complete candidate provider/model pair and every supplied value MUST be
  validated before any write. A provider change MUST preserve the additional
  agent-configuration authority required by `sessions set-provider`; parenthood
  alone MUST NOT bypass a provider's tool-control boundary.
- The lifecycle binding, child identity, and configuration MUST be checked and
  persisted atomically. Clearing provider MUST follow the configured agent
  default, and incompatible provider continuity state MUST follow the same
  handling as `sessions set-provider`. Durable history and subscriptions remain.
- Readback MUST confirm the persisted fields and return only the thread/runtime
  summary plus prior/current overrides, `changed`, and `appliesOn: "next-turn"`.
  It MUST NOT expose a full session record or assert that the current turn already
  uses the new configuration. Failed validation/authorization MUST NOT write
  runtime configuration. Permission-denial audit MUST survive a failed operation;
  a provider guard evaluated before the transaction MUST be revalidated against
  the relevant identity/provider state under the write lock.
- Configuration MUST NOT publish a prompt, interrupt the current turn, restart a
  daemon, reopen a closed thread, or overwrite the original creation request.
  Repeating the same patch MUST report `changed: false`.
- An already-running provider's completion or telemetry MUST NOT overwrite the
  provider materialized by a later `clear` or restore incompatible native state.
  The old turn still records its output and usage; the next turn uses the saved
  configuration. Unchanged or compatible provider continuity MUST still persist.
- An authorized capacity retry MUST retain its original logical input cohort and
  budget while the current handle owns the slot; a queued successor uses saved
  provider configuration after that logical request completes. Failed-turn native
  state and backoff telemetry MUST obey the same ownership/configuration guards.
  Restoring a scheduled retry after daemon restart MUST respect current persisted
  provider intent ahead of the older snapshot's provider hint, without restoring
  incompatible native state or admitting successors into the retry cohort.
- The action discovery surface MUST advertise `thread.configure` and its
  command/constraints to an authorized parent. Generic session setters keep
  their existing authorization rules.

## Root Card

A programmatic root MUST start neutral (Aguardando início). Opening a thread
or reserving capacity does not prove execution. Show the title, the activity
subtitle, a short brief, then the requester and runtime.
Classic blocks and the accessible message text MUST agree with the visible state.

Use the core session queue projection and the current child binding. On a live read, show
Na fila for a pending start or eligible saved refusal, even one saved before the
last turn finished: eligibility is the resume's, never the clock's. A place MUST refer only
to a single initial request in a complete, unambiguous retained lane pass.
Never infer a place from creation time, predict an ETA or estimate a percentage.
Em andamento requires a live executing session and an unfinished physical turn
with its own adapter.request. Held messages are a separate count. A finished
turn is distinct from a closed thread. Declared waits, private decisions,
credential holds, interruption, failure and missing live data MUST remain distinct.

A runtime notification invalidates the view. It MUST NOT supply state directly.
Re-read on notifications and periodically in bounded batches: the gateway
refreshes a root after its `thread.create` delivery, on a start, terminal,
interruption, queued status or `dispatch.queued` of its session, and sweeps all
roots on each reconciliation tick, inside its work drain. The root changes
only on a phase transition (queued, starting, running, waiting, finished turn,
failure, closed). Changes inside a phase (held-message count, a place gained,
moved or lost, including by an order read that times out and comes back) are
coalesced to at most one rewrite per thread every 5 minutes
(`THREAD_CARD_COALESCE_MS`). Without live data the card never derives a concrete phase:
the running turn, a held credential and a new start are invisible, so the
local retained list and the stored turns alone show neither Na fila (over an
open turn or over a credential hold) nor the previous turn's ending. A read
without live data projects unknown, whatever the turn health.
Losing live data, or getting it back, is not a
transition between activity phases and waits for the same window; a wait,
decision, reopen or close is always a transition. A thread that was closed and reopened
never shows a place: its retained item may be a follow-up, not the bootstrap.
After a reopen the turn is looked up from the reopen instant, which only a
reopen moves; a message or a parent return during the turn does not hide it.
The wait rule is the only writer of a wait; the activity refresh re-reads the
wait at the claim and leaves a waiting root alone. Persist a revision per
managed root with the projection it shows, verify it before chat.update,
serialize edits for that root, honor Retry-After durably per account (a
restarted runner waits for the same deadline) and re-claim an unconfirmed
revision with backoff, giving up after 8 claims of it (a redelivered edit job
is not a claim); an enqueue the outbound refuses keeps that backoff.
For a managed edit, Slack's `chat.update` error `is_inactive` MUST durably
fail that outbound key and stop retries of that revision together before ACK.
After restart neither redelivery nor reconciliation may repeat the edit.
A newer revision keeps its own deadline. Transient errors remain retryable.

A wait card is claimed by the wait rule without that cap, and the sweep never selects
or postpones it. The wait rule tries it again only when it was not shown (the
outbound refused the enqueue or the claim failed); an accepted edit Slack never
confirms is not re-sent until the wait changes (known gap, follow-up). Due roots come first in a sweep,
and one skipped on a stale snapshot yields its slot for a minute; a sweep
postpones only the revision it selected, never one claimed meanwhile. A close card
is never sent once its thread reopened. This retry does not cover a waiting root: the activity refresh
leaves it to the wait rule. Only a successful update confirms the revision. The close owes its card in the transaction that closes the thread, so
a crash before the first edit still shows the close; a retry re-renders the
recorded projection, never another flow's note. No edit creates another thread
reply. When Slack rejects the card block, retry with classic blocks.

Who asked is the contact who wrote the turn running `create-thread`, from the
daemon's record of the turn; the operator's own turns (and the terminal) fall
back to the `permission-owner` contact; agents, routines and unknown turns
name no one.

When the summary leaves part of the message out, the whole message is posted
as the first reply inside the thread. Progress (operations done, report
receipts) stays inside the thread and never rewrites the root; report bodies,
tool payloads and credentials MUST stay off the shared root. `close-thread` (closed, with the `--return` result) and a `thread-send` that
reopens the thread update the card in place. The card shows only text that
passed the outbound Knowledge guard, plus who asked. A thread a person started
keeps their message as root; Ravi never edits it.

## Acceptance Criteria

- Replying to a Slack message in a thread creates or reuses a child session distinct from the route-forced parent.
- The child session subscribes to the canonical Slack thread chat.
- The prompt `source.threadId` equals Slack `thread_ts`.
- The canonical chat platform id is `<channel_id>#<thread_ts>`.
- The first child turn can fork from parent provider state when available and supported.
- Follow-up replies in the same Slack thread reuse the same child session.
- Responses from the child stay inside the Slack thread.
- Programmatic creation posts exactly one Slack root and starts exactly one
  child turn.
- The programmatic root is a status card; it is rewritten only when its visible
  phase changes (`src/threads/card-state.ts`, `src/channels/slack/thread-card-store.ts`).
  A progress report or a finished operation alone MUST NOT rewrite it: every edit
  is a post in the person's DM that clears the native activity indicator
  (2026-12-04: one card edited 161 times in a morning). A duplicate visible
  projection MUST NOT edit the root. Late retries MUST NOT replace a newer
  revision, including after a restart.
- The selected model is visible on the child session before the child turn.
- Internal close is durable and an optional parent return is delivered once.

## Generic decisions

Managed threads consume `decisions`. `ravi decisions ask --thread <child> --key <key> --ask <question> --execute` binds the question to the lifecycle id, canonical chat and waiting session key. The explicit authorized parent/operator answers by decision id; ordinary conversation is not an answer protocol and the waiting worker cannot answer itself.

Every open question and every answer not yet admitted MUST prevent close atomically with `THREAD_DECISIONS_PENDING`. No silent discard or force-close is provided. If any pending decision has a human owner, the managed root and its fallback show only the wait state. The question and controls belong to the owner's private thread reply and original-conversation presentation. If all pending questions are for agents or unassigned, the root may name the oldest, and the thread receives the current questions through durable outbound intent. `openDecisionCount` is part of the thread summary. The pending cue disappears after answer, with delivery feedback separate from work completion. A human-authored root is untouched.

The existing thread reconciler also drains decision effects. Exact origin binding and durable consumer receipts protect retries; uncertain admission requires local operator resolution as specified in `decisions`.

## Closing after runtime pruning

- The session that opened a thread (the lifecycle's recorded parent session key) MUST be able to close it with `close-thread --session <child>` without a grant on the child, as it already sends to it with `thread-send`, provided it may modify itself. The caller is identified by the running turn's session key, never by a name. Any other session still needs its own grant on the child.
- The durable lifecycle/card MUST remain closable after the child session is pruned. `close-thread --session` resolves its exact child name, key or lifecycle request id without recreating runtime state.
- An orphan close MUST require modify authority over the child or its recorded parent. Missing, ambiguous and unauthorized references MUST be cloaked as `SESSION_NOT_FOUND`; public copy MUST distinguish this condition from an execution failure without revealing private names.
- Closing an orphan uses the same card update, pending-decision guard, close sequence, parent-return delivery and idempotency as a live child.
- Existing orphan cards are reconciled by this same close command; no deployment-time destructive cleanup or recreation is authorized by this fix.

## Turn attention

- The existing gateway startup/30-second lifecycle reconciliation owns the persisted `slack_thread_turn_health` observation. `sessions threads` only reads it as additive nullable `turnHealth`; lifecycle `status` retains its existing meaning. No separate timer or overlay detector.
- At most one lifecycle reconciliation runs at a time. A timer tick that finds a run in flight MUST join it instead of starting an overlapping run, and a run that outlasts the 30-second interval MUST be logged with its duration and the ticks it absorbed. Pattern (2026-12-01): under load the `setInterval` ticks overlapped (two completions 7 s apart), each re-reading the same threads; the ~5-minute gap seen in the log was not the tick period but the five-minute retry delay of failed attention publications, since only ticks with failures are logged.
- Observation states are `idle`, `running`, `interrupted`, `attention`, `closed`. An attention reason is `no_signal`, `no_reply`, `owner_lost` or `failed`. Each observation includes canonical `turnId`, `since`, `lastSignalAt` and `checkedAt`. Closing wins; a new turn is a new occurrence.
- Missing `session_turns.completed_at` MUST never be hidden by partial or final-looking output. After 15 minutes without provider/trace progress, report `no_signal`, never assert death. An open tool retains the runtime's declared inactivity budget. Host lease heartbeats are ownership, not progress.
- Only the current runtime owner MAY update the live turn's progress signal. Late events from a replaced provider MUST NOT overwrite the successor's `turnId` or `lastSignalAt`.
- Provider progress for owned attempts MUST be visible to every reconciler sharing the database. A bounded `runtime_turn_progress` watermark MUST bind the exact attempt, physical turn, session and boot; writes MUST validate running/unclaimed attempt ownership, live boot/attempt leases, and the latest turn/attempt before and after the write. Only real provider events advance it. Lease heartbeats MUST NOT advance it, and a process-local signal MUST NOT override the persisted owner fence. Sampling MAY coalesce events for five seconds; silence detection MUST include that uncertainty allowance even when a trace arrives just after the sampled watermark.
- `owner_lost` requires a running `runtime_turn_attempts` row whose lease expired, or whose `runtime_boot_epochs` owner is absent, inactive or expired. No lease evidence means no claim of owner loss. The loss counts only after `THREAD_OWNER_LOST_GRACE_MS` (5 min) from the earlier of the attempt lease expiry and the owner's stop, and, for an attempt of an earlier boot, from the current boot's start: restart recovery claims and resumes such turns inside that window. An attempt whose restart recovery was applied is `interrupted`, never `owner_lost`; a claim still `claimed` past the window (the recovering boot died) or completed as `action_failed` hands the turn to nobody and is `owner_lost`. Inside the window the turn is judged like any other (`running` or `no_signal`).
- With `completed_at`, interrupted/aborted turns become `interrupted`, except a turn the PROVIDER ended (any abort other than a stop by a person or the parent) that produced no `assistant.message` AFTER the runtime gave up restarting it, which is recorded as a `dispatch.restart_suppressed` event of the same session at or after the turn started (`getThreadRecoveryExhausted`): it becomes `attention/failed` and the parent receives one notice naming the cause the runtime recorded, how many restarts it tried and `ravi sessions trace <child> --explain`. Before that event the runtime still restarts the provider (twice for `runtime_event_loop_closed`), so the turn stays quiet `interrupted`: a notice then would claim a recovery had stopped when it had not. The notice is told once per thread and cause: while a notice for the same recorded cause was created for the same thread less than an hour ago (`THREAD_NOTICE_CAUSE_DEDUPE_MS`), a later failed turn with that cause is marked noticed without a second notice; a different cause, or the same cause after the window, is told again. The text is built from the turn health judged (by id), never from the latest turn. Only a reason known to be the PROVIDER ending the turn with nothing to recover it (an allowlist, `RUNTIME_UNRECOVERED_ABORT_REASONS`, today `provider_interrupted`: the provider closed the stream and no abort of ours was in flight; `classifyAbortRecovery` in `src/runtime/recovery-classification.ts`, the module the dispatcher also reads for its restart table) becomes `attention/failed` once `THREAD_UNRECOVERED_ABORT_GRACE_MS` (90 s) passed after it ended with no newer turn (the judged turn is always the latest, so any restart or stashed prompt supersedes it); the notice names the recorded abort reason (an identifier only, anything else is `unknown`), says it is retryable, whether any tool had started (`mayHaveRun`: only `tool.start` counts, so `não` means no tool was started, not that nothing ran) and the `requestId`. An UNKNOWN reason (not in any table) and a missing reason stay quiet, the same as a reason the runtime restarts: a false failure notice to a parent is worse than a late one. A deferred abort (`<reason>_deferred`) is read by its base reason. A stop on purpose or by policy (`user_interrupt`, `runtime_aborted`, `explicit_abort*`, `shutdown_all`, `provider_change`, `nats_abort_request`, `task_terminal_release`, `task_blocked_release`, `task_terminal_no_serving_task`, `goal_activation_reload`, `model_change_restart`, `crash_recovery_ownership_lost`, `deferred_abort`, `channel_runtime_interrupt`, `cli_session_reset`, `cli_session_delete`, `cli_session_prune_inactive`, `cli_agent_session_reset`, `slash_reset`, `voice_cancel_turn`, `automation_child_run_closed`, `ephemeral_session_expired`, `turn_authority_reduced`, `turn_actor_no_longer_eligible`) and a provider abort after the child already spoke stay quiet `interrupted`. Failures/timeouts become `attention/failed`. A complete turn is `idle` for terminal `output_state=final|silent` or a canonical-turn-correlated final response/delivery. Otherwise, after a 60-second delivery grace, it is `attention/no_reply`.
- A correlated final response/delivery MAY contain only media. Positive media count MUST NOT replace the final-answer, non-error and completed-turn requirements; commentary, failed delivery and unfinished work remain non-final.
- Persist one notification receipt per physical turn, claim publication atomically, and use a stable transport message id. Repeated ticks, restart, or a reason change on the same turn MUST NOT produce another successful parent notice. Failed publication retries that same id. For a held quota turn, acknowledge the episode only after successful publication of a frozen notice carrying that episode. An earlier frozen no-signal notice stays unchanged and cannot acknowledge a later hold. In that case the same physical turn cannot send the reset time separately. A later held turn in the episode remains eligible. Recheck close/new-turn before publishing through the existing `session.return` path.
- The thread shows its own outcome (Luis, 04/12: "quando falhou, não apareceu a thread como falha"). When an attention notice for `failed`, `owner_lost` or `no_reply` is published to the parent, the same claim also hands ONE outbound text job to the thread itself (channel, account, chat and `threadId` of the thread; `actorType: system`, presence suppressed). The text is built in core (`src/threads/outcome.ts`, no channel import) from the recorded outcome only: the cause as a plain Portuguese sentence (a known table; a deferred abort is read by its base; unknown causes get a generic sentence), the restarts the runtime tried when it recorded them, whether a tool had started (`Parte do trabalho pode ter rodado` vs `Nenhuma ferramenta chegou a iniciar.`: only `tool.start` is counted, so the text never claims nothing ran), how to retry (reply in the thread) and the cause code when it is a short identifier. It carries no requestId, trace command, credential, account or raw error: those stay in the parent notice. `no_signal` posts nothing in the thread: 15 minutes without a sign does not prove the turn died. The job is keyed by lifecycle request and physical turn (`slack-thread-outcome:<requestId>:<turnId>`) and goes through the durable outbound outbox, so a repeated reconciler pass (the parent notice is offered again until admitted) publishes it once. The message is PER TURN: the per-cause dedupe (`THREAD_NOTICE_CAUSE_DEDUPE_MS`) silences only the repeated PARENT notice, never the thread, because the person looking at the thread must see every turn that died. The thread job is handed off BEFORE the claim is finished: a hand-off failure fails the claim (five-minute retry delay) and the next pass retries both, the parent notice frozen under its message id and the thread job under its turn key, so neither is sent twice. The cause is passed through the same identifier filter at its origin (`safeAbortReasonForNotice`) before it reaches the parent text, the lifecycle payload or the thread text. The Slack adapter only delivers the generic job; another channel adapter delivers the same job the same way.
- A failed attention publication (transport or admission) MUST persist a five-minute retry delay for that physical turn. Ticks and restarts during the delay MUST continue observing health without retrying publication. A reason change on the same turn MUST retain the delay; a new physical turn or successful publication MUST clear it. Stale claim completion MUST NOT delay or acknowledge a replacement claim. Such a failure MUST leave attention visible and MUST NOT create a successful notification receipt. This failure delay does not replace the existing 30-second reconciliation of successfully published but still-pending admissions.
- Unavailable historical authority is not a transient failure: the turn is over and its evidence does not come back (usually its `adapter.request` was pruned by the `session_events` retention). The resolver MUST throw `THREAD_ATTENTION_AUTHORITY_UNAVAILABLE` (`retryable: false`) naming the gap (`session_missing`, `request_missing`, `request_ambiguous`, `request_other_session`, `caller_missing`, `caller_mismatch`), the cause and the next step (the exact `ravi sessions close-thread --session <child>` command). The attention path MUST then settle that turn's notice without publishing anything and without any other context as fallback: `notified_turn_id`/`notified_at` record that the turn was handled, not that the parent was told, and the reason is logged once with code, gap, cause and next step. The turn MUST NOT be claimed again; a new physical turn of the thread MUST get its own notice. A notice already frozen for the turn (pending or refused admission) MUST be republished under its frozen authority without resolving the turn again.
- Before publishing, freeze the complete attention envelope in `slack_thread_attention_notices`, keyed by immutable `eventId` and unique lifecycle request/physical turn. Retries MUST preserve its original text, reason, routing and `callerContextId`. A broker ACK MUST NOT suppress retries of still-pending admissions: stream TTL may expire before broker dedup, so a dedup ACK can represent no deliverable message. The existing tick retries pending occurrences at most once per 30 seconds while they remain the current open attention; accepting/admitted/uncertain/refused receipts do not create this retry loop. Publication receipt and runtime admission are independent: a consumer MUST atomically claim that event before handing it to the runtime, validate the exact producer-owned envelope and canonical parent identity and executor, revalidate them after asynchronous dispatcher preflight and at cold launch, bind any live or starting runtime to the canonical session key captured at launch (never a reused display name), bypass volatile debounce, refuse missing-executor fallback, and dispatch the frozen envelope. Unknown or divergent receipts MUST fail closed, even when a forged envelope also carries task or decision metadata.
- Admission receipts MUST survive reason changes, later child turns, database reopen and the broker dedup window. `accepting`, `admitted` and `uncertain` MUST NOT be automatically replayed or reset by lease expiry. Only a typed refusal proving no provider handoff MAY return the event to retryable `refused`; the existing capacity inbox retains exhausted refusals. A crash during consumer handoff remains explicit uncertainty requiring trace inspection, not proof of either delivery or permission to replay. No heuristic historical backfill is authorized.
- Attention notices MUST carry the authority context from the exact observed physical turn. The persisted adapter request and context MUST bind to the child session and agent; missing, ambiguous or mismatched evidence MUST leave attention visible without publishing an unbounded parent turn. Ordinary context rotation retains the historical narrowing snapshot; the existing relay resolver applies permission revocations.
- A failed turn is told once per physical turn, so a thread that stays failed while it waits (22/12: #1500, a CI wait, model quota exhausted) would go unseen after that one notice. The blocked-wait rule of `sessions/handoffs` (`src/threads/wait-blocked.ts`, `thread_wait_blocked`) reminds the parent on a bounded schedule while the wait lasts and the failure is the latest turn; it is a separate record from `slack_thread_turn_health`, never changes the failed-turn receipt, and its reminders (`thread.wait_blocked`) use the same observed-turn authority (`observedTurnCallerContextId`) and the same `session.return` path as every other parent notice.
- This observation MUST NOT abort, replay, synthesize a terminal event, close work, or infer PR/task completion. Reconcile bounded fair batches of 100 threads per tick; `checkedAt` makes observation age explicit.

## Durable subscribers at close

- Closing MUST refuse atomically with `THREAD_TRIGGERS_PENDING` when a trigger addresses the child by name or key in `replySession` and the shared activation verdict is `active` (including `enabled`). The refusal MUST list offending trigger ids and explain `ravi triggers set <id> replySession <parent-session>`.
- Refusal MUST leave lifecycle status, close sequence, parent return and card untouched. The same guard applies after child pruning. Disabled, invalid-filter, blocked-topic and unbound-agent triggers MUST NOT block close.
- Repointing is explicit for arbitrary triggers; close MUST NOT silently change their recipients. After handoff, close MAY proceed. The remote CLI MUST retain actionable ids without forwarding arbitrary remote text.
- The product's own follows are armed on a child only for the PR follow, and only while its thread is open (`resolveDurableFollowOwner` with `openThreadOwns`): the thread that published a PR is the one that must react to its CI, so `gh-follow:*` from `ravi pr publish` or `gh pr create` addresses the child, with the thread id in its reply source, and the trigger runner delivers its turn into that thread (`sourceForReplySession`: the thread's chat, canonical chat id and timestamp, the address `thread-send` uses; a root-only source cannot be matched to the thread's attachment, so a reply built from it never reaches the thread). Closing the thread MUST hand every `gh-follow:*` trigger it receives to the durable parent (`handOffClosingThreadFollows`) **inside the same transaction as the close, after every refusal has been decided**: a close refused by a pending decision or by another active trigger MUST leave the follows with the thread, and a close that goes through moves them atomically (a PR follow no longer blocks the close; any other active trigger still does). The handoff saves the intent to refresh the trigger runner (`triggers.refresh_pending`) in that transaction, as a token of its own (a timestamp and a random id); the close publishes `ravi.triggers.refresh` and clears only the token it saved, and while an intent is set the `gh-follow` maintenance sweep publishes it again and clears only the token it read before publishing. A publisher MUST NOT clear whatever the setting holds (`dbDeleteSettingIfValue`, one statement that compares the token): a close that saved a newer intent while this publish was in flight keeps its own, so a lost refresh event cannot leave the runner delivering to the closed child. A PR follow already armed on a closed thread is repaired to the parent by `gh-follow` maintenance. Because that follow no longer wakes the channel session, its instruction MUST tell a thread that another session started to report, with `ravi sessions report`, what changes what that session must do (the CI conclusion on the head SHA, the PR merged or closed, a review that asks for changes); the thread is the one that learns of it, and the channel session that merges only hears of it from that report. Any other follow created from inside a thread (`page-comment:*` from `pages ship`) MUST be armed on the thread's durable parent (`resolveDurableFollowOwner`: the parent's agent, the thread's account, the parent's chat without the thread id). Every follow MUST fail closed, without arming, when the lifecycle or parent cannot be resolved, including a PR follow that would sit on an open child. What a missing lifecycle refuses depends on the follow. The PR follow, and `ravi pr publish` which validates the publisher's lineage through the same resolver, refuse every session whose key carries `:thread:` and that no lifecycle explains, whatever its channel. The page comment follow refuses only a Slack thread child, a key whose thread id is a Slack timestamp: a session in a thread of another channel or in a task's own thread has no Slack lifecycle and no close to block, so it owns its follow and keeps arming on itself. A `page-comment:*` trigger that an older version left addressing a child is repaired at daemon boot (`pages/comment-follow`), not by close: close still refuses it like any other active trigger until then.
