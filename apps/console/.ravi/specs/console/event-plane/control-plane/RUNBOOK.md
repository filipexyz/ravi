---
id: console/event-plane/control-plane
mode: runbook
---

# Relay Control Plane Runbook

## Enroll An Installation

1. resolve the authenticated Ravi user/account;
2. create or verify the Ravi-owned installation;
3. verify challenge/proof and supported version;
4. issue a relay-scoped short-lived credential;
5. bind exactly one organization trust domain and verify current controller
   resource grants separately;
6. verify outbound connection and safe status projection;
7. audit issuance without secret material.

## Grant An Organization

1. resolve current user membership and requested installation;
2. compute the narrow capability set;
3. create an idempotent grant with policy version and issuer;
4. open a synthetic authorized stream;
5. prove an ungranted organization is denied;
6. audit both results.

## Pair A Client

1. create a short-lived single-use artifact;
2. require authenticated account/workspace confirmation;
3. bind the resulting client to the installation;
4. show safe client metadata in the device list;
5. prove pairing alone cannot open an unauthorized organization stream.

## Revoke

Choose the narrowest scope, persist desired revoked state first, reject new
admission, signal active stream/session closure, verify closure inside RTO, and
audit result. Escalate from client to grant to enrollment to installation only
when containment requires it.

## Reconcile

Run read-only plan before repair. Review drift, expected policy version,
affected organizations, and proposed closure/rotation. Apply through the
authenticated internal boundary and verify desired/observed convergence.

## Diagnose Presence

Use safe installation, enrollment, session, heartbeat, protocol, and close
metadata. Never expose raw sockets, credentials, arbitrary frame bodies, or
customer IP details in ordinary product diagnostics.
