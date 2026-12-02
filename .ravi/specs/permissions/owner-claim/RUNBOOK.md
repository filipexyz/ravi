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
