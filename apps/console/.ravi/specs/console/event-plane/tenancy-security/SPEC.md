---
id: console/event-plane/tenancy-security
title: "Remote Control Tenancy And Security"
kind: feature
domain: console
capability: event-plane
feature: tenancy-security
tags:
  - tenancy
  - security
  - pairing
  - credentials
  - revocation
  - audit
owners:
  - ravi-console
status: draft
normative: true
---

# Remote Control Tenancy And Security

## Security Objective

Remote control must make a private Ravi installation reachable without turning
the installation, organization, or relay into a shared trust zone. Every hop
MUST apply explicit identity, scope, least privilege, bounded data, and
revocation.

## Trust Boundaries

```text
controller device/application
  -> Console user/account authentication
  -> controller client grant
  -> Console organization/action authorization
  -> relay routing boundary
  -> installation enrollment and session
  -> local Ravi remote-control origin policy
  -> local action approval/sandbox/tool boundary
```

Crossing one boundary MUST NOT bypass the next.

## Organization Isolation

- Every stream MUST resolve one Ravi organization id from server-owned state.
- Controller, installation, and payload-supplied organization ids are hints
  until matched against active grants and memberships.
- An installation belongs to exactly one organization trust domain. Moving it
  requires audited revoke and re-enrollment with a new organization binding.
- A project-scoped action MUST also resolve current project authorization.
- No default organization, first membership, local project name, subject
  prefix, or cached UI selection may authorize a stream.
- Cross-organization forwarding is denied by default and requires a separate
  product contract; the relay protocol itself provides no cross-org bridge.

## Credential Classes

At minimum, keep separate:

- user/account authentication;
- CLI access and refresh credentials;
- installation key/proof material;
- relay enrollment/connection credential;
- pairing artifact;
- controller client grant/credential;
- local channel/tool/provider credentials.

A credential MUST be accepted only by its intended audience and operation.
Tokens SHOULD be short-lived and bound to installation/client/account context
where supported. Long-lived private material MUST use approved local or cloud
secret custody, never product rows or logs.

## Pairing

Pairing MUST require:

- an authenticated account/workspace;
- an active target installation;
- a short expiry and single claim;
- high-entropy opaque material or QR representation;
- replay prevention;
- safe device metadata and explicit user confirmation;
- workspace policy and MFA/SSO requirements when applicable.

Pairing does not grant organization or action permission. Revoking a client
MUST prevent new streams and close/rescind resumable access inside the declared
RTO.

## Dual Authorization

For a sensitive action, the effective permission is the intersection of:

```text
Console user/client permission
AND Ravi Control organization/project/resource policy
AND installation organization binding
AND relay method policy
AND local Ravi policy/sandbox
AND explicit approval when required
```

The relay MUST NOT downgrade local approval policy. Local Ravi MUST NOT assume a
message is authorized merely because it arrived through the relay.

## Method And Data Policy

- Methods MUST be typed and classified by sensitivity.
- Raw network tunneling and arbitrary unaudited shell forwarding are forbidden.
- Payload schemas, size, chunking, and rate limits are enforced before local
  dispatch.
- Sensitive fields MUST be minimized or represented by authorized references.
- File/blob transfer SHOULD use Ravi Artifacts or a purpose-built authorized
  channel rather than large relay frames.
- Command output, prompts, tool arguments, screenshots, and local files are
  customer payloads and MUST follow access, retention, and redaction policy.

TLS is mandatory. Application-level end-to-end encryption is optional future
work and MUST NOT be claimed until implemented and reviewed.

## Revocation Hierarchy

The system MUST support independent revocation of:

- one stream;
- one controller client;
- one installation organization binding;
- one relay enrollment/session;
- the complete installation;
- the underlying user or organization membership.

New admission MUST observe revocation immediately from canonical policy.
Existing affected streams MUST close inside a measured RTO. Reconnect and
cursor replay MUST re-check revocation.

## Abuse And Resource Containment

Limits MUST exist per account, organization, installation, client, connection,
stream, method class, payload bytes, and time window where applicable. A noisy
client or installation MUST NOT exhaust the relay or starve other tenants.

Repeated auth failures, pairing claims, reconnect storms, protocol violations,
and denied sensitive actions MUST feed safe abuse signals and bounded
containment.

## Audit

Audit records SHOULD include actor, account, organization, installation,
client, stream/request/action id, method class, policy version, result code,
reason, timestamp, and safe origin metadata.

Audit MUST NOT contain tokens, pairing secrets, private keys, raw prompts,
arbitrary payloads, file content, command output, or unredacted tool arguments.

## Managed And Local Runtimes

Managed runtimes use the same installation, grant, client, protocol, and audit
model. Provider placement does not grant additional relay privilege. Local
Linked and managed installations differ in operations, not in tenant
authorization.
