import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureImageOutputDir, generateImage, normalizeImageProvider, resolveImageOptions } from "./generator.js";
import { resolveOpenAIImageSize } from "./options.js";

describe("image generator options", () => {
  it("normalizes provider aliases", () => {
    expect(normalizeImageProvider("openai")).toBe("openai");
    expect(normalizeImageProvider("gpt-image")).toBe("openai");
    expect(normalizeImageProvider("google")).toBe("gemini");
  });

  it("requires an explicit or configured provider", () => {
    expect(() => resolveImageOptions({ mode: "quality", aspect: "16:9", size: "2K" })).toThrow(
      "Image provider not configured",
    );
  });

  it("keeps Gemini available when explicitly selected", () => {
    const original = process.env.GEMINI_IMAGE_MODEL;
    delete process.env.GEMINI_IMAGE_MODEL;
    try {
      const resolved = resolveImageOptions({ provider: "gemini", mode: "quality", aspect: "16:9", size: "2K" });
      expect(resolved.provider).toBe("gemini");
      expect(resolved.model).toBe("gemini-3-pro-image-preview");
      expect(resolved.aspect).toBe("16:9");
      expect(resolved.size).toBe("2K");
    } finally {
      if (original === undefined) delete process.env.GEMINI_IMAGE_MODEL;
      else process.env.GEMINI_IMAGE_MODEL = original;
    }
  });

  it("defaults OpenAI to gpt-image-2", () => {
    const original = process.env.OPENAI_IMAGE_MODEL;
    delete process.env.OPENAI_IMAGE_MODEL;
    try {
      const resolved = resolveImageOptions({ provider: "openai", mode: "quality" });
      expect(resolved.provider).toBe("openai");
      expect(resolved.model).toBe("gpt-image-2");
      expect(resolved.quality).toBe("high");
    } finally {
      if (original === undefined) delete process.env.OPENAI_IMAGE_MODEL;
      else process.env.OPENAI_IMAGE_MODEL = original;
    }
  });

  it("maps aspect ratio to OpenAI native sizes", () => {
    expect(resolveOpenAIImageSize({ aspect: "1:1" })).toBe("1024x1024");
    expect(resolveOpenAIImageSize({ aspect: "9:16" })).toBe("1024x1536");
    expect(resolveOpenAIImageSize({ aspect: "16:9" })).toBe("1536x1024");
  });

  it("passes through explicit pixel sizes for OpenAI", () => {
    expect(resolveOpenAIImageSize({ size: "1536x1024" })).toBe("1536x1024");
  });

  it("still rejects an unknown OpenAI size, directly and through option resolution", () => {
    expect(() => resolveOpenAIImageSize({ size: "huge" })).toThrow("Invalid OpenAI image size: huge");
    expect(() => resolveImageOptions({ provider: "openai", size: "huge" })).toThrow("Invalid OpenAI image size: huge");
  });

  it("accepts the legacy sizes and pixel sizes on the OpenAI path", () => {
    expect(resolveImageOptions({ provider: "openai", size: "1K" }).size).toBe("1024x1024");
    expect(resolveImageOptions({ provider: "openai", size: "4k" }).size).toBe("auto");
    expect(resolveImageOptions({ provider: "openai", size: "1792x1024" }).size).toBe("1792x1024");
  });

  describe("output folder", () => {
    let scratch: string;
    let originalKey: string | undefined;

    beforeEach(() => {
      scratch = mkdtempSync(join(tmpdir(), "ravi-image-out-"));
      originalKey = process.env.OPENAI_API_KEY;
      // No key: the provider step fails right after the folder step, so no network call can happen.
      delete process.env.OPENAI_API_KEY;
    });

    afterEach(() => {
      rmSync(scratch, { recursive: true, force: true });
      if (originalKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalKey;
    });

    it("creates a missing output folder before the provider is called", async () => {
      const outputDir = join(scratch, "missing", "nested");
      await expect(generateImage("a cat", { provider: "openai", outputDir })).rejects.toThrow(
        "OPENAI_API_KEY not configured",
      );
      expect(existsSync(outputDir)).toBe(true);
    });

    it("fails before the provider when the folder cannot be created, and says no image was requested", async () => {
      const blocker = join(scratch, "a-file");
      writeFileSync(blocker, "not a folder");
      const outputDir = join(blocker, "out");
      let message = "";
      try {
        await generateImage("a cat", { provider: "openai", outputDir });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain("Cannot create the image output folder");
      expect(message).toContain("No image was requested");
      expect(message).not.toContain("OPENAI_API_KEY");
    });

    it("keeps an existing folder untouched", () => {
      const outputDir = join(scratch, "present");
      ensureImageOutputDir(outputDir);
      writeFileSync(join(outputDir, "keep.txt"), "x");
      ensureImageOutputDir(outputDir);
      expect(existsSync(join(outputDir, "keep.txt"))).toBe(true);
    });
  });
});
