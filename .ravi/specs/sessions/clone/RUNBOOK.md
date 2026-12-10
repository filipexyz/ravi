# Runbook: session clone

- Preview: `ravi sessions clone <name> --json` (exit 3, shows origin, agent and how many messages would be copied).
- Run: add `--execute`. In Slack: `/ravi clone <name>` (needs `/ravi` registered as a Slash Command in the Slack app).
- `CLONE_PROVISION_FAILED`: the clone was not completed; when the message names a chat, that chat exists: check its route with `ravi instances routes list`.
- `seedDelivered: false` (Slack: "Não consegui confirmar que o resumo chegou; confira o canal."): the chat and the session exist; open the channel and do not clone again. The daemon log has the cause (`sessions:clone`, "Clone seed not confirmed"). The CLI exits 0 in this case: automation reads `clone.seedDelivered` from `--json`.
- `CLONE_PROVISION_FAILED` naming a chat ("was not created" or "could not confirm whether the session … was created"): check the chat's route with `ravi instances routes list` and whether the session exists with `ravi sessions info <name>` before cloning again.
- Invite failed: the person joins the channel by hand; nothing else is affected.
