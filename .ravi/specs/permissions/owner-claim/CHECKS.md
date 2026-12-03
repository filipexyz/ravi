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
- `src/permissions/source/no-owner.test.ts`: a pending owner counts (never "no owner"); a blocked owner does not;
  an unreadable owner set is unknown and neither starts nor clears the clock; the clock starts once, ends at the
  configured day, is cleared when an owner exists; a bad grace value is the default (0, negative, text, fraction,
  over 365); a clock in the future is restarted; a failed write never throws.
- `src/cli/commands/doctor.test.ts` ("installation owner presence"): ok with an owner; `warn` with the way to claim
  during the grace period; `error` after it; unknown is a warning that says why.
- `src/cli/commands/settings.test.ts` ("keeps the no-owner grace period for the installation owner"): an admin agent
  (scope not enforced) cannot set or delete `permissions.no_owner.*`, the operator terminal can.
- `src/permissions/source/no-owner.test.ts` ("the owner question goes through the permission source"): a source with
  no owner contacts wired is unknown; only-blocked owners give the "no usable owner" notice; a pending owner next to
  blocked ones is an owner.
