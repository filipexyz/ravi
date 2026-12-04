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

### `--workspace-from <agent>`: another agent's instructions

- `ravi sessions create-thread --workspace-from <agent>` starts the child with that agent's workspace
  instructions: the runtime reads AGENTS.md / CLAUDE.md and `.ravi/rules` from that agent's `cwd` into the
  prompt, and every provider's own discovery of instruction files is turned off (as for `--clean-context`).
- The child's working directory does NOT change: it stays the parent's. The working directory is also the file
  boundary of a person held below the agent (`restrictToWorkspace`), so moving it would let that person write
  into the other agent's workspace (its AGENTS.md, memory, rules). The child stays the parent's agent, with the
  parent's permissions and the initiator's turn ceiling.
- Choosing a workspace steers the child, so it needs use of the agent, not sight of it: `modify agent:<id>`
  (or owning it, or the operator). A turn held below its agent (a limited person, a held relay) is refused
  whatever its grants. Codes: `THREAD_WORKSPACE_AGENT_NOT_FOUND`, `THREAD_WORKSPACE_AGENT_NOT_ALLOWED`; nothing
  is created on a refusal.
- The request stores it (`slack_thread_lifecycle.workspace_agent_id`, additive and nullable). The runtime
  resolves the agent's directory on every runtime start, so it survives every message routed into the thread
  (the router commits the session with the directory it already has: nothing resets, the provider session
  survives). An agent removed since then starts the child with no workspace instructions, never the parent's,
  and the trace records why (`workspace_instructions_reason`).
- A thread with another workspace is another request: the repeat window and an `--idempotency-key` match
  only the same workspace agent.
- The prompt says where the instructions came from and that the working directory did not move: "Workspace
  instructions loaded from <path>: the workspace of agent `<id>`, chosen when this thread was opened", relative
  references inside them resolve from the agent's directory, and "Your working directory stays <session cwd>".
  A chosen workspace with no AGENTS.md or CLAUDE.md gets a section that says so (never an empty prompt with no
  explanation). Both this section and the `Clean Context` one add that a model runtime's notice that
  AGENTS.md / CLAUDE.md / MEMORY.md are "not present" is about its own discovery, which Ravi turns off, not about
  the session's instructions. Origin (04/12): a reviewer child that had the reviewer's AGENTS.md in its prompt
  read Claude's "no longer present" notice and its own `pwd` (the parent's) and reported that `--workspace-from`
  was ignored.
- `--clean-context` and `--workspace-from` together are refused with `THREAD_WORKSPACE_OPTIONS_CONFLICT` and
  nothing is created (before, both were stored and the runtime silently used the agent's instructions). The CLI
  help of both flags states exactly this contract: the child keeps the parent's agent, permissions and working
  directory, and `--clean-context` keeps the agent's own appended instructions.
- `ravi self whoami` shows the session's instruction source in `session.data.workspaceInstructions`
  (`mode` `load`|`skip`|`agent`, `agentId`, `cwd` of the instructions, `reason`), next to `agentCwd`, the working
  directory.
- The automatic review dispatch runs every review thread it opens (the single review, each lens of a
  high-risk review, the fallback) with the instructions of the agent named by `handoffs.review.workspaceAgent`
  (default `reviewer`, whose AGENTS.md says "you are an independent reviewer; follow the brief"), when it
  exists and the author's turn may use it; otherwise, or with the setting `off`, with a clean context.

### `--clean-context`: no workspace instructions

- `ravi sessions create-thread --clean-context` asks for a thread whose child session runs without the
  workspace's instruction files. The thread request stores it (`slack_thread_lifecycle.workspace_instructions = 'skip'`,
  additive and nullable); the child's runtime reads it from the request by the child's session key, so a
  session reset keeps it. A session that is not such a thread child behaves exactly as before.
- For a clean-context session the runtime leaves out of the system prompt exactly the workspace instructions
  (AGENTS.md / CLAUDE.md of the working directory) and the workspace's `.ravi/rules`, and mounts a short
  `Clean Context` section in their place. What stays: the runtime's own sections (identity, operational
  context, decisions, knowledge, thread and output rules) and the agent's own appended instructions, which are
  the agent's contract (conduct rules of a client agent must not be droppable by whoever opens a thread).
- Each provider is kept from loading the same files on its own:
  - Claude: the setting sources stay as they are, so project settings (permission denies, hooks) still apply;
    the flag settings add `claudeMdExcludes` for CLAUDE.md, CLAUDE.local.md, AGENTS.md, MEMORY.md and
    `.claude/rules/**`, which also covers the user's `~/.claude/CLAUDE.md` and `~/.claude/rules`, and turn the
    project's auto-memory off (`autoMemoryEnabled: false`).
  - Codex: `-c project_doc_max_bytes=0` turns off Codex's project AGENTS.md discovery, and the Codex prompt
    composer does not add back the workspace instructions or rules the runtime prompt left out. Codex's own
    user-level instructions (`$CODEX_HOME/AGENTS.md`, the same for every Codex session of the machine user) are
    not a workspace file and are not cut.
  - Pi: `--no-context-files`.
- The request record of each turn traces it: `workspace_instructions` (`load`|`skip`|`agent`),
  `workspace_agent_id`, `cwd` and `settings_sources` in the adapter request; the stored system prompt shows
  what was loaded.
- A clean request and a normal one with the same message are different requests: the repeat window and an
  `--idempotency-key` match only the same mode (a key reused across modes is `THREAD_IDEMPOTENCY_KEY_REUSED`).
- The role anchor in the reviewer brief stays, for a runtime that loads the files anyway.
- The capability lives in the core thread request and the runtime; no channel decides it. If the thread
  request cannot be read, the thread child starts without workspace instructions (it may have asked for a clean
  or chosen workspace; the parent's is never the fallback), with the cause in the log and in the trace
  (`workspace_instructions_reason`).
