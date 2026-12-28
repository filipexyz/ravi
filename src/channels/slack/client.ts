import { Buffer } from "node:buffer";
import { CliExpectedError } from "../../cli/expected-error.js";
import type { SlackBlockKitBlock } from "./block-kit.js";
import {
  SlackFileDownloadHttpError,
  SlackFileOriginRefusedError,
  SlackFileTooLargeError,
  isSlackFileDownloadUrl,
} from "./file-read.js";

export interface SlackWebApiClientOptions {
  readonly appToken: string;
  readonly botToken: string;
  readonly apiBaseUrl?: string;
  readonly fileProxyUrl?: string;
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  readonly fetchImpl?: typeof fetch;
}

export interface SlackPostMessageInput {
  readonly channel: string;
  readonly text: string;
  readonly threadTs?: string;
  readonly clientMsgId?: string;
  readonly blocks?: readonly SlackBlockKitBlock[];
  readonly metadata?: Record<string, unknown>;
  /** Set false so Slack does not fetch links in the message (for single-use URLs). */
  readonly unfurlLinks?: boolean;
  readonly unfurlMedia?: boolean;
}

export interface SlackPostEphemeralInput extends SlackPostMessageInput {
  readonly user: string;
}

export interface SlackUpdateMessageInput {
  readonly signal?: AbortSignal;
  readonly channel: string;
  readonly ts: string;
  readonly text: string;
  readonly blocks?: readonly SlackBlockKitBlock[];
}

export interface SlackDeleteMessageInput {
  readonly channel: string;
  readonly ts: string;
}

export interface SlackChatUnfurlInput {
  readonly channel?: string;
  readonly ts?: string;
  readonly unfurlId?: string;
  readonly source?: string;
  readonly unfurls?: Record<string, unknown>;
  readonly metadata?: Record<string, unknown>;
}

export interface SlackEntityPresentDetailsInput {
  readonly triggerId: string;
  readonly metadata?: Record<string, unknown>;
  readonly error?: Record<string, unknown>;
  readonly userAuthRequired?: boolean;
  readonly userAuthUrl?: string;
}

export interface SlackBlocksValidateInput {
  readonly blocks?: readonly SlackBlockKitBlock[];
  readonly message?: Record<string, unknown>;
  readonly view?: Record<string, unknown>;
}

export interface SlackReactionInput {
  readonly channel: string;
  readonly timestamp: string;
  readonly name: string;
}

export interface SlackAssistantThreadStatusInput {
  readonly channelId: string;
  readonly threadTs: string;
  readonly status: string;
  readonly loadingMessages?: readonly string[];
}

export interface SlackPostMessageResult {
  readonly channel: string;
  readonly ts: string;
  readonly messageId: string;
  readonly raw: Record<string, unknown>;
}

export interface SlackDownloadFileInput {
  readonly url: string;
  readonly maxBytes?: number;
  /**
   * Send the bot token only to a Slack file host: the URL and every redirect
   * hop must be https on SLACK_FILE_DOWNLOAD_HOSTS, else SlackFileOriginRefusedError
   * before any credential leaves. Redirects are followed by hand (at most 3).
   */
  readonly slackOriginOnly?: boolean;
}

const SLACK_FILE_DOWNLOAD_MAX_REDIRECTS = 3;

function hostOf(value: string): string {
  return URL.canParse(value) ? new URL(value).host : "";
}

export interface SlackDownloadFileResult {
  readonly buffer: Buffer;
  readonly contentType?: string;
}

export interface SlackAuthTestResponse extends SlackApiResponse {
  readonly url?: string;
  readonly team?: string;
  readonly user?: string;
  readonly team_id?: string;
  readonly user_id?: string;
  readonly bot_id?: string;
  readonly scopes?: string[];
  readonly acceptedScopes?: string[];
}

export interface SlackUserInfoResponse extends SlackApiResponse {
  readonly user?: unknown;
}

export interface SlackConversationListInput {
  readonly types?: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly excludeArchived?: boolean;
}

export interface SlackConversationInfoInput {
  readonly channel: string;
}

export interface SlackConversationHistoryInput {
  readonly channel: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly latest?: string;
  readonly oldest?: string;
  readonly inclusive?: boolean;
}

export interface SlackConversationMembersInput {
  readonly channel: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface SlackConversationCreateInput {
  readonly name: string;
  readonly isPrivate?: boolean;
}

export interface SlackConversationRenameInput {
  readonly channel: string;
  readonly name: string;
}

export interface SlackConversationInviteInput {
  readonly channel: string;
  readonly userIds: readonly string[];
}

export interface SlackFilesListInput {
  readonly channel?: string;
  readonly user?: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly tsFrom?: string;
  readonly tsTo?: string;
}

export interface SlackFileInfoInput {
  readonly file: string;
}

export interface SlackUploadTextFileInput {
  readonly channel: string;
  readonly threadTs?: string;
  readonly filename: string;
  readonly title?: string;
  readonly content: string;
}

export interface SlackUploadTextFileResult {
  readonly fileId: string;
  readonly raw: Record<string, unknown>;
}

export interface SlackCanvasCreateInput {
  readonly title?: string;
  readonly markdown?: string;
  readonly channelId?: string;
}

export interface SlackConversationCanvasCreateInput {
  readonly channelId: string;
  readonly title?: string;
  readonly markdown?: string;
}

export type SlackCanvasEditOperation =
  | "insert_after"
  | "insert_before"
  | "insert_at_start"
  | "insert_at_end"
  | "replace"
  | "delete"
  | "rename";

export interface SlackCanvasEditChange {
  readonly operation: SlackCanvasEditOperation;
  readonly sectionId?: string;
  readonly markdown?: string;
  readonly title?: string;
}

export interface SlackCanvasEditInput {
  readonly canvasId: string;
  readonly changes: readonly SlackCanvasEditChange[];
}

export interface SlackCanvasSectionsLookupInput {
  readonly canvasId: string;
  readonly sectionTypes?: readonly string[];
  readonly containsText?: string;
}

export type SlackCanvasAccessLevel = "read" | "write" | "owner";

export interface SlackCanvasAccessInput {
  readonly canvasId: string;
  readonly userIds?: readonly string[];
  readonly channelIds?: readonly string[];
}

export interface SlackCanvasAccessSetInput extends SlackCanvasAccessInput {
  readonly accessLevel: SlackCanvasAccessLevel;
}

export interface SlackCanvasDeleteInput {
  readonly canvasId: string;
}

export interface SlackApiResponse {
  readonly ok?: boolean;
  readonly error?: string;
  readonly [key: string]: unknown;
}

interface SlackConnectionsOpenResponse extends SlackApiResponse {
  readonly url?: string;
}

interface SlackPostMessageResponse extends SlackApiResponse {
  readonly channel?: string;
  readonly ts?: string;
}

export interface SlackBlocksValidateResponse extends SlackApiResponse {
  readonly errors?: unknown[];
  readonly warnings?: unknown[];
  readonly response_metadata?: Record<string, unknown>;
}

export interface SlackViewsOpenInput {
  readonly triggerId: string;
  readonly view: Record<string, unknown>;
}

export interface SlackViewsUpdateInput {
  readonly view: Record<string, unknown>;
  readonly viewId?: string;
  readonly externalId?: string;
  readonly hash?: string;
}

export interface SlackViewsPushInput {
  readonly triggerId: string;
  readonly view: Record<string, unknown>;
}

/** App Home tab view for one user (`views.publish`). */
export interface SlackViewsPublishInput {
  readonly userId: string;
  readonly view: Record<string, unknown>;
  /** Slack's view hash, to refuse publishing over a newer view. */
  readonly hash?: string;
  /** Aborts the request; the Socket Mode runner bounds each publish with it. */
  readonly signal?: AbortSignal;
}

export interface SlackViewsResponse extends SlackApiResponse {
  readonly view?: Record<string, unknown>;
}

export interface SlackChatUnfurlResponse extends SlackApiResponse {}

export interface SlackEntityPresentDetailsResponse extends SlackApiResponse {}

interface SlackReactionResponse extends SlackApiResponse {}
interface SlackDeleteMessageResponse extends SlackApiResponse {}

interface SlackAssistantThreadStatusResponse extends SlackApiResponse {}

export interface SlackCursorPaging {
  readonly next_cursor?: string;
}

export interface SlackConversationListResponse extends SlackApiResponse {
  readonly channels?: unknown[];
  readonly response_metadata?: SlackCursorPaging;
}

export interface SlackConversationInfoResponse extends SlackApiResponse {
  readonly channel?: unknown;
}

export interface SlackConversationHistoryResponse extends SlackApiResponse {
  readonly messages?: unknown[];
  readonly has_more?: boolean;
  readonly response_metadata?: SlackCursorPaging;
}

export interface SlackConversationMembersResponse extends SlackApiResponse {
  readonly members?: string[];
  readonly response_metadata?: SlackCursorPaging;
}

export interface SlackConversationCreateResponse extends SlackApiResponse {
  readonly channel?: unknown;
}

export interface SlackConversationRenameResponse extends SlackApiResponse {
  readonly channel?: unknown;
}

export interface SlackConversationInviteResponse extends SlackApiResponse {
  readonly channel?: unknown;
}

export interface SlackFilesListResponse extends SlackApiResponse {
  readonly files?: unknown[];
  readonly paging?: unknown;
  readonly response_metadata?: SlackCursorPaging;
}

export interface SlackFileInfoResponse extends SlackApiResponse {
  readonly file?: unknown;
}

export interface SlackCanvasCreateResponse extends SlackApiResponse {
  readonly canvas_id?: string;
  readonly canvas?: unknown;
}

export interface SlackCanvasEditResponse extends SlackApiResponse {
  readonly canvas?: unknown;
}

export interface SlackCanvasSectionsLookupResponse extends SlackApiResponse {
  readonly sections?: unknown[];
}

export interface SlackCanvasAccessResponse extends SlackApiResponse {}

export interface SlackCanvasDeleteResponse extends SlackApiResponse {}

export class SlackWebApiClient {
  private readonly appToken: string;
  private readonly botToken: string;
  private readonly apiBaseUrl: string;
  private readonly fileProxyUrl?: string;
  private readonly defaultHeaders: Readonly<Record<string, string>>;
  private readonly fetchImpl: typeof fetch;

  constructor(options: SlackWebApiClientOptions) {
    this.appToken = options.appToken;
    this.botToken = options.botToken;
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://slack.com/api").replace(/\/+$/, "");
    this.fileProxyUrl = options.fileProxyUrl;
    this.defaultHeaders = options.defaultHeaders ?? {};
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async openSocketConnection(): Promise<string> {
    const response = await this.apiRequest<SlackConnectionsOpenResponse>("apps.connections.open", this.appToken, {});
    if (!response.url) {
      throw new Error("Slack apps.connections.open did not return a WebSocket URL");
    }
    return response.url;
  }

  async postMessage(input: SlackPostMessageInput): Promise<SlackPostMessageResult> {
    const body: Record<string, unknown> = {
      channel: input.channel,
      text: input.text,
    };
    if (input.threadTs) {
      body.thread_ts = input.threadTs;
    }
    if (input.clientMsgId) {
      body.client_msg_id = input.clientMsgId;
    }
    if (input.blocks) {
      body.blocks = JSON.stringify(input.blocks);
    }
    if (input.metadata) {
      body.metadata = JSON.stringify(input.metadata);
    }
    if (input.unfurlLinks !== undefined) {
      body.unfurl_links = input.unfurlLinks;
    }
    if (input.unfurlMedia !== undefined) {
      body.unfurl_media = input.unfurlMedia;
    }

    const response = await this.apiRequest<SlackPostMessageResponse>("chat.postMessage", this.botToken, body);
    if (!response.channel || !response.ts) {
      throw new Error("Slack chat.postMessage did not return channel and ts");
    }

    return {
      channel: response.channel,
      ts: response.ts,
      messageId: response.ts,
      raw: response,
    };
  }

  async postEphemeral(input: SlackPostEphemeralInput): Promise<SlackPostMessageResult> {
    const body: Record<string, unknown> = {
      channel: input.channel,
      user: input.user,
      text: input.text,
    };
    if (input.threadTs) {
      body.thread_ts = input.threadTs;
    }
    if (input.blocks) {
      body.blocks = JSON.stringify(input.blocks);
    }

    const response = await this.apiRequest<SlackPostMessageResponse>("chat.postEphemeral", this.botToken, body);
    const ts = typeof response.message_ts === "string" ? response.message_ts : response.ts;
    if (!ts) {
      throw new Error("Slack chat.postEphemeral did not return message_ts");
    }

    return {
      channel: input.channel,
      ts,
      messageId: ts,
      raw: response,
    };
  }

  async updateMessage(input: SlackUpdateMessageInput): Promise<SlackPostMessageResult> {
    const body: Record<string, unknown> = {
      channel: input.channel,
      ts: input.ts,
      text: input.text,
    };
    if (input.blocks) {
      body.blocks = JSON.stringify(input.blocks);
    }

    const response = await this.apiRequest<SlackPostMessageResponse>("chat.update", this.botToken, body, {
      signal: input.signal,
    });
    if (!response.channel || !response.ts) {
      throw new Error("Slack chat.update did not return channel and ts");
    }

    return {
      channel: response.channel,
      ts: response.ts,
      messageId: response.ts,
      raw: response,
    };
  }

  async deleteMessage(input: SlackDeleteMessageInput): Promise<Record<string, unknown>> {
    return this.apiRequest<SlackDeleteMessageResponse>(
      "chat.delete",
      this.botToken,
      {
        channel: input.channel,
        ts: input.ts,
      },
      { okErrors: ["message_not_found"] },
    );
  }

  async unfurl(input: SlackChatUnfurlInput): Promise<SlackChatUnfurlResponse> {
    const body = compactBody({
      channel: input.channel,
      ts: input.ts,
      unfurl_id: input.unfurlId,
      source: input.source,
      unfurls: input.unfurls ? JSON.stringify(input.unfurls) : undefined,
      metadata: input.metadata ? JSON.stringify(input.metadata) : undefined,
    });
    return this.apiRequest<SlackChatUnfurlResponse>("chat.unfurl", this.botToken, body);
  }

  async entityPresentDetails(input: SlackEntityPresentDetailsInput): Promise<SlackEntityPresentDetailsResponse> {
    const body = compactBody({
      trigger_id: input.triggerId,
      metadata: input.metadata ? JSON.stringify(input.metadata) : undefined,
      error: input.error ? JSON.stringify(input.error) : undefined,
      user_auth_required: input.userAuthRequired,
      user_auth_url: input.userAuthUrl,
    });
    return this.apiRequest<SlackEntityPresentDetailsResponse>("entity.presentDetails", this.botToken, body);
  }

  async blocksValidate(input: SlackBlocksValidateInput): Promise<SlackBlocksValidateResponse> {
    const selected = [input.blocks !== undefined, input.message !== undefined, input.view !== undefined].filter(
      Boolean,
    );
    if (selected.length !== 1) {
      throw new Error("Slack blocks.validate requires exactly one of blocks, message or view");
    }

    return this.apiRequest<SlackBlocksValidateResponse>(
      "blocks.validate",
      this.botToken,
      compactBody({
        blocks: input.blocks ? JSON.stringify(input.blocks) : undefined,
        message: input.message ? JSON.stringify(input.message) : undefined,
        view: input.view ? JSON.stringify(input.view) : undefined,
      }),
      // A rejected payload is the validation answer, not a request failure.
      { okErrors: SLACK_BLOCKS_VALIDATION_ERRORS },
    );
  }

  async viewsOpen(input: SlackViewsOpenInput): Promise<SlackViewsResponse> {
    return this.apiJsonRequest<SlackViewsResponse>("views.open", this.botToken, {
      trigger_id: input.triggerId,
      view: input.view,
    });
  }

  async viewsUpdate(input: SlackViewsUpdateInput): Promise<SlackViewsResponse> {
    if (!input.viewId && !input.externalId) {
      throw new Error("Slack views.update requires viewId or externalId");
    }
    return this.apiJsonRequest<SlackViewsResponse>(
      "views.update",
      this.botToken,
      compactBody({
        view_id: input.viewId,
        external_id: input.externalId,
        hash: input.hash,
        view: input.view,
      }),
    );
  }

  async viewsPush(input: SlackViewsPushInput): Promise<SlackViewsResponse> {
    return this.apiJsonRequest<SlackViewsResponse>("views.push", this.botToken, {
      trigger_id: input.triggerId,
      view: input.view,
    });
  }

  async viewsPublish(input: SlackViewsPublishInput): Promise<SlackViewsResponse> {
    return this.apiJsonRequest<SlackViewsResponse>(
      "views.publish",
      this.botToken,
      compactBody({
        user_id: input.userId,
        view: input.view,
        hash: input.hash,
      }),
      { signal: input.signal },
    );
  }

  async authTest(options: { signal?: AbortSignal } = {}): Promise<SlackAuthTestResponse> {
    const { payload, headers } = await this.apiRequestWithHeaders<SlackAuthTestResponse>(
      "auth.test",
      this.botToken,
      {},
      options,
    );
    return {
      ...payload,
      scopes: parseSlackScopeHeader(headers.get("x-oauth-scopes")),
      acceptedScopes: parseSlackScopeHeader(headers.get("x-accepted-oauth-scopes")),
    };
  }

  async usersInfo(user: string, options: { signal?: AbortSignal } = {}): Promise<SlackUserInfoResponse> {
    return this.apiRequest<SlackUserInfoResponse>("users.info", this.botToken, { user }, options);
  }

  async addReaction(input: SlackReactionInput): Promise<Record<string, unknown>> {
    return this.apiRequest<SlackReactionResponse>(
      "reactions.add",
      this.botToken,
      {
        channel: input.channel,
        timestamp: input.timestamp,
        name: input.name,
      },
      { okErrors: ["already_reacted"] },
    );
  }

  async removeReaction(input: SlackReactionInput): Promise<Record<string, unknown>> {
    return this.apiRequest<SlackReactionResponse>(
      "reactions.remove",
      this.botToken,
      {
        channel: input.channel,
        timestamp: input.timestamp,
        name: input.name,
      },
      { okErrors: ["no_reaction"] },
    );
  }

  async setAssistantThreadStatus(input: SlackAssistantThreadStatusInput): Promise<Record<string, unknown>> {
    const body = compactBody({
      channel_id: input.channelId,
      thread_ts: input.threadTs,
      loading_messages:
        input.loadingMessages && input.loadingMessages.length > 0 ? JSON.stringify(input.loadingMessages) : undefined,
    });
    body.status = input.status;
    return this.apiRequest<SlackAssistantThreadStatusResponse>("assistant.threads.setStatus", this.botToken, body);
  }

  async conversationsList(input: SlackConversationListInput = {}): Promise<SlackConversationListResponse> {
    return this.apiRequest<SlackConversationListResponse>(
      "conversations.list",
      this.botToken,
      compactBody({
        types: input.types ?? "public_channel,private_channel,im,mpim",
        limit: input.limit,
        cursor: input.cursor,
        exclude_archived: input.excludeArchived,
      }),
    );
  }

  async conversationsInfo(input: SlackConversationInfoInput): Promise<SlackConversationInfoResponse> {
    return this.apiRequest<SlackConversationInfoResponse>("conversations.info", this.botToken, {
      channel: input.channel,
    });
  }

  async conversationsHistory(input: SlackConversationHistoryInput): Promise<SlackConversationHistoryResponse> {
    return this.apiRequest<SlackConversationHistoryResponse>(
      "conversations.history",
      this.botToken,
      compactBody({
        channel: input.channel,
        limit: input.limit,
        cursor: input.cursor,
        latest: input.latest,
        oldest: input.oldest,
        inclusive: input.inclusive,
      }),
    );
  }

  async conversationsMembers(input: SlackConversationMembersInput): Promise<SlackConversationMembersResponse> {
    return this.apiRequest<SlackConversationMembersResponse>(
      "conversations.members",
      this.botToken,
      compactBody({
        channel: input.channel,
        limit: input.limit,
        cursor: input.cursor,
      }),
    );
  }

  async conversationsCreate(input: SlackConversationCreateInput): Promise<SlackConversationCreateResponse> {
    return this.apiRequest<SlackConversationCreateResponse>(
      "conversations.create",
      this.botToken,
      compactBody({
        name: input.name,
        is_private: input.isPrivate,
      }),
    );
  }

  async conversationsRename(input: SlackConversationRenameInput): Promise<SlackConversationRenameResponse> {
    return this.apiRequest<SlackConversationRenameResponse>("conversations.rename", this.botToken, {
      channel: input.channel,
      name: input.name,
    });
  }

  async conversationsInvite(input: SlackConversationInviteInput): Promise<SlackConversationInviteResponse> {
    return this.apiRequest<SlackConversationInviteResponse>("conversations.invite", this.botToken, {
      channel: input.channel,
      users: encodeSlackIds(input.userIds),
    });
  }

  async filesList(input: SlackFilesListInput = {}): Promise<SlackFilesListResponse> {
    return this.apiRequest<SlackFilesListResponse>(
      "files.list",
      this.botToken,
      compactBody({
        channel: input.channel,
        user: input.user,
        limit: input.limit,
        cursor: input.cursor,
        ts_from: input.tsFrom,
        ts_to: input.tsTo,
      }),
    );
  }

  async filesInfo(input: SlackFileInfoInput): Promise<SlackFileInfoResponse> {
    return this.apiRequest<SlackFileInfoResponse>("files.info", this.botToken, {
      file: input.file,
    });
  }

  /** Upload text as a file and share it in `channel` (in `threadTs` when given). */
  async uploadTextFile(input: SlackUploadTextFileInput): Promise<SlackUploadTextFileResult> {
    const bytes = Buffer.from(input.content, "utf8");
    const ticket = await this.apiRequest<SlackApiResponse>("files.getUploadURLExternal", this.botToken, {
      filename: input.filename,
      length: String(bytes.byteLength),
    });
    const uploadUrl = typeof ticket.upload_url === "string" ? ticket.upload_url : undefined;
    const fileId = typeof ticket.file_id === "string" ? ticket.file_id : undefined;
    if (!uploadUrl || !fileId) {
      throw new Error("Slack files.getUploadURLExternal did not return upload_url and file_id");
    }
    const upload = await this.fetchSlack("files.upload", uploadUrl, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: bytes,
      signal: AbortSignal.timeout(120_000),
    });
    if (!upload.ok) {
      throw new Error(`Slack file content upload failed: ${upload.status} ${upload.statusText}`.trim());
    }
    let raw: SlackApiResponse;
    try {
      raw = await this.apiRequest<SlackApiResponse>(
        "files.completeUploadExternal",
        this.botToken,
        compactBody({
          files: JSON.stringify([{ id: fileId, title: input.title ?? input.filename }]),
          channel_id: input.channel,
          thread_ts: input.threadTs,
        }),
      );
    } catch (error) {
      // The bytes are already on Slack: what failed is the step that shares them (review N1 of #1242).
      if (!(error instanceof SlackTransportError)) throw error;
      throw new SlackTransportError(
        error.method,
        error.host,
        error.connectionCode,
        error.cause,
        "the file content was uploaded but not shared, and a retry uploads it again",
      );
    }
    return { fileId, raw };
  }

  async canvasesCreate(input: SlackCanvasCreateInput): Promise<SlackCanvasCreateResponse> {
    return this.apiJsonRequest<SlackCanvasCreateResponse>(
      "canvases.create",
      this.botToken,
      compactBody({
        title: input.title,
        document_content: slackCanvasDocumentContent(input.markdown),
        channel_id: input.channelId,
      }),
    );
  }

  async conversationsCanvasesCreate(
    input: SlackConversationCanvasCreateInput,
    options: { okErrors?: readonly string[] } = {},
  ): Promise<SlackCanvasCreateResponse> {
    return this.apiJsonRequest<SlackCanvasCreateResponse>(
      "conversations.canvases.create",
      this.botToken,
      compactBody({
        channel_id: input.channelId,
        title: input.title,
        document_content: slackCanvasDocumentContent(input.markdown),
      }),
      options,
    );
  }

  async canvasesEdit(input: SlackCanvasEditInput): Promise<SlackCanvasEditResponse> {
    return this.apiJsonRequest<SlackCanvasEditResponse>("canvases.edit", this.botToken, {
      canvas_id: input.canvasId,
      changes: input.changes.map(slackCanvasEditChange),
    });
  }

  async canvasesSectionsLookup(input: SlackCanvasSectionsLookupInput): Promise<SlackCanvasSectionsLookupResponse> {
    return this.apiJsonRequest<SlackCanvasSectionsLookupResponse>(
      "canvases.sections.lookup",
      this.botToken,
      compactBody({
        canvas_id: input.canvasId,
        criteria: compactBody({
          section_types: input.sectionTypes,
          contains_text: input.containsText,
        }),
      }),
    );
  }

  async canvasesAccessSet(input: SlackCanvasAccessSetInput): Promise<SlackCanvasAccessResponse> {
    return this.apiJsonRequest<SlackCanvasAccessResponse>(
      "canvases.access.set",
      this.botToken,
      slackCanvasAccessBody({
        canvasId: input.canvasId,
        accessLevel: input.accessLevel,
        userIds: input.userIds,
        channelIds: input.channelIds,
      }),
    );
  }

  async canvasesAccessDelete(input: SlackCanvasAccessInput): Promise<SlackCanvasAccessResponse> {
    return this.apiJsonRequest<SlackCanvasAccessResponse>(
      "canvases.access.delete",
      this.botToken,
      slackCanvasAccessBody({
        canvasId: input.canvasId,
        userIds: input.userIds,
        channelIds: input.channelIds,
      }),
    );
  }

  async canvasesDelete(input: SlackCanvasDeleteInput): Promise<SlackCanvasDeleteResponse> {
    return this.apiJsonRequest<SlackCanvasDeleteResponse>("canvases.delete", this.botToken, {
      canvas_id: input.canvasId,
    });
  }

  async downloadFile(input: SlackDownloadFileInput): Promise<SlackDownloadFileResult> {
    if (input.slackOriginOnly && !isSlackFileDownloadUrl(input.url)) {
      throw new SlackFileOriginRefusedError(hostOf(input.url));
    }
    let res = await this.fetchSlack("files.download", this.fileProxyUrl ?? input.url, {
      method: this.fileProxyUrl ? "POST" : "GET",
      headers: {
        ...this.defaultHeaders,
        authorization: `Bearer ${this.botToken}`,
        ...(this.fileProxyUrl ? { "content-type": "application/json; charset=utf-8" } : {}),
      },
      ...(this.fileProxyUrl
        ? { body: JSON.stringify({ url: input.url, ...(input.maxBytes ? { maxBytes: input.maxBytes } : {}) }) }
        : {}),
      ...(input.slackOriginOnly && !this.fileProxyUrl ? { redirect: "manual" as const } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    if (input.slackOriginOnly && !this.fileProxyUrl) {
      // Follow redirects by hand so each hop is checked first. No hop carries a
      // credential, not even on the same host: the token goes out once, on the first GET.
      let current = input.url;
      for (let hop = 0; res.status >= 300 && res.status < 400; hop += 1) {
        const location = res.headers.get("location");
        await res.body?.cancel();
        const next = location && URL.canParse(location, current) ? new URL(location, current).toString() : "";
        if (!next || !isSlackFileDownloadUrl(next) || hop >= SLACK_FILE_DOWNLOAD_MAX_REDIRECTS) {
          throw new SlackFileOriginRefusedError(hostOf(next));
        }
        current = next;
        res = await this.fetchSlack("files.download", current, {
          method: "GET",
          redirect: "manual",
          signal: AbortSignal.timeout(30_000),
        });
      }
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new SlackFileDownloadHttpError(res.status, res.statusText);
    }

    const maxBytes = input.maxBytes;
    const contentLength = Number(res.headers.get("content-length"));
    if (maxBytes && Number.isFinite(contentLength) && contentLength > maxBytes) {
      await res.body?.cancel();
      throw new SlackFileTooLargeError(contentLength);
    }

    const buffer = maxBytes ? await readBodyWithLimit(res, maxBytes) : Buffer.from(await res.arrayBuffer());
    return {
      buffer,
      contentType: res.headers.get("content-type") ?? undefined,
    };
  }

  /** One request to Slack. A connection that never opened names what was being done and the host it tried. */
  private async fetchSlack(operation: string, url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(url, init);
    } catch (error) {
      throw slackTransportError(operation, url, error) ?? error;
    }
  }

  /** One Web API call, named by its method. */
  private fetchApi(method: string, init: RequestInit): Promise<Response> {
    return this.fetchSlack(method, `${this.apiBaseUrl}/${method}`, init);
  }

  private async apiRequest<T extends SlackApiResponse>(
    method: string,
    token: string,
    body: Record<string, unknown>,
    options: { okErrors?: readonly string[]; signal?: AbortSignal } = {},
  ): Promise<T> {
    const { payload } = await this.apiRequestWithHeaders<T>(method, token, body, options);
    return payload;
  }

  private async apiJsonRequest<T extends SlackApiResponse>(
    method: string,
    token: string,
    body: Record<string, unknown>,
    options: { okErrors?: readonly string[]; signal?: AbortSignal } = {},
  ): Promise<T> {
    const res = await this.fetchApi(method, {
      method: "POST",
      headers: {
        ...this.defaultHeaders,
        authorization: `Bearer ${token}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body),
      ...(options.signal ? { signal: options.signal } : {}),
    });

    if (res.status === 429) throw rateLimitError(method, res.headers);
    const payload = (await res.json()) as T;
    if (!res.ok || payload.ok !== true) {
      const error = payload.error ?? `${res.status} ${res.statusText}`;
      if (payload.ok === false && options.okErrors?.includes(error)) {
        return payload;
      }
      throw new SlackApiError(method, error, formatSlackApiError(payload, error));
    }
    return payload;
  }

  private async apiRequestWithHeaders<T extends SlackApiResponse>(
    method: string,
    token: string,
    body: Record<string, unknown>,
    options: { okErrors?: readonly string[]; signal?: AbortSignal } = {},
  ): Promise<{ payload: T; headers: Headers }> {
    const res = await this.fetchApi(method, {
      method: "POST",
      headers: {
        ...this.defaultHeaders,
        authorization: `Bearer ${token}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: encodeSlackFormBody(body),
      signal: options.signal,
    });

    if (res.status === 429) throw rateLimitError(method, res.headers);
    const payload = (await res.json()) as T;
    // A malformed post or edit acknowledgement does not prove refusal, even if it carries an error name.
    if (
      (method === "chat.postMessage" || method === "chat.postEphemeral" || method === "chat.update") &&
      payload?.ok !== false &&
      !(res.ok && payload?.ok === true)
    )
      throw new Error(`Slack ${method} returned an inconclusive acknowledgement`);
    if (!res.ok || payload.ok !== true) {
      const error = payload.error ?? `${res.status} ${res.statusText}`;
      if (payload.ok === false && options.okErrors?.includes(error)) {
        return { payload, headers: res.headers };
      }
      throw new SlackApiError(method, error, formatSlackApiError(payload, error));
    }
    return { payload, headers: res.headers };
  }
}

/**
 * Slack Web API answered with `ok: false` (or a non-2xx status). It is an
 * expected failure, so CLI and gateway callers get a structured
 * `SLACK_<ERROR>` code instead of an opaque HTTP 500.
 */
// blocks.validate names the rejected target: invalid_blocks, invalid_message or
// invalid_view, each with an `errors` list pointing at what failed.
const SLACK_BLOCKS_VALIDATION_ERRORS = [
  "invalid_blocks",
  "invalid_blocks_format",
  "invalid_message",
  "invalid_view",
] as const;

/**
 * Codes on a fetch that never reached its host: Bun's `ConnectionRefused` (also for a host name that
 * does not resolve) and `FailedToOpenSocket`, and Node's equivalents. Bun's own sentence ("Unable to
 * connect. Is the computer able to access the url?") names neither the host nor the request.
 */
const SLACK_CONNECTION_FAILURE_CODES = new Set([
  "ConnectionRefused",
  "FailedToOpenSocket",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

/**
 * A request to Slack (a Web API call, a file upload or a file download) that never reached its host. It
 * names what was being done and the host it tried (never the path, the query or the token), says nothing
 * was sent, and is retryable. A command's envelope carries `SLACK_UNREACHABLE` with `retryable`,
 * `transient` and `mayHaveRun: false`; the original error is the cause.
 */
export class SlackTransportError extends CliExpectedError {
  readonly retryable = true;

  constructor(
    readonly method: string,
    readonly host: string,
    readonly connectionCode: string,
    cause: unknown,
    /** What an earlier step of the same operation already did; "nothing was sent" when there is none. */
    readonly earlierEffect?: string,
  ) {
    const effect = earlierEffect ?? "nothing was sent";
    super(
      `Slack ${method}: no connection to ${host} (${connectionCode}); ${effect}.`,
      "SLACK_UNREACHABLE",
      1,
      `Check that this machine reaches ${host}, then retry; ${effect}.`,
      { retryable: true, transient: true, mayHaveRun: earlierEffect !== undefined },
    );
    this.name = "SlackTransportError";
    this.cause = cause;
  }
}

/** The typed error for a connection that never opened, or undefined for any other failure. */
/** Read a response body in a stream and cancel it as soon as it passes maxBytes. */
async function readBodyWithLimit(res: Response, maxBytes: number): Promise<Buffer> {
  if (!res.body) {
    const whole = Buffer.from(await res.arrayBuffer());
    if (whole.byteLength > maxBytes) throw new SlackFileTooLargeError(whole.byteLength);
    return whole;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new SlackFileTooLargeError(total);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

export function slackTransportError(method: string, url: string, error: unknown): SlackTransportError | undefined {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  if (typeof code !== "string" || !SLACK_CONNECTION_FAILURE_CODES.has(code)) return undefined;
  const host = URL.canParse(url) ? new URL(url).host : "the Slack API";
  return new SlackTransportError(method, host, code, error);
}

/** A rate limit is definitive even when the body is empty, HTML or unrelated JSON. */
function rateLimitError(method: string, headers: Headers) {
  const value = headers.get("retry-after")?.trim() ?? "";
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : NaN;
  return new SlackApiError(method, "ratelimited", "HTTP 429", Number.isSafeInteger(delay) ? delay : undefined);
}

export class SlackApiError extends CliExpectedError {
  readonly method: string;
  readonly slackError: string;

  constructor(
    method: string,
    slackError: string,
    detail: string = slackError,
    readonly retryAfterMs?: number,
  ) {
    super(
      `Slack ${method} failed: ${detail}`,
      slackApiErrorCode(slackError),
      1,
      `Fix the Slack ${method} request (Slack error: ${slackError}) and retry`,
    );
    this.name = "SlackApiError";
    this.method = method;
    this.slackError = slackError;
  }
}

export function slackApiErrorCode(slackError: string): string {
  const suffix = slackError
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 50);
  return suffix ? `SLACK_${suffix}` : "SLACK_API_ERROR";
}

function compactBody(input: Record<string, unknown>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined && value !== null && value !== "") body[key] = value;
  }
  return body;
}

function encodeSlackIds(ids: readonly string[] | undefined): string | undefined {
  const cleaned = ids?.map((id) => id.trim()).filter(Boolean);
  return cleaned && cleaned.length > 0 ? cleaned.join(",") : undefined;
}

function encodeSlackFormBody(body: Record<string, unknown>): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(body)) {
    if (value === undefined || value === null) continue;
    params.set(key, String(value));
  }
  return params;
}

function slackCanvasDocumentContent(markdown: string | undefined): Record<string, string> | undefined {
  if (!markdown?.trim()) return undefined;
  return { type: "markdown", markdown };
}

function slackCanvasEditChange(input: SlackCanvasEditChange): Record<string, unknown> {
  return compactBody({
    operation: input.operation,
    section_id: input.sectionId,
    document_content: slackCanvasDocumentContent(input.markdown),
    title_content: input.title ? { type: "markdown", markdown: input.title } : undefined,
  });
}

function slackCanvasAccessBody(input: {
  readonly canvasId: string;
  readonly accessLevel?: SlackCanvasAccessLevel;
  readonly userIds?: readonly string[];
  readonly channelIds?: readonly string[];
}): Record<string, unknown> {
  return compactBody({
    canvas_id: input.canvasId,
    access_level: input.accessLevel,
    user_ids: input.userIds,
    channel_ids: input.channelIds,
  });
}

function formatSlackApiError(payload: SlackApiResponse, error: string): string {
  const details = ["needed", "provided"]
    .map((key) => {
      const value = payload[key];
      return typeof value === "string" && value ? `${key}=${value}` : undefined;
    })
    .filter(Boolean);
  return details.length > 0 ? `${error} (${details.join(" ")})` : error;
}

function parseSlackScopeHeader(value: string | null): string[] {
  return (value ?? "")
    .split(",")
    .map((scope) => scope.trim())
    .filter(Boolean);
}
