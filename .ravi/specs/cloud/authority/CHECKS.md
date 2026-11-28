---
id: cloud/authority
title: Console Authority Document Checks
kind: checks
domain: cloud
capability: authority
status: draft
normative: false
owners:
  - ravi-dev
---

# Console Authority Document Checks

## Verification (`authority-document.test.ts`)

- A document signed like the Console verifies; another installation (in `aud` or in the content), a forged signature,
  an unpublished key, a wrong `typ` or issuer, an expired document and one valid for more than an hour are refused.
- A document with `subject` is refused as `subject_document`.
- Unknown fields in the content or in a person are refused; `ver` and `epoch` must be positive integers.
- `compareWithHeld`: a higher version or epoch replaces; a lower version only with a higher epoch; the same version
  with other content is `version_reused`; a re-signature replaces only with a later expiry.

## Reader (`authority-reader.test.ts`)

- The document read sends the session's token and `If-None-Match`, and never `x-ravi-actor-contact`.
- An older version after a newer one is refused and the newer one stays; a per-person document leaves nothing kept.
- After a restart the copy on disk keeps the version floor even once expired; a copy that does not verify is ignored.
- An expired token is refreshed once; a `ravi login` to another account during the refresh is never overwritten.
- A rotated key is fetched again once; failures back off from 30 seconds to five minutes and keep what is held.
- A login to another installation drops what was held.
- A document that expires while it is being read is refused. Expiry is checked again after the signature check, right before
  the document is kept.
- A failed write to disk fails the read and is retried until it lands, also after a 304.
- Stopping does not wait on a Console that does not answer.
