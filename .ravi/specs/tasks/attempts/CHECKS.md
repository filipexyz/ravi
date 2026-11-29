# Checks

- The spec MUST keep Rule 0 (no channel in the core) above every lifecycle rule, and every adapter port operation MUST be named: open, post, read, close, correlate.
- Each object in the Objects table MUST map to exactly one existing table or a stated "today" source; a new core object MUST NOT be introduced without a row there.
- Implementation PRs for any phase MUST show, with a test, that no core table, type or branch names a channel (grep of the core paths for adapter names fails the check).
- Phase 2 MUST pass a test where one conversational thread creates one implicit task and attempt #1, and a retry keeps the task id and increments the attempt number.
- Phase 2 MUST pass a test where an adapter with no table of its own opens attempt #1 and only the core `attempts` and `attempt_surfaces` rows are written, and a schema check fails if an adapter or executor table gains an attempt number, owner, state or outcome column.
- A test MUST show that a human reply after an attempt closed opens attempt `n+1` and leaves the closed attempt's outcome unchanged.
- A test MUST show that a deadline expiring while a decision is open leaves the attempt open and `overdue`, and that it closes `failed/deadline` only after the decision is answered and admitted.
- Phase 2 MUST pass a test where a cron run creates an attempt owned by its job and no task.
- Phase 3 MUST pass a fixture migration where every `thread`-origin decision maps to a task, keeps `legacy_origin`, and a second run changes nothing.
- Phase 5 MUST keep CLI, SDK and OpenAPI accepting the old status values during the compatibility window.
- Phase 6 MUST leave zero task-owned journal rows with status `resolved` and MUST be idempotent.
- A channel without any surface MUST fail with `ATTEMPT_SURFACE_UNSUPPORTED` and write no task, attempt or outbound record.
- Losing a surface MUST leave its task and attempt open in a test that marks the `surface_ref` lost.
- A queued message past `valid_until` MUST NOT run, and its sender MUST be told it expired.
- The three pending decisions MUST stay marked PENDING until the operator answers them. Implementing any rule listed under (a) in the RUNBOOK (K.7, K.8, K.9, K.11, D.1, implicit task creation in phases 2 and 3), review-as-attempt or the reopen rule before that fails review.
- Phase 5 MUST add `cancelled` to the task enum, the CLI, the SDK and OpenAPI in the same PR.
