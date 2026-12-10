---
id: sessions/clone
title: Session Clone
kind: capability
domain: sessions
capability: clone
tags:
  - sessions
  - chat-commands
  - channels
applies_to:
  - src/sessions/clone.ts
  - src/cli/commands/sessions.ts
  - src/channels/session-clone-provisioners.ts
  - src/channels/slack/session-clone-provisioner.ts
  - src/chat-commands/engine.ts
  - src/chat-commands/parse.ts
  - src/channels/slack/slash-command-handler.ts
owners:
  - ravi-dev
status: active
normative: true
---

# Session Clone

## Intent

A person copies the session they are in into a new chat with a name they choose: `ravi sessions clone <name>` or `/ravi clone <name>`. The new chat answers with the same agent, in a NEW session that starts from a bounded recap of the origin and then lives on its own. The origin session does not change.

## Commands

- `ravi sessions clone <name> [--session <origin>] [-n <count>] [--invite <ids>] [--execute] [--json]`: dry-run by default (exit 3 with the plan); `--execute` creates the chat, the session and delivers the seed.
- `/ravi clone <name>` (chat command): runs the same runner with `--execute`, inviting the person who typed it.

## Rules

- The core (`src/sessions/clone.ts`) MUST NOT name or import a channel. A channel takes part only through a `SessionCloneProvisioner` it registers; a session whose chat has none MUST be refused with `CLONE_CHANNEL_UNSUPPORTED` before any write.
- Every refusal the caller can fix (`CLONE_NAME_INVALID`, `CLONE_NAME_TAKEN`, `CLONE_ORIGIN_UNBOUND`, `CLONE_CHANNEL_UNSUPPORTED`) MUST happen before the chat is created.
- The name MUST match `^[a-z0-9][a-z0-9_-]{0,79}$` after trimming and lowercasing, and MUST NOT be the name of an existing session.
- The new session MUST run the origin's agent, in the origin agent's cwd, under a session key the router will use for an inbound message in the new chat (the provisioner computes it from the route it just wrote).
- What is copied MUST be what the caller can already read: the origin's recap (`sessions recap`: the last N user/assistant messages, N ≤ 40, each truncated, tools omitted, plus the goal). The CLI MUST refuse an origin the caller cannot access as not found.
- Copied text MUST be masked for credentials on a best-effort basis (`key=value` secrets, bearer and Basic headers, URL passwords, JWT, `rctx_`, Slack, GitHub, OpenAI, Stripe, AWS, OpenBao/Vault, Google, npm tokens, private keys).
- Everything that came from the origin (messages, its goal, its name) MUST pass through one fold: every line separator (LF, CR, VT, FF, NEL, LS, PS) becomes ` ⏎ `, control and direction-override characters are dropped, and the text cannot spell `CLONE_CONTEXT`. Messages and the goal MUST sit inside the fence; nothing copied may start a line a reader sees.
- The fence MUST be `CLONE_CONTEXT_<nonce>` with a random nonce per seed. A history over budget MUST be cut at whole lines.
- The seed MUST run with no authority, whoever asked: it is a `session.bootstrap` turn (`after_response`) whose caller context grants nothing and is a narrowed relay (`clone-seed` context, `src/sessions/clone-seed-turn.ts`). The runtime caps the turn at that empty ceiling and every automation sink sees it as held. The CLI's publisher MUST go through that builder.
- On Claude Code the seed turn MUST run at low effort (`CLONE_SEED_TURN_EFFORT`), whatever the session's effort; there each turn is a new query, so the next turn returns to the session's effort at no cost (other providers keep the session's effort: Grok respawns its transport on an effort change). The seed only reads the copied history and answers one short line. The runtime recognizes the seed by its caller context's kind (`clone-seed`, read from the registry), never by the prompt text; another `session.bootstrap` (a Slack thread's first turn) keeps the session's effort. On 05/12 the seed of `nba-console` ran at xhigh (max thinking on Claude) and thought for 2 min 24 s.
- `--invite` MUST be refused from a turn (`CLONE_INVITE_REQUIRES_OPERATOR`); only the operator's terminal names other people. `/ravi clone` invites only the verified person who asked.
- No grant of the origin chat is copied. The new chat starts with none, so a person turn there gets the minimum (#953) and the asker acts with their own grants.
- `/ravi clone` MUST ask the person for access to the origin session AND for the mutating capability `sessions clone` declares (read from the CLI metadata, as `close` and `stop` do); without that metadata, or with a non-mutating one, it MUST be refused.
- A failure after the chat exists MUST say so (chat id and session name) instead of looking like nothing happened.
- A seed that does not arrive MUST NOT be reported as a failed clone: the chat is routed and the session exists, so a message there lands in that session. It MUST be refused as `CLONE_SEED_NOT_DELIVERED`, carrying what exists (`stage: "session"`, chat id, session name, whether the invite failed) and what became of the seed: `unconfirmed` (an attempt may have queued it), `not_sent` (every attempt stopped before publishing) or `no_time` (the clone's time ran out before any attempt). On 10/12 a busy daemon timed out the prompt stream's setup check once and the clone said `CLONE_PROVISION_FAILED` ("could not clone"); the new channel received the person's first question, and its answer came ~10 min later, after the agent tried to recover the missing context through a gateway that was also timing out.
- `not_sent` MUST be claimed only when every attempt failed with the stream's typed timeout from a step before any publish of that call (`connect`, `infrastructure`). Anything else may have queued the seed and is `unconfirmed`: a lost ack, an error that does not say, an attempt still running at the deadline, and a `budget` timeout (the stream revalidates after a failed publish and publishes again, and that second cycle reports `budget` with `mayHaveRun: false` even when the first cycle published).
- When the seed is `unconfirmed` the person MUST read that delivery could not be confirmed and MUST NOT be told to paste the context.
- The CLI's seed publisher MUST give every attempt the same message id (`clone-seed:<session key>`), so a retry never queues the seed twice. It MUST retry only a prompt-stream timeout (`PROMPT_PUBLISH_TIMEOUT`), MUST NOT start an attempt after its deadline (also after a wait that woke late), and MUST stop waiting for an attempt still running at the deadline.
- The clone's budget (75 s) starts before provisioning. Provisioning MUST be cut at 30 s (the reply says the channel was not confirmed, never that nothing was created) and the seed's deadline is the earlier of 45 s after the session exists and the end of the budget, so the clone answers within its budget whatever Slack or the stream do. `sessions clone` MUST declare a remote wait (`remoteTimeoutMs`) of the budget plus 15 s (90 s), longer than the gateway's default 30 s.
- A clone that stops after creating the chat MUST say what exists: `stage: "chat"` (created, not routed: a message there gets no answer) or `stage: "route"` (routed, but the clone's session was not finished: the route could not be read back, or the session row could not be written). A reply MUST NOT send the person to create another channel when one exists.
- What a person reads for a clone that did not finish MUST be whole sentences in Portuguese with what happened, what exists and what to do, without internal codes or the core's message (which is for operators and is logged).

## Slack

Creating the chat and its route is part of `sessions clone`: a person with that capability gets a private channel routed to the origin's agent without holding `slack channels-create` (decided by the main session, 24/11).

The Slack provisioner creates a private channel through `slack channels-create --private --agent` (#867), using the origin's Slack account as the channel config, invites only Slack user ids, and refuses a channel it could not route to the agent.
