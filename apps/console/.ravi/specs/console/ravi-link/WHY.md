---
id: console/ravi-link
mode: why
---

# Why Ravi Link Actor Bindings

Local Ravi knows a person as a contact with platform identities (a Slack user,
a WhatsApp number). Console knows a person as a user with organization
membership and connectors. Pages knows the viewer through a Console-signed
assertion. One person must be the same in all three, without anyone keeping a
manual mapping, so a workspace can show a person their own data and let Ravi
act as them.

v1 let the installation bind a contact to the Console user who ran
`ravi login`. That proves nothing about the person in the chat, and in a
shared channel it made every author act as the operator. The fix is a
possession and consent step: the installation may only ask, the link goes to
the author's DM, and the person approves it while signed in to Console. The
binding then names the approver, so the identity is proven by the person, not
asserted by the operator.

The join stays on Console because authorization, uniqueness, approval and
revoke are organization policy. The OSS daemon only resolves the message
author, delivers the DM, polls the request and caches the result.
