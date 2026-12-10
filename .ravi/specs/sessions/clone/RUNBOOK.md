# Runbook: session clone

- Preview: `ravi sessions clone <name> --json` (exit 3, shows origin, agent and how many messages would be copied).
- Run: add `--execute`. In Slack: `/ravi clone <name>` (needs `/ravi` registered as a Slash Command in the Slack app).
- `CLONE_PROVISION_FAILED` without a chat: nothing was created; the person can try again.
- `CLONE_PROVISION_FAILED` with a chat (`stage: "chat"`, "created but not routed"): the channel exists without a route, so messages there get no answer. Do not create another channel: route this one with `ravi instances routes add <account> group:<channel id, lowercase> <agent> --channel slack` (the command `ravi slack channels-create` prints as `route.recovery`), then check with `ravi instances routes list`.
- `CLONE_PROVISION_FAILED` with `stage: "route"` ("its route is not visible to the router yet"): the route is written; the daemon picks it up on `ravi.config.changed` or its next refresh. A message there then lands in a new session of the agent, without the copied context.
- `CLONE_SEED_NOT_DELIVERED`: the chat and the session exist and are routed; only the copied context is missing (usually a busy daemon: look for `PROMPT_PUBLISH_TIMEOUT` and "Clone stopped" in the daemon log). Do not clone again (the name is taken). If the refusal says the context may still arrive, check the channel before pasting a summary there; otherwise paste what the new session needs.
- Invite failed: the person joins the channel by hand; nothing else is affected.
