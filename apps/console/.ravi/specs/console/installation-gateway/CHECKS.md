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
- A poll for a control ended by `off`, after the off, MUST return `ended`, MUST NOT recreate the link, and a member call
  MUST then get 409 with nothing queued (`installation-gateway.db.test.ts`, "a poll that was waiting when control ended").
- A newer control id MUST replace the link and a late poll for the older one MUST change nothing
  (`installation-gateway.db.test.ts`, "a newer control replaces the link").
- An `off` that commits while a member call waits on the installation's lock MUST be seen: 409, nothing queued
  (`installation-gateway.db.test.ts`, "an off that lands between").
- A delivered call past 120 s MUST end `unknown` and a late answer MUST get 404; the exact deadline is accepted
  (`installation-gateway.db.test.ts`).
