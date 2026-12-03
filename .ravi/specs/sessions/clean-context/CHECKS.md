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

- A `--clean-context` thread child MUST start without the workspace instructions, and a normal one MUST load them: `src/runtime/session-trace.test.ts` ("a thread asked for with/without --clean-context") builds the runtime start request end to end. Clean: no AGENTS.md text, no `.ravi/rules`, the agent's own instructions kept, a `Clean Context` section, `settingSources` unchanged, `workspaceInstructions: "skip"`, and the traced system prompt and request blob (`workspace_instructions: "skip"`) agree. The test fails with the mutants "mode always `load`" and "prompt builder ignores the mode".
- A `--workspace-from` thread child MUST read the chosen agent's AGENTS.md and not the parent's, and MUST keep the parent's working directory: `src/runtime/session-trace.test.ts` ("a thread asked for with --workspace-from") builds the runtime request for such a child (parent's agent, parent's directory, the reviewer workspace outside it and outside the temp directory): the prompt and the trace carry the reviewer's instructions and the agent's own, `workspaceInstructions` is `skip` for the providers, `cwd` is the parent's, the trace says `workspace_instructions: "agent"`, and a limited person's write to the reviewer's AGENTS.md fails the file boundary (`providerConfigWriteDenial`). A second message routed into the same thread (the router's `getOrCreateSession` with the agent's directory) keeps `agentCwd` and the provider session id, and the next runtime start reads the reviewer's instructions again; with the chosen agent removed, the source MUST be `skip` with the reason "workspace agent not found". It fails with the mutant "instructions read from the session's own directory".
- `create-thread` through the gateway MUST store the mode and the workspace agent, and MUST reject an unknown agent (`THREAD_WORKSPACE_AGENT_NOT_FOUND`), an agent the caller can only see, and any agent from a turn held below its agent (`THREAD_WORKSPACE_AGENT_NOT_ALLOWED`) without creating anything: `src/cli/commands/sessions-create-thread-gateway.test.ts`. The child session keeps the parent's `agentId` and `agentCwd`; a clean or other-workspace request is not a repeat of a normal one; a key reused across modes returns `THREAD_IDEMPOTENCY_KEY_REUSED`. It fails with the mutants "no limited-turn guard" and "view is enough".
- The automatic review dispatch MUST open the reviewer's thread in the `reviewer` workspace when that agent exists: `src/cli/commands/sessions.test.ts` checks `workspaceAgentId: "reviewer"`; `src/handoffs/review-dispatch.test.ts` (`pickReviewerWorkspace`) checks the fallback to a clean context for a missing or invisible agent and for the setting `off`.
- Codex MUST receive `project_doc_max_bytes=0` only for `skip` and its composer MUST NOT add back the workspace instructions (`src/runtime/codex-provider.test.ts`); Pi MUST receive `--no-context-files` only for `skip` (`src/runtime/pi-provider.test.ts`).
- Claude MUST keep the setting sources, exclude only the memory files (workspace and user) and turn auto-memory off for a session whose instructions Ravi chose: `src/runtime/claude-provider.test.ts` ("keeps the setting sources and excludes only the memory files"); it fails with the mutant "no `claudeMdExcludes`".
