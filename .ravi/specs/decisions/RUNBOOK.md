# Operating decisions

```bash
ravi decisions ask --task <task-id> --key window --ask "Which window?" --owner human:<contact-id> --blocks --json
ravi decisions ask --thread <child-session> --key window --ask "Which window?" --owner human:<contact-id> --execute --json
ravi decisions list --thread <child-session> --json
ravi decisions show <decision-id> --json
# From the authorized parent or operator, never the waiting worker.
# Free text answers whichever question is open at write time, even if it changed after show.
ravi decisions answer <decision-id> --text "After 18h" --execute --json
# Retry a thread delivery. Private Slack cards have their own retry limit.
ravi decisions retry <decision-id> --execute --json
```

Command authorization remains separate from origin authorization. Existing tasks/sessions grants are not silently expanded to the new namespace. Before rollout, the operator must explicitly provision the command capability for intended callers; this PR performs no live grant or provider mutation.

For `THREAD_DECISIONS_PENDING`, inspect open decisions and answer deliveries. `published` is waiting for runtime acceptance. A failed publication retries with backoff and can be retried explicitly. `DECISION_AGENT_MISSING` means the original child agent was unavailable before dispatch; restore it before retrying, never redirect to a default agent. `DECISION_ORIGIN_MISMATCH` requires fixing the actual chat/session binding, never changing a decision's destination to another thread.

For `uncertain`, inspect `ravi sessions trace <child-session>` and the decision detail. Daemon-spawned shell automations are not local operators. Only the local operator, after establishing whether admission occurred, may run:

```bash
ravi decisions resolve-delivery <decision-id> --outcome received --evidence "Trace <turn-ref> shows admission" --execute --json
# Only after confirming no admission occurred:
ravi decisions resolve-delivery <decision-id> --outcome not_received --evidence "Trace <ref> and runtime inspection rule out admission" --execute --json
```

The finding is persisted in decision history. `received` permits closure without another turn; `not_received` retries the same immutable answer. This is an explicit operator recovery claim, not automated proof of execution.

Tables: decisions, decision_history, decision_deliveries. Legacy task_events remain available. The migration drops only the copied legacy table, inside one transaction. Never run old binaries against the upgraded DB: they would recreate a divergent task_decisions table. Roll back by stopping new writers and restoring a verified pre-upgrade backup, retaining a snapshot/export of post-upgrade answers for reviewed reconciliation. Do not drop generic tables as a rollback.

## Upgrading thread decisions to private delivery

Drain the previous runners and publishers before activating the new consumers together. An old process can still send its saved public payload. Already published Slack history is outside this migration. Backfilling private references does not rewrite previous root messages. A managed root can still display its earlier question until the next normal card update. That update omits human questions and controls. Do not edit a person’s root.

Check open decisions with the authorized list and show commands above. The migration preserves current open revisions with a completed question handoff. Pending handoffs resume normally. Each revision has at most one thread presentation and one origin presentation. Delivery of a reference alone does not prove Slack display.

If delivery is missing, check the runner warnings and the account, instance, unique identity and active participant binding. Use `ravi decisions show <id> --json` with normal read access. The optional `presentationSummary` separates reference handoff from presentation progress. A null summary means there are no applicable rows. A withdrawal keeps the question revision, including its uncertainty warning. An answer advances past that revision once, even if replaced later. Counts of `sent` indicate API receipts, while `failed` may mean delivery or editing stopped. A closed ephemeral may still be visible.

Recipient resolution (including a missing live binding), rate limits and confirmed pre-send transport failures stop after five attempts. Honor Retry-After on a rate limit. Other API refusals stop the post immediately. An unknown post outcome must never be reset for blind replay. Use the revision-bound recovery steps below if the question still needs an answer. An ephemeral can remain visible after another surface answers.

When the output policy is unavailable, restore read access to the knowledge store, guard rows, mirror and outbound settings. Never clear the guard or delete the store to restore delivery. Home shows a read error and a tap opens only a notice. A receipt can still clear controls without repeating content.

Check `presentationSummary.counts` in `ravi decisions show <id> --json` for the affected revision.

- While a private post is `pending`, the adapter retries automatically. If every policy read fails, each surface makes five attempts at roughly 0, 1, 3, 7 and 15 minutes from its first attempt. Scheduling can add delay.
- A `failed` initial post is terminal for that revision and surface. Restoring access does not restart it. `ravi decisions retry` acts on thread deliveries and cannot reopen a failed private card.

Once access returns, check that the decision is still open. Use an authorized identity and do not repost the question. If you must answer the revision you reviewed, use Home or a structured CLI choice.

- **Home** binds the answer to the revision shown in the form, including free text. If the question changes, reopen it and review the new question before answering.
- **Structured CLI choice** — Read the option ID, full effect and `decision.revision` together in `ravi decisions show <id> --json`. Run `ravi decisions answer <id> --chosen <option-id> --revision <revision-read> --execute`. For irreversible or unknown risk, add `--confirm-risk` only after reviewing and accepting the full effect. A changed revision returns `DECISION_STALE_CARD`. Read the new question and options before choosing again.

**CLI free text** (`--text`) answers whichever question is open when the answer is written. A new question can reuse the same ID. The CLI rejects `--revision` with free text, and a prior `show` cannot bind the write to that read. If Home is unavailable and no structured option fits, wait for Home when revision binding is required.

For all Slack callers of `chat.postMessage`, `chat.postEphemeral` and `chat.update`, a malformed acknowledgement without an explicit refusal is inconclusive even if it names an error. Do not repeat an uncertain post. The decision adapter retries an uncertain edit only at its saved address, up to five attempts.

A thread with no lifecycle record has no provable workspace or original policy. Home omits it from lists and counts. Its pending references cannot be routed until the original binding is verified and restored. Do not substitute a task, another channel or a public notice.

After detach, Home cannot open the answer form. Check the original session subscription and canonical chat before attempting recovery. If the answer was already recorded, expect a neutral edit on the original verified DM. A temporary read error defers editing. A missing message closes the receipt. An archived or missing channel, invalid blocks or a non-editable message ends editing in failure. Other edit errors allow up to five attempts on that same message. A divergent edit receipt or missing durable closure invalidates drain proof. Check the saved conversation and timestamp against the returned receipt. Never replace it with a new post.

On replay, check delivery and asked history against the currently open revision. Even agent and unassigned notices must be suppressed if answered, superseded or missing provenance.

A private send or edit failure can leave the component in `WORK_DRAIN_UNPROVEN` even before the deadline. A timeout also blocks proof. Inspect the stopped component and saved receipts before replacing a runner. A late receipt alone cannot clear a failed drain. Timeout alone does not request automatic replacement. Use the supervised channels restart procedure only after checking the predecessor and its outstanding work. A post reply with no explicit acknowledgement, even HTTP 200 with a bare error name, can be uncertain. Never reset an uncertain post to pending.

For rollback keep dispatch paused until both the outbox and already published jobs are covered by the privacy checks. Preserve the presentation ledger and receipts. Do not resume an older public sender with outstanding human notices.

## Optional Slack DM upgrades

A capacity warning reports 200 occupied reservations for one account and connection instance. Closure still runs. Restore access to the state directory and router, then allow reconciliation to drain confirmed edits and reclaim empty slots. Preserve verification records while a delayed update is possible. Do not delete pending entries to free space. Unconfirmed reservations can persist indefinitely, including after a crash between issuance and sending. A memory-only confirmation is lost on restart. If a scope remains full, investigate missing edit events and unresolved requests before any manual cleanup. A confirmation can rearm a transiently exhausted close once. A closed editing window remains terminal.

## Two open decisions for the same question on one thread

Seen 22/12 (Console #220): the parent asked on the thread, then the thread waited with `--ref <that decision id>` and a second decision opened, keyed by the first id. Since the fix the report is refused (`DECISION_ALREADY_OPEN`) and the thread just reports without `--awaiting decision`. For pairs that already exist:

```bash
ravi decisions list --thread <child-session> --all --json   # both ids, their keys, statuses and askers
ravi sessions handoffs --json                               # the open wait whose decisionId is the duplicate (never the one that stays)
# From the parent session's own turn only (its issued context; not the terminal, not another session; an admin context could issue the parent's identity, so do not use one for this). Retires the duplicate with no answer; sends nothing to the thread.
ravi sessions handoff-ack <wait-id> --redundant-with <decision-that-stays> --json
```

Do this only when you can say both ask the same thing; the runtime checks that they belong to the same thread, not what they mean. Do not answer one decision with the other's answer or card (`DECISION_SOURCE_NOT_OWNER` is correct there), and do not infer the pair from a key that looks like an id. Pairing never changes who owns either decision. An open thread decision stored with no owner (asked before the owner rule) is given the installation's single owner by the delivery reconciler, as a new revision whose question is queued again for the adapter; with several owners or none it stays as it is and the daemon log says why (`Unowned decisions left without an owner`).
