import { describe, expect, it } from "bun:test";
import {
  imageModelFamily,
  imageOptionWarnings,
  mergeWarnings,
  pickDefaultImageModel,
  resolveOpenAIImageSize,
} from "./options.js";

describe("imageModelFamily", () => {
  it("recognizes each provider's model ids", () => {
    expect(imageModelFamily("gpt-image-2")).toBe("openai");
    expect(imageModelFamily("dall-e-3")).toBe("openai");
    expect(imageModelFamily("chatgpt-image-latest")).toBe("openai");
    expect(imageModelFamily("gemini-3-pro-image-preview")).toBe("gemini");
    expect(imageModelFamily("models/gemini-3.1-flash-image-preview")).toBe("gemini");
    expect(imageModelFamily("imagen-4")).toBe("gemini");
  });

  it("does not guess for ids it does not know", () => {
    expect(imageModelFamily("some-future-image-model")).toBeUndefined();
    expect(imageModelFamily("")).toBeUndefined();
  });
});

describe("pickDefaultImageModel", () => {
  it("takes the first default that fits the provider", () => {
    expect(
      pickDefaultImageModel("openai", [
        { source: "agent image_model", value: "gpt-image-2" },
        { source: "env RAVI_IMAGE_MODEL", value: "dall-e-3" },
      ]),
    ).toEqual({ model: "gpt-image-2", warnings: [] });
  });

  it("skips a model of the other provider with a warning that names its source", () => {
    expect(
      pickDefaultImageModel("gemini", [
        { source: "setting image.model", value: "gpt-image-2" },
        { source: "env RAVI_IMAGE_MODEL", value: "gemini-3-pro-image-preview" },
      ]),
    ).toEqual({
      model: "gemini-3-pro-image-preview",
      warnings: ['setting image.model "gpt-image-2" is an openai model; ignored for provider gemini'],
    });
  });

  it("returns no model when every default belongs to the other provider", () => {
    const picked = pickDefaultImageModel("gemini", [{ source: "agent image_model", value: "gpt-image-2" }]);
    expect(picked.model).toBeUndefined();
    expect(picked.warnings).toHaveLength(1);
  });

  it("keeps an unrecognized id so new model names keep working", () => {
    expect(pickDefaultImageModel("openai", [{ source: "setting image.model", value: "gpt-future" }]).model).toBe(
      "gpt-future",
    );
    expect(pickDefaultImageModel("gemini", [{ source: "setting image.model", value: "banana-9" }]).model).toBe(
      "banana-9",
    );
  });

  it("ignores empty values", () => {
    expect(
      pickDefaultImageModel("openai", [
        { source: "agent image_model", value: "  " },
        { source: "setting image.model", value: null },
      ]),
    ).toEqual({ warnings: [] });
  });
});

describe("imageOptionWarnings", () => {
  const base = { mode: "quality" as const };

  it("is silent when the request is honored exactly", () => {
    expect(imageOptionWarnings({ ...base, provider: "openai", aspect: "1:1" })).toEqual([]);
    expect(imageOptionWarnings({ ...base, provider: "openai", aspect: "3:2" })).toEqual([]);
    expect(imageOptionWarnings({ ...base, provider: "openai", size: "1536x1024" })).toEqual([]);
    expect(imageOptionWarnings({ ...base, provider: "gemini", aspect: "21:9", size: "2K" })).toEqual([]);
  });

  it("warns when quality falls back to low because of the fast mode", () => {
    expect(imageOptionWarnings({ mode: "fast", provider: "openai" })[0]).toContain('quality defaulted to "low"');
    expect(imageOptionWarnings({ mode: "fast", provider: "openai", quality: "auto" })).toEqual([]);
    expect(imageOptionWarnings({ mode: "quality", provider: "openai" })).toEqual([]);
  });

  it("warns that 2K and 4K are sent as auto, and that the aspect is not applied", () => {
    expect(imageOptionWarnings({ ...base, provider: "openai", size: "4K" })).toEqual([
      'size 4K is not available on openai; sent "auto" so the provider chooses the dimensions',
    ]);
    expect(imageOptionWarnings({ ...base, provider: "openai", size: "2K", aspect: "16:9" })).toEqual([
      'size 2K is not available on openai; sent "auto" so the provider chooses the dimensions (aspect 16:9 is not applied)',
    ]);
  });

  it("warns when an aspect is approximated to a native size", () => {
    expect(imageOptionWarnings({ ...base, provider: "openai", aspect: "21:9" })).toEqual([
      "aspect 21:9 is approximated to 1536x1024 on openai",
    ]);
    expect(imageOptionWarnings({ ...base, provider: "openai", aspect: "9:16" })).toEqual([
      "aspect 9:16 is approximated to 1024x1536 on openai",
    ]);
    expect(resolveOpenAIImageSize({ aspect: "21:9" })).toBe("1536x1024");
  });

  it("warns when an explicit size overrides the aspect, or an aspect has no mapping", () => {
    expect(imageOptionWarnings({ ...base, provider: "openai", size: "1024x1024", aspect: "16:9" })).toEqual([
      "aspect 16:9 is ignored because size 1024x1024 was given",
    ]);
    expect(imageOptionWarnings({ ...base, provider: "openai", aspect: "5:4" })).toEqual([
      "aspect 5:4 has no openai size mapping; the provider default size is used",
    ]);
  });

  it("warns about every option gemini ignores, and only those present", () => {
    expect(
      imageOptionWarnings({
        ...base,
        provider: "gemini",
        quality: "high",
        format: "png",
        compression: 0,
        background: "opaque",
      }),
    ).toEqual([
      "quality is ignored by the gemini provider",
      "format is ignored by the gemini provider",
      "background is ignored by the gemini provider",
      "compression is ignored by the gemini provider",
    ]);
    expect(imageOptionWarnings({ ...base, provider: "gemini", format: "png" })).toEqual([
      "format is ignored by the gemini provider",
    ]);
  });

  it("stays quiet on an invalid size so the generator reports its own error", () => {
    expect(imageOptionWarnings({ ...base, provider: "openai", size: "huge" })).toEqual([]);
  });
});

describe("gemini pixel sizes", () => {
  it("warns that a WxH size is an OpenAI size", () => {
    expect(imageOptionWarnings({ mode: "quality", provider: "gemini", size: "1536x1024" })).toEqual([
      "size 1536x1024 is an openai pixel size; gemini accepts 1K, 2K or 4K",
    ]);
    expect(imageOptionWarnings({ mode: "quality", provider: "gemini", size: "2K" })).toEqual([]);
  });
});

describe("mergeWarnings", () => {
  it("keeps order and drops duplicates", () => {
    expect(mergeWarnings(["a", "b"], ["b", "c"])).toEqual(["a", "b", "c"]);
  });

  it("ignores a missing or malformed existing value", () => {
    expect(mergeWarnings(undefined, ["x"])).toEqual(["x"]);
    expect(mergeWarnings("nope", ["x"])).toEqual(["x"]);
    expect(mergeWarnings([1, null, "ok"], ["x"])).toEqual(["ok", "x"]);
  });
});
