---
id: console/installation-gateway
mode: checks
---

# Console control (Console side) checks

- Only the system owner role has `organization.installations.control` after the migration
  (`apps/console/src/server/console/authorization/roles-parity.db.test.ts`).
- `installation-gateway-reads.json` MUST equal the installation's `CONSOLE_CONTROL_READS`
  (`src/console-control/console-reads.test.ts`).
- A call with a key off the read's input, a nested or long value, a query string or a path off the list MUST be refused
  before it is stored, with the call count unchanged (`installation-gateway.db.test.ts`, "a call carries only its read's
  filters").
- An answer with an unknown key at any level (also holding an empty object), a literal dotted key, a scalar at a branch,
  or a message, MUST be stored as `ANSWER_REFUSED` and the column MUST NOT hold its text; an answer with a repeated key
  MUST be stored as the parsed answer serialized again; nested metadata the read names MUST come back as it was
  (`installation-gateway.db.test.ts`, "the Console checks every key at every level").
- Two activations from the same expectation MUST give one generation g0+1 and one `409 CONTROL_SUPERSEDED`, in both
  orders of commit (`installation-gateway.db.test.ts`, "A1").
- A repeated activation MUST return the same generation without renewing anything while that control is active, and MUST be refused once an `off` ended it; a late activation from an older
  expectation MUST be refused and the newer generation MUST keep serving (`installation-gateway.db.test.ts`, "A2").
- A poll of a replaced generation MUST end and write nothing; the active generation MUST be refused admission past 60 s
  without a poll and accepted after it polls again (`installation-gateway.db.test.ts`, "A3").
- After `off`, a poll of that generation MUST end, no link comes back, a member call MUST get 409 with nothing queued,
  and an answer after `off` MUST be refused (`installation-gateway.db.test.ts`, "A4").
- `off` of an older generation MUST leave the newer intact; a future generation or another control id MUST get 409 and
  write nothing; a generation activated and ended before its first poll MUST end (`installation-gateway.db.test.ts`,
  "A5"); a generation that never polled MUST admit nothing, then admit for 60 s inclusive
  (`installation-gateway.db.test.ts`, "a newly activated generation admits nothing").
- A member call with another spelling of the installation id MUST wait on the same lock as an `off` and then get 409
  with nothing queued (`installation-gateway.db.test.ts`, "A6").
- A generation outside the domain (zero, negative, fraction, above the limit; on the wire: absent, repeated, leading
  zero, sign, exponent) MUST be refused with 400 before any write (`installation-gateway.db.test.ts`, "A8").
- A delivered call past 120 s MUST end `unknown` and a late answer MUST get 404; the exact deadline is accepted
  (`installation-gateway.db.test.ts`).
