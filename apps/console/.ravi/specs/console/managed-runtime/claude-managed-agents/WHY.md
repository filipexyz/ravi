# Cloud Agents on Claude Managed Agents / WHY

## Rationale

Claude Managed Agents bundles a stateful agent loop, a cloud container, tool
execution, MCP with vaulted credentials, skills, session budgets and an event
stream. People already design agents with the OSS CLI and publish them to the
Library; running those same definitions remotely, started from wherever the
person is, closes the gap between "an agent on my machine" and "an agent my
organization runs".

The safe integration is still "Claude Managed Agents is one provider behind
Ravi's control plane", not "Ravi becomes an Anthropic dashboard".

## Why The Library Is The Source (D3, D4)

The June draft compiled provider agents from Ravi Apps. Ravi Apps do not exist
yet as a shipped primitive; the Library does, with versions, review,
publishing roles and audit. An agent definition (AGENTS.md, HEARTBEAT.md,
agent.json) already describes an agent; a `cloud` block adds only what a remote
container needs. Ravi Apps can arrive later as MCP servers plus skills, which
this design already consumes.

## Why The Organization's Own Key (D5)

Ravi does not resell Anthropic usage here. The organization pays Anthropic
directly, sees the sessions in its own Anthropic workspace, and can revoke the
key there. The Console keeps the key encrypted and never echoes it, so a leaked
Console response cannot leak it. For the same reason the metrics stay out of
`BILLABLE_METRICS`.

## Why The Run Acts As A Person (D6)

Every Ravi write already runs with a person's rights. A cloud run that acted as
the agent's owner, or as an installation operator, would let anyone who can
press run borrow someone else's access. The person who pressed run (or who
scheduled it) is the only identity that makes authorization, approvals and
audit line up.

## Why The Console MCP With A Run Token (D7)

The Console MCP already exposes the operation registry with per-person checks.
Giving the run its own OAuth token (instead of a new tool surface) reuses all
of it. The token goes in the provider vault, never in the sandbox, so code the
agent writes cannot read it; Anthropic refreshes it with the standard refresh
grant; the Console revokes it when the run ends.

A dedicated "Cloud agents" bridge per project gives the Console a stable MCP
URL it can rebuild (bridge tokens are stored hashed elsewhere) and lets the
Console recognize run calls by bridge, so they never take the interactive
two-step path.

## Why Approvals Replace The Confirmation Token

The confirmation-token two-step (`rmc2`, formerly `rmc1`) exists so an interactive client shows the person a preview.
In a cloud run nobody is watching the model; the model could confirm its own
preview. The provider's `always_ask` pause plus a Ravi approval, matched on the
exact tool and input hash and consumed once, puts a real person between the
model and every write.

## Why The Console Owns Schedules (D8)

Provider scheduled deployments would be a second scheduler with its own
identity, failure and pause semantics. Ravi schedules carry who scheduled,
which project, which budget and the default HEARTBEAT.md prompt; the tick
creates ordinary runs, so every scheduled run is authorized, budgeted and
visible like any other.

## Why These Container Defaults (D9, D10)

`limited` networking with package registries and MCP hosts allowed is enough
for most agent work and keeps exfiltration narrow. Web tools are off until the
definition asks. A hard per-run budget is the only reliable bound on a runaway
loop; the monthly amount alerts instead of blocking, because blocking a running
business process on a soft number would surprise people more than a bill.

## Why Delete After 30 Days (D11)

Provider sessions hold the conversation and the container state. The Console
keeps what people need afterwards (summary, normalized events, cost); after 30
days the provider copy is deleted so customer data does not live in two places
indefinitely.

## Why These Roles (D12)

Deploying and running spend the organization's money, so viewers only read.
The API key is an organization-level credential, so only owners and admins
handle it. The allowlist lets Ravi open the feature gradually without a plan
change.

## Rejected Alternatives

- **Provider agent per run.** Defeats provider versioning and leaves orphaned
  agents. Agents are deployed once per (project, Library item) and updated by
  hash.
- **Run token in the prompt or an environment variable.** Visible to the
  model and the sandbox; vault credentials are not.
- **Sharing the project's interactive bridge.** Its token is stored hashed and
  cannot rebuild the URL, and run calls would be indistinguishable from an
  interactive client's.
- **A separate run events table.** Runtime traces already hold sessions,
  events and previews, and the Runs page reads them.
