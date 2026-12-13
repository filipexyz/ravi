---
id: sessions/clean-context/runbook
title: "A Thread Chooses Which Agent It Runs As, Or Starts Without Workspace Instructions — Runbook"
kind: capability
domain: sessions
capability: clean-context
status: active
normative: false
---

# Runbook

- Open a thread that runs as another agent (its workspace, instructions, skills, runtime defaults and permissions): `ravi sessions create-thread "<brief>" --agent reviewer --model opus --effort high`.
- Open a thread of the parent's agent with no workspace instructions: `ravi sessions create-thread "<brief>" --clean-context`.
- See what a thread runs as: `ravi self whoami --json` inside it (`session.data.agentId`, `agentCwd`, `workspaceInstructions`, `skills`) or `ravi sessions trace <thread>` (the adapter request carries `cwd` and `workspace_instructions`; the stored system prompt shows which AGENTS.md was loaded).
- Choose the reviewer agent of the automatic review dispatch: `ravi settings set handoffs.review.agent <agent>`. Set it to `off` to start reviewers with a clean context instead.
- `THREAD_AGENT_NOT_FOUND`: the agent does not exist. Pick another with `ravi agents list` and create the thread again.
- "The agent this thread runs as changed its grants after the request was checked": the agent gained a grant or lost a deny while the thread was being created. Open the thread again (the request is checked again).
- `THREAD_AGENT_NOT_ALLOWED`: the session cannot see the agent, cannot change it, or the turn is a person held below its agent. Ask for `view agent:<id>` and `modify agent:<id>`, or ask the operator to open the thread.
- `THREAD_AGENT_EXCEEDS_CALLER`: the agent holds capabilities the caller does not (the error lists up to five). Open it from a session that holds them, or narrow the agent (`ravi agents permissions <id> ...`). There is no switch around this: a thread never runs with more power than the one that opens it.
- `THREAD_AGENT_OPTIONS_CONFLICT`: `--agent` and `--clean-context` together; pick one.
- "The agent this thread runs as no longer exists": the chosen agent was removed after the thread was opened. Recreate it, or open the thread again with an existing agent.

## Setting up the reviewer agent (once per installation)

The automatic review dispatch runs reviewers as the agent named by `handoffs.review.agent` (default `reviewer`). Without that agent, or when the author's turn does not hold every capability it has, reviewers start with a clean context. To create it:

1. Create a directory for its workspace, for example `~/ravi/reviewer`, and put an `AGENTS.md` in it:

   ```markdown
   # Independent reviewer

   You are an independent code reviewer. This session exists to review what the brief asks, yourself, in this turn.

   - Follow the brief in the first message: what to review (PR, SHA), the findings format and how to deliver.
   - You do not orchestrate: do not open threads, do not delegate, do not create crons. Do the review.
   - Do not edit the PR, comment on it or push. Read, prove, write the findings to a file and deliver with `ravi sessions report`.
   - Review statically by default. Follow the external isolation and trusted tooling requirements in `quality/state-boundary`. Report missing evidence and stay static whenever a prerequisite is missing.
   - Verdict per SHA: MERGEABLE or NOT MERGEABLE, with stable IDs (B1… blocking, N1… non-blocking), file:line, proof and the fix asked.
   ```

2. Register it: `ravi agents create reviewer ~/ravi/reviewer`. It needs no route. Review threads run as this agent, with its own permissions, so give it what a reviewer needs (read and report) and nothing the author's session does not hold, or the dispatch falls back to a clean context.
3. Optional: point the dispatch at another agent with `ravi settings set handoffs.review.agent <agent>`, or set it to `off` to start reviewers with a clean context.
