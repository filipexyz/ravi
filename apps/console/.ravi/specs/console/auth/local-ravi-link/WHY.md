---
id: console/auth/local-ravi-link
mode: why
---

# Local Ravi Link / WHY

## Why WorkOS For The Human Step

The user already signs into Console through WorkOS AuthKit. Reusing WorkOS CLI
Auth / device authorization keeps local `ravi login` aligned with the same
identity provider, organization membership model, enterprise SSO path, and MFA
policy.

## Why Exchange Into Ravi Credentials

WorkOS answers "who is this user and organization?". Ravi Console must answer
"can this local installation publish this artifact into this project right
now?".

Those are different decisions. Ravi-owned CLI credentials let Console revoke a
machine, rotate refresh tokens, scope access to projects, enforce publish policy,
and audit artifact writes without depending on browser sessions.

## Why Track Local Installations

A CLI session alone is too anonymous for security UX. A local installation gives
the user and the Console a durable object to inspect:

- which machine is linked;
- when it was first seen;
- when it last published or refreshed;
- what Ravi version it is running;
- whether it should be revoked.

The installation is not a trust anchor by itself. It is a management and audit
object tied to real authorization checks.

## Why Not Store WorkOS Tokens Locally As The Main Credential

Keeping WorkOS tokens as the primary operational credential would blur identity
bootstrap with Ravi product authorization. It also makes revoke, scope, project
permissions, and artifact publish auditing harder to model cleanly.

The CLI should exchange once, then operate with Ravi credentials whose lifecycle
is owned by Console.

## Why This Spec Is Private

This capability touches commercial hosting, artifact publication, private asset
security, future billing/quotas, and platform operations. The open-source repo
can know how the CLI talks to a Console-compatible endpoint, but the product
policy and server-side implementation belong in the private Console repo.
