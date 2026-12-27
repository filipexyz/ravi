# Customer outreach / CHECKS

## Summary

Use these checks when you review an implementation of this spec. All tests MUST use false customers, a false channel and a false clock. A test MUST NOT send a message to a real customer.

## Gate

- A static check MUST fail when code outside the gate sends a customer message.
- Two requests with the same key MUST return one message.
- A request with an unknown channel or account MUST return an error, and nothing goes out.
- When the gate is off, a new request MUST return an error with the reason, and a saved message MUST wait.

## Approval

- A text change after the yes MUST remove the approval.
- An expired yes MUST return an error, and the message MUST stay in `waiting_approval`.
- A second use of the same yes MUST NOT create a second message.
- An agent that says yes with no order from a person MUST get an error.
- A yes from a person without permission MUST NOT approve.
- An agent command MUST NOT move a campaign to `running` without the yes of an approver.

## Checks before each send

- For each row of the table in `SPEC.md`, one test MUST show the expected result.
- A stop request that arrives after the approval MUST block the message.
- Two messages for the same customer on one day: the test MUST show one send, and the second message waits.
- When a data source fails, the message MUST wait, and the record MUST show the source.

## Uncertain sends

- A timeout after the send MUST give `uncertain`, not `retry`.
- When the message is in the conversation, the state MUST become `sent`.
- When the message is not there after the last check, the state MUST become `unconfirmed`, with one alarm.
- In all these cases, the false channel MUST receive one send.

## Campaigns

- The simulation MUST NOT change the database.
- The simulation MUST show a warning when the campaign pipeline or the channel is off.
- The numbers MUST agree: customers found = customers who receive + customers excluded + control group + customers above the total.
- The same saved campaign MUST keep the same random selection.
- A recipe change MUST create a new version and remove the approval.
- After a change, a customer who already received the first message MUST NOT receive it again.
- A stop MUST cancel all messages that are not sent, and MUST keep the cards of customers who answered.
- When stop requests reach the limit, the campaign MUST pause with one post.

## Text and files

- A customer without a field value MUST receive the version without that field.
- A text that refers to a missing file MUST go to `waiting_approval`.
- A text with a price that is not in the data or in the objective MUST go to `waiting_approval`.
- When the saved copy of a file changes, the campaign MUST pause.

## Email

- An unsubscribe request MUST stop email outreach for that customer.
- A stop request in an email answer MUST stop outreach on all channels.
- When the provider quota ends, email MUST wait and WhatsApp MUST continue.
- An automatic answer MUST NOT count as a customer answer.
- An address with a permanent error MUST NOT be in the next campaign.

## Report

- When a data source fails, the report MUST show "not read" and MUST NOT show zero.
- One sale MUST count one time, also when the campaign card and the sales card refer to it.
- When a group is smaller than the minimum size, the report MUST say that there is no conclusion.

## Test messages

- A test MUST reach only the configured test recipient, and MUST have the mark.
- A test MUST NOT change the report or the limits for each customer.

## State and documents

- The state command MUST show each condition that stops a send.
- When the configuration changes, the state command MUST show the new value with no text change in the skill.
- A static check SHOULD fail when a skill contains a limit, a date or an "on" or "off" state.
