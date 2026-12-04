// What makes a capability a question the permission source can answer: all three of its parts are named. One definition,
// used by the source to refuse an incomplete candidate and by the callers that ask over an explicit set (the Console
// bridge, the credential broker) to refuse it first, with an honest reason, instead of letting the source count a
// malformed ask of the caller as a failure of its own.

/** True when the permission, the object type and the object id are all non-empty strings. */
export function isCompleteCandidate(candidate: {
  readonly permission?: unknown;
  readonly objectType?: unknown;
  readonly objectId?: unknown;
}): boolean {
  return (
    typeof candidate.permission === "string" &&
    typeof candidate.objectType === "string" &&
    typeof candidate.objectId === "string" &&
    candidate.permission !== "" &&
    candidate.objectType !== "" &&
    candidate.objectId !== ""
  );
}
