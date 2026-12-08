import { actorCanGrantRequestedPermission } from "../../approval/grantor.js";
import "./grantors.js";
import { authorizeIntakeSubject } from "../../credentials/intake-authorization.js";
import {
  bindIntakeView,
  cancelIntakeRequest,
  claimIntakeRequest,
  completeIntakeRequest,
  getIntakeRequest,
  normalizeIntakeTarget,
  storeIntakeSecret,
  slackIntakeCoordinates,
  IntakeError,
  type IntakeRequest,
  type IntakeReceipt,
} from "../../credentials/intake.js";
import { logger } from "../../utils/logger.js";
import type { SlackWebApiClient } from "./client.js";
import type { SlackSocketEnvelope } from "./types.js";

export const CREDENTIAL_INTAKE_PREFIX = "ravi_credential_intake";
export const CREDENTIAL_INTAKE_OPEN = `${CREDENTIAL_INTAKE_PREFIX}:open`;
export const CREDENTIAL_INTAKE_SUBMIT = `${CREDENTIAL_INTAKE_PREFIX}:submit`;
export const CREDENTIAL_INTAKE_SECRET_BLOCK = `${CREDENTIAL_INTAKE_PREFIX}:secret`;
export const CREDENTIAL_INTAKE_SECRET_ACTION = `${CREDENTIAL_INTAKE_PREFIX}:value`;
export const CREDENTIAL_INTAKE_APP_BLOCK = `${CREDENTIAL_INTAKE_PREFIX}:app_token`;
export const CREDENTIAL_INTAKE_BOT_BLOCK = `${CREDENTIAL_INTAKE_PREFIX}:bot_token`;

const log = logger.child("channels:slack:credential-intake");

/**
 * Why an intake interaction was refused. The person always reads the same generic outcome; the operator
 * reads this, so a refusal is never silent (error inventory E7). No request field, token or secret goes in.
 */
export type CredentialIntakeRefusalReason =
  | "not_direct_socket_mode"
  | "missing_interaction_fields"
  | "request_unknown"
  | "request_account_mismatch"
  | "request_team_or_user_mismatch"
  | "actor_not_authorized"
  | "view_mismatch"
  | "missing_trigger"
  | "wrong_channel"
  | "already_opened"
  | "request_not_open"
  | "request_expired"
  | "modal_not_opened"
  | "unexpected_interaction"
  | "slack_tokens_invalid"
  | "secret_invalid";

export interface CredentialIntakeRefusal {
  readonly reason: CredentialIntakeRefusalReason;
  readonly accountId: string;
  /** Slack's interaction type when it is one the intake handles, "other" otherwise. */
  readonly interaction: "block_actions" | "view_submission" | "view_closed" | "other";
  /**
   * Whether the request id named an intake request that exists (a forged or stale id does not); absent when
   * the refusal came before the lookup. The report is for diagnosis, not correlation: it carries no request id.
   */
  readonly requestFound?: boolean;
}

/**
 * Refusals a person causes in normal use (a second click, an invitation that expired or closed, an empty or
 * oversized field) log at info; the rest at warn, since they point at a forged or broken interaction.
 */
const ROUTINE_REFUSALS: ReadonlySet<CredentialIntakeRefusalReason> = new Set<CredentialIntakeRefusalReason>([
  "already_opened",
  "request_expired",
  "request_not_open",
  "secret_invalid",
  "slack_tokens_invalid",
]);

export function credentialIntakeRefusalLevel(reason: CredentialIntakeRefusalReason): "info" | "warn" {
  return ROUTINE_REFUSALS.has(reason) ? "info" : "warn";
}

class IntakeDenied extends Error {
  constructor(readonly reason: CredentialIntakeRefusalReason) {
    super("INTAKE_DENIED");
    this.name = "IntakeDenied";
  }
}

type Ack = (envelopeId: string, payload?: Record<string, unknown>) => Promise<void> | void;
type Client = Pick<SlackWebApiClient, "viewsOpen" | "viewsUpdate"> & Partial<Pick<SlackWebApiClient, "postEphemeral">>;

export interface CredentialIntakeDependencies {
  getRequest: typeof getIntakeRequest;
  bindView: typeof bindIntakeView;
  claim: typeof claimIntakeRequest;
  cancel: typeof cancelIntakeRequest;
  complete: typeof completeIntakeRequest;
  store: typeof storeIntakeSecret;
  authorize: (request: IntakeRequest, userId: string, instanceId: string) => string | null;
  /** Receives every refusal; by default the daemon log (operator only). */
  refused: (refusal: CredentialIntakeRefusal) => void;
}

const defaultDependencies: CredentialIntakeDependencies = {
  getRequest: getIntakeRequest,
  bindView: bindIntakeView,
  claim: claimIntakeRequest,
  cancel: cancelIntakeRequest,
  complete: completeIntakeRequest,
  store: storeIntakeSecret,
  refused: (refusal) =>
    log[credentialIntakeRefusalLevel(refusal.reason)]("Slack credential intake refused", { ...refusal }),
  authorize: (request, userId, instanceId) => {
    // The human handoff outlives its issuing turn; recheck the agent's current
    // authority, not the expired turn context or a client-supplied capability.
    if (
      request.issuerAgentId &&
      !authorizeIntakeSubject("agent", request.issuerAgentId, "credentials.requests", request.target)
    )
      return null;
    const actor = actorCanGrantRequestedPermission({
      channel: "slack",
      accountId: request.accountId,
      instanceId,
      senderId: userId,
      permission: "mutate",
      objectType: "credentials.secrets",
      objectId: request.target,
    });
    return actor.allowed &&
      actor.subjectType === "contact" &&
      actor.subjectId &&
      authorizeIntakeSubject("contact", actor.subjectId, "credentials.secrets", request.target)
      ? actor.subjectId
      : null;
  },
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function reserved(value: unknown): boolean {
  return typeof value === "string" && value.startsWith(CREDENTIAL_INTAKE_PREFIX);
}

function scrubPayload(value: unknown): void {
  if (!value || typeof value !== "object") return;
  for (const key of Object.keys(value)) {
    const object = value as Record<string, unknown>;
    scrubPayload(object[key]);
    delete object[key];
  }
}

/** Recognize reserved identifiers even when a malformed payload loses its callback. */
export function isCredentialIntakeEnvelope(envelope: SlackSocketEnvelope): boolean {
  const payload = record(envelope.payload);
  if (!payload) return false;
  const view = record(payload.view);
  if (reserved(view?.callback_id) || reserved(payload.callback_id)) return true;
  const actions = Array.isArray(payload.actions) ? payload.actions : [];
  if (actions.some((action) => reserved(record(action)?.action_id) || reserved(record(action)?.block_id))) return true;
  const values = record(record(view?.state)?.values) ?? record(record(payload.state)?.values);
  if (
    values &&
    (Object.keys(values).some(reserved) ||
      Object.values(values).some((value) => {
        const actions = record(value);
        return actions && Object.keys(actions).some(reserved);
      }))
  )
    return true;
  const blocks = [
    ...(Array.isArray(view?.blocks) ? view.blocks : []),
    ...(Array.isArray(record(payload.message)?.blocks) ? (record(payload.message)!.blocks as unknown[]) : []),
  ];
  return blocks.some(
    (block) => reserved(record(block)?.block_id) || reserved(record(record(block)?.element)?.action_id),
  );
}

function plain(text: string): Record<string, unknown> {
  return { type: "plain_text", text };
}

function section(text: string): Record<string, unknown> {
  return { type: "section", text: plain(text) };
}

function destination(request: IntakeRequest): string {
  const target = normalizeIntakeTarget(request.target);
  if (target.kind === "remote") {
    if (!request.remote) throw new IntakeError("INTAKE_METADATA_INVALID");
    const remote = request.remote;
    return `Ambiente: ${remote.label}\nVariável: ${target.key}\nServidor: ${remote.sshAlias} (${remote.user}@${remote.host}:${remote.port})\nArquivo: ${remote.envPath}\nOperação: adicionar somente se a variável não existir. A aplicação não será reiniciada.`;
  }
  return target.kind === "env"
    ? `Destino: ${target.key}\nEscopo: este servidor (todos os processos que usam esta chave).`
    : `Provedor: ${target.provider}\nConexão: ${target.connection}\nEscopo: conexão do provedor; permissões atuais dos agentes.`;
}

export function buildCredentialIntakeInvitation(request: IntakeRequest): {
  text: string;
  blocks: Record<string, unknown>[];
} {
  return {
    text: "Adicionar credencial com segurança",
    blocks: [
      section(request.reason),
      section(destination(request)),
      {
        type: "actions",
        block_id: `${CREDENTIAL_INTAKE_PREFIX}:invitation`,
        elements: [
          {
            type: "button",
            action_id: CREDENTIAL_INTAKE_OPEN,
            value: request.id,
            text: plain("Adicionar credencial"),
            style: "primary",
          },
        ],
      },
    ],
  };
}

export function buildCredentialIntakeModal(request: IntakeRequest): Record<string, unknown> {
  const target = normalizeIntakeTarget(request.target);
  const slackBundle = target.kind === "connection" && target.provider === "slack";
  return {
    type: "modal",
    callback_id: CREDENTIAL_INTAKE_SUBMIT,
    private_metadata: request.id,
    notify_on_close: true,
    title: plain("Adicionar credencial"),
    submit: plain("Salvar"),
    close: plain("Cancelar"),
    blocks: [
      section(request.reason),
      section(`${destination(request)}${request.label ? `\nNome: ${request.label}` : ""}`),
      section("O Slack processa este token; use token de API revogável. O valor fica visível enquanto você o edita."),
      ...(slackBundle
        ? [
            credentialInput(
              CREDENTIAL_INTAKE_APP_BLOCK,
              "Token do app",
              "Cole o token do app Slack, que começa com xapp-.",
            ),
            credentialInput(
              CREDENTIAL_INTAKE_BOT_BLOCK,
              "Token do bot",
              "Cole o token do bot Slack, que começa com xoxb-.",
            ),
          ]
        : [
            credentialInput(
              CREDENTIAL_INTAKE_SECRET_BLOCK,
              "Token de API",
              "Cole o token somente aqui. Não envie no chat.",
            ),
          ]),
    ],
  };
}

function credentialInput(blockId: string, label: string, hint: string): Record<string, unknown> {
  return {
    type: "input",
    block_id: blockId,
    label: plain(label),
    hint: plain(hint),
    element: { type: "plain_text_input", action_id: CREDENTIAL_INTAKE_SECRET_ACTION, min_length: 1, max_length: 3000 },
  };
}

export function buildCredentialIntakeStatus(
  state: "saving" | "stored" | "failed" | "verify",
  receipt?: IntakeReceipt,
  request?: IntakeRequest,
): Record<string, unknown> {
  const text =
    state === "saving"
      ? "Salvando credencial… O campo foi removido."
      : state === "stored" && receipt
        ? `Credencial salva.\n${receipt.receiptKind === "opaque" ? "Recibo" : "Fingerprint"}: ${receipt.fingerprint.slice(0, 12)}${receipt.daemonReloadRequired ? "\nO servidor precisa recarregar a configuração para usar esta chave." : ""}${receipt.activationRequired ? "\nArquivo atualizado. A aplicação ainda precisa carregar a nova configuração." : ""}`
        : state === "verify"
          ? "A gravação precisa ser conferida antes de tentar novamente. Não envie o token de novo."
          : "Não foi possível salvar esta credencial. O campo foi removido. Solicite um novo convite e confira suas permissões.";
  return {
    type: "modal",
    callback_id: `${CREDENTIAL_INTAKE_PREFIX}:status`,
    title: plain(
      state === "stored"
        ? "Credencial salva"
        : state === "saving"
          ? "Salvando credencial"
          : state === "verify"
            ? "Verificar gravação"
            : "Credencial não salva",
    ),
    close: plain("Fechar"),
    blocks: [section(text), ...(request?.remote ? [section(destination(request))] : [])],
  };
}

/**
 * A dedicated, non-publishing boundary. Capture only needed scalars, then erase
 * the payload synchronously before ACK, authorization, storage or any await.
 * Errors deliberately have no raw cause/log; no generic handler sees this data.
 */
export async function handleCredentialIntakeEnvelope(input: {
  envelope: SlackSocketEnvelope;
  accountId: string;
  instanceId: string;
  directSocketMode: boolean;
  client: Client;
  ack: Ack;
  dependencies?: Partial<CredentialIntakeDependencies>;
}): Promise<boolean> {
  if (!isCredentialIntakeEnvelope(input.envelope)) return false;
  const payload = record(input.envelope.payload)!;
  const view = record(payload.view);
  const firstAction = record(Array.isArray(payload.actions) ? payload.actions[0] : undefined);
  const kind = string(payload.type);
  const actionId = string(firstAction?.action_id);
  const callbackId = string(view?.callback_id);
  const requestId = string(view?.private_metadata) ?? string(firstAction?.value);
  const teamId = string(record(payload.team)?.id) ?? string(payload.team_id);
  const userId = string(record(payload.user)?.id);
  const channelId = string(record(payload.channel)?.id) ?? string(record(payload.container)?.channel_id);
  const viewId = string(view?.id);
  const triggerId = string(payload.trigger_id);
  const envelopeId = string(input.envelope.envelope_id) ?? "";
  const values = record(record(view?.state)?.values);
  let secret = string(
    record(record(values?.[CREDENTIAL_INTAKE_SECRET_BLOCK])?.[CREDENTIAL_INTAKE_SECRET_ACTION])?.value,
  );
  let appToken = string(
    record(record(values?.[CREDENTIAL_INTAKE_APP_BLOCK])?.[CREDENTIAL_INTAKE_SECRET_ACTION])?.value,
  );
  let botToken = string(
    record(record(values?.[CREDENTIAL_INTAKE_BOT_BLOCK])?.[CREDENTIAL_INTAKE_SECRET_ACTION])?.value,
  );
  scrubPayload(payload);
  payload.type = "credential_intake_consumed";

  const deps = { ...defaultDependencies, ...input.dependencies };
  let acknowledged = false;
  let pendingRequestId: string | undefined;
  let storeStarted = false;
  let openedViewId: string | undefined;
  let feedbackRequest: IntakeRequest | undefined;
  let replayView: Record<string, unknown> | undefined;
  let requestFound: boolean | undefined;
  const ack = async (response?: Record<string, unknown>) => {
    if (acknowledged) return;
    acknowledged = true;
    if (envelopeId) await input.ack(envelopeId, response);
  };
  try {
    if (!input.directSocketMode) throw new IntakeDenied("not_direct_socket_mode");
    if (!requestId || !teamId || !userId) throw new IntakeDenied("missing_interaction_fields");
    const authorizeRequest = (request: IntakeRequest | null): string => {
      if (!request || request.id !== requestId) throw new IntakeDenied("request_unknown");
      // A link request is not a Slack request, whatever ids an interaction carries.
      if (request.delivery !== "slack") throw new IntakeDenied("request_unknown");
      if (request.accountId !== input.accountId) throw new IntakeDenied("request_account_mismatch");
      if (request.teamId !== teamId || request.userId !== userId)
        throw new IntakeDenied("request_team_or_user_mismatch");
      const actorContactId = deps.authorize(request, userId, input.instanceId);
      if (!actorContactId || (request.actorContactId && request.actorContactId !== actorContactId))
        throw new IntakeDenied("actor_not_authorized");
      return actorContactId;
    };
    const existingSubmissionView = (
      request: IntakeRequest,
      actorContactId: string,
    ): Record<string, unknown> | undefined => {
      // Replays are status reads, not new claims. Validate the persisted human
      // and exact modal before inspecting status, fingerprint or error code.
      if (!viewId || request.viewId !== viewId || request.actorContactId !== actorContactId)
        throw new IntakeDenied("view_mismatch");
      if (request.status === "open") return undefined;
      if (request.status === "stored") {
        return request.fingerprint && /^[a-f0-9]{64}$/.test(request.fingerprint)
          ? buildCredentialIntakeStatus(
              "stored",
              {
                fingerprint: request.fingerprint,
                daemonReloadRequired: normalizeIntakeTarget(request.target).kind === "env",
                ...(request.remote ? { receiptKind: "opaque" as const, activationRequired: true } : {}),
              },
              request,
            )
          : buildCredentialIntakeStatus("verify", undefined, request);
      }
      return buildCredentialIntakeStatus(
        request.status === "pending" || request.errorCode === "INTAKE_RECONCILIATION_REQUIRED" ? "verify" : "failed",
        undefined,
        request,
      );
    };
    const request = deps.getRequest(requestId);
    requestFound = request !== null;
    const actorContactId = authorizeRequest(request);
    if (!request) throw new IntakeDenied("request_unknown");
    feedbackRequest = request;
    const binding = { accountId: input.accountId, teamId, userId, actorContactId, ...(viewId ? { viewId } : {}) };
    if (kind === "view_closed") {
      deps.cancel(requestId, binding);
      await ack();
      return true;
    }
    if (kind === "block_actions" && actionId === CREDENTIAL_INTAKE_OPEN && !viewId) {
      if (!triggerId) throw new IntakeDenied("missing_trigger");
      if (channelId !== request.channelId) throw new IntakeDenied("wrong_channel");
      if (request.viewId) throw new IntakeDenied("already_opened");
      if (request.status !== "open") throw new IntakeDenied("request_not_open");
      if (request.expiresAt <= Date.now()) throw new IntakeDenied("request_expired");
      await ack();
      const result = await input.client.viewsOpen({ triggerId, view: buildCredentialIntakeModal(request) });
      openedViewId = string(result.view?.id);
      if (!result.ok || !openedViewId) throw new IntakeDenied("modal_not_opened");
      deps.bindView(requestId, binding, openedViewId);
      return true;
    }
    if (kind !== "view_submission" || callbackId !== CREDENTIAL_INTAKE_SUBMIT || !viewId)
      throw new IntakeDenied("unexpected_interaction");
    replayView = existingSubmissionView(request, actorContactId);
    if (replayView) {
      secret = undefined;
      appToken = undefined;
      botToken = undefined;
      await ack({ response_action: "update", view: replayView });
      return true;
    }
    const target = normalizeIntakeTarget(request.target);
    if (target.kind === "connection" && target.provider === "slack") {
      if (!appToken || !botToken || appToken.length > 3000 || botToken.length > 3000)
        throw new IntakeDenied("slack_tokens_invalid");
      secret = JSON.stringify({ appToken, botToken });
      appToken = undefined;
      botToken = undefined;
    }
    if (!secret || secret.length > 8192) throw new IntakeDenied("secret_invalid");
    let claimed: IntakeRequest;
    try {
      claimed = deps.claim(requestId, binding);
    } catch (error) {
      if (!(error instanceof IntakeError) || error.code !== "INTAKE_ALREADY_USED") throw error;
      // Another process may have claimed/completed after our initial lookup.
      // Reauthorize the fresh record before recovering its existing result.
      const current = deps.getRequest(requestId);
      const currentActorContactId = authorizeRequest(current);
      if (!current) throw error;
      replayView = existingSubmissionView(current, currentActorContactId);
      if (!replayView) throw error;
      secret = undefined;
      await ack({ response_action: "update", view: replayView });
      return true;
    }
    pendingRequestId = claimed.id;
    await ack({ response_action: "update", view: buildCredentialIntakeStatus("saving", undefined, claimed) });
    storeStarted = true;
    const receipt = await deps.store(claimed, secret);
    secret = undefined;
    // A failed UI refresh must not turn a successful store into a false failure.
    const displayed = await input.client
      .viewsUpdate({ viewId, view: buildCredentialIntakeStatus("stored", receipt, claimed) })
      .then(
        () => true,
        () => false,
      );
    if (!displayed && input.client.postEphemeral) {
      await input.client
        .postEphemeral({
          channel: slackIntakeCoordinates(request).channelId,
          user: slackIntakeCoordinates(request).userId,
          threadTs: request.threadTs,
          text: `Credencial salva. ${receipt.receiptKind === "opaque" ? "Recibo" : "Fingerprint"}: ${receipt.fingerprint.slice(0, 12)}.${receipt.daemonReloadRequired ? " O servidor precisa recarregar a configuração." : ""}${receipt.activationRequired ? " A aplicação ainda precisa carregar a nova configuração." : ""}`,
        })
        .catch(() => {
          // no-cause: Receipt delivery is best effort after durable storage; Slack diagnostics must not escape.
        });
    }
  } catch (error) {
    secret = undefined;
    appToken = undefined;
    botToken = undefined;
    if (error instanceof IntakeDenied) {
      try {
        deps.refused({
          reason: error.reason,
          accountId: input.accountId,
          interaction:
            kind === "block_actions" || kind === "view_submission" || kind === "view_closed" ? kind : "other",
          ...(requestFound === undefined ? {} : { requestFound }),
        });
      } catch {
        // no-cause: reporting a refusal to the operator never changes what the person reads.
      }
    }
    const failureState =
      (error instanceof IntakeError && error.code === "INTAKE_RECONCILIATION_REQUIRED") ||
      (storeStarted && !(error instanceof IntakeError))
        ? "verify"
        : "failed";
    const failureView = replayView ?? buildCredentialIntakeStatus(failureState, undefined, feedbackRequest);
    if (pendingRequestId && !storeStarted) {
      try {
        deps.complete(pendingRequestId, { status: "failed", errorCode: "INTAKE_STORE_FAILED" });
      } catch {
        // no-cause: Failed terminalization leaves the request blocked; persistence diagnostics must not enter Slack responses.
      }
    }
    if (openedViewId) {
      await input.client.viewsUpdate({ viewId: openedViewId, view: failureView }).catch(() => {
        // no-cause: Closing an opened modal is best effort; preserve the safe failure without Slack diagnostics.
      });
    }
    if (!acknowledged) {
      await ack(kind === "view_submission" ? { response_action: "update", view: failureView } : undefined).catch(() => {
        // no-cause: Failed interaction acknowledgment must not forward raw Slack payload or response diagnostics.
      });
    } else if (kind === "view_submission" && viewId) {
      await input.client.viewsUpdate({ viewId, view: failureView }).catch(() => {
        // no-cause: Failure-view delivery is best effort; keep raw Slack diagnostics outside the intake response.
      });
    }
    if (
      kind === "block_actions" &&
      feedbackRequest?.channelId &&
      feedbackRequest.userId &&
      input.client.postEphemeral
    ) {
      await input.client
        .postEphemeral({
          channel: feedbackRequest.channelId,
          user: feedbackRequest.userId,
          threadTs: feedbackRequest.threadTs,
          text: "Este convite não está disponível. Solicite um novo convite e confira suas permissões.",
        })
        .catch(() => {
          // no-cause: Private denial feedback is best effort; do not expose raw Slack delivery diagnostics.
        });
    }
  } finally {
    secret = undefined;
    appToken = undefined;
    botToken = undefined;
  }
  return true;
}
