---
id: sessions/clean-context
title: A Thread Chooses Which Workspace Instructions It Starts With
kind: capability
domain: sessions
capability: clean-context
capabilities:
  - create-thread
  - review-dispatch
tags:
  - sessions
  - threads
  - runtime
  - prompt
applies_to:
  - src/cli/commands/sessions.ts
  - src/channels/slack/thread-lifecycle-store.ts
  - src/channels/slack/thread-request-identity.ts
  - src/router/router-db.ts
  - src/runtime/workspace-instructions-mode.ts
  - src/runtime/runtime-request-builder.ts
  - src/runtime/runtime-system-prompt.ts
  - src/runtime/codex-provider.ts
  - src/runtime/pi-provider.ts
  - src/runtime/types.ts
  - src/session-trace/runtime-trace.ts
  - src/handoffs/review-dispatch.ts
  - src/channels/slack/thread-lifecycle.ts
owners:
  - ravi-dev
status: active
normative: true
---

# A Thread Chooses Which Workspace Instructions It Starts With

A thread runs as a child session of the parent's agent, in the agent's working directory. Before this
capability every thread loaded that workspace's instruction files, which for an orchestrating agent
say "open threads, never do the work". A reviewer or an executor then read itself as the orchestrator
and stopped (#1205, #1209, and the duplicated reviews of 03/12).

## Rules

### `--workspace-from <agent>`: another agent's workspace

- `ravi sessions create-thread --workspace-from <agent>` runs the child in that agent's workspace: the child
  session's working directory is the agent's `cwd`, so the runtime prompt and every provider's own discovery
  (Claude CLAUDE.md, Codex AGENTS.md, Pi context files) and `.ravi/rules` load that workspace, not the parent's.
- Only the directory changes. The child stays the parent's agent, with the parent's permissions and the
  initiator's turn ceiling; it never gains the chosen agent's permissions.
- The agent must exist (`THREAD_WORKSPACE_AGENT_NOT_FOUND`) and the caller must be able to see it
  (`canViewAgent`, `THREAD_WORKSPACE_AGENT_NOT_ALLOWED`). Nothing is created on a refusal.
- The request stores it (`slack_thread_lifecycle.workspace_agent_id`, additive and nullable); materialization,
  including a reconcile after a restart, sets the child's `agent_cwd` from it. An agent removed after the
  request fails the creation; it never falls back to the parent's workspace.
- A thread in another workspace is another request: the repeat window and an `--idempotency-key` match only
  the same workspace agent.
- The automatic review dispatch runs the reviewer in the agent named by `handoffs.review.workspaceAgent`
  (default `reviewer`, whose AGENTS.md says "you are an independent reviewer; follow the brief"), when it
  exists and the author's session can see it; otherwise, or with the setting `off`, the reviewer starts with
  a clean context.

### `--clean-context`: no workspace instructions

- `ravi sessions create-thread --clean-context` asks for a thread whose child session runs without the
  workspace's instruction files. The thread request stores it (`slack_thread_lifecycle.workspace_instructions = 'skip'`,
  additive and nullable); the child's runtime reads it from the request by the child's session key, so a
  session reset keeps it. A session that is not such a thread child behaves exactly as before.
- For a clean-context session the runtime leaves out of the system prompt the workspace instructions
  (AGENTS.md / CLAUDE.md), the workspace's `.ravi/rules` and the agent's own appended instructions, and
  mounts a short `Clean Context` section in their place. The runtime's own sections (identity, operational
  context, decisions, knowledge, thread and output rules) stay: they are the minimal contract.
- Each provider is kept from loading the same files on its own:
  - Claude: `settingSources` loses `project` (the source of the workspace CLAUDE.md and project settings);
    `user` stays when the agent had it.
  - Codex: `-c project_doc_max_bytes=0` turns off Codex's AGENTS.md discovery, and the Codex prompt
    composer does not add back the workspace instructions or rules the runtime prompt left out.
  - Pi: `--no-context-files`.
- The request record of each turn traces it: `workspace_instructions` (`load`|`skip`) and the effective
  `settings_sources` in the adapter request, and the stored system prompt shows what was loaded.
- A clean request and a normal one with the same message are different requests: the repeat window and an
  `--idempotency-key` match only the same mode (a key reused across modes is `THREAD_IDEMPOTENCY_KEY_REUSED`).
- The role anchor in the reviewer brief stays, for a runtime that loads the files anyway.
- The capability lives in the core thread request and the runtime; no channel decides it. If the thread
  request cannot be read the session loads the workspace instructions (the previous behavior) and the log
  says why.
