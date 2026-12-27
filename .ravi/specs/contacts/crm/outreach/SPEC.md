---
id: contacts/crm/outreach
title: "Customer outreach: messages and campaigns"
kind: feature
domain: contacts
capability: crm
feature: outreach
tags:
  - contacts
  - crm
  - outreach
  - campaigns
  - approval
  - whatsapp
  - email
applies_to:
owners:
  - ravi-dev
status: draft
normative: true
---

# Customer outreach: messages and campaigns

## Summary

Outreach is each message that Ravi sends to a customer for a business. It can be a first contact, a follow-up, an answer that Ravi prepared, or a campaign for many customers.

This spec gives five rules:

1. **One gate.** All customer messages go out through one component, the gate.
2. **A person approves.** For one message, the person sees the exact text. For a campaign, the person sees a sample.
3. **Code controls, the model writes.** Code selects the customers, applies the limits and sends. The model reads the request and writes the text.
4. **One send.** When the result of a send is uncertain, the gate looks for proof. It does not send the message again.
5. **The system tells its own state.** One read command shows what is on, what is off and what stops a send.

This spec is a draft of the target behavior. It adds no command, no table and no runtime change.

## Scope

| Question | Spec that answers it |
|---|---|
| Can this message go to this customer now? | this spec |
| How does the message travel, and did it arrive? | `channels/delivery` |
| Who is the customer, and did the customer opt out? | `contacts` |
| Which stage is the customer in, and what is the next action? | `contacts/crm`, `contacts/crm/pipelines` |
| Which metadata does a pipeline accept? | `crm/pipeline` |

- `contacts/crm/pipelines` defines pipelines and stages. `crm/pipeline` defines the metadata fields of a pipeline.
- These messages are outside this spec: posts to the team, system alarms, and messages that a person types in the channel app.
- The `prox` domain MAY ask the gate to send a message. It keeps its own rules for people, deals and calls.

## Words

| Word | Meaning |
|---|---|
| customer | the contact that receives the message |
| gate | the component that decides if a message can go out now |
| model | the AI model that reads requests and writes text |
| code | program logic that gives the same result each time |
| system | the gate, the CRM and the jobs that work with them |
| requester | the person, agent, pipeline or script that asks for a message |
| approver | a person on the approver list in the configuration |
| team chat | the internal chat where approvers see and answer posts |
| pipeline | the CRM stages that a card goes through |
| card | the CRM opportunity that follows one customer |
| recipe | the saved request of a campaign: audience, objective, text choice, channel and pace |
| sample | real texts, for real customers of the audience, that approvers read before the first send |
| simulation | a calculation of the audience and the dates, with no effect |
| control group | customers of the audience, selected at random, who receive nothing |
| stop request | a customer asks the business to send no more messages |
| work day | a day with send hours that is not a holiday or a closed period, in the time zone of the business |

## One gate

- Each customer message MUST go through the gate. This applies to people, agents, pipelines and scripts.
- The gate MUST be the only component that gives customer messages to `channels/delivery`.
- When the gate refuses a message, the requester MUST tell the reason and stop. A different path is forbidden.
- Each message MUST have a key that identifies the request. A second request with the same key MUST return the first message.
- The gate MUST use the channel and the account that the request gives. It MUST refuse a channel or an account that is not on the permitted list. A refused request creates no message.
- When the gate is off, it MUST refuse new requests and give the reason. Messages that already exist MUST wait.

## Approval

| Request | Who says yes | What the person sees |
|---|---|---|
| one message, from a person or an agent | the person who asked, or who gave the order to the agent. If there is no person, an approver | the customer, the time and the exact text |
| one message, from a pipeline | an approver, in the team chat | the customer and the exact text |
| a campaign | an approver, in the team chat | the audience, the pace and the sample |

- One yes MUST approve one object: one message, or one version of one campaign. A campaign yes covers all messages of that version.
- If the text or the recipe changes, the yes is not valid.
- A yes MUST have an expiry time. A confirmation after that time MUST return an error, and the message stays in `waiting_approval`.
- An agent MUST NOT say yes for a person.
- The gate MUST record who said yes, and the id of the message that contains the yes.
- A campaign approval MUST come from an approver in the team chat. An agent command cannot approve it.
- A yes completes only the approval check. All other checks continue to apply.

## Checks before each send

The gate MUST do these checks immediately before each send, in this order. Use the result of the first condition that is true. Ignore the other rows.

| Order | Condition | Result |
|---|---|---|
| 1 | an earlier send of this message is uncertain | look for proof, and send nothing |
| 2 | the deadline is in the past | cancel |
| 3 | the gate is off, or the start time is in the future | wait |
| 4 | the campaign is not running | wait |
| 5 | the time is outside the send hours, or the day is a holiday or a closed period | wait |
| 6 | the customer made a stop request, or has no valid address | block |
| 7 | the customer asked for no contact until a date | wait until that date |
| 8 | the customer received a message from the gate today | wait until the next work day |
| 9 | a campaign limit or interval applies | wait |
| 10 | the reason for the message is gone | cancel |
| 11 | the approval is missing | wait |
| 12 | the account reached its daily limit | wait until the next work day |
| 13 | the customer wrote, and the system did not read it yet | wait for the reading |

- The reason for a message is gone in one of these cases:
  - the customer bought;
  - the card closed;
  - a person on the team wrote to the customer after the request.
- When the gate cannot read the data for a check, the message MUST wait. The gate MUST record the data source that failed.
- The missing-data rule applies only to the gate. The preconditions in `crm/pipeline` keep their own rule for missing data.
- A campaign message also completes check 11 when the approved version of its campaign is running.

## Message results

| State | Meaning | Final |
|---|---|---|
| `scheduled` | waits for its time or for a check | no |
| `waiting_approval` | waits for a yes | no |
| `waiting_reading` | waits until the system reads the last customer message | no |
| `retry` | the send failed, and there is proof that nothing went out | no |
| `uncertain` | the message possibly went out | no |
| `sent` | the channel accepted the message | yes |
| `cancelled` | a check, a person or a campaign stopped it | yes |
| `blocked` | the customer cannot receive messages | yes |
| `failed` | the channel refused the message | yes |
| `unconfirmed` | the gate found no proof of the send | yes |
| `invalid` | the request has incorrect data | yes |

- These states tell the decision of the gate. The delivery states stay in `channels/delivery`.
- The gate MUST use `retry` only with proof that nothing went out, such as a refused connection. All other send errors MUST become `uncertain`.
- For an `uncertain` message, the gate MUST look for the message in the conversation or in the sent folder.
  - The message is there: the state becomes `sent`.
  - The message is not there after the last check: the state becomes `unconfirmed`, and a person gets an alarm.
- The gate MUST NOT send an `uncertain` or `unconfirmed` message again.
- An `uncertain` or `unconfirmed` message MUST count in the daily limits.
- A CRM task that depends on a message MUST complete only when the message is `sent`.

## Campaigns

### From the request to the report

1. A person asks for a campaign in natural language.
2. The model changes the request into a recipe. It asks for the data that is missing.
3. Code finds the customers and shows a simulation. The person confirms the audience.
4. The model writes the sample. The system posts it in the team chat.
5. An approver says yes, asks for a change, or stops the campaign.
6. Code sends the first group of messages, then the others at the approved pace.
7. The system posts the results.

### Two choices for each campaign

| Choice | Default | Other option |
|---|---|---|
| type | `conversation`: the message asks a question. The system opens one card for each customer. If there is no answer, it sends one follow-up | `notice`: the system sends one message and opens no card |
| text | `personal`: the model writes one text for each customer | `template`: all customers get one approved text, with fields |

- All four combinations MUST be possible on each permitted channel.
- When the request does not include a choice, the agent MUST ask one time, then use the default.
- The follow-up MUST use the same approved version. A template campaign shows the follow-up text in the sample.

### Campaign states

| State | What occurs | Next states |
|---|---|---|
| `draft` | the recipe and the simulation are saved | `waiting_approval`, `stopped` |
| `waiting_approval` | the sample is in the team chat | `running`, `draft`, `stopped` |
| `running` | messages go out at the approved pace | `paused`, `finished`, `draft`, `stopped` |
| `paused` | no message goes out, and the data stays | `running`, `draft`, `stopped` |
| `stopped` | a person ended the campaign | none |
| `finished` | each customer has a final result. Sales continue to count until the period ends | none |

- A change to the recipe or to a template text MUST create a new version, move the campaign to `draft` and remove the approval.
- A customer who already received a message MUST stay in the count and MUST NOT receive the first message again. A follow-up uses the new version, after its approval.
- A stop MUST cancel all messages that are not sent. A customer who answered MUST stay in the normal CRM flow.

### Audience

- The model MUST select filters from a closed list. Code MUST make the query and select the customers.
- The simulation MUST save nothing and send nothing. It MUST show:
  - the filters, in plain words, with the calculated dates;
  - the number of customers who receive the message;
  - the number of customers who do not receive it, for each reason;
  - the first and last send dates;
  - all conditions that stop a send now, such as a disabled channel or pipeline.
- The agent MUST tell the person which part of the request has no filter.
- Contacts that share a customer record or an address MUST count as one customer.
- Code MUST do the random selection and save the result. A later step MUST use the saved result.
- Code MUST apply the exclusions again before it opens a card and before each send. It MUST save the reason for each customer who leaves.
- A campaign MAY keep a control group. The report compares the sales of the two groups.

### Sample and text

- The sample MUST contain one real text for each customer type in the audience, up to the configured size. Examples of types: buys now, stopped, asked for a price, never wrote.
- A larger sample MUST apply when the objective contains a price or a discount.
- Each number, price and date in a text MUST exist in the customer data or in the campaign objective.
- When a text breaks this rule, or when the model reports a doubt, the message MUST go to `waiting_approval`. An approver reads it alone.
- A template MUST accept only fields from a closed list. When a customer has no value for a field, the system MUST use a version of the text without that field.
- A file MUST come from a message in the team chat. The system MUST save a copy and compare the copy before each send.
- When a text refers to a file that is not attached, the message MUST go to `waiting_approval`. The approver changes the text or attaches the file.

### Pace

- The recipe MUST give the total, the messages for each day, the interval and the size of the first group. Defaults come from configuration.
- Answers to customers MUST go before campaign messages.
- The campaign MUST pause by itself, and tell the reason in the team chat, when:
  - stop requests reach the limit;
  - failed sends reach the limit;
  - a product that the campaign offers has no stock;
  - the saved copy of the file changed or is missing.

### Customer answers

| The customer | The system |
|---|---|
| shows interest | opens the sales work in the CRM. The sales pipeline continues the conversation |
| gives a date | writes to the customer again on that date |
| makes a stop request | sends no more outreach on all channels |
| uses the unsubscribe button of an email | sends no more email outreach |
| sends an automatic answer, such as an absence message | does not count it as an answer |

### Email

- An email campaign MUST use the same gate, approval, states and report as the other channels.
- An email MUST have a subject, a plain text version and an unsubscribe option. It MAY have an HTML version.
- An address that returned a permanent error MUST stay out of the next campaigns.
- When the email provider refuses a send because of its quota, email MUST wait. The other channels continue.

### Report

- Code MUST calculate all numbers. The agent MUST send the report text without changes.
- Each percentage MUST show its two numbers, for example "12%, 18 of 150".
- When a data source fails, the report MUST show "not read" for that part. It MUST NOT show zero.
- One sale MUST count one time, also when two cards refer to it. A sale before the first message MUST NOT count.
- The report MUST say that one text version is better only when a statistical test gives proof. The certainty and the minimum group size are configuration. If there is no proof, the report MUST say that there is no conclusion.

## State of the system

- One read command MUST show:
  - if the gate, the campaigns and each channel are on;
  - the permitted channels and accounts;
  - the recipient of test messages;
  - the limits and the next time that the gate can send;
  - all conditions that stop a send now, in plain words.
- An agent MUST read this command before it says that something is on, off or permitted.
- Skills and documents MUST contain the conduct: when to ask, what to show and what is forbidden. For state, limits, fields and errors, they MUST name the command that shows them.

## Test messages

- A test MUST go only to the test recipient in the configuration. If the person gives a different recipient, the agent MUST name the configured one and ask what to do.
- The gate MUST send a test only in the send hours. A test needs no yes from an approver.
- A test MUST have a visible mark in the text or in the subject.
- A test MUST NOT count in the report or in the limits for each customer.
- A request for a test is not a campaign request. The agent MUST send only the test.

## Operations

An implementation MUST give these operations. Each write operation MUST have a preview.

| Operation | Effect |
|---|---|
| read the state | none |
| read the queue, a message or the history of a customer | none |
| create a message | saves the message, or returns the question for the person |
| confirm a message | records the yes of the person |
| change a message | cancels it, moves its date or changes its text |
| simulate a campaign | none |
| create a campaign | saves the recipe as a draft |
| ask for the sample | starts the texts and posts them in the team chat |
| test a campaign | sends the sample to the test recipient |
| read the campaign report | none |
| pause, continue or stop a campaign | changes the campaign state |

## Configuration

These values change from business to business. They MUST be configuration, and the state command MUST show the values that apply.

- **Time:** time zone, send hours, work days, holidays, closed periods.
- **Limits:** messages for each customer and day, messages for each account and day, interval between messages.
- **Approval:** approver list, team chat, expiry time, sample sizes.
- **Proof:** number of checks and time between checks for an `uncertain` message.
- **Campaign pause:** limits for stop requests and for failed sends.
- **Channels:** permitted channels and accounts, test recipient.
- **Report:** sales period, certainty and minimum group size.

## Validation

- `bun src/cli/index.ts specs get contacts/crm/outreach --mode full --json`
- `bun src/cli/index.ts specs sync --json`
- The criteria in `CHECKS.md`, when an implementation exists.

## Known Failure Modes

- A send times out, and the system sends again. The customer receives the message two times.
- A document says that a channel is off after a person turned it on. The agent repeats the old information.
- The simulation is correct, but the campaign pipeline is off. The person learns this only after the approval.
- A template has a name field, and the customer has no name. The customer receives an empty greeting.
- A text says "see the photo", and the photo is not attached.
- A person asks for a test to two addresses. The agent plans a campaign for all customers.
- The report shows zero sales because the sales system did not answer.
- A customer asks to stop by email and continues to receive messages on a different channel.
