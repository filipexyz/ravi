# Runbook

## Test CLI Read Flow

1. Login with `ravi login`.
2. Run `ravi mail mailboxes list`.
3. Run `ravi mail messages list --mailbox <mailbox>`.
4. Confirm list output has metadata only.
5. Run `ravi mail messages read <message>`.
6. Confirm audit includes decrypt operation.

## Test CLI Send Flow

1. Confirm the actor has `mail.message.send` grant for the mailbox.
2. Send a test message with idempotency key.
3. Confirm delivery event and usage event are persisted.
4. Confirm a second retry does not duplicate billable usage.
