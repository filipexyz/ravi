---
id: console/event-plane/relay-protocol
mode: runbook
---

# Relay Protocol Runbook

## Connection Debug

Record only safe identifiers and result codes, then inspect:

1. enrollment and relay credential expiry;
2. installation revocation, organization binding, and controller resource
   grants;
3. TLS/WebSocket handshake and negotiated protocol version;
4. heartbeat and last connection transition;
5. queue pressure, close reason, and reconnect delay.

Do not capture raw WebSocket frames from production customer traffic.

## Stream Debug

Inspect the normalized safe stream view:

```text
installationId
clientId
streamId
organizationId
protocolVersion
state
lastInboundSequence
lastOutboundSequence
lastAck
cursorAge
queueDepth
closeReason
```

If `initialize` never reached the local dispatcher, inspect controller grant,
organization authorization, compatibility, and backpressure before restarting
the installation.

## Replay Debug

1. identify last accepted sequence and cursor on each side;
2. verify the replay window has not expired;
3. verify the client/grant remains authorized;
4. replay with the original message ids;
5. confirm duplicates were suppressed;
6. reconcile durable Ravi Control operations and canonical local state if
   replay is unavailable.

## Overload

Throttle the narrowest client or installation first. Preserve fair service to
other streams. Close streams that ignore retry guidance, and surface a safe
overload result rather than retaining unbounded frames.

## Compatibility Incident

Hold rollout when a supported installation version enters a reconnect loop or
misinterprets a method. Preserve safe version/close metadata, restore the last
compatible protocol, and add a mixed-version regression before resuming.
