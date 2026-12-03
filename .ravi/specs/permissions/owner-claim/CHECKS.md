# Checks

- `src/permissions/owner-claim/service.test.ts`: claim by the verified sender
  (approved and tagged, single use); only the hash stored; no code and no claim
  with an owner (also an owner tagged after issue); a pending contact with the
  tag is no owner; locked after five wrong guesses; expiry; one live code; only
  an admin issues from a chat and only they redeem it; unknown sender refused;
  consume is single use.
- Intake: header line stripped; group, relay (`_turnOrigin`), task marker and
  text that is not only a code are never a claim; no live code lets the message
  through.
- Mutants killed: bound check, pending-owner filter, group check, relay check,
  lockout, single-use update.
