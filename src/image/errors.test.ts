import { describe, expect, test } from "bun:test";
import {
  classifyImageProviderError,
  describeImageFailure,
  ImageProviderError,
  withImageProviderErrors,
} from "./errors.js";

// Texts are the ones the provider returned for real failed image artifacts
// (prompts, ids and paths removed). Tokens are assembled at run time.
const openaiHardLimit = Object.assign(new Error("400 Billing hard limit has been reached."), {
  status: 400,
  code: "billing_hard_limit_reached",
});
const geminiModelNotFound = Object.assign(
  new Error(
    JSON.stringify({
      error: {
        code: 404,
        message:
          "models/gpt-image-2 is not found for API version v1beta, or is not supported for generateContent. Call ListModels to see the list of available models and their supported methods.",
        status: "NOT_FOUND",
      },
    }),
  ),
  { status: 404 },
);
const geminiQuota = Object.assign(
  new Error(
    JSON.stringify({
      error: {
        code: 429,
        message:
          "You exceeded your current quota, please check your plan and billing details. For more information on this error, head to the rate limits page. Please retry in 41s.",
        status: "RESOURCE_EXHAUSTED",
      },
    }),
  ),
  { status: 429 },
);
const openaiRate = Object.assign(new Error("429 Rate limit reached for images per minute. Please try again in 6s."), {
  status: 429,
  code: "rate_limit_exceeded",
});

function kind(provider: "openai" | "gemini", error: unknown) {
  return classifyImageProviderError(provider, error);
}

describe("classifyImageProviderError", () => {
  test("billing hard limit is billing and never retryable", () => {
    const typed = kind("openai", openaiHardLimit);
    expect(typed?.kind).toBe("billing");
    expect(typed?.retryable).toBe(false);
    expect(typed?.mayHaveRun).toBe(false);
    expect(typed?.status).toBe(400);
    expect(typed?.ownerMessage).toContain("limite de cobrança");
  });

  test("a 404 model failure is model_not_found even when the body is a JSON string", () => {
    const typed = kind("gemini", geminiModelNotFound);
    expect(typed?.kind).toBe("model_not_found");
    expect(typed?.retryable).toBe(false);
    expect(typed?.agentSummary()).toContain("--model");
  });

  test("an exhausted quota stays quota even though the text asks to retry and mentions billing", () => {
    const typed = kind("gemini", geminiQuota);
    expect(typed?.kind).toBe("quota");
    expect(typed?.retryable).toBe(false);
  });

  test("a per-minute rate limit is retryable and carries the wait", () => {
    const typed = kind("openai", openaiRate);
    expect(typed?.kind).toBe("rate_limit");
    expect(typed?.retryable).toBe(true);
    expect(typed?.retryAfterSeconds).toBe(6);
    expect(typed?.agentSummary()).toContain("~6s");
  });

  test("invalid input, auth and unavailable are separate kinds", () => {
    expect(
      kind("openai", Object.assign(new Error("400 Invalid size"), { status: 400, code: "invalid_request_error" }))
        ?.kind,
    ).toBe("invalid_input");
    expect(kind("openai", Object.assign(new Error("401 unauthorized"), { status: 401 }))?.kind).toBe("auth");
    const down = kind("gemini", Object.assign(new Error("503 The model is overloaded"), { status: 503 }));
    expect(down?.kind).toBe("unavailable");
    expect(down?.retryable).toBe(true);
    expect(down?.mayHaveRun).toBe(true);
    expect(kind("openai", new Error("fetch failed: ECONNRESET"))?.kind).toBe("unavailable");
  });

  test("local failures and unrelated errors are not wrapped", () => {
    const enoent = Object.assign(new Error("ENOENT: no such file or directory, open '/x/ravi-image-1.png'"), {
      code: "ENOENT",
    });
    expect(kind("openai", enoent)).toBeUndefined();
    // A local errno whose text happens to contain a provider word must still be left alone.
    const eacces = Object.assign(new Error("EACCES: permission denied, open '/x/out.png' (disk unavailable)"), {
      code: "EACCES",
    });
    expect(kind("openai", eacces)).toBeUndefined();
    expect(
      kind("gemini", new Error("Gemini returned no content. The prompt may have been blocked by safety filters.")),
    ).toBeUndefined();
    expect(kind("openai", new Error("OPENAI_API_KEY not configured. Add it to ~/.ravi/.env"))).toBeUndefined();
  });

  test("an already typed error is returned as is", () => {
    const typed = kind("openai", openaiHardLimit)!;
    expect(classifyImageProviderError("openai", typed)).toBe(typed);
  });

  test("the secret in a provider text never reaches the message, the owner text or the agent summary", () => {
    const secret = ["sk", "proj", "FIXTUREKEY1234567890abcdef"].join("-");
    const typed = kind(
      "openai",
      Object.assign(
        new Error(`401 Incorrect API key provided: ${secret}. You can find your API key at the dashboard.`),
        { status: 401 },
      ),
    )!;
    for (const text of [typed.message, typed.providerMessage, typed.ownerMessage, typed.agentSummary()]) {
      expect(text).not.toContain("FIXTUREKEY1234567890abcdef");
    }
  });

  test("the owner sentence carries no request id, credential label or provider dump", () => {
    for (const error of [openaiHardLimit, geminiModelNotFound, geminiQuota, openaiRate]) {
      const typed = kind("gemini", error)!;
      expect(typed.ownerMessage).not.toMatch(/req_|rctx_|ctx_|sk-|Bearer|\{|HTTP|https?:/);
      expect(typed.ownerMessage.startsWith("Não consegui gerar a imagem")).toBe(true);
    }
  });
});

describe("withImageProviderErrors", () => {
  test("wraps a recognizable provider failure and keeps the cause", async () => {
    const error = await withImageProviderErrors("openai", async () => {
      throw openaiHardLimit;
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImageProviderError);
    expect((error as ImageProviderError).cause).toBe(openaiHardLimit);
  });

  test("passes through errors it does not recognize", async () => {
    const plain = new Error("something local");
    const error = await withImageProviderErrors("gemini", async () => {
      throw plain;
    }).catch((e: unknown) => e);
    expect(error).toBe(plain);
  });

  test("returns the value when the call succeeds", async () => {
    expect(await withImageProviderErrors("openai", async () => 42)).toBe(42);
  });
});

describe("describeImageFailure", () => {
  test("a typed failure gives the artifact a summary, typed details and a notice with the agent facts", () => {
    const failure = describeImageFailure(kind("openai", openaiHardLimit));
    expect(failure.details).toEqual({ kind: "billing", retryable: false, mayHaveRun: false, status: 400 });
    expect(failure.summary).toContain("(billing)");
    expect(failure.ownerNotice).toContain("Não consegui gerar a imagem");
    expect(failure.ownerNotice).toContain("[agente:");
    expect(failure.ownerNotice).toContain("repetir: não");
  });

  test("an untyped failure keeps its text but loses any secret, and has no typed details", () => {
    const secret = ["sk", "proj", "FIXTUREKEY1234567890abcdef"].join("-");
    const failure = describeImageFailure(new Error(`custom failure with ${secret}`));
    expect(failure.details).toBeUndefined();
    expect(failure.message).not.toContain("FIXTUREKEY1234567890abcdef");
    expect(failure.summary.startsWith("Image generation failed:")).toBe(true);
    expect(failure.ownerNotice).not.toContain("FIXTUREKEY1234567890abcdef");
  });
});
