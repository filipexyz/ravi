# Simulation of the Console as the authority (slice 0)

Status: implemented by the slice-0 PR. Normative for what the simulation does and does not cover.

The simulation runs inside the daemon next to the local permission source. For every **live person turn** (a
`person-turn` question that carries the turn), it computes what the Console's signed authority document held by the
daemon's reader would give the same person, agent and chat, and appends both to a local log. The decision applied is
always the local one: the simulated answer never reaches a caller, a failure of the simulation is swallowed, and a
report or replay (a question without a turn) is never recorded.

- Console answer: the same one the parity report gives (`src/cloud-auth/authority-simulation.ts`,
  `consoleTurnCapabilities`): a person linked in the document gets the capabilities of their Ravi actions cut by the
  agent's ceiling in that chat; anyone else gets nothing (mode `vinculado`). No document held: outcome `no_document`.
- Log: `<state>/cloud-auth/authority/shadow.jsonl`, mode 0600, rotated past 2 MiB with one old copy kept. It is evidence,
  never an input to any decision.
- The log is telemetry: records are queued in memory (at most 1000) and written asynchronously, in batches, at most
  one write pending at a time. A failed write is never retried: the batch is dropped and counted, nothing is scheduled
  because of the failure, and the next write that works first appends a `gap` line with the counts. Losing lines is
  accepted; holding the daemon is not.
- Read: `ravi authority shadow [--limit N] [--json]`, read-only, for the owner of the machine.
- Nothing in this slice reads the Console, issues a machine identity, activates anything or changes who can do what.

## Decision points NOT simulated in this slice

These decide permissions outside the single `person-turn` question and are listed here, not simulated, for the next
slice (the B1 of the design reviews).

1. Turns that are not a direct human turn (job, relay, cron, trigger, observation, task, bridge):
   `src/runtime/runtime-request-context.ts:649` (`deriveAgentIdentityForTurn`) sends them to
   `buildAgentIdentityRuntimeContextInputForPrompt` (`:576`, also called at `:773` and `:787`).
2. Capability snapshot checks of the gateway (`snapshot-any`): `src/permissions/source/local.ts:233`.
3. Resource checks through the provider chain (`resource-access`: mailbox, calendar, automation, scope, context):
   `src/permissions/source/local-resource.ts`.
4. Code outside the source that still reads or decides permission on its own, per the frozen baseline
   `src/permissions/source/code-baseline.json` (families of `src/permissions/source/inventory-code.ts`):
- `capability-evaluation` (60 lines in 19 files): `src/apps/restricted-turn.ts` (2), `src/bash/hook.ts` (7), `src/bot.live.fixture.ts` (2), `src/bot.runtime-guards.fixture.ts` (2), `src/cli/caller-cwd.ts` (2), `src/cli/commands/permissions.ts` (3), `src/knowledge/prompt-section.ts` (1), `src/permissions/actor-break-glass.ts` (3), `src/permissions/agent-default-capabilities-provider.ts` (2), `src/permissions/capability-context.ts` (4), `src/permissions/capability-snapshot.ts` (3), `src/permissions/chat-only-parity.ts` (6), `src/permissions/context-capabilities-provider.ts` (2), `src/permissions/provider-config-paths.ts` (2), `src/permissions/provider-runtime.ts` (2), `src/permissions/turn-executable.ts` (3), `src/runtime/host-services.ts` (7), `src/runtime/runtime-request-context.ts` (3), `src/runtime/skill-capability-implication.ts` (4)
- `chat-grants` (24 lines in 13 files): `src/cli/commands/permissions.ts` (1), `src/cli/commands/security.ts` (1), `src/cli/commands/tags.ts` (1), `src/contacts.ts` (1), `src/permissions/apply-grant.ts` (1), `src/permissions/break-glass.ts` (1), `src/permissions/contact-chat-grants.ts` (10), `src/permissions/contact-merge-grants.ts` (1), `src/permissions/contact-policy-permissions-provider.ts` (1), `src/permissions/privileged-contact-writes.ts` (1), `src/permissions/user-overlay-automation.ts` (1), `src/tags/doctor.ts` (2), `src/threads/fence-adoption-inventory.ts` (2)
- `owner-admin-tags` (51 lines in 23 files): `src/channels/owner-dm-guard.ts` (2), `src/channels/slack/thread-requester.ts` (3), `src/cli/app-owner-request.ts` (1), `src/cli/commands/doctor.ts` (1), `src/cli/commands/permissions.ts` (1), `src/cli/commands/voice.ts` (2), `src/cloud-agents/chat-people.ts` (3), `src/jobs/continuation.ts` (1), `src/knowledge/curator/runner.ts` (2), `src/knowledge/owner.ts` (4), `src/knowledge/packet/packet.ts` (2), `src/knowledge/safety/exposure.ts` (2), `src/knowledge/turn/audience.ts` (3), `src/permissions/apply-grant.ts` (4), `src/permissions/break-glass.ts` (3), `src/permissions/contact-policy-permissions-provider.ts` (1), `src/permissions/owner-claim/service.ts` (3), `src/permissions/permission-tags.ts` (1), `src/permissions/privileged-contact-writes.ts` (5), `src/security/audit.ts` (1), `src/session-inbox/owner.ts` (3), `src/tags/doctor.ts` (1), `src/voice/approvals.ts` (2)
- `agent-ceiling` (47 lines in 12 files): `src/cli/commands/agents.ts` (6), `src/cli/commands/doctor.ts` (1), `src/cli/commands/operational-return-schemas.ts` (2), `src/knowledge/settings.ts` (1), `src/permissions/agent-default-capabilities-provider.ts` (6), `src/permissions/command-access-kind-migration.ts` (4), `src/permissions/contact-sandbox-mode.ts` (1), `src/router/agent-defaults-patch.ts` (9), `src/router/agent-write-audit.ts` (1), `src/router/config.ts` (1), `src/router/router-db.ts` (14), `src/runtime/codex-provider.ts` (1)
- `turn-marks` (35 lines in 4 files): `src/cli/commands/permissions.ts` (4), `src/permissions/audit-provenance.ts` (16), `src/permissions/delegation.ts` (10), `src/runtime/turn-acting-for.ts` (5)