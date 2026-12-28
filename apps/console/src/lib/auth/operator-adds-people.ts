/**
 * Single-tenant OIDC (`RAVI_AUTH_MODE=oidc`): a person signs in only after the installation's operator provisions their
 * identity by issuer and subject (`scripts/add-single-tenant-member.ts`, which runs the bootstrap). Invite links and
 * "add without invite" cannot do that, so they are refused with these codes and this text. Client-safe: no imports.
 */
export const INVITES_MANAGED_BY_OPERATOR = "invites_managed_by_operator";
export const MEMBERS_MANAGED_BY_OPERATOR = "members_managed_by_operator";

export const OPERATOR_ADDS_PEOPLE_TITLE = "Quem adiciona pessoas é o operador da instalação";
export const OPERATOR_ADDS_PEOPLE_TEXT =
  "Nesta instalação o login é feito pelo provedor de identidade local. Uma pessoa só entra depois que o operador cria a conta dela no Keycloak e a adiciona ao Console com o comando scripts/add-single-tenant-member.ts (seção \"Adding people\" do README do standalone). Convite por link e adição por e-mail não estão disponíveis aqui.";
export const OPERATOR_ADDS_PEOPLE_SIGN_IN_TEXT =
  "Esta conta ainda não tem acesso a esta instalação. Quem adiciona pessoas é o operador: ele cria a sua conta no Keycloak e a adiciona ao Console com o comando scripts/add-single-tenant-member.ts. Peça a ele para adicionar você ou entre com outra conta.";
