---
id: sessions/clean-context
title: A Thread Chooses Which Agent It Runs As, Or Starts Without Workspace Instructions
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
  - src/channels/slack/thread-runtime.ts
  - src/threads/child-agent.ts
  - src/router/resolver.ts
  - src/runtime/session-resolver.ts
  - src/permissions/source/thread-agent.ts
  - src/cli/commands/self.ts
owners:
  - ravi-dev
status: active
normative: true
---

# A Thread Chooses Which Agent It Runs As, Or Starts Without Workspace Instructions

A thread runs as a child session of the parent's agent, in the agent's working directory. Before this
capability every thread loaded that workspace's instruction files, which for an orchestrating agent
say "open threads, never do the work". A reviewer or an executor then read itself as the orchestrator
and stopped (#1205, #1209, and the duplicated reviews of 03/12).

## Rules

### `--agent <agent>`: the child runs as another agent

- `ravi sessions create-thread --agent <agent>` starts the child AS that agent: the child session's agent is that
  agent and its working directory is that agent's, so everything the runtime derives from the agent is that
  agent's: AGENTS.md / CLAUDE.md / MEMORY.md and `.ravi/rules` of its directory (loaded the normal way, `load`),
  its skills, its appended instructions, its default provider/model/effort (`--provider`/`--model`/`--effort`
  still override; the parent's own runtime override is NOT inherited) and its identity and permissions.
  Origin (Luís, 04/12 11:23Z): "carregar inteiro o outro agente... se a gente quiser carregar skills
  específicas isso não vai funcionar". It replaces `--workspace-from` (instructions only, parent's agent and
  directory), which is gone: no flag, no second path.
- Ceiling, at creation, with no switch: the caller must see the agent (`view agent:<id>`, or own it, or be the
  operator), must be able to change it (`modify agent:<id>`, as `--workspace-from` required: the child also takes
  the agent's connector mode, remote host, credentials and defaults, which capabilities do not express) and must
  already hold every capability the agent has, by the core matcher (wildcards and the
  caller's own denies included; the agent's denies only narrow it): opening a thread never gives more power
  (`src/permissions/source/thread-agent.ts`). A turn held below its agent (a limited person, a held relay) is
  refused whatever its grants. Each later turn in the thread is still limited by the verified person who sent it.
  Codes: `THREAD_AGENT_NOT_FOUND`, `THREAD_AGENT_NOT_ALLOWED` (not visible, not changeable, or a held turn),
  `THREAD_AGENT_EXCEEDS_CALLER` (lists up to five missing capabilities); nothing is created on a refusal.
- A caller deny that reaches any part of an agent grant counts as missing, by the core overlap
  (`capabilityDeniedInPart` in `src/permissions/delegation.ts`, the one the effective set uses): exact object,
  prefix pattern, wildcard object and wildcard object type (`deny_execute:*:git`). No exception for a similar
  agent deny or an exact caller grant. An agent the caller cannot see answers `THREAD_AGENT_NOT_FOUND` with the
  same message as an absent one.
- The request stores the agent's grants it was checked against (`slack_thread_lifecycle.child_agent_ceiling`,
  JSON, additive and nullable). A child materialized later (a pending creation reconciled after a restart) is
  refused, before any session, chat or attachment is written, when the agent holds a grant beyond it or no longer
  carries a deny it had. A review fallback carries the replaced request's ceiling as is.
- Every message that arrives in a `--agent` thread runs as that agent, limited by the grant of the person who
  sent it in that chat. In a shared channel where a person holds `full-access`, that person reaches the agent's
  power (never more than the creator's, by the ceiling). Open `--agent` threads in a DM or a private channel.
- A review fallback the daemon reopens runs as the agent the replaced review ran as, or in a clean context when it
  had none: the choice is not made again without the author's scope.
- The request stores it (`slack_thread_lifecycle.child_agent_id`, additive and nullable). The old
  `workspace_agent_id` column is inert: nothing reads or writes it; it stays only so a rollback to a release that
  still writes it does not fail its INSERT.
- The child keeps that agent for its whole life. `getOrCreateSession` follows the agent it is given, so every path
  that resolves a session's agent from something else asks `chosenThreadChildAgentId` first
  (`src/threads/child-agent.ts`): the router, when a message arrives in the thread (it commits the session as the
  child's agent, not the route's), and the runtime session resolver, when a queued prompt names the parent's agent
  (a relay or a notice). Without it the next message would hand the child back to the parent's agent and drop its
  provider session. A chosen agent removed later makes the next start fail with "The agent this thread runs as no
  longer exists", never the default or the parent's agent.
- The thread's own bookkeeping (report, close, return to the parent, `sessions thread-configure`) checks the
  child's agent against the request (`childAgentId ?? parent agent`), not against the parent's agent.
- A thread as another agent is another request: the repeat window and an `--idempotency-key` match only the same
  agent.
- `--agent` with `--clean-context` is refused (`THREAD_AGENT_OPTIONS_CONFLICT`): one runs the child as another agent
  with that agent's workspace, the other runs the parent's agent without workspace instructions.
- The automatic review dispatch runs every review thread it opens (the single review, each lens of a high-risk
  review, the fallback) as the agent named by `handoffs.review.agent` (default `reviewer`) when it exists and the
  author's turn may open a thread as it (the same ceiling); otherwise, or with the setting `off`, with a clean
  context.
- `ravi self whoami` shows, for the session: `agentId`, `agentCwd` (the working directory),
  `workspaceInstructions` (`mode` `load`|`skip`, `cwd`, `reason`) and `skills` (`all` or the allowlist); `ravi self
  permissions` shows the effective capabilities.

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
- The request record of each turn traces it: `workspace_instructions` (`load`|`skip`), `cwd` and
  `settings_sources` in the adapter request; the stored system prompt shows what was loaded.
- The `Clean Context` section also says that a model runtime's notice that AGENTS.md / CLAUDE.md / MEMORY.md are
  "not present" is about its own discovery, which Ravi turns off (04/12: a child read Claude's notice and reported
  it had no instructions).
- A clean request and a normal one with the same message are different requests: the repeat window and an
  `--idempotency-key` match only the same mode (a key reused across modes is `THREAD_IDEMPOTENCY_KEY_REUSED`).
- The role anchor in the reviewer brief stays, for a runtime that loads the files anyway.
- The capability lives in the core thread request and the runtime; no channel decides it. If the thread
  request cannot be read, the thread child starts without workspace instructions (it may have asked for a clean
  one), with the cause in the log and in the trace
  (`workspace_instructions_reason`).
