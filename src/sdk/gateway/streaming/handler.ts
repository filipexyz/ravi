import { emitCliAuditEvent } from "../../../cli/audit.js";
import { currentConsoleInvocation } from "../console-context.js";
import { buildAuditContextProvenance } from "../../../permissions/audit-provenance.js";
import { flushPermissionAuditEvents, recordAndEmitPermissionDenial } from "../../../permissions/denials.js";
import { askResourceSource } from "../../../permissions/source/resource-ask.js";
import { PermissionSourceError } from "../../../permissions/source/types.js";
import { publish } from "../../../nats.js";
import type { ContextRecord } from "../../../router/router-db.js";
import { errorResponse, methodNotAllowed, notFound, permissionDenied, unauthorized } from "../errors.js";
import { parseBearer, resolveAuth, type AuthFailureReason, type GatewayAuthConfig } from "../auth.js";
import { resolveRuntimeContext } from "../../../runtime/context-registry.js";
import { API_PREFIX } from "../route-table.js";
import { createSseResponse, DEFAULT_KEEPALIVE_MS, DEFAULT_MAX_QUEUE } from "./sse.js";
import { defaultStreamChannels } from "./channels.js";
import { CONSOLE_CONTROL_KIND } from "../../../console-control/kind.js";
import type {
  StreamAuditEvent,
  StreamChannel,
  StreamChannelMatch,
  StreamEvent,
  StreamRequestContext,
  StreamingGatewayConfig,
} from "./types.js";

export const DEFAULT_AUTH_RECHECK_MS = 5_000;

export interface StreamingHandlerOptions {
  auth: GatewayAuthConfig;
  authFailureMessage: (reason: AuthFailureReason) => string;
  streaming?: StreamingGatewayConfig;
}

export async function handleStreamingRequest(
  request: Request,
  url: URL,
  options: StreamingHandlerOptions,
): Promise<Response | null> {
  const streamPrefix = `${API_PREFIX}/_stream`;
  if (url.pathname !== streamPrefix && !url.pathname.startsWith(`${streamPrefix}/`)) {
    return null;
  }
  const invocation = currentConsoleInvocation();
  const matched = matchStreamChannel(url, options.streaming?.channels ?? defaultStreamChannels);
  if (invocation)
    return matched?.channel.consoleHandler?.(request, url, invocation) ?? permissionDenied("Console view required");
  if (matched?.channel.consoleHandler) return permissionDenied("Console delegation required");

  if (request.method !== "GET") {
    return methodNotAllowed(request.method, url.pathname);
  }

  const resolved = resolveAuth(request, options.auth);
  if (!resolved.authenticated || !resolved.contextRecord) {
    return resolved.reason === "expired"
      ? errorResponse(401, "ContextExpired")
      : unauthorized(options.authFailureMessage(resolved.reason));
  }
  const contextRecord = resolved.contextRecord;
  // The control key runs only the Console's short list of reads; no stream is on it, so the relay and a direct holder of
  // the key get the same answer.
  if (contextRecord.kind === CONSOLE_CONTROL_KIND) {
    return permissionDenied("Permission denied: streams are not available through Console control");
  }

  if (!matched) {
    return notFound(url.pathname);
  }

  // A source that cannot answer is neither a yes nor a no: the stream does not open, and the reply says so (503),
  // not "permission denied".
  let allowed: boolean;
  try {
    allowed = askResourceSource(
      { kind: "context", context: resolved.contextRecord },
      matched.match.scope.permission,
      matched.match.scope.objectType,
      [matched.match.scope.objectId],
    );
  } catch (error) {
    if (!(error instanceof PermissionSourceError)) throw error;
    // The attempt reaches the stream audit trail under the `denied` event type (there is no `unavailable` one yet) with
    // its own reason. It is not a permission denial (nothing was denied), so it is not written to the denials table.
    await emitStreamAudit(
      buildAuditEvent(
        "sdk.gateway.stream.denied",
        matched.channel,
        matched.match,
        url,
        contextRecord,
        0,
        error.retryable ? "authority_unavailable" : "authority_query_invalid",
      ),
      options.streaming?.emitAudit,
    );
    // A failed read may work on the next try (503, retry); a malformed question never will (500, do not retry).
    return error.retryable
      ? errorResponse(503, "AuthorityUnavailable", { reason: error.message })
      : errorResponse(500, "InternalError", { reason: error.message });
  }
  if (!allowed) {
    const audit = buildAuditEvent(
      "sdk.gateway.stream.denied",
      matched.channel,
      matched.match,
      url,
      contextRecord,
      0,
      "permission_denied",
    );
    await emitStreamAudit(audit, options.streaming?.emitAudit);
    await publishDeniedAudit(audit, options.streaming?.emitAudit);
    return permissionDenied(
      `Permission denied: requires ${matched.match.scope.permission} on ${matched.match.scope.objectType}:${matched.match.scope.objectId}`,
    );
  }

  const startedAt = Date.now();
  const openAudit = buildAuditEvent("sdk.gateway.stream.opened", matched.channel, matched.match, url, contextRecord, 0);
  await emitStreamAudit(openAudit, options.streaming?.emitAudit);

  const streamAbort = new AbortController();
  const abortFromRequest = () => streamAbort.abort();
  request.signal.addEventListener("abort", abortFromRequest, { once: true });

  // The key and the capability are checked again while the stream is open, so
  // revoking or expiring the context (or losing the grant) ends the stream.
  const token = parseBearer(request.headers.get("authorization")) ?? "";
  const resolveLive = options.auth.resolveContext ?? ((key: string) => resolveRuntimeContext(key, { touch: false }));
  let authLoss: string | null = null;
  const checkAuthorization = (): boolean => {
    if (authLoss) return false;
    const live = resolveLive(token);
    const now = Date.now();
    if (!live || live.contextId !== contextRecord.contextId || (live.revokedAt && live.revokedAt <= now)) {
      authLoss = "revoked";
    } else if (live.expiresAt && live.expiresAt <= now) {
      authLoss = "expired";
    } else {
      // A source that cannot answer ends the stream (nothing may stay open on a read that failed) but is not called a
      // revocation: the close reason says what happened.
      try {
        if (
          !askResourceSource(
            { kind: "context", context: live },
            matched.match.scope.permission,
            matched.match.scope.objectType,
            [matched.match.scope.objectId],
          )
        )
          authLoss = "permission_revoked";
      } catch (error) {
        if (!(error instanceof PermissionSourceError)) throw error;
        authLoss = error.retryable ? "authority_unavailable" : "authority_query_invalid";
      }
    }
    if (authLoss) streamAbort.abort();
    return !authLoss;
  };
  const recheck = setInterval(checkAuthorization, options.streaming?.authRecheckMs ?? DEFAULT_AUTH_RECHECK_MS);
  async function* whileAuthorized(events: AsyncIterable<StreamEvent>): AsyncIterable<StreamEvent> {
    for await (const event of events) {
      if (!checkAuthorization()) return;
      yield event;
    }
  }

  const ctx: StreamRequestContext = {
    url,
    signal: streamAbort.signal,
    context: resolved.context,
    contextRecord,
  };

  return createSseResponse(whileAuthorized(matched.channel.subscribe(ctx, matched.match)), {
    signal: streamAbort.signal,
    keepaliveMs: options.streaming?.keepaliveMs ?? DEFAULT_KEEPALIVE_MS,
    maxQueue: options.streaming?.maxQueue ?? DEFAULT_MAX_QUEUE,
    lastEventId: request.headers.get("last-event-id"),
    onClose: async (reason) => {
      clearInterval(recheck);
      streamAbort.abort();
      request.signal.removeEventListener("abort", abortFromRequest);
      const closeAudit = buildAuditEvent(
        "sdk.gateway.stream.closed",
        matched.channel,
        matched.match,
        url,
        contextRecord,
        Date.now() - startedAt,
        authLoss ?? reason,
      );
      await emitStreamAudit(closeAudit, options.streaming?.emitAudit);
    },
  });
}

function matchStreamChannel(
  url: URL,
  channels: StreamChannel[],
): { channel: StreamChannel; match: StreamChannelMatch } | null {
  const prefix = `${API_PREFIX}/_stream/`;
  if (!url.pathname.startsWith(prefix)) return null;
  const raw = url.pathname.slice(prefix.length);
  const segments: string[] = [];
  for (const segment of raw.split("/").filter(Boolean)) {
    const decoded = safeDecodePathSegment(segment);
    if (decoded === null) return null;
    segments.push(decoded);
  }

  for (const channel of channels) {
    const match = channel.match(segments, url);
    if (match) return { channel, match };
  }
  return null;
}

function safeDecodePathSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * A stream accepts any query string on a matched path, and the audit copies it as `filters`. The values of keys that
 * carry a secret (a token, a password, a key, a signature, a code, a cookie, an authorization) never reach the audit
 * trail: the key stays, so the trail still says it was sent.
 */
const SENSITIVE_QUERY_KEY =
  /token|secret|pass(word|wd)?|pwd|key|auth|bearer|signature|sig|code|cookie|credential|session/i;

function buildAuditEvent(
  type: StreamAuditEvent["type"],
  channel: StreamChannel,
  match: StreamChannelMatch,
  url: URL,
  contextRecord: ContextRecord,
  durationMs: number,
  reason?: string,
): StreamAuditEvent {
  const parentContextId =
    typeof contextRecord.metadata?.parentContextId === "string" ? contextRecord.metadata.parentContextId : null;
  const filters: Record<string, string> = {};
  for (const [key, value] of url.searchParams.entries())
    filters[key] = SENSITIVE_QUERY_KEY.test(key) ? "[redacted]" : value;
  return {
    type,
    channel: channel.name,
    channelPath: match.channelPath,
    path: url.pathname,
    contextId: contextRecord.contextId,
    parentContextId,
    agentId: contextRecord.agentId ?? null,
    timestamp: new Date().toISOString(),
    ...(durationMs > 0 ? { durationMs } : {}),
    ...(reason ? { reason } : {}),
    scope: match.scope,
    ...(Object.keys(filters).length > 0 ? { filters } : {}),
  };
}

async function emitStreamAudit(
  event: StreamAuditEvent,
  override?: (event: StreamAuditEvent) => Promise<void> | void,
): Promise<void> {
  if (override) {
    await override(event);
    return;
  }

  const topic = `ravi.audit.${event.type}`;
  await publish(topic, event as unknown as Record<string, unknown>).catch(() => undefined);

  await emitCliAuditEvent({
    group: "sdk_gateway_stream",
    name: event.type.endsWith(".opened") ? "opened" : event.type.endsWith(".closed") ? "closed" : "denied",
    tool: event.type,
    input: {
      channel: event.channel,
      channelPath: event.channelPath,
      path: event.path,
      filters: event.filters ?? {},
      reason: event.reason,
    },
    isError: event.type.endsWith(".denied"),
    durationMs: event.durationMs,
    contextId: event.contextId,
    parentContextId: event.parentContextId,
    agentId: event.agentId,
  }).catch(() => undefined);
}

async function publishDeniedAudit(
  event: StreamAuditEvent,
  override?: (event: StreamAuditEvent) => Promise<void> | void,
): Promise<void> {
  if (override) return;
  const scope = event.scope;
  const agentId = event.agentId ?? "unknown";
  const denied = scope
    ? `${scope.permission}:${scope.objectType}:${scope.objectId}`
    : `sdk_gateway_stream:${event.channel}`;
  const provenance = buildAuditContextProvenance({
    contextId: event.contextId,
    agentId,
  });
  recordAndEmitPermissionDenial({
    subjectType: "agent",
    subjectId: event.agentId ?? undefined,
    agentId,
    contextId: event.contextId,
    relation: scope?.permission ?? "access",
    objectType: scope?.objectType ?? "sdk_gateway_stream",
    objectId: scope?.objectId ?? event.channel,
    reason: event.reason ?? "permission_denied",
    detail: {
      channel: event.channel,
      channelPath: event.channelPath,
      path: event.path,
      contextId: event.contextId,
      ...(provenance ? { context: provenance } : {}),
    },
    audit: {
      type: "sdk_gateway_stream",
      agentId,
      denied,
      reason: event.reason ?? "permission_denied",
      detail: {
        channel: event.channel,
        channelPath: event.channelPath,
        path: event.path,
        contextId: event.contextId,
      },
      blockType: "sdk_gateway_stream_permission_denied",
      ...(provenance ? { context: provenance } : {}),
    },
  });
  await flushPermissionAuditEvents();
}
