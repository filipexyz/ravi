# Runbook: session clone

- Preview: `ravi sessions clone <name> --json` (exit 3, shows origin, agent and how many messages would be copied).
- Run: add `--execute`. In Slack: `/ravi clone <name>` (needs `/ravi` registered as a Slash Command in the Slack app).
- `CLONE_PROVISION_FAILED`: the chat was not created, or was created but not routed (the message names it); check its route with `ravi instances routes list`.
- `CLONE_SEED_NOT_DELIVERED`: the chat and the session exist and answer; only the copied context is missing (usually a busy daemon: look for `PROMPT_PUBLISH_TIMEOUT` and "Clone stopped" in the daemon log). Do not clone again (the name is taken); paste the context the new session needs into the new chat.
- Invite failed: the person joins the channel by hand; nothing else is affected.
