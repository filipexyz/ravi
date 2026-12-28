/**
 * Single-tenant OIDC (`RAVI_AUTH_MODE=oidc`): a person signs in only after the installation's operator provisions their
 * identity by issuer and subject (`scripts/add-single-tenant-member.ts`, which runs the bootstrap). Invite links and
 * creating a user from an email cannot do that, so they are refused with these codes and this text (the API message reaches
 * callers of the Console API; the CLI adapters return their generic error with the code in `details.reason`). Client-safe:
 * no imports.
 */
export const INVITES_MANAGED_BY_OPERATOR = "invites_managed_by_operator";
export const MEMBERS_MANAGED_BY_OPERATOR = "members_managed_by_operator";

export const OPERATOR_ADDS_PEOPLE_TITLE = "People are added by the operator of this installation";
export const OPERATOR_ADDS_PEOPLE_TEXT =
  "This installation signs people in with its own identity provider. Someone can sign in only after the operator creates their account in Keycloak and adds them with scripts/add-single-tenant-member.ts (\"Adding people\" in the standalone README). Invite links and adding members by email are not available here.";
export const OPERATOR_ADDS_PEOPLE_API_MESSAGE =
  "On this installation people are added by its operator with scripts/add-single-tenant-member.ts (see \"Adding people\" in the standalone README). Invite links and adding members by email are not available.";
export const OPERATOR_ADDS_PEOPLE_SIGN_IN_TITLE = "Access isn't enabled for this account";
export const OPERATOR_ADDS_PEOPLE_SIGN_IN_TEXT =
  "This account has no access to this installation. People are added by the operator (see the README). If you were removed or suspended, ask the operator.";
