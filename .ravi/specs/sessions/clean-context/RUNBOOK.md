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
- `workspace_instructions: "skip"` with a `workspace_instructions_reason` in the trace of a thread that asked for `--workspace-from`: the chosen agent was removed, or the thread request could not be read. Recreate the agent, or open the thread again.

## Setting up the reviewer agent (once per installation)

The automatic review dispatch reads the instructions of the agent named by `handoffs.review.workspaceAgent` (default `reviewer`). Without that agent, reviewers start with a clean context. To create it:

1. Create a directory for its workspace, for example `~/ravi/reviewer`, and put an `AGENTS.md` in it:

   ```markdown
   # Independent reviewer

   You are an independent code reviewer. This session exists to review what the brief asks, yourself, in this turn.

   - Follow the brief in the first message: what to review (PR, SHA), the findings format and how to deliver.
   - You do not orchestrate: do not open threads, do not delegate, do not create crons. Do the review.
   - Do not edit the PR, comment on it or push. Read, prove, write the findings to a file and deliver with `ravi sessions report`.
   - Do not run the whole suite on this machine; only focused tests, if needed.
   - Verdict per SHA: MERGEABLE or NOT MERGEABLE, with stable IDs (B1… blocking, N1… non-blocking), file:line, proof and the fix asked.
   ```

2. Register it: `ravi agents create reviewer ~/ravi/reviewer`. It needs no route and no permissions of its own: review threads keep the parent's agent and permissions and only read this workspace's instructions.
3. Optional: point the dispatch at another agent with `ravi settings set handoffs.review.workspaceAgent <agent>`, or set it to `off` to start reviewers with a clean context.
