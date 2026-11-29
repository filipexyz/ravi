# Checks

- The spec MUST keep Rule 0 (no channel in the core) above every lifecycle rule, and every adapter port operation MUST be named: open, post, read, close, correlate.
- Each object in the Objects table MUST map to exactly one existing table or a stated "today" source; a new core object MUST NOT be introduced without a row there.
- Implementation PRs for any phase MUST show, with a test, that no core table, type or branch names a channel (grep of the core paths for adapter names fails the check).
- Phase 2 MUST pass a test where one conversational thread creates one implicit task and attempt #1, and a retry keeps the task id and increments the attempt number.
- Phase 2 MUST pass a test where a cron run creates an attempt owned by its job and no task.
- Phase 3 MUST pass a fixture migration where every `thread`-origin decision maps to a task, keeps `legacy_origin`, and a second run changes nothing.
- Phase 5 MUST keep CLI, SDK and OpenAPI accepting the old status values during the compatibility window.
- Phase 6 MUST leave zero task-owned journal rows with status `resolved` and MUST be idempotent.
- A channel without any surface MUST fail with `ATTEMPT_SURFACE_UNSUPPORTED` and write no task, attempt or outbound record.
- Losing a surface MUST leave its task and attempt open in a test that marks the `surface_ref` lost.
- A queued message past `valid_until` MUST NOT run, and its sender MUST be told it expired.
- The three pending decisions MUST stay marked PENDING until the operator answers them; implementing K.9, review-as-attempt or reopen rules before that fails review.
