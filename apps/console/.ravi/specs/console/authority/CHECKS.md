# Checks: console/authority

- [ ] The content is deterministic: the same facts in any order give the same bytes and hash; only `ravi.*` actions, in catalog order (`document.test.ts`).
- [ ] A linked active member is listed with the Ravi actions of their role; a linked member with no Ravi action is listed with none; a suspended member, a revoked link and a link of another installation are absent (`authority.db.test.ts`).
- [ ] A role change moves the version and shows in the next read; the same state keeps the version and the ETag (`authority.db.test.ts`).
- [ ] A signed copy near its expiry is signed again with the same version (`authority.db.test.ts`).
- [ ] The signature verifies against the JWKS, for its installation only, for one hour; another key is refused (`document.test.ts`).
- [ ] Keys: base64 DER and PEM are read, a non-Ed25519 or malformed key is refused, NEXT is published, the installer's RFC 8410 key is accepted (`document.test.ts`, `deploy/standalone/test_prepare.py`).
- [ ] Migration 0075 adds the Ravi actions to owner, admin and developer of existing organizations and to the seed of new ones (`roles-parity.db.test.ts`).
- [ ] Mutants killed: dropping the active-link filter, the active-member filter, or the content write each fails a test.
- [ ] A reader holding facts from before a revocation never stores them over a newer document (per-installation lock); mutant without the lock fails (`authority.db.test.ts`).
- [ ] The memory copy is handed out unchanged (same ETag, same expiry) within 10 minutes of the last database read, never after, never for another installation; mutant without the age check fails (`authority.db.test.ts`).
- [ ] The memory copy is used only when the database is unavailable and only for the installation credential; any other error is rethrown (`http.test.ts`, `postgres-errors.test.ts`).
- [ ] A `ravi login` session reads only its own entries (`subject` set) and its document is never kept as the installation's copy (`http.test.ts`, `authority.db.test.ts`).
- [ ] The JWKS with no key answers 503 `no-store` (`jwks/route.test.ts`).
- [ ] The memory copy keeps the newest document (higher epoch, or same epoch and version at least as high) when two reads of one installation finish out of order; mutant without the comparison fails (`document.test.ts`).
- [ ] A `ravi login` session reads the full document only when its role holds `ravi.admin` (owner, admin); developer, viewer and billing get their own entries; mutants "every session reads it" and "ravi.exec is enough" fail (`http.test.ts`).
