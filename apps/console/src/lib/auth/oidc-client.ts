import { AsyncLocalStorage } from "node:async_hooks";
import * as oidc from "openid-client";
import { z } from "zod";
import { getOidcConfig, OIDC_HTTP_TIMEOUT_SECONDS, type OidcConfig } from "./oidc-config";
import type { OidcTransaction } from "./oidc-transaction";
import type { OidcRefreshOutcome } from "./oidc-lineage";

const claimsSchema = z.object({
  iss: z.string(), sub: z.string().min(1), email: z.string().email(),
  email_verified: z.literal(true), name: z.string().optional(),
});
export type OidcVerifiedIdentity = { issuer: string; subject: string; email: string; name: string; emailVerified: true };

let cached: { key: string; client: Promise<oidc.Configuration> } | undefined;

/** The deadline of the IdP renewal running in this async context: every HTTP call it makes (discovery, token request,
 * key set) is aborted with it, on top of each call's own timeout. */
const idpCallDeadline = new AsyncLocalStorage<AbortSignal>();
const boundedFetch: oidc.CustomFetch = (url, options) => {
  const deadline = idpCallDeadline.getStore();
  const signal = deadline && options.signal ? AbortSignal.any([options.signal, deadline]) : deadline ?? options.signal;
  return fetch(url, { ...options, signal } as RequestInit);
};

export function oidcClient(config = getOidcConfig()) {
  const cacheKey = JSON.stringify([config.issuer, config.clientId, config.clientSecret]);
  if (cached?.key === cacheKey) return cached.client;
  const client = oidc.discovery(new URL(config.issuer), config.clientId, config.clientSecret,
    oidc.ClientSecretPost(config.clientSecret), {
      timeout: OIDC_HTTP_TIMEOUT_SECONDS, execute: [oidc.enableNonRepudiationChecks], [oidc.customFetch]: boundedFetch,
    }).then((configuration) => { configuration[oidc.customFetch] = boundedFetch; return configuration; });
  cached = { key: cacheKey, client };
  client.catch(() => { if (cached?.client === client) cached = undefined; });
  return client;
}

export function verifiedOidcIdentity(claims: unknown, issuer: string): OidcVerifiedIdentity {
  const result = claimsSchema.safeParse(claims);
  if (!result.success || result.data.iss !== issuer) throw new Error("OIDC identity claims rejected.");
  return { issuer, subject: result.data.sub, email: result.data.email.trim().toLowerCase(),
    name: result.data.name?.trim() || result.data.email, emailVerified: true };
}

export async function beginOidcLogin(returnTo: string, config = getOidcConfig()) {
  const client = await oidcClient(config);
  const transaction: OidcTransaction = {
    verifier: oidc.randomPKCECodeVerifier(), state: oidc.randomState(), nonce: oidc.randomNonce(), returnTo,
  };
  const url = oidc.buildAuthorizationUrl(client, {
    redirect_uri: `${config.origin}/callback`, response_type: "code", scope: "openid profile email",
    code_challenge: await oidc.calculatePKCECodeChallenge(transaction.verifier),
    code_challenge_method: "S256", state: transaction.state, nonce: transaction.nonce,
  });
  return { transaction, url };
}

export async function completeOidcLogin(url: URL, transaction: OidcTransaction, config: OidcConfig) {
  if (url.origin !== config.origin || url.pathname !== "/callback") throw new Error("OIDC callback origin rejected.");
  // The IdP confirms the sign-in while this request is in flight; its start is the latest instant known to precede that
  // confirmation, so the lineage deadline counts from here and never from a later database write.
  const confirmedAt = new Date();
  const tokens = await oidc.authorizationCodeGrant(await oidcClient(config), url, {
    expectedState: transaction.state, expectedNonce: transaction.nonce,
    pkceCodeVerifier: transaction.verifier, idTokenExpected: true,
  });
  // openid-client validates issuer, audience, expiry, nonce, state, PKCE and signature.
  // Only the refresh token is kept, sealed on the server in the login lineage; no token is sent to UI components or logs.
  const refreshToken = typeof tokens.refresh_token === "string" && tokens.refresh_token ? tokens.refresh_token : null;
  return { identity: verifiedOidcIdentity(tokens.claims(), config.issuer), refreshToken, confirmedAt };
}

/** Errors the IdP returns for a refresh token it will never accept again. Anything else is treated as unreachable. */
const DEFINITIVE_REFRESH_ERRORS = new Set(["invalid_grant", "invalid_client", "unauthorized_client", "access_denied"]);

/** One IdP confirmation of a login lineage. Never throws; never logs the token. */
export async function refreshOidcTokens(refreshToken: string, config: OidcConfig, signal?: AbortSignal):
  Promise<OidcRefreshOutcome> {
  try {
    const grant = async () => oidc.refreshTokenGrant(await oidcClient(config), refreshToken);
    const tokens = signal ? await idpCallDeadline.run(signal, grant) : await grant();
    const rotated = typeof tokens.refresh_token === "string" && tokens.refresh_token ? tokens.refresh_token : refreshToken;
    const claims = tokens.claims();
    return { kind: "confirmed", refreshToken: rotated, ...(claims?.sub ? { subject: String(claims.sub) } : {}) };
  } catch (error) {
    if (error instanceof oidc.ResponseBodyError && DEFINITIVE_REFRESH_ERRORS.has(error.error)) {
      return { kind: "refused", reason: error.error };
    }
    return { kind: "unreachable" };
  }
}

export async function oidcLogoutUrl(config: OidcConfig) {
  return oidc.buildEndSessionUrl(await oidcClient(config), {
    client_id: config.clientId,
    post_logout_redirect_uri: `${config.origin}/login?auth=signed-out`,
  });
}
