/**
 * Media Commands - Send media files (images, videos, audio, documents)
 */

import "reflect-metadata";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { z } from "zod";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import { Group, Command, CommandAccess, Arg, Option, Returns } from "../decorators.js";
import { getContext } from "../context.js";
import { resolveCallerPath } from "../caller-cwd.js";
import { contractDryRun, contractFail } from "../agent-contract.js";
import { looseObjectSchema } from "../return-schemas.js";
import { inferMediaMimeType, inferMediaType, sendMediaWithOmniCli } from "../media-send.js";
import { NativeMediaSendError } from "../media-send-native-error.js";
import { assertMediaTargetIsTurnChat } from "../media-send-turn-chat.js";
import { CliExpectedError } from "../expected-error.js";
import { MEDIA_SEND_COMMAND_ACCESS } from "../media-send-access.js";
import {
  FILE_NOT_FOUND_CODE,
  FILE_NOT_FOUND_MESSAGE,
  FILE_NOT_FOUND_SUGGESTED_ACTION,
  mapMediaSendFailure,
} from "../media-send-auth.js";

const mediaSendReturnSchema = z.object({
  success: z.literal(true),
  media: z
    .object({
      filePath: z.string(),
      filename: z.string(),
      mimeType: z.string(),
      type: z.string(),
      caption: z.string().optional(),
      voiceNote: z.boolean(),
    })
    .passthrough(),
  target: z
    .object({
      channel: z.string().optional(),
      accountId: z.string(),
      instanceId: z.string(),
      chatId: z.string(),
      threadId: z.string().optional(),
    })
    .passthrough(),
  delivery: looseObjectSchema,
});

@Group({
  name: "media",
  description: "Media sending",
  scope: "open",
})
export class MediaCommands {
  @Command({ name: "send", description: "Send a media file (image, video, audio, document)" })
  @CommandAccess(MEDIA_SEND_COMMAND_ACCESS)
  @Returns(mediaSendReturnSchema)
  async send(
    @Arg("filePath", { description: "Path to the file to send" }) filePath: string,
    @Option({ flags: "--caption <text>", description: "Caption for the media" }) caption?: string,
    @Option({ flags: "--channel <channel>", description: "Target channel (informational override)" }) channel?: string,
    @Option({ flags: "--to <chatId>", description: "Target chat ID" }) to?: string,
    @Option({ flags: "--account <id>", description: "Ravi account/instance alias" }) account?: string,
    @Option({ flags: "--thread-id <id>", description: "Thread/topic ID override" }) threadId?: string,
    @Option({ flags: "--ptt", description: "Send audio as voice note (PTT)" }) ptt?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({
      flags: "--execute",
      description: "Actually send the media; default is a dry-run that only shows the plan (exit 3)",
    })
    execute?: boolean,
  ) {
    // The daemon reads this path with its own filesystem authority, so the
    // caller must be able to read it (use:tool:Read; a person held below the
    // agent only inside the session workspace and temp). Checked before the
    // existence probe so a refused path never reveals whether it exists.
    // Validation BEFORE the brake: a missing file is an execution error (exit 1),
    // not something --execute should be spent on.
    const absPath = resolveCallerPath(filePath, "read");
    if (!existsSync(absPath)) {
      contractFail("media send", FILE_NOT_FOUND_CODE, FILE_NOT_FOUND_MESSAGE, {
        asJson,
        diagnostic: errorDiagnostic("The source file does not exist on the local filesystem.", {
          operation: "media send",
          provider: "filesystem",
          code: "ENOENT",
        }),
        details: {
          suggestedAction: FILE_NOT_FOUND_SUGGESTED_ACTION,
        },
      });
    }

    const mimeType = inferMediaMimeType(absPath);
    const type = inferMediaType(mimeType);
    const source = getContext()?.source;
    // A person's turn sends media only to its own chat: refused here, before the dry-run plan and any delivery.
    const explicitTarget = {
      ...(channel ? { channel } : {}),
      ...(account ? { accountId: account } : {}),
      ...(to ? { chatId: to } : {}),
      ...(threadId ? { threadId } : {}),
    };
    assertMediaTargetIsTurnChat(explicitTarget);

    if (execute !== true) {
      // Write brake (Manual v2 7.8): media reaches a real chat on a live channel
      // and cannot be reliably unsent, so dry-run by default and exit 3 BEFORE
      // any omni/Slack delivery call.
      contractDryRun(
        "media send",
        {
          fileName: basename(absPath),
          mimeType,
          mediaType: type,
          captionPresent: Boolean(caption),
          voiceNote: ptt === true,
          target: {
            channel: channel ?? source?.channel ?? null,
            accountId: account ?? source?.accountId ?? null,
            chatIdPresent: Boolean(to ?? source?.chatId),
            threadIdPresent: Boolean(threadId ?? source?.threadId),
          },
        },
        { asJson },
      );
    }

    try {
      const sent = await sendMediaWithOmniCli({
        filePath: absPath,
        caption,
        voiceNote: ptt === true,
        target: explicitTarget,
      });

      const payload = {
        success: true,
        media: {
          filePath: sent.filePath,
          filename: sent.filename,
          mimeType: sent.mimeType,
          type: sent.type,
          ...(caption ? { caption } : {}),
          voiceNote: ptt === true && sent.type === "audio",
        },
        target: {
          ...(sent.target.channel ? { channel: sent.target.channel } : {}),
          accountId: sent.target.accountId,
          instanceId: sent.target.instanceId,
          chatId: sent.target.chatId,
          ...(sent.target.threadId ? { threadId: sent.target.threadId } : {}),
        },
        delivery: sent.delivery,
      };

      if (asJson) {
        console.log(JSON.stringify(payload, null, 2));
      } else if (sent.delivery.transport === "channel-outbound" && sent.delivery.status === "queued") {
        console.log(`… ${sent.type} queued: ${sent.filename} (not confirmed yet: ${sent.delivery.note ?? "waiting"})`);
      } else {
        const deliverySuffix = sent.delivery.messageId ? ` (${sent.delivery.messageId})` : "";
        console.log(`✓ ${sent.type} sent: ${sent.filename}${deliverySuffix}`);
      }
      if (!asJson && sent.delivery.transport === "channel-outbound") {
        for (const warning of sent.delivery.warnings) console.log(`! ${warning}`);
      }

      return payload;
    } catch (error) {
      if (error instanceof CliExpectedError) throw error;
      if (error instanceof NativeMediaSendError) {
        const code =
          error.code === "invalid_media"
            ? "INVALID_MEDIA"
            : error.code === "queue_error"
              ? "MEDIA_QUEUE_ERROR"
              : "MEDIA_DELIVERY_FAILED";
        contractFail("media send", code, error.message, {
          asJson,
          diagnostic: errorDiagnostic(error, {
            operation: "media send",
            provider: "channel-outbound",
            code: error.code,
          }),
          details: {
            retryable: error.retryable,
            suggestedAction:
              error.code === "invalid_media"
                ? "Check the file (it must be a regular file outside the Ravi state directory, within the size limit) and re-run"
                : "Check the channel status (ravi channels status) and re-run",
          },
        });
      }
      const mapped = mapMediaSendFailure(
        error,
        (channel ?? source?.channel)?.toLowerCase() === "slack" ? "slack" : "omni",
      );
      contractFail("media send", mapped.code, mapped.message, {
        asJson,
        diagnostic: { cause: mapped.cause, context: mapped.context },
        details: {
          retryable: mapped.retryable,
          suggestedAction: mapped.suggestedAction,
        },
      });
    }
  }
}
