import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { McpConsentScreen } from "@/features/account/mcp-consent-screen";
import { getConsoleAuthState } from "@/lib/auth/session";
import { ConsoleApiError } from "@/server/console/api-error";
import { assertConsoleFeatureAccess } from "@/server/console/feature-access";
import { findAccessibleProjectRecord } from "@/server/console/project-access";
import { getOptionalSelectedConsoleWorkspace } from "@/server/console/request-workspace";
import { db, schema } from "@/server/db";
import { mcpConsentClientAddress, mcpConsentClientHost, mcpRedirectUriAllowed, verifiedBridgeIssuer } from "@/server/mcp/oauth-clients";
import { scopesGrantableOnBridge } from "@/server/mcp/scopes";
import { and, eq } from "drizzle-orm";

import { ConsentForm } from "./consent-form";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Allow access · Ravi Console",
  robots: { index: false, follow: false },
};

export default async function McpAuthorizePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const bridgeId = stringParam(params.bridge_id);
  const clientId = stringParam(params.client_id);
  const redirectUri = stringParam(params.redirect_uri);
  const scope = stringParam(params.scope) ?? "mcp.bridge.connect";
  const state = stringParam(params.state);
  const codeChallenge = stringParam(params.code_challenge);
  const codeChallengeMethod = stringParam(params.code_challenge_method);
  const issParam = stringParam(params.iss);

  if (!bridgeId || !clientId || !redirectUri || !codeChallenge || codeChallengeMethod !== "S256") {
    notFound();
  }

  const authState = await getConsoleAuthState();
  const workspace = await getOptionalSelectedConsoleWorkspace(authState);
  if (!workspace) return null;
  try {
    await assertConsoleFeatureAccess(workspace, "console.connectors");
  } catch (error) {
    if (error instanceof ConsoleApiError) notFound();
    throw error;
  }

  const [bridge] = await db
    .select()
    .from(schema.mcpBridges)
    .where(
      and(
        eq(schema.mcpBridges.id, bridgeId),
        eq(schema.mcpBridges.organizationId, workspace.organization.id),
      ),
    )
    .limit(1);
  if (!bridge) notFound();

  const project = await findAccessibleProjectRecord(workspace, bridge.projectId, "read");
  if (!project) notFound();

  const [client] = await db
    .select()
    .from(schema.mcpOAuthClients)
    .where(
      and(
        eq(schema.mcpOAuthClients.clientId, clientId),
        eq(schema.mcpOAuthClients.bridgeId, bridge.id),
      ),
    )
    .limit(1);
  if (!client || !mcpRedirectUriAllowed(client, redirectUri)) notFound();
  // The issuer the Worker passed for this bridge (RFC 9207); one that is not the bridge's is refused here and again by the
  // approve route.
  const iss = issParam ? verifiedBridgeIssuer({ iss: issParam, bridge }) : null;
  if (issParam && !iss) notFound();

  // A bridge whose capability classes lack `write` gives no write scope; the approve route drops it as well, and the screen
  // says why.
  const { scopes, withheld } = scopesGrantableOnBridge(scope.split(/\s+/).filter(Boolean), bridge.allowedCapabilityClassesJson);

  return (
    <McpConsentScreen
      actions={
        <ConsentForm
          bridgeId={bridge.id}
          cancelHref="/projects"
          clientId={client.clientId}
          codeChallenge={codeChallenge}
          codeChallengeMethod={codeChallengeMethod}
          iss={iss}
          redirectUri={redirectUri}
          scope={scopes.join(" ")}
          state={state}
        />
      }
      bridgeName={bridge.name}
      clientAddress={mcpConsentClientAddress(client)}
      clientHost={mcpConsentClientHost(client)}
      clientName={client.clientName}
      projectName={project.name}
      redirectUri={redirectUri}
      scopes={scopes}
      withheldScopes={withheld}
    />
  );
}

function stringParam(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

