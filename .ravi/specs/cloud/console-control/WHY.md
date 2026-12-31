# Why

Luís (30/12/2026): the Console needs total control of connected Ravis when the installation enables it, using the
gateway that already exists, and Ravi without a Console must stay complete.

- The Console as a client, not an authority: an owner-issued, revocable gateway credential keeps the decision on the
  installation; revoking it turns control off without any Console cooperation.
- The key stays local because a Console database leak must not hand out control of every installation.
- An allowlist per command, not a denylist: a review of the first version found that a denylist let `tools invoke`
  run any refused command, let `context credentials list` return the operator's keys, and missed `agents permissions`.
  A closed list fails closed for every new command until someone classifies it.
- Outbound polling because the gateway listens only locally and installations sit behind NAT.
- Commands that make an agent act are refused too: an agent turn runs with the agent's own powers, and a scheduled one
  outlives `off`. With the `bootstrap` identity a relayed prompt even counted as the owner's own (security review of the
  first version), so the credential has an identity of its own.
- The allowlist is enforced in the shared command authorization as well as in the relay, so the key on disk is no
  stronger than the Console.
- Read-only first: each review round found another write that woke an agent or kept power after `off` (task comments,
  workflow task creation, bases with triggers, messages in routed chats). The fix belongs in the core: every effect the
  Console starts runs as the Console member, with that member's power. Until then the Console only reads.
- A short list chosen by hand, not a classification of every command: a third review found reads that write (`inbox
  read`, Prox defaults), read host files (skills, specs, transcripts), return environment values or invite codes, or
  publish an audit that a trigger can act on. Labels could not prove a read safe; only a test per command can, so the
  list holds only what is tested.
