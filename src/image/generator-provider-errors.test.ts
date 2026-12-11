import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GoogleGenAI } from "@google/genai";
import type OpenAI from "openai";
import { ImageProviderError } from "./errors.js";
import { generateGeminiImage, generateOpenAIImage, resolveImageOptions } from "./generator.js";

let outputDir = "";
beforeAll(() => {
  outputDir = mkdtempSync(join(tmpdir(), "ravi-image-errors-"));
});
afterAll(() => {
  rmSync(outputDir, { recursive: true, force: true });
});

const gemini = (generateContent: () => Promise<unknown>) => ({ models: { generateContent } }) as unknown as GoogleGenAI;
const openai = (generate: () => Promise<unknown>, edit: () => Promise<unknown> = generate) =>
  ({ images: { generate, edit } }) as unknown as OpenAI;

const billing = () =>
  Object.assign(new Error("400 Billing hard limit has been reached."), {
    status: 400,
    code: "billing_hard_limit_reached",
  });

describe("Gemini: only the provider call is classified", () => {
  const options = () => resolveImageOptions({ provider: "gemini", outputDir });

  test("an HTTP failure of the provider becomes a typed error", async () => {
    const error = await generateGeminiImage(
      "a cat",
      options(),
      gemini(async () => {
        throw Object.assign(
          new Error('{"error":{"code":429,"message":"You exceeded your current quota","status":"RESOURCE_EXHAUSTED"}}'),
          {
            status: 429,
          },
        );
      }),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImageProviderError);
    expect((error as ImageProviderError).kind).toBe("quota");
  });

  test("what the model answers in text keeps its own words, even with words the classifier knows", async () => {
    for (const words of [
      "I can't produce a fake invoice for your billing account.",
      "Image generation is unavailable for this kind of request.",
      "The person you describe does not exist in public references.",
      "Here is a poster about the rate limit of the API.",
    ]) {
      const error = await generateGeminiImage(
        "a cat",
        options(),
        gemini(async () => ({ candidates: [{ content: { parts: [{ text: words }] } }] })),
      ).catch((e: unknown) => e);
      expect(error).not.toBeInstanceOf(ImageProviderError);
      expect((error as Error).message).toBe(words);
    }
  });

  test("an answer without content keeps the safety-filter message", async () => {
    const error = await generateGeminiImage(
      "a cat",
      options(),
      gemini(async () => ({ candidates: [] })),
    ).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(ImageProviderError);
    expect((error as Error).message).toContain("blocked by safety filters");
  });
});

describe("OpenAI: only the provider call is classified", () => {
  const options = () => resolveImageOptions({ provider: "openai", outputDir });

  test("a billing failure is typed, retryable=false, and nothing is written", async () => {
    const error = await generateOpenAIImage(
      "a cat",
      options(),
      openai(async () => {
        throw billing();
      }),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImageProviderError);
    expect((error as ImageProviderError).kind).toBe("billing");
    expect((error as ImageProviderError).retryable).toBe(false);
    expect(readdirSync(outputDir).length).toBe(0);
  });

  test("an error that is not the provider's passes through untouched", async () => {
    const plain = new Error("something local");
    const error = await generateOpenAIImage(
      "a cat",
      options(),
      openai(async () => {
        throw plain;
      }),
    ).catch((e: unknown) => e);
    expect(error).toBe(plain);
  });

  test("an empty answer and a missing source file are not provider failures", async () => {
    const empty = await generateOpenAIImage(
      "a cat",
      options(),
      openai(async () => ({ data: [] })),
    ).catch((e: unknown) => e);
    expect(empty).not.toBeInstanceOf(ImageProviderError);
    expect((empty as Error).message).toBe("OpenAI returned no image data.");
    const missing = join(outputDir, "does-not-exist.png");
    expect(existsSync(missing)).toBe(false);
    const noFile = await generateOpenAIImage(
      "a cat",
      resolveImageOptions({ provider: "openai", outputDir, source: missing }),
      openai(async () => ({ data: [] })),
    ).catch((e: unknown) => e);
    expect(noFile).not.toBeInstanceOf(ImageProviderError);
  });
});
