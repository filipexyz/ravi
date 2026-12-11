# Why a one-time link

A credential request is a core feature, so it cannot exist only where Slack has
a modal. Outside Slack the agent had no safe path: `connections add` is CLI-only
on purpose (the value must never enter a turn), and the request command refused
every non-Slack turn. People then paste keys into chats, which is the least safe
place of all.

Three options were weighed for WhatsApp: deliver to the recipient's Slack or the
host terminal, a one-time Console link, or refuse. The operator chose the link:
it is the only one that reaches a person who has neither Slack nor the host.

The value is encrypted in the browser to a key the installation created for that
request, so the Console only ever stores an envelope it cannot open, and the
installation checks that the account that submitted is the recipient's own. The
link is sent only in a private conversation with the verified person of the turn,
which keeps it out of groups and away from people who did not ask.

The residual risks are written in the spec rather than hidden: a link that
arrives by chat can be imitated, and the page's JavaScript is served by the
Console, which is trusted to encrypt correctly.
