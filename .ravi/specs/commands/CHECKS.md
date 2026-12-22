---
id: commands
title: "Ravi Commands Checks"
kind: domain
domain: commands
status: draft
normative: false
---

# Ravi Commands Checks

## Unit Coverage

- Parser accepts `#abc`, `#abc-123`, mixed-case input, and trailing arguments.
- Parser rejects empty names, underscores, slashes, dots, colons, spaces inside the name, leading hyphen, and names longer than 64 chars.
- Parser only treats the first non-whitespace token as a command.
- Resolver loads `$RAVI_HOME/commands/*.md`.
- Resolver loads `<agent.cwd>/.ravi/commands/*.md`.
- Resolver reports duplicate ids within the same scope.
- Resolver reports shadowed global commands when an agent command has the same id.
- Renderer substitutes `$ARGUMENTS`, `$ARGUMENTS[0]`, `$0`, and named placeholders.
- Renderer appends `ARGUMENTS: ...` when arguments exist and no placeholder is present.
- Unsupported frontmatter cannot affect tool permissions, model, effort, thinking, hooks, or shell behavior.

## Integration Coverage

- Channel message `#command args` dispatches one composed prompt to the resolved session.
- CLI/session message `#command args` follows the same path as channel messages.
- `ravi commands run <name> -- <args>` returns the composed prompt preview and does not dispatch to a session.
- Unknown command passes through as ordinary chat without command expansion.
- The step is the core's, shared: WhatsApp and Slack call `src/commands/inbound.ts` after the route and the sender are resolved, and neither carries a copy (`bun test src/commands/inbound.test.ts src/channels/whatsapp/semantics/inbound-dispatch.test.ts src/channels/slack/agent-command-invocation.test.ts`).
- On Slack, a message of a bot or an agent is never an invocation (proved by the Slack adapter's tests); on WhatsApp agents do not trigger commands by themselves (the base rule). A quoted line and a `#word` that does not start the message are never an invocation. On Slack, the start is the start of the body after any recognized delivery prefix. Thus `>> #resumo a` invokes the command; `olha isso #resumo a` and a quoted line do not.
- Slack's `/ravi <name> [text]` is the message `#<name> [text]` from the same person: same prompt, metadata and trace; a name that is not a command of the agent opens no turn and is said only to that person.
- Invalid command name fails before provider handoff, in every channel except where its own spec says otherwise (Slack: a `#word` that cannot be a command name is ordinary text, spec `channels/slack/commands`).
- Disabled command fails before provider handoff.
- Editing a command file changes subsequent invocations without daemon restart.
- Session trace records command id, scope, source path, original text, rendered prompt hash, and argument string.
- Durable user message stores the composed prompt or enough metadata to reconstruct the composed prompt.

## Suggested Commands

```bash
ravi commands validate --json
ravi commands list --agent dev --json
ravi commands show review-pr --agent dev --json
bun test src/commands
bun test src/runtime/session-dispatcher.test.ts src/runtime/session-trace.test.ts
bun run typecheck
bun run build
```
