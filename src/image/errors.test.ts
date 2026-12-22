import { describe, expect, test } from "bun:test";
import { expectedErrorToContractError } from "../cli/agent-contract.js";
import { CliExpectedError } from "../cli/expected-error.js";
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
    expect(typed?.retryAfterSeconds).toBeUndefined();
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
    const refused = new TypeError("fetch failed", {
      cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    });
    expect(kind("openai", refused)?.kind).toBe("unavailable");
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

describe("text without a structural sign is never a provider failure", () => {
  test("the model's own words, a thrown string and a local code stay untyped", () => {
    for (const words of [
      "The character you described does not exist in public references.",
      "Image generation is unavailable for this kind of request.",
      "I can't produce a fake invoice for your billing account.",
      "Here is a poster about the rate limit of the API.",
    ]) {
      expect(kind("gemini", new Error(words))).toBeUndefined();
    }
    expect(kind("openai", "429 too many requests")).toBeUndefined();
    expect(kind("openai", Object.assign(new Error("does not exist"), { code: "ERR_MODULE" }))).toBeUndefined();
    const eacces = Object.assign(new Error("EACCES: permission denied, open '/x/out.png' (disk unavailable)"), {
      code: "EACCES",
    });
    expect(kind("openai", eacces)).toBeUndefined();
  });

  test("an SDK error class without a status still counts, and so does a network code on the cause", () => {
    class RateLimitError extends Error {}
    expect(kind("openai", new RateLimitError("Rate limit reached for images per minute."))?.kind).toBe("rate_limit");
    const connection = Object.assign(new Error("Connection error."), { cause: { code: "ENOTFOUND" } });
    expect(kind("openai", connection)?.kind).toBe("unavailable");
  });
});

describe("provider texts seen in production", () => {
  const gemini = (code: number, status: string, message: string) =>
    Object.assign(new Error(JSON.stringify({ error: { code, message, status } })), { status: code });

  test("an invalid Gemini key is auth, not a bad request", () => {
    const typed = kind("gemini", gemini(400, "INVALID_ARGUMENT", "API key not valid. Please pass a valid API key."));
    expect(typed?.kind).toBe("auth");
    expect(typed?.ownerMessage).not.toContain("reformular");
  });

  test("billing that is not active or not enabled is billing", () => {
    const inactive = Object.assign(new Error("400 Your account is not active, please check your billing details"), {
      status: 400,
      code: "billing_not_active",
    });
    expect(kind("openai", inactive)?.kind).toBe("billing");
    expect(kind("gemini", gemini(403, "PERMISSION_DENIED", "This model requires billing to be enabled"))?.kind).toBe(
      "billing",
    );
    expect(
      kind(
        "gemini",
        gemini(400, "FAILED_PRECONDITION", "The free tier is not available in your country. Please enable billing"),
      )?.kind,
    ).toBe("billing");
  });

  test("a per-minute Gemini limit clears by itself; a daily one does not", () => {
    const minute = kind(
      "gemini",
      gemini(
        429,
        "RESOURCE_EXHAUSTED",
        "Quota exceeded for metric generate_content requests, limit: 10 per minute. Please retry in 7s.",
      ),
    );
    expect(minute?.kind).toBe("rate_limit");
    expect(minute?.retryable).toBe(true);
    expect(minute?.retryAfterSeconds).toBe(7);
    const day = kind("gemini", gemini(429, "RESOURCE_EXHAUSTED", "Quota exceeded for metric, limit: 100 per day."));
    expect(day?.kind).toBe("quota");
    expect(day?.retryable).toBe(false);
  });

  test("the cause of a Gemini JSON body stays readable for the agent", () => {
    const typed = kind("gemini", geminiModelNotFound)!;
    expect(typed.providerMessage).toContain("models/gpt-image-2 is not found");
    expect(typed.providerMessage).not.toContain("[redacted");
  });
});

describe("the envelope of a synchronous failure", () => {
  test("a typed failure is an expected error that carries the retry verdict and the next step", () => {
    const typed = kind("openai", openaiHardLimit)!;
    expect(typed).toBeInstanceOf(CliExpectedError);
    const contract = expectedErrorToContractError("image generate", typed)!;
    const { error } = contract.envelope();
    expect(error.code).toBe("IMAGE_PROVIDER_BILLING");
    expect(error.retryable).toBe(false);
    expect(error.mayHaveRun).toBe(false);
    expect(error.suggestedAction).toContain("Não repita");
    const down = expectedErrorToContractError(
      "image generate",
      kind("gemini", Object.assign(new Error("503 overloaded"), { status: 503 }))!,
    )!;
    expect(down.envelope().error.retryable).toBe(true);
    expect(down.envelope().error.mayHaveRun).toBe(true);
  });
});

describe("status alone decides when the text says nothing", () => {
  test("a bare 404 is a missing model, a bare 400 is invalid input", () => {
    expect(kind("openai", Object.assign(new Error("404 Not Found"), { status: 404 }))?.kind).toBe("model_not_found");
    expect(kind("openai", Object.assign(new Error("400 bad request"), { status: 400 }))?.kind).toBe("invalid_input");
    expect(kind("openai", Object.assign(new Error("403 forbidden"), { status: 403 }))?.kind).toBe("auth");
  });
});
