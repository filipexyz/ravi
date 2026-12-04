# Runbook

- Fresh installation, operator at the host: `ravi owner claim --execute`, give
  the code to the future owner, they send it to the bot in a direct message.
- A person who already holds admin, in a chat: ask the bot for an owner code;
  the agent runs `ravi owner claim --execute` in that person's own turn and the
  code works only for them. They send it in a direct message.
- "Esse código não confere": wrong code; five wrong guesses lock it, issue a new one.
- "Não reconheci quem você é neste canal": the sender is not linked to a contact;
  check `ravi contacts` and retry.
- Audit: `ravi events replay --subject 'ravi.audit.owner_claim' --since 1d --json`.
- "This installation has no owner" (boot log, `ravi doctor`): no contact holds `permission-owner`. At the host
  terminal run `ravi owner claim --execute`, give the code to the future owner and have them send it to the bot in a
  direct message. The grace period (default 14 days, `permissions.no_owner.grace_days`) is only a clock for now:
  nothing closes the DM yet.
- The code is read at the channel before the DM policy, the route and the owner guard, so it works even on a line
  with DMs `closed` or `pairing`, or with no route for the sender. If the bot does not answer a correct code:
  check that the message is only the code in a direct message and that a code is live (`ravi owner claim --execute` issues one; without `--execute` it only prints the plan).
- Closing the DM of an installation with no owner is OFF by default. To turn it on (the owner or the operator at the
  host terminal): `ravi settings set permissions.no_owner.close_dm on`; to turn it off, `ravi settings delete
  permissions.no_owner.close_dm`. With it on and the grace period over, a DM to the operator's agent session is held for
  review (`NO_OWNER` in the guard result and the log, `dm_no_owner_closed` in `route.rejected`) and `ravi doctor` fails with
  `permissions.owner_presence`. The way back is a code: `ravi owner claim --execute` at the host terminal issues it (a
  chat cannot), and sending it to the bot in a DM claims ownership. Senders held meanwhile stay pending with nobody to
  review them until a claim; they get no reply.

