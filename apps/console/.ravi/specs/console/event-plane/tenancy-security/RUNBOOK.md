---
id: console/event-plane/tenancy-security
mode: runbook
---

# Remote Control Security Runbook

## Access Denial

Resolve account, membership, installation, organization binding, controller
grant, stream organization, project permission, method scope, relay policy, and
local policy in that order. Return a safe reason code; keep detailed policy
evaluation in authorized operator diagnostics.

Do not repair denial by broadening a token or selecting a fallback organization.

## Revoke A Client

1. persist revoked state;
2. reject new streams and pairing reuse;
3. close active streams for that client;
4. invalidate resumable cursor access as required;
5. verify unrelated clients still work;
6. audit actor, reason, scope, and measured closure time.

## Revoke An Organization Grant

Close only streams bound to that installation/organization pair. Preserve
unrelated controller/resource grants and CLI credential profiles. Re-evaluate project
and action authorization before any resumed work.

## Credential Exposure

Revoke first. Rotate the affected credential class without rotating unrelated
classes unless compromise scope is uncertain. Search logs and telemetry for
secret leakage using hashes/fingerprints, never by redisplaying the secret.

## Cross-Organization Incident

1. stop affected streams and grants;
2. preserve safe routing, policy, sequence, cursor, and audit evidence;
3. identify organizations, actors, methods, and time range;
4. avoid copying customer payloads into the incident record;
5. rotate affected credentials;
6. add a two-org isolation regression;
7. invalidate readiness and canary status.

## Abuse

Throttle the narrowest client/installation first, then suspend pairing or
enrollment if violations continue. Preserve fair service and safe evidence.
