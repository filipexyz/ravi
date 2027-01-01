---
id: console/event-plane/tenancy-security
mode: why
---

# Why

## Why Layered Authorization

Console understands organization policy; local Ravi understands the actual
machine, credentials, sandbox, and user-presence constraints. Requiring both
prevents a compromised cloud client from silently overriding local policy and
prevents a compromised installation from claiming cloud authorization.

## Why One Organization Per Stream

Users and installations may participate in several organizations. Binding each
stream to one organization avoids ambient multi-tenant context and makes
permissions, audit, billing, retention, and revocation deterministic.

## Why Separate Pairing From Permission

Pairing proves that a controller device may reach an installation. It does not
prove that its current user may access every organization, project, or action.
Keeping these separate allows narrow revocation and current membership checks.

## Why No Raw Tunnel

A generic tunnel would inherit the full attack surface of every local protocol
and make cloud-side method policy ineffective. A typed application protocol
reduces authority and keeps security review bounded.

## Why Relay Visibility Is A Real Boundary

TLS protects endpoints from the network, not from the relay service itself. The
product must classify relay payloads as customer data and avoid claiming
end-to-end secrecy until application encryption exists.
