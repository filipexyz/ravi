---
id: console/connectors/personal-connections
mode: why
---

# Why Connections Belong To A Person

## The market is unanimous

A connected account belongs to a person, or to the organization when an admin
decides so. Claude, ChatGPT, Grok, Gemini, Microsoft Copilot and Perplexity
never store a connection inside a project; projects, teams and agents only
receive the use of an account that already exists.

- Claude: connectors live on the person's account; projects only link to
  "Manage connectors". The organization governs the catalog and the tool
  policy ("Always allow", "Needs approval", "Blocked"), and a member can only
  restrict it. Claude in Slack acts with the agent's service accounts; a
  person's own connectors serve only that person's requests.
- ChatGPT: the connection belongs to an identity (the person, the company's
  workspace connection, or a service account). Workspace agents choose per
  connector between "End-user account" and "Agent-owned account".
- Grok: the Team Bot acts as whoever asks and never lends one person's access
  to another; a key-configured plugin uses the bot's own credential, the same
  for everyone. Routines run as their creator.
- Gemini: the connection is the person's Google account; scheduled runs use
  the scheduler's credentials; in a Slack channel the answer goes privately to
  the person who asked.
- Copilot: federated connectors are per person with per-tool approval;
  Copilot Studio tools pick "End user credentials" (default) or
  "Maker-provided credentials"; triggers run as the maker.
- Perplexity: Gmail and Calendar are the person's; Spaces have no connections
  of their own.

The exceptions (the Perplexity Agent API project, Copilot Studio environments,
n8n team projects) are containers of whoever builds, not of whoever uses.

The market also makes **who acts** explicit: the account of the person asking,
or a fixed account of the agent. Ravi had no such choice. The three modes
("Only when I ask", "The person asking", "Shared account") give it one, with
the safest as the default and the only mode until phase 3.

## Ravi already worked per person

The Worker lists, uses and revokes by person and never looked at the project.
Only the database (`project_id` NOT NULL, cascade on project delete) and the
"Stored in" label said project. That scope came from a May 2026 change
("two Gmail accounts, one per project") that has no WHY in the spec, deleted
the existing connections, and did not even prevent duplicates because the
Google account id was never stored. Reclassifying in place, keeping ids, costs
nothing: the vault AAD never included the project.

GitHub is different: its App installations feed project watches and require
project write access. They stay project installations, outside connectors.

## Two security holes this closes

1. **The operator's Gmail in someone else's turn.** In a contact turn, the OSS
   looked for the linked user's session and, when it found none, silently used
   the operator's session (contrary to the OSS cloud-auth spec, which forbids
   it). An agent answering a WhatsApp contact could read the owner's Gmail.
   The turn classes make the daemon refuse every turn that is not the owner,
   and the Worker refuses the same contexts as a second check.
2. **A connect link that attaches whoever opens it.** Start returned the raw
   Google URL. Anyone who opened a forwarded link attached their own Google
   account to the requester. The link is now a Console page that requires
   login, does nothing on GET (chat apps prefetch links), works once, expires
   in about 10 minutes, and is finished only by the same Console user who
   started it. Arcade checks the same thing for the same reason.

## Why the rest of the rules

- **Groups blocked for personal accounts.** What enters a shared session stays
  available to whoever asks later, without any tool call. The answer goes to
  the owner's DM instead, as Gemini does.
- **Writes start at Needs approval, even for the owner.** The agent reads
  untrusted content. An approval bound to the exact parameters, single use and
  short-lived, means a manipulated agent cannot send something the owner did
  not see.
- **Write-after-read always asks.** It is the defense against an email that
  tells the agent to forward the mailbox.
- **Read only and incremental scopes.** People should be able to connect
  without granting send, and add it later on the same account.
- **Reconnect only with the same account.** Swapping the account under
  existing users and routines would silently change who acts.
- **Google revoke only when nothing else uses the grant.** Google's revoke
  ends the whole grant of the Ravi client, i.e. every other connection of that
  account.
- **Routines run as someone explicit.** Every product runs routines as their
  creator; a routine created at someone else's request must not borrow the
  owner's account, and an expired token must stop the routine, not fall back.
- **Consent per agent for "The person asking".** The person trusts the
  operator of that installation and that agent, so the consent names both, and
  a past `ravi link` grants nothing by itself.
- **The Worker trusts the daemon.** It cannot prove who is speaking. Bounding
  the damage of a compromised installation to its grants, and offering
  "Revoke installation", is the honest control.
- **Member removal really revokes.** A transactional outbox, crypto-shred and
  the Google revoke rule end access even when the provider call fails.

## Sources

The approved study Doc (2026-10-10):
https://claude.ai/code/artifact/0ffec434-f627-48ca-a63c-26b5cb52b065
(126 claims about the products checked against official sources, plus a
reading of the Console, Worker and OSS code).
