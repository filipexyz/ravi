---
id: sessions/clean-context/why
title: "A Thread Chooses Which Workspace Instructions It Starts With — Why"
kind: capability
domain: sessions
capability: clean-context
status: active
normative: false
---

# Why a Thread Chooses Its Workspace

Every thread was a child of the parent's agent in the parent's directory, so it loaded the parent workspace's
AGENTS.md / CLAUDE.md. The `main` workspace tells a session to orchestrate: open threads, never do the work. On
02/12 and 03/12 reviewers and executors read that, answered "this session is the orchestrator" and stopped
(#1205, #1209, duplicated reviews). A role anchor in the reviewer brief was a workaround, not a fix.

Luís asked on 03/12 for threads without previous context (11:26Z) and then for threads born with another
agent's workspace (11:27Z): a reviewer runs in a reviewer agent whose AGENTS.md says only "you are an
independent reviewer, follow the brief", and a blank thread is just a minimal workspace.

Only the directory changes, never the agent: switching the child's agent would hand it that agent's
permissions, and a thread must stay within the ceiling of whoever asked for it.
