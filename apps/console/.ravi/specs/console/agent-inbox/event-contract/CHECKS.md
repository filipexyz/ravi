---
id: console/agent-inbox/event-contract
mode: checks
---

# Event Contract Checks

- `eventType` is Ravi-owned and dotted.
- `category` is one of the approved tokens.
- `severity` is one of the approved values.
- `sensitivity` is explicit.
- `dedupeKey` is deterministic and unique per organization.
- Top-level trigger fields are present.
- No raw tokens, cookies, secrets, signed URLs, raw email body, raw MIME, or
  decrypted attachment content are present.
- Provider-native event names are provenance, not primary routing identity.
- The event publishes only to `ravi.console.inbox.item` in v1.
- `mail.message.received` payloads contain ids/routing metadata only unless
  Mail policy explicitly allows a preview.
- Tests cover source-to-inbox mapping and redaction.
- `watch.console.bug.status` is a Ravi-owned watch event. Payload is the
  minimal follow document only (no `triage_json`, dossier, or secrets).
- `bases.*` payloads carry ids, counts, and versions only; approval items add
  the state (never the note) and agent items add `inputsHash`. A filtered
  subscription's items append `:<subscriptionId>` to the dedupe key and carry
  `subscriptionId`; the Console decides the filter, never the OSS runner.
