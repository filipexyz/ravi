# Checks

Use isolated state and simulated transport. Run the focused suites in an authorized test environment.

- `src/inbox/local-db.test.ts` checks duplicate source events, side-effect-free receipt lookup, inbound mail projections and local lifecycle events. Verify one source event creates one receipt.
- `src/cli/commands/sessions-retained.test.ts` reads a snoozed supplement. Verify its status and exact wake time survive inspection. Before the snooze the list must report a deferred plan while the root is pending.
- `src/runtime/prompt-subscription.test.ts` checks that a held supplement blocks its successor until the pause ends or the receipt is explicitly archived. A read of an assigned item must not erase the delivery claim.
