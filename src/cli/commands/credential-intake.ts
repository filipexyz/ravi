import "reflect-metadata";
import { z } from "zod";
import { actorCanGrantRequestedPermission } from "../../approval/grantor.js";
import "../../channels/slack/grantors.js";
import { configStore } from "../../config-store.js";
import { SlackWebApiClient } from "../../channels/slack/client.js";
import { isSlackGatewayChannel, resolveSlackCredentialConfigFromEnv } from "../../channels/slack/credentials.js";
import { buildCredentialIntakeInvitation } from "../../channels/slack/credential-intake.js";
import {
  createIntakeRequest,
  cancelIntakeRequest,
  intakeMetadataSchema,
  normalizeIntakeTarget,
  IntakeError,
  getIntakeRequest,
  reconcileRemoteIntakeRequest,
  slackIntakeCoordinates,
  closeLinkIntakeRequest,
} from "../../credentials/intake.js";
import { prepareRemoteIntake } from "../../credentials/remote-intake.js";
import { RemoteCredentialError } from "../../credentials/remote/ssh.js";
import { getContext, type ToolContext } from "../context.js";
import { ContractError, contractDryRun, contractFail } from "../agent-contract.js";
import { Arg, Command, CommandAccess, Group, Option, Returns } from "../decorators.js";
import type { ChannelConfig } from "../../router/router-db.js";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import { authorizeIntakeSubject } from "../../credentials/intake-authorization.js";
import { runtimeCommandSource } from "../../runtime/context-source.js";
import { linkIntakeRecipient, openLinkIntake, reconcileLinkIntake } from "../../credentials/link-intake.js";
import { resolveOperatorTurnClassification } from "../../library/turn.js";
import type { ConnectorTurnResult } from "../../link/connector-turn.js";

function failIntake(code: string, message: string, asJson?: boolean, exitCode?: 1 | 2 | 3): never {
  const op = "credentials request";
  contractFail(op, code, message, { asJson, exitCode, diagnostic: errorDiagnostic(message, { operation: op, code }) });
}

const requestResultSchema = z
  .object({
    requestId: z.string(),
    target: z.string(),
    expiresAt: z.number(),
    delivery: z.enum(["ephemeral", "link"]),
    url: z.string().optional(),
    keyFingerprint: z.string().optional(),
  })
  .strict();

export interface CredentialIntakeCommandDeps {
  context(): ToolContext | undefined;
  channels(): Record<string, ChannelConfig>;
  authorize: typeof actorCanGrantRequestedPermission;
  client(channel: ChannelConfig): Promise<Pick<SlackWebApiClient, "authTest" | "postEphemeral">>;
  create: typeof createIntakeRequest;
  cancel: typeof cancelIntakeRequest;
  prepareRemote?: typeof prepareRemoteIntake;
  get?: typeof getIntakeRequest;
  reconcile?: typeof reconcileRemoteIntakeRequest;
  /** Link delivery (any channel without a direct Slack modal). */
  classifyTurn?: () => ConnectorTurnResult;
  authorizeContact?: (contactId: string, target: string) => boolean;
  linkRecipient?: (contactId: string) => string;
  closeLink?: typeof closeLinkIntakeRequest;
  openLink?: typeof openLinkIntake;
  reconcileLink?: typeof reconcileLinkIntake;
}

const defaults: CredentialIntakeCommandDeps = {
  context: getContext,
  channels: () => configStore.getConfig().channels ?? {},
  authorize: (input) => {
    const actor = actorCanGrantRequestedPermission(input);
    if (
      actor.allowed &&
      actor.subjectType === "contact" &&
      actor.subjectId &&
      input.objectId &&
      authorizeIntakeSubject("contact", actor.subjectId, "credentials.secrets", input.objectId)
    )
      return actor;
    return { ...actor, allowed: false, reason: "unauthorized_grantor" };
  },
  client: async (channel) => {
    const config = await resolveSlackCredentialConfigFromEnv(process.env, {
      channel,
      action: "credentials.request",
    });
    if (!config || config.source !== "broker") throw new Error("INTAKE_TRANSPORT_UNSUPPORTED");
    // The sensitive path talks directly to Slack; a proxy can persist submissions.
    return new SlackWebApiClient({ appToken: config.appToken, botToken: config.botToken });
  },
  create: createIntakeRequest,
  cancel: cancelIntakeRequest,
  classifyTurn: () => resolveOperatorTurnClassification(),
  authorizeContact: (contactId, target) => authorizeIntakeSubject("contact", contactId, "credentials.secrets", target),
};

@Group({
  name: "credentials",
  description: "Request protected credentials without exposing their values",
  scope: "open",
})
export class CredentialIntakeCommands {
  constructor(private readonly deps: CredentialIntakeCommandDeps = defaults) {}

  @Command({
    name: "request",
    description:
      "Ask a person to add an API credential privately (Slack modal or one-time Console link); accepts metadata only",
    helpAfter: `
Targets: env:<allowlisted secret key>, connection:<provider>:<connection>,
or remote:<registered destination>:<KEY>. Remote destinations are registered
by an operator with credentials destinations register. Remote requests only
add an absent key, bind the displayed destination and current file version,
and never copy a local .env or restart the remote application.
Runs in the current conversation. The recipient needs
mutate:credentials.secrets:<target>; the caller needs
mutate:credentials.requests:<target>. No permission is granted by this command.
In Slack (direct Socket Mode accounts only; a gateway account is refused) the
recipient (--user) clicks a private button and submits the value in a native
modal. In any other channel the command answers a one-time Console link (10
min) and a key fingerprint; --user is not used: the link is created only in
the installation owner's own private conversation, for them, and the page
encrypts the value in the browser for this installation. Remote destinations
stay Slack-only. Passwords and long-lived OAuth tokens
belong in a native OAuth flow or a separately secured private intake.
Environment scope is the host; a connection is provider-scoped. This does not
create agent/session isolation, grant credential use, rotate an existing target,
restart services, or accept --value/--secret/--stdin.
Example: ravi credentials request connection:slack:secondary --user U123ABC
  --reason "Read the protected workspace" --label "Secondary Slack" --json --execute
`,
  })
  @CommandAccess({
    kind: "mutate",
    resource: "credentials.requests",
    action: "request",
    risk: "high",
    resourceId: "target",
    requireConcreteResource: true,
    requiresConfirmation: true,
    input: ["target"],
  })
  @Returns(requestResultSchema)
  async request(
    @Arg("target", { description: "env:<key>, connection:<provider>:<connection> or remote:<destination>:<KEY>" })
    target: string,
    @Option({ flags: "--user <id>", description: "Slack user who will provide the credential privately (Slack only)" })
    user?: string,
    @Option({ flags: "--reason <text>", description: "Why the credential is needed (never include a secret)" })
    reason?: string,
    @Option({ flags: "--label <text>", description: "Human-readable credential label" }) label?: string,
    @Option({
      flags: "--backend <backend>",
      description: "Connection secret backend: file (default), keychain or vault",
      defaultValue: "file",
    })
    backend?: string,
    @Option({ flags: "--scopes <csv>", description: "Provider scopes, informational; does not grant Ravi permissions" })
    scopes?: string,
    @Option({ flags: "--json", description: "Print request receipt without secret values" }) asJson?: boolean,
    @Option({ flags: "--execute", description: "Send the private invitation; otherwise dry-run (exit 3)" })
    execute?: boolean,
  ) {
    const op = "credentials request";
    try {
      const normalized = normalizeIntakeTarget(target);
      if (normalized.target !== target) {
        failIntake("INTAKE_TARGET_INVALID", "Use the canonical credential target.", asJson, 2);
      }
      const ctx = this.deps.context();
      // Transport coordinates and issuer identity come from the authenticated
      // record, never getContext's legacy environment fallback/projection.
      const source = ctx?.context ? runtimeCommandSource(ctx.context) : undefined;
      const issuerAgentId = ctx?.context?.agentId;
      if (!source || !ctx?.context || !issuerAgentId) {
        failIntake(
          "INTAKE_CONTEXT_REQUIRED",
          "Request a credential from an authenticated conversation turn.",
          asJson,
          3,
        );
      }
      if (source.channel !== "slack") {
        return await this.requestByLink({
          op,
          target,
          normalizedKind: normalized.kind,
          context: ctx.context,
          issuerAgentId,
          source,
          reason,
          label,
          backend,
          scopes,
          asJson,
          execute,
        });
      }
      const channel = this.deps.channels()[source.accountId];
      if (!channel || channel.enabled === false || channel.provider !== "slack" || isSlackGatewayChannel(channel)) {
        failIntake(
          "INTAKE_TRANSPORT_UNSUPPORTED",
          "Credential modals require a direct Slack Socket Mode account.",
          asJson,
          3,
        );
      }
      if (!user || !/^[UW][A-Z0-9]+$/.test(user) || !reason?.trim()) {
        failIntake("INTAKE_METADATA_INVALID", "Provide --user and a non-secret --reason.", asJson, 2);
      }
      const recipient = this.deps.authorize({
        channel: "slack",
        instanceId: source.accountId,
        senderId: user,
        permission: "mutate",
        objectType: "credentials.secrets",
        objectId: target,
      });
      if (!recipient.allowed || recipient.subjectType !== "contact" || !recipient.subjectId) {
        failIntake("INTAKE_RECIPIENT_DENIED", "The recipient cannot set this credential target.", asJson, 3);
      }
      // Validate metadata even on dry-run, but do not resolve a token or call Slack.
      const metadata = intakeMetadataSchema.parse({
        target,
        delivery: "slack",
        accountId: source.accountId,
        teamId: "TPENDING",
        userId: user,
        channelId: source.chatId,
        threadTs: source.threadId,
        issuerContextId: ctx.context.contextId,
        issuerAgentId,
        issuerSessionKey: ctx.context.sessionKey ?? undefined,
        reason: reason.trim(),
        label,
        ...(normalized.kind === "connection"
          ? {
              backend: backend ?? "file",
              scopes:
                scopes
                  ?.split(",")
                  .map((scope) => scope.trim())
                  .filter(Boolean) ?? [],
            }
          : {}),
      });
      if (execute !== true) {
        contractDryRun(
          op,
          { target, recipient: user, scope: normalized.scope, delivery: "ephemeral", expiresInSeconds: 600 },
          { asJson },
        );
      }
      const client = await this.deps.client(channel);
      const identity = await client.authTest();
      if (!identity.team_id || !/^T[A-Z0-9]+$/.test(identity.team_id)) throw new Error("INTAKE_WORKSPACE_UNRESOLVED");
      const remote =
        normalized.kind === "remote"
          ? await (this.deps.prepareRemote ?? prepareRemoteIntake)(normalized.destinationId, normalized.key)
          : undefined;
      const request = this.deps.create({ ...metadata, teamId: identity.team_id, ...(remote ? { remote } : {}) });
      try {
        const coordinates = slackIntakeCoordinates(request);
        await client.postEphemeral({
          channel: coordinates.channelId,
          user: coordinates.userId,
          threadTs: coordinates.threadTs,
          ...buildCredentialIntakeInvitation(request),
        });
      } catch {
        // no-cause: Slack delivery diagnostics may echo request data; cancel the invitation and expose a fixed failure.
        const coordinates = slackIntakeCoordinates(request);
        this.deps.cancel(request.id, {
          accountId: coordinates.accountId,
          teamId: coordinates.teamId,
          userId: coordinates.userId,
          actorContactId: recipient.subjectId,
        });
        throw new Error("INTAKE_DELIVERY_FAILED");
      }
      const result = {
        requestId: request.id,
        target: request.target,
        expiresAt: request.expiresAt,
        delivery: "ephemeral" as const,
      };
      if (asJson) console.log(JSON.stringify(result));
      else console.log("Private credential invitation sent. The value will only be accepted in its modal.");
      return result;
    } catch (error) {
      if (error instanceof ContractError) throw error;
      // Do not serialize parser errors, Slack responses, backend errors or causes.
      const code =
        error instanceof IntakeError || error instanceof RemoteCredentialError
          ? error.code
          : error instanceof z.ZodError
            ? "INTAKE_METADATA_INVALID"
            : "INTAKE_REQUEST_FAILED";
      const messages: Record<string, string> = {
        INTAKE_RECIPIENT_UNLINKED:
          "Quem vai digitar a credencial ainda não ligou esta conversa à conta do Console: rode `ravi link` nesta conversa e peça de novo.",
        INTAKE_RECIPIENT_NOT_OWNER:
          "Por link, só o dono desta instalação (a conta do `ravi login`) recebe o pedido. Peça na conversa privada com ele.",
        INTAKE_LINK_UNAVAILABLE:
          "O Console desta instalação ainda não aceita pedidos de credencial por link, ou a instalação não está logada (`ravi login`).",
      };
      failIntake(
        code,
        messages[code] ??
          "Credential request could not be created. Check the target, the recipient and the conversation it came from.",
        asJson,
      );
    }
  }

  /**
   * Link delivery: the request is created for the verified person of this
   * turn, in a private conversation with them, and the value is typed on a
   * one-time Console page that encrypts it to this installation. The agent
   * only gets the link and, later, the outcome.
   */
  private async requestByLink(input: {
    op: string;
    target: string;
    normalizedKind: "env" | "remote" | "connection";
    context: NonNullable<ToolContext["context"]>;
    issuerAgentId: string;
    source: { channel: string; accountId: string; chatId: string; threadId?: string; instanceId?: string };
    reason?: string;
    label?: string;
    backend?: string;
    scopes?: string;
    asJson?: boolean;
    execute?: boolean;
  }) {
    const { op, target, asJson } = input;
    if (input.normalizedKind === "remote") {
      failIntake("INTAKE_TRANSPORT_UNSUPPORTED", "Remote destinations are requested from Slack only.", asJson, 3);
    }
    if (!input.reason?.trim()) failIntake("INTAKE_METADATA_INVALID", "Provide a non-secret --reason.", asJson, 2);
    // The same classifier as connectors and `ravi pages read`: only the
    // installation owner's own turn, written by them in their private
    // conversation, opens a link. A relay, a forwarded request, a routine or
    // another person's turn does not.
    let turn: ConnectorTurnResult | null;
    try {
      turn = (this.deps.classifyTurn ?? defaults.classifyTurn!)();
    } catch {
      // no-cause: a turn that cannot be classified is not the owner's own; it is refused with a fixed code.
      turn = null;
    }
    const conversation = !turn ? undefined : turn.ok ? turn.turn.conversation : turn.candidate?.conversation;
    if (conversation === "group") {
      failIntake(
        "INTAKE_PRIVATE_CHAT_REQUIRED",
        "A credential link is sent only in a private conversation with the person who will type it.",
        asJson,
        3,
      );
    }
    const recipientContactId =
      turn?.ok && turn.turn.speaker.kind === "owner" && turn.turn.conversation === "dm"
        ? (turn.turn.speaker.contactId ?? "")
        : "";
    if (!recipientContactId) {
      failIntake(
        "INTAKE_RECIPIENT_DENIED",
        "A credential link is created only in the installation owner's own private conversation, written by them.",
        asJson,
        3,
      );
    }
    if (!(this.deps.authorizeContact ?? defaults.authorizeContact!)(recipientContactId, target)) {
      failIntake("INTAKE_RECIPIENT_DENIED", "The recipient cannot set this credential target.", asJson, 3);
    }
    // Linked and owner, checked before any request row exists.
    (this.deps.linkRecipient ?? linkIntakeRecipient)(recipientContactId);
    const metadata = intakeMetadataSchema.parse({
      target,
      delivery: "link",
      recipientContactId,
      issuerContextId: input.context.contextId,
      issuerAgentId: input.issuerAgentId,
      issuerSessionKey: input.context.sessionKey ?? undefined,
      reason: input.reason!.trim(),
      label: input.label,
      ...(input.normalizedKind === "connection"
        ? {
            backend: input.backend ?? "file",
            scopes:
              input.scopes
                ?.split(",")
                .map((scope) => scope.trim())
                .filter(Boolean) ?? [],
          }
        : {}),
    });
    if (input.execute !== true) {
      contractDryRun(
        op,
        { target, recipient: recipientContactId, delivery: "link", expiresInSeconds: 600 },
        { asJson },
      );
    }
    const request = this.deps.create(metadata);
    let link: Awaited<ReturnType<typeof openLinkIntake>>;
    try {
      link = await (this.deps.openLink ?? openLinkIntake)(request);
    } catch (error) {
      // no-cause: the request never reached the Console; it is closed here and the error is mapped by the caller.
      (this.deps.closeLink ?? closeLinkIntakeRequest)(request.id, { status: "cancelled" });
      throw error;
    }
    const result = {
      requestId: request.id,
      target: request.target,
      expiresAt: request.expiresAt,
      delivery: "link" as const,
      url: link.url,
      keyFingerprint: link.keyFingerprint,
    };
    if (asJson) console.log(JSON.stringify(result));
    else
      console.log(
        `Link de uso único criado (10 min): ${link.url}. A pessoa abre, entra no Console e digita o valor lá; ele nunca passa por esta conversa. Na página, a impressão da chave tem de ser ${link.keyFingerprint}; se for outra, não digite nada.`,
      );
    return result;
  }

  @Command({
    name: "request-status",
    description: "Read the outcome of a remote or link credential request without reading or resubmitting its secret",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "credentials.requests",
    action: "request-status",
    risk: "low",
    resourceId: "target",
    requireConcreteResource: true,
    input: ["target"],
  })
  @Returns(
    z
      .object({
        requestId: z.string(),
        target: z.string(),
        status: z.string(),
        receipt: z.string().optional(),
        activation: z.literal("not_requested"),
      })
      .strict(),
  )
  async requestStatus(
    @Arg("target", { description: "The request target: remote:<destination>:<KEY>, or any target of a link request" })
    target: string,
    @Arg("requestId", { description: "Opaque request ID returned by credentials request" }) requestId: string,
    @Option({ flags: "--json", description: "Print metadata and receipt only" }) asJson?: boolean,
  ) {
    try {
      const ctx = this.deps.context()?.context;
      const source = ctx?.source;
      const request = (this.deps.get ?? getIntakeRequest)(requestId);
      if (request?.delivery === "link") {
        // Only the turn that issued it may read its outcome.
        if (
          !ctx ||
          request.target !== target ||
          request.issuerAgentId !== ctx.agentId ||
          request.issuerSessionKey !== ctx.sessionKey
        ) {
          throw new IntakeError("INTAKE_NOT_AVAILABLE");
        }
        const outcome = await (this.deps.reconcileLink ?? reconcileLinkIntake)(requestId);
        // The state only: no receipt, since anything derived from the value
        // would correlate equal values across requests.
        const result = { requestId, target, status: outcome.status, activation: "not_requested" as const };
        if (asJson) console.log(JSON.stringify(result));
        else if (result.status === "pending") {
          console.log(
            "Credential request: pending. A gravação começou e ainda não foi confirmada; não peça o valor de novo. " +
              `Consulte de novo com \`ravi credentials request-status ${target} ${requestId}\`; se continuar pending, o destino fica bloqueado até um operador inspecionar o armazenamento.`,
          );
        } else console.log(`Credential request: ${result.status}.`);
        return result;
      }
      if (
        !ctx ||
        !source ||
        source.channel !== "slack" ||
        !request ||
        request.target !== target ||
        normalizeIntakeTarget(target).kind !== "remote" ||
        request.issuerAgentId !== ctx.agentId ||
        request.issuerSessionKey !== ctx.sessionKey ||
        request.accountId !== source.accountId ||
        request.channelId !== source.chatId ||
        request.threadTs !== source.threadId ||
        !request.actorContactId
      ) {
        throw new IntakeError("INTAKE_NOT_AVAILABLE");
      }
      // The remote status boundary also checks the live issuer and human authority.
      const current = await (this.deps.reconcile ?? reconcileRemoteIntakeRequest)(requestId);
      const result = {
        requestId,
        target,
        status: current.status,
        ...(current.status === "stored" && current.fingerprint ? { receipt: current.fingerprint } : {}),
        activation: "not_requested" as const,
      };
      if (asJson) console.log(JSON.stringify(result));
      else console.log(`Credential request: ${result.status}. Application activation was not requested.`);
      return result;
    } catch (error) {
      if (error instanceof ContractError) throw error;
      failIntake(
        error instanceof IntakeError || error instanceof RemoteCredentialError ? error.code : "INTAKE_STATUS_FAILED",
        "Credential status could not be verified. Do not resubmit the secret until its state is known.",
        asJson,
      );
    }
  }
}
