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

Neither the agent nor the directory changes, only where the instructions are read from. Switching the agent would
hand the child that agent's permissions. Switching the directory was the first version and the security review of
03/12 refused it: the working directory is also the file boundary of a person held below the agent, so a contact
could have opened a thread "in main's workspace" and written into main's AGENTS.md.
