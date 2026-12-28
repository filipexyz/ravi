import { describe, expect, test } from "bun:test";

import { relayUpload, resolveUploadLink, signUploadLinkToken, uploadLinkUrl, verifyUploadLinkToken } from "./mcp-upload-link";
import type { PageObjectStorage, PagePublishRepository } from "./publish";

const KEYS = { current: { id: "k2", key: "current" }, previous: { id: "k1", key: "previous" } };
const NOW = Date.parse("2026-10-23T12:00:00Z");
const LINK = { uploadSessionId: "upload-1", organizationId: "org", userId: "user-1", expiresAtMs: NOW + 60_000 };

describe("Pages upload links", () => {
  test("verify a link signed with the current or previous key until it expires", () => {
    const token = signUploadLinkToken(LINK, KEYS);
    expect(verifyUploadLinkToken(token, KEYS, NOW)).toEqual({ ok: true, uploadSessionId: "upload-1", organizationId: "org", userId: "user-1" });
    const rotated = signUploadLinkToken(LINK, { current: KEYS.previous });
    expect(verifyUploadLinkToken(rotated, KEYS, NOW).ok).toBe(true);
    expect(verifyUploadLinkToken(token, KEYS, NOW + 61_000)).toEqual({ ok: false, error: "upload_link_expired" });

    const [prefix, body, signature] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body!, "base64url").toString()), sid: "upload-2" })).toString("base64url");
    expect(verifyUploadLinkToken(`${prefix}.${forged}.${signature}`, KEYS, NOW)).toEqual({ ok: false, error: "upload_link_invalid" });
    expect(verifyUploadLinkToken(token, { current: { id: "k2", key: "other" } }, NOW).ok).toBe(false);
    expect(uploadLinkUrl("rpu1.a.b", {} as NodeJS.ProcessEnv)).toBe("https://console.ravi.bot/api/public/pages/mcp-uploads/rpu1.a.b");
  });

  test("resolve answers fresh PUT URLs for the creator's open session only", async () => {
    const lookups: unknown[] = [];
    const session = {
      id: "upload-1",
      status: "created",
      stagingPrefix: "staging/x",
      expiresAt: new Date("2099-01-01T00:00:00Z"),
      fileManifestJson: {
        entrypoint: "index.html",
        files: [{ path: "index.html", sha256: "a".repeat(64), sizeBytes: 10, contentType: "text/html; charset=utf-8" }],
      },
    };
    const repository = {
      findUploadSession: async (input: unknown) => {
        lookups.push(input);
        return session;
      },
    } as unknown as PagePublishRepository;
    const storage = {
      createUploadPolicy: async (input: { files: Array<{ path: string }>; expiresAt: Date }) => ({
        expiresAt: input.expiresAt.toISOString(),
        files: input.files.map((file) => ({ path: file.path, method: "PUT", url: `https://r2.test/${file.path}`, headers: { "content-type": "text/html" }, stagingKey: "k" })),
      }),
    } as unknown as PageObjectStorage;

    const resolved = await resolveUploadLink(signUploadLinkToken(LINK, KEYS), { keys: KEYS, now: NOW, repository, storage });
    expect(resolved).toEqual({
      expiresAt: session.expiresAt.toISOString(),
      files: [{ path: "index.html", method: "PUT", url: "https://r2.test/index.html", headers: { "content-type": "text/html" } }],
    });
    expect(lookups[0]).toEqual({ actorId: "user-1", actorType: "user", organizationId: "org", uploadSessionId: "upload-1" });

    session.status = "finalized";
    await expect(resolveUploadLink(signUploadLinkToken(LINK, KEYS), { keys: KEYS, now: NOW, repository, storage })).rejects.toMatchObject({
      payload: { error: "publish_upload_missing" },
    });
    await expect(resolveUploadLink("rpu1.bad.sig", { keys: KEYS, now: NOW, repository, storage })).rejects.toMatchObject({
      status: 404,
      payload: { error: "upload_link_invalid" },
    });
    await expect(resolveUploadLink("x", { keys: null })).rejects.toMatchObject({ status: 503 });
  });
});

describe("Pages upload relay", () => {
  const body = new TextEncoder().encode("<h1>oi</h1>");
  const sha = new Bun.CryptoHasher("sha256").update(body).digest("hex");
  const session = {
    id: "upload-1",
    status: "created",
    stagingPrefix: "staging/x",
    expiresAt: new Date("2099-01-01T00:00:00Z"),
    fileManifestJson: { entrypoint: "index.html", files: [{ path: "index.html", sha256: sha, sizeBytes: body.byteLength, contentType: "text/html" }] },
  };
  const repository = { findUploadSession: async () => session } as unknown as PagePublishRepository;
  const storage = {
    createUploadPolicy: async (input: { files: Array<{ path: string; sha256: string; sizeBytes: number }>; expiresAt: Date }) => ({
      expiresAt: input.expiresAt.toISOString(),
      files: input.files.map((file) => ({
        path: file.path,
        method: "PUT",
        url: `https://r2.test/${file.path}`,
        headers: { "x-amz-meta-ravi-sha256": file.sha256, "x-amz-meta-ravi-size-bytes": String(file.sizeBytes) },
      })),
    }),
  } as unknown as PageObjectStorage;
  const token = signUploadLinkToken(LINK, KEYS);

  test("puts a listed file's bytes to its storage URL with its headers, and lists the relay URL", async () => {
    const puts: Array<{ url: string; headers: unknown }> = [];
    const fetchImpl = (async (url: string, init: { headers: unknown }) => {
      puts.push({ url, headers: init.headers });
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    expect(await relayUpload(token, "index.html", body, { keys: KEYS, now: NOW, repository, storage, fetch: fetchImpl })).toEqual({
      path: "index.html",
      sizeBytes: body.byteLength,
    });
    expect(puts).toEqual([{ url: "https://r2.test/index.html", headers: expect.objectContaining({ "x-amz-meta-ravi-sha256": sha }) }]);
    const listed = await resolveUploadLink(token, { keys: KEYS, now: NOW, repository, storage, relayBase: "https://console.test/u/t" });
    expect(listed.files[0]?.relayUrl).toBe("https://console.test/u/t/index.html");
  });

  test("refuses unlisted paths, other bytes and storage failures", async () => {
    const deps = { keys: KEYS, now: NOW, repository, storage, fetch: (async () => new Response(null, { status: 500 })) as unknown as typeof fetch };
    await expect(relayUpload(token, "other.html", body, deps)).rejects.toMatchObject({ status: 404, payload: { error: "upload_path_unknown" } });
    await expect(relayUpload(token, "index.html", new TextEncoder().encode("<h1>xx</h1>"), deps)).rejects.toMatchObject({
      payload: { error: "upload_sha256_mismatch" },
    });
    await expect(relayUpload(token, "index.html", new Uint8Array(3), deps)).rejects.toMatchObject({ payload: { error: "upload_size_mismatch" } });
    await expect(relayUpload(token, "index.html", body, deps)).rejects.toMatchObject({ status: 502, payload: { error: "upload_storage_failed" } });
    await expect(relayUpload(token, "index.html", new Uint8Array(5 * 1024 * 1024), deps)).rejects.toMatchObject({ status: 413 });
  });
});
