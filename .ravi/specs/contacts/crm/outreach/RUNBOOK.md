# Customer outreach / RUNBOOK

## Summary

This runbook tells an agent or an operator how to do the usual work. The steps use operation names, not commands, because the core has no commands for outreach yet. An implementation MUST add the exact commands here.

## Before you start

1. Read the state of the system.
2. If a condition stops the send, tell the person now.
3. Read the help of the operation. Use the fields from the help.

## Send one message

1. Find the contact. If you find two or more, ask which one is correct.
2. Create the message with a key that identifies the request.
3. If the message is in `waiting_approval`, show the customer, the time and the exact text. Stop and wait.
4. If the person says yes, confirm the message.
5. Read the message again. Say that it went out only when the state is `sent`.

## Run a campaign

1. Get the audience and the objective from the person.
2. Ask for the type and the text choice, if the person did not say them.
3. Do the simulation.
4. Show the audience, the exclusions, the dates and the conditions that stop a send. Wait for the yes.
5. Create the campaign with the same data.
6. Ask for the sample.
7. Wait for the answer of an approver to the sample post. The system reads this answer.

## Change a campaign

1. If the sample is in the team chat, ask the person to answer that post.
2. If there is no post, get the saved recipe and change only the requested part.
3. Do the simulation again and show it.
4. Create the new version and ask for a new sample. The old approval is not valid.

## Pause or stop a campaign

1. If the person says only "stop", ask which one is necessary: a pause or a permanent stop.
2. For a pause, pause the campaign. The campaign can continue later.
3. For a permanent stop, stop the campaign. It cannot start again.

## Send a test

1. Read the test recipient in the state of the system.
2. If the person gave a different recipient, tell the person and ask what to do.
3. Send the test.
4. Tell the person where the test went. A test does not approve the campaign.

## Find why a message did not go out

1. Read the message, or read the queue.
2. Tell the person the check that holds the message, and the next time that the gate tries.
3. If the state is `uncertain`, wait. The gate looks for proof.
4. If the state is `unconfirmed`, ask a person to look at the conversation. That person decides what to do.

## Stop all outreach

1. Turn off the gate. No customer message goes out.
2. Read the state of the system and make sure that the gate is off.
3. Before you turn on the gate again, read the queue. Cancel each message that is not useful now.
