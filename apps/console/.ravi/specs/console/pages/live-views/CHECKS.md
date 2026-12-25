---
id: console/pages/live-views
mode: checks
---

# Checks

- `live/open` is refused with exec's own answer for: no session, an unknown, expired, revoked or other-site session, a capture or guest session, a member removed since, a release without `ravi.bases.views.version`, `console.bases` off, and the exec rate ceiling; the view is never loaded in any of those cases.
- `live/open` with a view the person can not read answers as the read does (`404`, `403` or `409`), the answer holds no base id, and an unexpected failure is the generic `503`.
- `live/open` accepts only a UUID view id; the base comes back only after the view reads for this person. A body that is not an object is `400 payload_invalid` (`route.test.ts`). A refusal of the admission is one audit event named for open.
- Every writer of base rows or schema posts exactly one `changed` after its transaction; a batch is one; a replay, a refused write and a stale-version conflict post none, and neither does a write that changed nothing: a preview, a delete of a deleted property, a restore of an active one, an identical row update, a repeated view archive (`live-notices.db.test.ts`).
- A view update and a view archive post `view.changed` with the view id; a view read posts nothing.
- A notice that is refused, fails or hangs does not fail the write, the write is committed, and the wait is bounded by 500 ms even when the transport ignores its abort signal.
- With the origin unset or no control token, nothing is posted and every write works as before. Plain `http:` is accepted only for loopback and a redirect is a failure.
- A notice body has only the keys of its type; an id is escaped into the path.
- Removing an organization member revokes their Pages sessions in that organization only, posts one `user.revoked`, and counts the sessions in the audit event (zero included); the same for the platform admin and for a project member, scoped to the project.
- Changing an active member's role revokes their sessions, through the member routes, the platform admin and the owner ensure of `createAdminOrganization`; the same role through any of them, a removal of a non-member, a new organization and an add of someone new do not. The revocation happens with the notice transport off.
- A failed `user.revoked` post leaves the removal and the revoked sessions as committed.
- `live-writers.test.ts` lists the files that write base rows, the files that take access away, and how many notices and revocations each calls; a new writer fails it until it posts the notice and is added to the SPEC.
