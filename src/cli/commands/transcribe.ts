/**
 * Transcribe Commands - Audio transcription
 */

import "reflect-metadata";
import { existsSync } from "node:fs";
import { z } from "zod";
import { Group, Command, CommandAccess, Arg, Option, Returns } from "../decorators.js";
import { fail } from "../context.js";
import { resolveCallerPath } from "../caller-cwd.js";
import { contractFail } from "../agent-contract.js";
import { SUPPORTED_AUDIO_EXTENSIONS, inferAudioMimeType, transcribeFile } from "../../transcribe/service.js";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";

const transcribeFileReturnSchema = z.object({
  success: z.literal(true),
  transcription: z
    .object({
      text: z.string(),
      provider: z.string().optional(),
      model: z.string().optional(),
      duration: z.number().optional(),
      chunks: z.number().optional(),
      segments: z.array(z.record(z.string(), z.unknown())).optional(),
    })
    .passthrough(),
  source: z.object({
    filePath: z.string(),
    mimeType: z.string(),
    sizeBytes: z.number(),
    sizeMB: z.number(),
  }),
  options: z.object({
    lang: z.string(),
  }),
});

@Group({
  name: "transcribe",
  description: "Audio transcription",
  scope: "open",
})
export class TranscribeCommands {
  @Command({ name: "file", description: "Transcribe a local audio file" })
  @CommandAccess({ kind: "mutate", resource: "transcribe", action: "file", risk: "high" })
  @Returns(transcribeFileReturnSchema)
  async file(
    @Arg("path", { description: "Path to audio file" }) filePath: string,
    @Option({ flags: "--lang <lang>", description: "Language code (default: pt)", defaultValue: "pt" }) _lang?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    // Validate local input before any provider call.
    const mimetype = inferAudioMimeType(filePath);
    if (!mimetype) {
      fail(`Unsupported audio format. Supported: ${SUPPORTED_AUDIO_EXTENSIONS.join(", ")}`);
    }
    // The daemon reads the file with its own authority: the caller must be able to read it.
    const absPath = resolveCallerPath(filePath, "read");
    if (!existsSync(absPath)) {
      contractFail("transcribe file", "FILE_NOT_FOUND", "Audio file was not found.", {
        ...{
          asJson,
          details: {
            ...errorDiagnostic("The requested audio file does not exist.", {
              operation: "transcribe file",
              file: absPath,
              code: "ENOENT",
            }),
            suggestedAction: "Check the local audio file path and re-run",
          },
        },
        diagnostic: errorDiagnostic("Audio file was not found.", { operation: "transcribe file" }),
      });
    }

    if (!asJson) {
      console.log(`Transcribing ${absPath} (${mimetype})...`);
    }

    let result: Awaited<ReturnType<typeof transcribeFile>>;
    try {
      result = await transcribeFile({ filePath: absPath, mimeType: mimetype, language: _lang ?? "pt" });
    } catch (error) {
      contractFail("transcribe file", "TRANSCRIBE_FAILED", "Audio transcription failed.", {
        ...{
          asJson,
          details: {
            ...errorDiagnostic(error, { operation: "transcribe file", file: absPath }),
            retryable: true,
            suggestedAction: "Resolve the reported provider or file error, then retry",
          },
        },
        diagnostic: errorDiagnostic(error, { operation: "transcribe file" }),
      });
    }

    const payload = {
      success: true,
      transcription: {
        text: result.text,
        ...(result.provider ? { provider: result.provider } : {}),
        ...(result.model ? { model: result.model } : {}),
        ...(result.duration !== undefined ? { duration: result.duration } : {}),
        ...(result.chunks !== undefined ? { chunks: result.chunks } : {}),
        ...(result.segments !== undefined ? { segments: result.segments } : {}),
      },
      source: result.source,
      options: {
        lang: _lang ?? "pt",
      },
    };

    if (asJson) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      if (result.chunks && result.chunks > 1) {
        console.log(`\n✓ Transcribed in ${result.chunks} chunks (${result.duration?.toFixed(0)}s total)\n`);
      } else {
        console.log(`\n✓ Transcribed${result.duration ? ` (${result.duration.toFixed(0)}s)` : ""}\n`);
      }

      console.log(result.text);
    }

    return payload;
  }
}
