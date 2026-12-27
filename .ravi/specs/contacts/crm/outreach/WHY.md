# Customer outreach / WHY

## Summary

A message to a customer is an external effect that nobody can undo. A campaign repeats this effect many times. For this reason, one gate makes the decision, a person approves, and code applies the limits.

Ravi has specs for delivery, contacts and pipelines. It has no spec for the decision between them: "Can this message go to this customer now?". This spec fills that space.

## Evidence

- A private Ravi App uses this design for customer messages and campaigns, on WhatsApp and on email.
- Automated tests of that app cover the checks, the approval, the campaign states and the report.
- Real test messages arrived at the test recipients, on WhatsApp and on email.
- **Not proved in December 2026:** a campaign to real customers, and the answer of a real customer by email.

The rules about safety come from failures that occurred in that app or in its tests. The numbers of that app are not in this spec, because each business needs different limits.

## Decisions

### One gate, not a rule for each agent

- **Reason:** a rule in a prompt works only when the agent reads it. A gate in code applies to all agents, pipelines and scripts.
- **Alternative:** each agent applies the limits. Two agents can then write to the same customer on the same day.

### One approval for a campaign

- **Reason:** a person cannot read 300 messages with attention. A sample with real texts shows the errors that repeat.
- **Protection:** the gate holds the unusual texts, and a person reads them one by one.
- **Alternative:** one approval for each message. This stays correct for messages that come from the other pipelines.

### The model selects from a closed list

- **Reason:** the model understands the request well, but it can invent a query, a number or a customer.
- **Result:** the model selects filters and actions. Code checks them, makes the query and does the calculation.
- **Alternative:** the model writes the query. A small error then changes who receives the message.

### An uncertain message stays closed

- **Reason:** for a customer, a missing message is a small problem. A repeated message shows a system out of control.
- **Relation to delivery:** `channels/delivery` recovers a send with receipts and provider tokens. When that recovery cannot prove the result, the gate keeps the message closed.
- **Alternative:** send again after a timeout.

### The gate waits when it cannot read data

- **Reason:** the missing data can be a stop request.
- **Relation to pipelines:** `crm/pipeline` permits a message when a precondition is unknown. The gate comes after those preconditions and has a stricter rule.

### The gate is not part of delivery

- **Reason:** delivery serves all messages, also the answers to the team. Customer rules, such as send hours and stop requests, are business rules.
- **Alternative:** put the checks in the channel runner. The runner would then need CRM data for each message.

### One pipeline for all campaigns

- **Reason:** the path of the customer is the same in all campaigns. Only the objective changes, and the objective is in the recipe.
- **Alternative:** one pipeline for each campaign. The CRM then collects many pipelines that nobody maintains.

### State is in the system, not in the text

- **Reason:** a document keeps an old state after a person changes the configuration. An agent then repeats the old state.
- **Result:** the text keeps the conduct, and a command shows the state.
- **Proof:** in a test, two agents read the same skill. Email was on for one agent and off for the other. Each agent read the state command and gave the correct answer.

## Open questions

| Question | Recommendation |
|---|---|
| Is the gate a Ravi App or a part of the core? | Start as a Ravi App. Move the gate to the core when a second business uses it |
| Does a campaign become a CRM entity? | Yes, when the core has the gate. `contacts/crm/pipelines` already keeps a place for `campaign_item` |
| Can an email campaign include a customer without a phone number? | Yes, when the system can read the email answer and connect it to the contact |
| When can a business use an additional channel account? | Only after the CRM reads the customer answers on that account |
| Who can change the test recipient? | Only the operator, in the configuration |
