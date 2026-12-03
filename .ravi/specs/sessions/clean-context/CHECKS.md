---
id: sessions/clean-context/checks
title: "A Thread Chooses Which Workspace Instructions It Starts With — Checks"
kind: capability
domain: sessions
capability: clean-context
status: active
normative: false
---

# Checks

- A `--clean-context` thread child MUST start without the workspace instructions, and a normal one MUST load them: `src/runtime/session-trace.test.ts` ("a thread asked for with/without --clean-context") builds the runtime start request end to end. Clean: no AGENTS.md text, no `.ravi/rules`, no agent instructions, a `Clean Context` section, `settingSources` without `project`, `workspaceInstructions: "skip"`, and the traced system prompt and request blob (`workspace_instructions: "skip"`) agree. The test fails with the mutants "mode always `load`" and "prompt builder ignores the mode".
- A `--workspace-from` thread child MUST run in the chosen agent's directory with that workspace's AGENTS.md and not the parent's: `src/runtime/session-trace.test.ts` ("a thread asked for with --workspace-from") materializes the child with `resolveSlackThreadChildCwd`, resolves it with `resolveRuntimeSessionIdentity` (parent's agent, reviewer's directory) and checks the request and the trace. It fails with the mutant "child cwd always the parent's".
- `create-thread` through the gateway MUST store the mode and the workspace agent, and MUST reject an unknown agent (`THREAD_WORKSPACE_AGENT_NOT_FOUND`) or one the caller cannot see (`THREAD_WORKSPACE_AGENT_NOT_ALLOWED`) without creating anything: `src/cli/commands/sessions-create-thread-gateway.test.ts`. The child session keeps `agentId` of the parent and gets `agentCwd` of the chosen agent; a clean or other-workspace request is not a repeat of a normal one; a key reused across modes returns `THREAD_IDEMPOTENCY_KEY_REUSED`. It fails without the visibility check.
- The automatic review dispatch MUST open the reviewer's thread in the `reviewer` workspace when that agent exists: `src/cli/commands/sessions.test.ts` checks `workspaceAgentId: "reviewer"`; `src/handoffs/review-dispatch.test.ts` (`pickReviewerWorkspace`) checks the fallback to a clean context for a missing or invisible agent and for the setting `off`.
- Codex MUST receive `project_doc_max_bytes=0` only for `skip` and its composer MUST NOT add back the workspace instructions (`src/runtime/codex-provider.test.ts`); Pi MUST receive `--no-context-files` only for `skip` (`src/runtime/pi-provider.test.ts`).
