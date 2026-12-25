/**
 * POST /api/credential-intakes/submit
 *
 * The recipient's browser sends the envelope it encrypted to the requesting
 * installation. Accepted once, only from the signed-in recipient while they are
 * still an active member, only while the request is open. The body never
 * contains the value in clear. This route resolves the account only: it never
 * syncs a workspace, so a removed member's valid session cannot reactivate the
 * membership on the way in.
 */

import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import { connectorJson, connectorJsonError, openConnectorRequest, readConnectorBody } from "@/server/connectors/internal-api";
import { CredentialSubmitError, submitCredentialEnvelope } from "@/server/credentials/intakes";
import { credentialViewerDeps, credentialViewerUserId, type CredentialViewerDeps } from "@/server/credentials/viewer";

export const runtime = "nodejs";

const bodySchema = z.object({ token: z.string().trim().min(1).max(128), envelope: z.unknown() });

export type CredentialSubmitDeps = CredentialViewerDeps & {
  openRequest: typeof openConnectorRequest;
  submit: typeof submitCredentialEnvelope;
};

const defaultDeps: CredentialSubmitDeps = {
  ...credentialViewerDeps,
  openRequest: openConnectorRequest,
  submit: submitCredentialEnvelope,
};

export async function POST(request: NextRequest) {
  return handleCredentialSubmit(request);
}

export async function handleCredentialSubmit(request: NextRequest, deps: CredentialSubmitDeps = defaultDeps) {
  const gate = await deps.openRequest(request);
  if (gate instanceof NextResponse) return gate;
  const body = await readConnectorBody(request, bodySchema);
  if (!body) return connectorJsonError(400, "payload_invalid", gate.requestId);
  try {
    const viewerUserId = await credentialViewerUserId(gate.auth, deps);
    if (!viewerUserId) return connectorJsonError(403, "wrong_person", gate.requestId);
    await deps.submit({ token: body.token, viewerUserId, envelope: body.envelope });
    return connectorJson({ ok: true }, gate.requestId);
  } catch (error) {
    if (error instanceof CredentialSubmitError) return connectorJsonError(error.status, error.code, gate.requestId);
    return connectorJsonError(503, "server_unavailable", gate.requestId);
  }
}
