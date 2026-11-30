---
id: sessions/thread-reuse/why
title: "New Work Goes to a New Thread — Why"
kind: capability
domain: sessions
capability: thread-reuse
status: active
normative: false
---

# Why New Work Goes to a New Thread

On 30/11/2026 a read-only study thread (Sonnet, medium effort) finished its report. Instead of closing
it, the parent session sent it a "new mandate" with `thread-send`: execute the Console P0, mutate
PRs. The thread changed its objective, its expected permissions and its owner while its card kept
the old title and its runtime kept the model and effort chosen for a study. Luís: "não quero reativar
threads antigas. precisamos melhorar pra sempre abrir novas" and "temos que melhorar esse fluxo,
pensando em integrar no core".

Until then `thread-send` reopened any closed thread silently (`reopened: true`), so reusing an old
thread was the path of least resistance, and 50 threads stayed open, many from 19/11.

The fix makes the cheap path the right one: a closed or long-idle thread refuses a plain message,
the refusal hands over `create-thread --from`, and `--from` carries the earlier thread's title,
result and link so nothing is lost by starting fresh. `--continue` keeps the honest case (more work
on the same objective) one flag away.

The rule is in the core, not in the Slack adapter: what counts as one unit of work does not depend
on the channel (rule of 23/11: core features never tied to a channel).
