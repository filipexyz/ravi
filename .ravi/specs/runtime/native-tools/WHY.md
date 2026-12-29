# Ravi Native Tools Rationale

## Why A Short Set

Until 28/12/2026 Codex advertised no Ravi tool (rule of May, commit ec977dcce) and Claude neither: the whole CLI is about a thousand commands, and advertising it fills the model's context. Model-initiated Ravi operations went through the shell.

The shell guard of December (#1397) then took the shell from people the agent answers without being the owner, and with it the only way their turns had to send a file or publish a Page. A short set of native tools gives those turns the operations they need without reopening the shell, and costs three tool definitions.

## Why Filter Per Turn

One session answers different people. A tool listed for the owner's turn must not stay visible in the next turn of someone who may not use it, and a call to it must be refused even if the model remembers the name. The list is read from the turn's own context record every time, and the call is checked twice: against the list, then by the host's authorization.
