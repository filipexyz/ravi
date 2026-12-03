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
