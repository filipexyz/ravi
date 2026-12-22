/**
 * Pure helpers for `ravi image generate` option resolution.
 *
 * Kept free of provider SDK imports so the command layer can use them without
 * loading the generators: which default model belongs to which provider, how a
 * legacy size/aspect request maps to OpenAI sizes, and which requested options
 * a provider will not honor exactly. Every helper only describes or picks; none
 * changes what a successful request sends beyond skipping a default model that
 * clearly belongs to the other provider.
 */

export type ImageOptionProvider = "gemini" | "openai";

const OPENAI_DIRECT_SIZES = new Set([
  "auto",
  "1024x1024",
  "1536x1024",
  "1024x1536",
  "1792x1024",
  "1024x1792",
  "256x256",
  "512x512",
]);

/** Aspect ratios whose OpenAI size has exactly the requested proportion. */
const OPENAI_EXACT_ASPECT_SIZES: Record<string, string> = {
  "1:1": "1024x1024",
  "3:2": "1536x1024",
  "2:3": "1024x1536",
};

const OPENAI_MODEL_FAMILY = /^(gpt-image|chatgpt-image|dall-e)/i;
const GEMINI_MODEL_FAMILY = /^(models\/)?(gemini|imagen)/i;

export function resolveOpenAIImageSize(input?: { size?: string; aspect?: string }): string | undefined {
  const rawSize = input?.size?.trim();
  if (rawSize) {
    if (OPENAI_DIRECT_SIZES.has(rawSize) || /^\d+x\d+$/.test(rawSize)) return rawSize;
    if (!["1K", "2K", "4K"].includes(rawSize.toUpperCase())) {
      throw new Error(`Invalid OpenAI image size: ${rawSize}`);
    }
  }

  const aspect = input?.aspect?.trim();
  if (!aspect && !rawSize) return undefined;

  const scale = rawSize?.toUpperCase();
  if (scale === "2K" || scale === "4K") {
    // The Images API accepts provider-native pixel sizes. Keep the legacy size
    // intent visible without fabricating unsupported high-res dimensions.
    return "auto";
  }

  if (aspect === "1:1") return "1024x1024";
  if (["9:16", "2:3", "3:4"].includes(aspect ?? "")) return "1024x1536";
  if (["16:9", "21:9", "3:2", "4:3"].includes(aspect ?? "")) return "1536x1024";
  return rawSize ? "1024x1024" : undefined;
}

function isKnownOpenAIImageSize(rawSize: string): boolean {
  return (
    OPENAI_DIRECT_SIZES.has(rawSize) || /^\d+x\d+$/.test(rawSize) || ["1K", "2K", "4K"].includes(rawSize.toUpperCase())
  );
}

/** The provider a model id clearly belongs to, or undefined when it is not recognizable. */
export function imageModelFamily(model: string): ImageOptionProvider | undefined {
  const value = model.trim();
  if (OPENAI_MODEL_FAMILY.test(value)) return "openai";
  if (GEMINI_MODEL_FAMILY.test(value)) return "gemini";
  return undefined;
}

export interface ImageModelDefaultCandidate {
  /** Where the default came from, for the warning text (e.g. "setting image.model"). */
  source: string;
  value?: string | null;
}

/**
 * Pick the first default model that can run on `provider`, in precedence order.
 * A default that clearly belongs to the other provider is skipped with a
 * warning; an unrecognized model id is kept (new model names must keep working).
 * An explicit `--model` never goes through here.
 */
export function pickDefaultImageModel(
  provider: ImageOptionProvider,
  candidates: ImageModelDefaultCandidate[],
): { model?: string; warnings: string[] } {
  const warnings: string[] = [];
  for (const candidate of candidates) {
    const value = candidate.value?.trim();
    if (!value) continue;
    const family = imageModelFamily(value);
    if (family && family !== provider) {
      warnings.push(
        `${candidate.source} "${value}" is ${family === "openai" ? "an" : "a"} ${family} model; ignored for provider ${provider}`,
      );
      continue;
    }
    return { model: value, warnings };
  }
  return { warnings };
}

export interface ImageOptionWarningInput {
  provider: ImageOptionProvider;
  mode: "fast" | "quality";
  aspect?: string;
  size?: string;
  quality?: string;
  format?: string;
  compression?: number;
  background?: string;
}

/**
 * Describe requested options the provider will not honor exactly, so an agent
 * is told what was approximated or ignored instead of finding out from the
 * image. Descriptive only: it never changes the request.
 */
export function imageOptionWarnings(input: ImageOptionWarningInput): string[] {
  const warnings: string[] = [];

  if (input.provider === "gemini") {
    // These values may come from a flag or from agent/instance/setting defaults.
    const ignored: Array<[string, boolean]> = [
      ["quality", Boolean(input.quality)],
      ["format", Boolean(input.format)],
      ["background", Boolean(input.background)],
      ["compression", input.compression !== undefined],
    ];
    for (const [option, present] of ignored) {
      if (present) warnings.push(`${option} is ignored by the gemini provider`);
    }
    const geminiSize = input.size?.trim();
    if (geminiSize && /^\d+x\d+$/.test(geminiSize)) {
      warnings.push(`size ${geminiSize} is an openai pixel size; gemini accepts 1K, 2K or 4K`);
    }
    return warnings;
  }

  if (!input.quality?.trim() && input.mode === "fast") {
    warnings.push(
      'quality defaulted to "low" because --mode is "fast"; pass --quality auto|medium|high or --mode quality for a more detailed image',
    );
  }

  const rawSize = input.size?.trim();
  const aspect = input.aspect?.trim();
  // An invalid size fails in the generator with its own error: nothing to warn about here.
  if (rawSize && !isKnownOpenAIImageSize(rawSize)) return warnings;
  const resolved = resolveOpenAIImageSize({ size: rawSize, aspect });

  const scale = rawSize?.toUpperCase();
  if (scale === "2K" || scale === "4K") {
    warnings.push(
      `size ${rawSize} is not available on openai; sent "auto" so the provider chooses the dimensions${aspect ? ` (aspect ${aspect} is not applied)` : ""}`,
    );
    return warnings;
  }

  if (aspect) {
    if (rawSize && (OPENAI_DIRECT_SIZES.has(rawSize) || /^\d+x\d+$/.test(rawSize))) {
      warnings.push(`aspect ${aspect} is ignored because size ${rawSize} was given`);
    } else if (!resolved) {
      warnings.push(`aspect ${aspect} has no openai size mapping; the provider default size is used`);
    } else if (OPENAI_EXACT_ASPECT_SIZES[aspect] !== resolved) {
      warnings.push(`aspect ${aspect} is approximated to ${resolved} on openai`);
    }
  }

  return warnings;
}

/** Union of two warning lists, order kept, duplicates dropped; ignores anything that is not a string. */
export function mergeWarnings(existing: unknown, next: string[]): string[] {
  const merged: string[] = [];
  for (const item of [...(Array.isArray(existing) ? existing : []), ...next]) {
    if (typeof item === "string" && !merged.includes(item)) merged.push(item);
  }
  return merged;
}
