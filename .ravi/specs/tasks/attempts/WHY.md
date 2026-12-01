# Why

Ravi is the operating system of the work: its core owns what was committed, every execution that tries to fulfil it, the runtime and where people see it. Channels are drivers. On 29/11/2026 the operator settled this direction and set one constraint above the rest: the model cannot live only in Slack, because Slack is not the only channel and more will come.

What the code had become (read-only study, 29/11/2026, `origin/dev` @ `af835851a`):

- Real work moved to Slack threads: 761 were opened in 30 days against 42 tasks, and no task was created after 20/11. 740 of those threads have no link to any task, because there is no key between the two objects.
- "Thread" named two unrelated objects. 2,043 of the 2,044 canonical Threads are task-owned, and every one of them carries a status derived from its task's (`dispatched` and `in_progress` both become `active`, `done` becomes `resolved`); the 828 Slack threads live only in `slack_thread_lifecycle`. A decision with origin `thread` points at the Slack lifecycle, not at a Thread.
- "Handoff" also named two objects: a brief audit (`thread_handoffs`) and a parent wait (`session_handoffs`).
- Three tables recorded executions in parallel (`task_assignments`, `slack_thread_lifecycle`, `automation_child_runs`), each with its own vocabulary. Task status copied execution state, so the same fact lived in two places and could disagree: a Slack thread closed with its task still `in_progress`, or a task `done` with its thread open.

The commitment itself is still needed. 130 of 2,043 tasks had more than one execution (retry, another agent, review), and a commitment must survive a dead session, a new executor and a change of channel. What people felt as a bad concept was the ritual (create, dispatch, choose a profile) and the task being invisible where the work happens. The implicit task removes the ritual without removing the commitment.

External references point the same way. Durable execution systems (Temporal, GitHub Actions) keep a stable commitment id with numbered attempts under it and two deadlines; GitLab CI and Ravi's own workflow retries do the opposite and lose the link. Agent harnesses keep no commitment above the session. Work trackers keep commitment and conversation in one object with no attempt. None keeps commitment, attempt and conversation surface in one channel-agnostic core; Rule 0 is what lets Ravi do it.

Sources: the study reports in the operator's workspace (`outputs/estudo-task-thread/`, `outputs/estudo-referencias/`) and the posts `2026-11-29-task-thread-modelo` and `2026-11-29-task-thread-referencias` on the Ravi blog. Counts are read-only queries of the live database on 29/11/2026.
