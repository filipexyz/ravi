# Runbook: session clone

- Preview: `ravi sessions clone <name> --json` (exit 3, shows origin, agent and how many messages would be copied).
- Run: add `--execute`. In Slack: `/ravi clone <name>` (needs `/ravi` registered as a Slash Command in the Slack app).
- `CLONE_PROVISION_FAILED` without a chat: the channel was not created, or its creation was not confirmed within 30 s (the message says so). Check Slack for a channel with that name before trying again.
- `CLONE_PROVISION_FAILED` with `stage: "chat"` ("created but not routed"): the channel exists without a route, so messages there get no answer. Do not create another channel: route this one with `ravi instances routes add <account> group:<channel id, lowercase> <agent> --channel slack` (the command `ravi slack channels-create` prints as `route.recovery`), then check with `ravi instances routes list`.
- `CLONE_PROVISION_FAILED` with `stage: "route"`: the route is written but the clone's session was not finished (the route could not be read back, or the session row could not be written). Check the route with `ravi instances routes list`; a message there lands in a new session of the agent, without the copied context.
- `CLONE_SEED_NOT_DELIVERED`: the chat and the session exist and are routed. With `seed: "unconfirmed"` the context may still arrive: check the channel before pasting anything. With `not_sent` (the stream's connection or setup check did not answer in time; look for `PROMPT_PUBLISH_TIMEOUT` and "Clone stopped" in the daemon log) or `no_time` (the clone's time ran out before sending), paste what the new session needs. Do not clone again (the name is taken).
- Invite failed: the channel is private; a member of it (or a workspace admin) invites the person. Nothing else is affected.
