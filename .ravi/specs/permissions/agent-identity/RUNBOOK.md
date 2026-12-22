# Agent Identity Authority / RUNBOOK

## Debug Flow

1. Read the rules:
   `ravi specs get permissions/agent-identity --mode rules --json`.
2. Resolve executor agent and compartment, such as chat, DM, automation, or
   workspace default.
3. Verify `agent-identity-permissions` appears in the materializer chain.
4. Check materialized capabilities for the agent identity in that compartment.
5. Confirm unresolved external actors materialize zero authority.
6. Denials from agent-identity turns should recommend grants to the executor
   agent identity, not to an arbitrary contact.
7. If context metadata shows `actorAuthorizationMode=user-overlay`, the chat
   is governed by contact grants: inspect them with
   `ravi permissions list --to contact:<id> --chat <chat-id> --json` and
   follow the `permissions/user-overlay` RUNBOOK.

## Validation

```bash
bun test src/permissions/provider-runtime.test.ts src/runtime/runtime-request-context.test.ts
```

## Confined Codex inventory refusal

Capture the daemon's Ravi version, the Codex executable and version it
uses, the turn's confinement status and the sanitized original refusal.
An unreadable inventory needs installation or RPC diagnosis. For unknown
names, verify whether a published Ravi build reviews them. A review version
does not establish that a rollback is safe.

To refresh the inventory, use official binaries with a fresh temporary
home and CODEX_HOME per run, no inherited credentials and no model turn.

1. Compare `codex features list` with every page of the stdio app-server's
   `experimentalFeature/list` after `initialize` (experimental API enabled)
   and `initialized`. Include disabled names. Review each addition against
   the tagged Codex feature definitions.
2. Exercise `thread/start` with the confined overrides, read-only sandbox
   and untrusted approvals. Repeat the inventory with the returned
   `threadId`. Check that each listed confined-off feature is disabled and
   hooks remain enabled. Check both the previous and new binaries.
3. Run `bun test src/runtime/codex-confined-features.test.ts src/runtime/codex-provider.test.ts`
   in isolated CI. Keep refusal coverage for a future feature on a later
   page and for incomplete inventories.
