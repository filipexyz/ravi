---
id: console/mail/encryption
title: "Ravi Mail Encryption"
kind: feature
domain: console
capability: mail
feature: encryption
tags:
  - mail
  - encryption
  - privacy
  - kms
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Mail Encryption

## Intent

Ravi Mail Encryption defines how email content is protected so Ravi can operate
agent mailboxes without storing readable customer email.

The security goal is:

- no plaintext email content in durable storage;
- no plaintext email content in logs;
- decrypt only inside an authorized runtime operation;
- keys scoped tightly enough to isolate organizations, projects, mailboxes, and
  agents;
- future support for enterprise customer-managed keys.

## Threat Model

This spec protects against:

- database read access by operators or compromised services;
- object storage browser/API access;
- accidental logging of sensitive email content;
- cross-tenant reads caused by bugs;
- provider adapter details leaking to product surfaces;
- stale agent access assignments continuing to decrypt mail after revocation.

This spec does not claim that SMTP providers never see plaintext in transit.
External email delivery requires plaintext MIME to be handed to a sending
provider and recipient mail systems. Ravi controls storage, access, policy,
audit, and internal processing.

## Envelope Encryption

Ravi Mail MUST use envelope encryption for persisted email payloads.

Default key hierarchy:

```text
root/mail KMS key
  -> organization KEK
    -> project KEK optional
      -> mailbox DEK
        -> message CEK
          -> encrypted raw MIME
          -> encrypted parsed body
          -> encrypted subject
          -> encrypted sensitive headers
          -> encrypted attachments
```

Definitions:

- KEK: key-encryption key, used to wrap lower-level keys.
- DEK: data-encryption key for a mailbox or resource group.
- CEK: content-encryption key for a single message payload or attachment.

Each message SHOULD get a unique CEK. Each attachment SHOULD get a unique CEK
unless it is encrypted as part of the raw MIME blob only.

CEKs MUST be randomly generated with a CSPRNG and never derived from user input,
email addresses, message ids, or provider ids.

Wrapped keys MAY be persisted. Plaintext keys MUST NOT be persisted.

## Key Management Posture

The initial product posture is Ravi-managed keys.

Bring-your-own-key and customer-managed-key flows MUST NOT be required for v1.
They MAY be introduced later for enterprise customers, but the first enterprise
offering is operated by Ravi.

KMS means Key Management Service. In this spec, KMS refers to a system that can
protect key-encryption material and support operational controls such as access
control, rotation, audit, and separation from application data.

Cloudflare Secrets Store is the first preferred key-material home because the
initial stack is Cloudflare-centric. It is currently a secrets-management
service, not a full replacement for every KMS primitive. Therefore the initial
design SHOULD use Cloudflare Secrets Store to hold Ravi root wrapping secrets or
environment-specific master material, while Ravi implements application-level
envelope encryption, wrapped key records, key versions, policy checks, and audit
in its own domain model.

If Cloudflare later exposes stronger native KMS/envelope-encryption primitives,
Ravi MAY replace the internal wrapping implementation without changing the
mailbox/message encryption contract.

## Algorithms

Payload encryption SHOULD use an authenticated encryption mode.

Default algorithm:

- `AES-256-GCM`;
- random 96-bit nonce per encryption operation;
- 128-bit authentication tag;
- additional authenticated data (AAD) binding the ciphertext to Ravi ids.

AAD SHOULD include:

- organization id;
- project id when present;
- mailbox id;
- message id or attachment id;
- payload kind;
- key version;
- schema version.

If the platform runtime makes another authenticated encryption algorithm safer
or more portable, such as `XChaCha20-Poly1305`, the spec MAY be revised before
implementation. The implementation MUST NOT use unauthenticated encryption.

## Cipher References

Encrypted fields SHOULD be referenced by a `cipher_ref` object:

```json
{
  "schemaVersion": 1,
  "ciphertextRef": "object://...",
  "algorithm": "AES-256-GCM",
  "nonce": "base64url",
  "tag": "base64url",
  "wrappedKeyRef": "mail_key_wraps/...",
  "aadHash": "sha256",
  "keyVersion": 1,
  "createdAt": "2026-05-11T00:00:00.000Z"
}
```

Small encrypted fields MAY store ciphertext inline if this improves query
simplicity, but subjects and bodies SHOULD use object references or dedicated
ciphertext columns that are never used in logs or UI without decrypt.

## What Stays In Cleartext

Only minimum routing and indexing metadata MAY stay in cleartext:

- organization id;
- project id;
- mailbox id;
- direction;
- status;
- timestamps;
- size;
- content type;
- stable hashes for exact matching;
- coarse provider adapter label;
- non-sensitive delivery state.

Email addresses SHOULD be stored as normalized hashes for correlation and exact
matching. Displayable email addresses are sensitive and SHOULD be encrypted
unless the address is a Ravi-owned mailbox address.

Message participant summaries MUST follow the same rule. The durable metadata
may store `from_hash` and `to_hashes_json` in cleartext, but displayable
participants such as `from`, `to`, `cc`, `bcc`, `reply-to`, and internet
message ids MUST live in an encrypted `address_summary` payload. Message list
or show surfaces MAY decrypt that payload only when the caller explicitly asks
for address metadata and passes the normal mailbox read policy.

Subject MUST be encrypted. A normalized subject hash MAY be stored to support
threading and duplicate detection.

Headers MUST be treated as sensitive by default. Allowlisting individual
headers for cleartext MUST be a reviewed exception.

## Retention And Size Boundaries

Retention MUST be configurable by organization or mailbox, but v1 SHOULD ship
with a default retention window so storage growth is bounded before billing
enforcement is mature.

The v1 default retention window MUST be 130 days.

Lower tiers MAY use shorter retention later. Higher tiers and enterprise MAY
configure longer retention when billing, storage usage, and deletion controls
are ready.

Messages and attachments MUST have maximum accepted sizes even when the provider
allows larger payloads. Size policy MUST be checked before expensive parsing or
agent notification.

Message and attachment limits MUST be configured in Ravi policy, not hardcoded
directly to provider limits.

Attachments SHOULD be stored encrypted in v1, but a full malware/safety scanner
is deferred. Until a scanner exists, attachments MUST be marked with a safety
state such as `unscanned` or `unknown`, and agents/tools MUST treat them as
potentially unsafe.

## Decrypt Authorization

Decrypt requires current policy authorization.

Allowed decrypt subjects:

- a user viewing a mailbox they are authorized to operate;
- an agent with active mailbox access through Ravi's agent/project permission
  service;
- a parser/classifier job bound to the owning organization/mailbox;
- an outbound send job for a message composed through policy.

Every decrypt MUST emit an audit event with:

- actor;
- organization id;
- project id when present;
- mailbox id;
- message id or attachment id;
- operation;
- reason;
- request id;
- timestamp.

Decrypt responses MUST be scoped to the exact requested payload. Bulk decrypt
MUST be forbidden unless a dedicated export policy is approved.

## Key Rotation And Revocation

Keys MUST be versioned.

The first implementation MAY rotate by creating new key versions for new
messages only. Re-encryption of historical messages MAY be asynchronous.

Revoking an agent's access MUST immediately prevent new decrypt operations for
that agent. Revocation does not need to re-encrypt existing mail synchronously if
policy checks block decrypt.

Deleting or disabling a mailbox MUST disable decrypt operations before storage
cleanup begins.

## Provider Storage

Provider-managed at-rest encryption, such as object-storage encryption, is a
secondary control only. It MUST NOT replace application-level encryption.

If object storage supports customer-provided keys, Ravi MAY use it as an
additional defense, but the primary security boundary remains Ravi application
encryption and policy.

## Acceptance Criteria

- Raw MIME is encrypted before object storage.
- Parsed body is encrypted before database/object storage.
- Subject and sensitive headers are encrypted.
- Attachments are encrypted independently or as part of encrypted MIME plus
  encrypted attachment extraction.
- Plaintext keys are never persisted.
- Every decrypt is policy-gated and audited.
- Cross-organization key reuse is forbidden.
- V1 uses Ravi-managed keys; BYOK/customer-managed keys are deferred.
- Cloudflare Secrets Store may hold root wrapping material, but application
  envelope encryption remains Ravi-owned.
- Provider at-rest encryption is treated as defense-in-depth, not the main
  privacy guarantee.
