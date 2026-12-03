---
id: sessions/clean-context/checks
title: "A Thread Can Start Without the Workspace's Instructions — Checks"
kind: capability
domain: sessions
capability: clean-context
status: active
normative: false
---

# Checks

- `src/runtime/session-trace.test.ts` ("a thread asked for with/without --clean-context"): the runtime
  start request is built end to end for a thread child whose request was created with and without
  `workspaceInstructions: "skip"`. Clean: no AGENTS.md text, no `.ravi/rules`, no agent instructions, a
  `Clean Context` section, `settingSources` without `project`, `workspaceInstructions: "skip"`, and the
  traced system prompt and request blob say the same (`workspace_instructions: "skip"`). Normal: everything
  loads as before. Mutants killed: mode always `load`; prompt builder ignoring the mode.
- `src/cli/commands/sessions-create-thread-gateway.test.ts`: `--clean-context` through the gateway stores
  `skip` on the request, returns `child.cleanContext`, is not a repeat of the same message without it, and
  a key reused across modes is refused with `THREAD_IDEMPOTENCY_KEY_REUSED`.
- `src/cli/commands/sessions.test.ts`: the automatic review dispatch creates the reviewer's thread request
  with `workspaceInstructions: "skip"` (mutant `cleanContext: false` killed).
- `src/runtime/codex-provider.test.ts`: `project_doc_max_bytes=0` only for `skip`; the Codex composer does
  not add back the workspace instructions for `skip`.
- `src/runtime/pi-provider.test.ts`: `--no-context-files` only for a clean-context session.
- `src/runtime/session-trace.test.ts` ("a thread asked for with --workspace-from"): the child is materialized
  with `resolveSlackThreadChildCwd` (the lifecycle's own function), resolved by `resolveRuntimeSessionIdentity`
  to the parent's agent and the reviewer's directory, and the built runtime request starts in that directory
  with the reviewer's AGENTS.md and without the parent's; the traced system prompt and request blob agree.
  Mutant killed: child cwd always the parent's.
- `src/cli/commands/sessions-create-thread-gateway.test.ts` ("create-thread --workspace-from"): through the
  gateway and the real lifecycle finalization, the child session is `agentId` of the parent and `agentCwd` of
  the chosen agent; a missing agent and an agent the caller cannot see are refused with their codes and
  nothing is created (mutant without the visibility check killed); a thread in another workspace is not a
  repeat.
- `src/cli/commands/sessions.test.ts`: with the `reviewer` agent present, the review dispatch creates the
  reviewer's request with `workspaceAgentId: "reviewer"`; `src/handoffs/review-dispatch.test.ts`
  (`pickReviewerWorkspace`): configured agent, missing or not visible agent and `off` fall back to a clean context.
