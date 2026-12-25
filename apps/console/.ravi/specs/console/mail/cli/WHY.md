# Why

Agents and local Ravi sessions need to operate email without relying only on the
Console UI. Artifacts already have a local/cloud workflow; mail should follow
the same principle: local CLI for agent ergonomics, cloud control plane for auth,
storage, policy, billing, and provider adapters.

The open-source boundary matters. Ravi Mail is a commercial cloud capability,
but the generic CLI can still expose a clean Ravi-native command surface without
encoding provider or billing internals.
