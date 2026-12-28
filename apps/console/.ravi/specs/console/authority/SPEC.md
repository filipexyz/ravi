---
id: console/authority
title: "Authority Document of an Installation"
kind: capability
domain: console
capability: authority
tags:
  - authorization
  - ravi-link
  - installations
  - signing
owners:
  - ravi-console
status: draft
normative: true
applies_to:
  - src/server/console/authority
  - src/app/api/cli/authority
  - deploy/standalone/prepare.py
---

# Authority Document of an Installation

## Why

Only a person who linked their channel identity to their Console account (`ravi link`) may make a Ravi installation
act, and what they may do is what their organization role says. The Console is the only source of identity and of
roles; the daemon only verifies. So the Console gives each installation one signed document with everything the daemon
needs to decide, and the daemon decides from it without asking the Console on every command.

The Console is a hard dependency of the daemon: no other service sits on this path (no CDN, queue or third-party
monitor), and it works the same on Vercel and on a standalone host.

## Document

The signed claims are `iss = ravi-console`, `aud = <installation id>`, `iat`, `exp` (one hour), `ver`, `epoch` and `doc`:

```json
{
  "typ": "ravi.authority",
  "v": 1,
  "installationId": "<uuid>",
  "organizationId": "<uuid>",
  "people": [{ "contactId": "...", "consoleUserId": "...", "platformIdentities": {}, "actions": ["ravi.exec"] }],
  "agents": [],
  "surfaces": []
}
```

- `people` is every active link of this installation (`ravi_actor_bindings`, status active) whose Console user is
  active and an active member of the installation's organization, with the `ravi.*` actions of their organization
  role, in catalog order. A linked member whose role holds no Ravi action is listed with `actions: []`; a contact that
  is not linked is absent. Sorted by `contactId`.
- `agents` (agent roles) and `surfaces` (modes and attendance operations) are part of the format and empty until the
  screens that write them exist.
- The JWS header is `{ alg: EdDSA, kid, typ: ravi-authority+jws }`.

## Rules

1. The document is rebuilt from the database on every read, so it always shows what is committed: a role change, a
   suspended or removed member, a revoked link or a revoked installation shows in the next read. No write path has to
   remember to refresh it.
2. `version` comes from `authority_document_version_seq` and moves only when the content hash changes. The same state
   keeps the version and the signed copy (same ETag).
3. Reading the facts and writing the document run in one transaction holding a per-installation advisory lock, so
   versions follow the order in which facts were read: a reader holding facts from before a change can never store them
   over a newer document.
4. A signed copy is reused while it has more than 45 minutes left; the next read after that signs a fresh one with the
   same version. A daemon polling every 30 seconds therefore never holds an expired document while the Console serves.
5. Who reads what. The installation credential reads the installation's full document. A `ravi login` session of the
   installation whose role holds `ravi.admin` (owner, admin) reads the full document too: today the links of
   `ravi link` belong to the login's installation, so that is how a daemon reads its own document. Any other `ravi login`
   session reads only its own user's entries: a document with `subject` set to that user, signed for that response,
   that a daemon must not use to decide anyone else's turn. The installation comes from the credential, never from the
   request. Before the daemon decides from the document, links move to the installation credential, so the daemon never
   depends on one person's session.
6. When the database is unavailable (a connection error, `isDatabaseUnavailable`; never on any other error), the
   installation credential may get the signed copy this process last served for its installation, exactly as it was
   signed, and only within 10 minutes of the process's last read from the database and before the copy's own expiry.
   A copy is never signed again with a new expiry, so `exp` always means "read from the database at most one hour
   before". Otherwise the request fails closed (503 `authority_unavailable`). A `ravi login` session never gets a copy.
   The process keeps only the newest document it served per installation (higher `epoch`, or the same `epoch` and a
   `version` at least as high), so two reads finishing out of order never leave an older copy.
7. `epoch` is raised by a restore from backup, so a daemon accepts a lower `ver` only together with a higher `epoch`.

## Keys

- `RAVI_AUTHORITY_SIGNING_KEY`: Ed25519, PKCS#8, base64 DER or PEM. `RAVI_AUTHORITY_SIGNING_KEY_NEXT`: published in
  the JWKS before a rotation. The key id is derived from the public key.
- No key: the document route answers 503 (`authority_not_configured`) and health is not ok. Nothing else depends on it.
- The standalone installer writes a fresh key into `secrets/console.env` (`authority_signing_key()`); it belongs in the
  backup with the database.

## Routes

- `GET /api/cli/authority/document`: `{ document, version, epoch, kid, expiresAt }`, `ETag`, `304` on `If-None-Match`.
- `GET /api/cli/authority/jwks`: the published public keys, cacheable for 5 minutes. With no key it answers 503
  `no-store`, so a key configured later is seen at once.
- `GET /api/cli/authority/health`: `{ ok, signing: { configured, kid, published }, database }`, 503 when not ok.

## Availability

The validity window (one hour since the last signature) is what covers a restart or an update of the Console. A daemon
that stops receiving the document warns its owner before it expires; after it expires the daemon has no authority and
only the host terminal acts. The standalone container restarts on failure; recovery of the database and of the key is
part of the backup.

## Checks

See [CHECKS.md](CHECKS.md).
