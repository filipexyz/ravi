---
id: sessions/clean-context/runbook
title: "A Thread Chooses Which Workspace Instructions It Starts With — Runbook"
kind: capability
domain: sessions
capability: clean-context
status: active
normative: false
---

# Runbook

- Open a reviewer or executor thread with another agent's instructions (the thread still works in its own directory): `ravi sessions create-thread "<brief>" --workspace-from reviewer --model opus --effort high`.
- Open a thread with no workspace instructions at all: `ravi sessions create-thread "<brief>" --clean-context`.
- See which workspace a thread is running in: `ravi sessions trace <thread>`. The adapter request carries `cwd`, `workspace_instructions` (`load`|`skip`) and `settings_sources`, and the stored system prompt shows which AGENTS.md was loaded.
- Choose the reviewer workspace used by the automatic review dispatch: `ravi settings set handoffs.review.workspaceAgent <agent>`. Set it to `off` to start reviewers with a clean context instead.
- `THREAD_WORKSPACE_AGENT_NOT_FOUND`: the agent does not exist, or it was removed after the request was accepted. Pick another agent with `ravi agents list` and create the thread again.
- `THREAD_WORKSPACE_AGENT_NOT_ALLOWED`: either the turn is a person held below the agent (only the operator, or an unlimited turn, chooses another workspace), or the session lacks `modify agent:<id>`. Ask the operator to open the thread, ask the owner for that grant, or open it without `--workspace-from`.
