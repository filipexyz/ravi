# Connectors agent-first CLI contract / WHY

A connector is stored third-party authority: revoking one deletes the OAuth
tokens minted at the provider. That is the exact shape of mistake the write
brake exists for — one wrong id in an agent loop and Gmail/Calendar stop
working for every consumer of that connector. So `revoke` got the brake, and
the pre-existing `--yes` confirmation was kept as the documented equivalent
instead of being renamed: existing scripts that pass `--yes` keep working, and
the agent-facing contract gains the standard `--execute` polarity with an
inspectable plan.

`connect` deliberately did NOT get the brake. It opens a browser on a Console
page that only the Console user who started it can continue, sends that
person to the provider's consent page, and polls until the link expires (10
minutes). The human consent screen IS the brake; an exit-3 dry-run in front of
it would only teach agents to always pass `--execute` on an op that cannot
silently write anything. Starting through the Console instead of Link closes
the old hole where whoever opened the raw provider URL attached their own
account to the requester.

The other design decision is about not-found envelopes: connectors live in
Console/Link, not in a local table. Cheap local suggestions do not exist, and
fabricating them would mean an extra remote list call inside every error path.
The domain therefore keeps the legacy CloudAuthError funnel for remote errors
— with the one correction that matters: a `ContractError` from the brake is
rethrown before `cloudAuthErrorFromUnknown`, because the funnel used to
flatten it into `SERVER_UNAVAILABLE` exit 5 and silently destroy the exit-3
semantics for agent callers.

## Personal connections

Connections used to hang off a Console project, and any connector call used
whichever Console session the machine had. That made the operator's Gmail
available to anyone who could talk to the agent: a contact in a group, a
stranger in a direct chat, another agent relaying a request, or a trigger fed
by outside events. A connection is now one person's own account, and the
default use is "Only when I ask": the owner's terminal, the owner's own direct
chat (once `ravi link` proved who they are), and routines the owner owns.

The check lives in the OSS CLI because only the local runtime knows who is
speaking in a turn. It runs before any remote call, fails closed when the turn
cannot be classified, and never borrows another stored session, because a
fallback to "the session we have" is exactly the hole it closes. The Worker
repeats the essential part from `X-Ravi-Exec-Context` (group and speaker), so
an old or modified CLI cannot skip it for exec. Groups are refused even for
the owner: a reply in a group is read by everyone in it, so the agent moves
the conversation to the owner's direct chat instead.

The block is exit 3, not 1, because nothing failed: the policy said no. The
error tells the agent what to say, in English and Portuguese, so the person
gets a clear sentence instead of a stack of codes. Cron jobs record who
created them so a routine runs with its creator's rights, not the operator's.
Legacy jobs (no owner) keep running as the operator so existing routines keep
working; before owners existed a contact could also have had an agent
schedule one, so this is a policy choice, not a fact about who wrote them.

"No runtime context" is only the terminal when nothing else says otherwise.
PM2 strips the runtime env from the daemon, so the commands it spawns for
shell crons, shell triggers and background jobs used to look exactly like the
operator typing. The daemon now marks each of them with the automation it runs
for, after the job's own env file so the job cannot remove the mark there.
The same reasoning ties the operator relay to its origin: `ravi sessions send`
and `ask` from the terminal are the operator speaking, but a session-goal wake
or any other producer that happens to have no caller is not.

A child key can outlive the context that issued it: a revoke without cascade
leaves an ordinary child live
(`src/sdk/gateway/context-reads-transport.test.ts`, "keeps answering an
ordinary child whose parent was revoked without cascade, until the child
itself is revoked"), and a child issued during the owner's turn could
otherwise keep speaking as the owner after the session moved on to someone
else. So every context on the lineage walk must still be live.

A routine that answers into a chat is allowed only when Ravi knows that chat
is the owner's own linked direct chat, from the `chats` table and the contact
binding; anything less certain is treated as a group.

## Approvals

Writes ask the owner first by default because a write made on someone's own
account (an email to a real person) cannot be taken back, and an agent may be
steered by what it just read. The Worker decides when an approval is needed;
the CLI only makes the loop work for both kinds of caller. At the operator's
own terminal the person who must approve is sitting there, so the command
opens the page and waits, exactly like `ravi login`. An agent cannot wait for
a human for ten minutes inside one tool call, so it gets exit 3 with the link
to send the owner privately and the `--approval <id>` to re-run with; the
re-run must be the same command, because the approval covers that exact
action and nothing else.

The approval page is rebuilt from the Console of the active login instead of
trusting the link in the Worker answer, so a tampered or misconfigured answer
cannot send the owner to another site. The detail is called `approvalLink`,
not `approvalUrl`, because the public sanitizer cuts any `*url` value to its
origin, and an agent would then send the owner a bare domain.

`gmail send` has a gateway route although it sends real email. Every agent
turn reaches the CLI only through the host gateway, so a CLI-only send would
leave agents with a 404 instead of the approval answer, and the approval loop
would exist only for the operator's terminal. The send stays safe there: it
keeps its `--execute` brake, the turn classification still runs, and the
Worker still asks the owner before a write. The relay keeps the approval id,
page, expiry and re-run flag, each checked against the shape the daemon
builds, because an agent that has to scrape them from the message would get
the id or the link wrong. A step-up is different: it needs the person at a
browser and a code typed back, so a runtime turn never answers one.

Remote codes the person can act on (denied, blocked tool, connector turned
off, read only) get local copy with the line to say, for the same reason as
the turn blocks: the agent should tell the owner what happened and what they
can change, not relay a code.

## Agent modes

Some agents answer other people: a team assistant, a support agent. For them
"Only when I ask" refuses everyone, and the only way around it would be to
let them use the operator's own Gmail, which is the hole the turn
classification closed. The two other modes give such agents an account that
is not the operator's: the person asking's own (they allow the agent once,
in the Console, signed in as themselves), or an organization account an admin
chose to share. The CLI does not pick that account: it sends Link the
executing agent and, for a contact, only the contact id, and the Worker finds
the person from its own `ravi link` binding. Sending the cached Console user
id there would let a tampered or stale cache act as another member, so agent
exec never carries it.

Only the operator changes a mode, and expanding one is braked, because a mode
decides whose account other people's requests reach. A contact asking the
agent to switch its mode must get the same refusal as a contact asking to use
the owner's Gmail. Going back to `owner` only narrows it, so it applies at
once. The mode lives in the settings table, but `settings set` and
`settings delete` refuse it so that the brake and the operator check cannot
be skipped through a generic command. Deleting an agent deletes its modes:
the Worker's grants are keyed by agent id, so a new agent with the same id
would otherwise inherit the old one's mode, and every consent people gave the
old agent, without anyone running the braked command for it.

The owner's own requests keep the owner's connection in every mode: the
owner asking from their own chat expects their own mailbox, and a "summarize
my inbox" cron expects the owner's inbox, not the organization's. Their
routines also post nowhere (`automation`), which a shared grant cannot list,
so sending them to the shared account would only make them fail. `--shared`
is the explicit way to use the shared account from the owner's turn, and only
in a chat, the only place a grant covers; without it the answer would change
under the owner the day an admin shares an account.
Groups never get a personal account, in any mode, because everyone in the
group would read the answer; a shared account is the only one that can serve
a group, and only when the admin shared it for groups.

`person-asking` also needs the direct chat to have a session of its own. A
session keeps a transcript, and with `dmScope: main`, a route that sends
several chats to one session, or another person's chat attached, the next
person in that session can ask "what did you just read?" and get the first
person's mail. The person consented to the agent using their Gmail for them,
not for everyone who shares its transcript. The check is structural (the
session key, routes by name, attached chats) because those decide who will
write in that session, not only who has so far.

The lines for the person asking go to the same chat, not "to the owner
privately": in `person-asking` the turn is always that person's direct chat,
and the account is theirs. The not-linked line names no command: the person
is not the operator, so the agent offers the private link and runs `ravi
link` itself. The consent page is rebuilt from the Console of
the active login for the same reason as the approval page, and is called
`consentLink` because the sanitizer cuts `*url` values. A connection missing
for the person asking exits 3, not 1: it is the person's step to take, like
consent, and the agent must stop and tell them, not treat it as its own
failure.
