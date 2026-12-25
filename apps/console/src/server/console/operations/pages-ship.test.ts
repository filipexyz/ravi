import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";

import { ConsoleApiError } from "@/server/console/api-error";
import type { BasesCaller } from "@/server/console/bases/context";
import type { PageKitResult } from "@/server/console/pages/kit/build";

import {
  checkPagesShipFiles,
  openPagesShipFileUpload,
  pagesShipFilesIn,
  pagesShipFromFileInputs,
  pagesShipJsonSchema,
  pagesShipNeedsUpload,
  preparePagesShipUpload,
  runPagesShip,
  uploadTargetHeadersAllowed,
  withHtmlLang,
  wrapHtml5Document,
  type PagesShipDeps,
} from "./pages-ship";
import type { OperationActor } from "./types";
import { testRole } from "@/server/console/authorization/test-helpers";

const PROJECT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SITE = { id: "site-1", slug: "acme-prs", defaultHostname: "acme-prs.servico.example.test", defaultVisibility: "private" };

function actor(overrides: Partial<OperationActor> = {}): OperationActor {
  return {
    kind: "member",
    organizationId: "org",
    userId: "user-1",
    email: "ana@acme.test",
    orgRole: testRole("developer"),
    surface: "mcp",
    requestId: "req",
    site: null,
    pagesSessionId: null,
    ...overrides,
  };
}

function kitResult(overrides: Partial<PageKitResult> = {}): PageKitResult {
  return {
    files: [{ path: "index.html", changed: false }],
    uses: [],
    presentation: null as unknown as PageKitResult["presentation"],
    diagnostics: [],
    warnings: [],
    ...overrides,
  };
}

type Recorded = {
  kitBodies: unknown[];
  uploads: Array<{ url: string; body: string }>;
  sessions: unknown[];
  finalizes: Array<Record<string, unknown>>;
  createdSites: unknown[];
};

function makeDeps(overrides: Partial<PagesShipDeps> = {}): { deps: PagesShipDeps; recorded: Recorded } {
  const recorded: Recorded = { kitBodies: [], uploads: [], sessions: [], finalizes: [], createdSites: [] };
  const deps: PagesShipDeps = {
    basesCaller: () => ({}) as BasesCaller,
    findProject: (async () => ({ id: PROJECT, slug: "prs", status: "active" })) as unknown as PagesShipDeps["findProject"],
    findDefaultSite: async () => SITE,
    createDefaultSite: async (input) => {
      recorded.createdSites.push(input);
      return SITE;
    },
    runKit: async (input) => {
      recorded.kitBodies.push(input.body);
      return kitResult();
    },
    findUploadSessionId: async () => null,
    createUploadSession: (async (input: unknown) => {
      recorded.sessions.push(input);
      return {
        uploadSession: { id: "upload-1" },
        uploadPolicy: { files: [{ method: "PUT", url: "https://r2.test/put", headers: { "content-type": "text/html" } }] },
      };
    }) as unknown as PagesShipDeps["createUploadSession"],
    finalize: (async (input: { input: Record<string, unknown> }) => {
      recorded.finalizes.push(input.input);
      const publish = input.input.publish as { route: { path: string; visibility: string } };
      return {
        artifact: { id: "artifact-1" },
        release: { id: "release-1" },
        routes: [{ path: publish.route.path, visibility: publish.route.visibility }],
        url: `https://${SITE.defaultHostname}${publish.route.path}`,
      };
    }) as unknown as PagesShipDeps["finalize"],
    storage: {} as PagesShipDeps["storage"],
    fetch: (async (url: string, init: { body: Buffer }) => {
      recorded.uploads.push({ url, body: init.body.toString("utf8") });
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch,
    ...overrides,
  };
  return { deps, recorded };
}

async function rejection(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ConsoleApiError);
    return error as ConsoleApiError;
  }
  throw new Error("expected a rejection");
}

describe("ravi.pages.ship", () => {
  test("publishes a body as a private route on the default host, as the person", async () => {
    const { deps, recorded } = makeDeps();
    const output = await runPagesShip(actor(), { project: "prs", title: "Teste <MCP>", body: "<h1>Oi</h1>", route: "/teste" }, "tok_1", deps);

    expect(output).toMatchObject({
      url: "https://acme-prs.servico.example.test/teste",
      route: "/teste",
      visibility: "private",
      host: "acme-prs.servico.example.test",
      artifactId: "artifact-1",
      releaseId: "release-1",
      createdHost: false,
    });
    expect(recorded.kitBodies[0]).toMatchObject({ project: PROJECT, site: "acme-prs", route: "/teste", visibility: "private", theme: null });
    expect(recorded.uploads).toHaveLength(1);
    expect(recorded.uploads[0]!.body).toContain('<html lang="pt-BR">');
    expect(recorded.uploads[0]!.body).toContain("<title>Teste &lt;MCP&gt;</title>");
    expect(recorded.uploads[0]!.body).toContain("<h1>Oi</h1>");

    const session = recorded.sessions[0] as { context: Record<string, unknown>; input: Record<string, unknown> };
    expect(session.context).toEqual({ actorId: "user-1", actorType: "user", membershipRole: testRole("developer"), organizationId: "org" });
    expect(session.input).toMatchObject({ projectRef: PROJECT, siteRef: SITE.id });
    expect(String(session.input.idempotencyKey)).toStartWith("mcp-ship:");
    expect(recorded.finalizes[0]).toMatchObject({
      uploadSessionId: "upload-1",
      idempotencyKey: session.input.idempotencyKey,
      artifact: { name: "Teste <MCP>" },
      publish: { siteRef: SITE.id, activate: true, replaceRelease: false, visibility: "private", route: { path: "/teste", visibility: "private" } },
    });
  });

  test("a full document keeps its own language and the kit's rewrite is what gets uploaded", async () => {
    const { deps, recorded } = makeDeps({
      runKit: async () => kitResult({ files: [{ path: "index.html", html: "<html lang=\"en\"><body>kit</body></html>", changed: true }] }),
    });
    await runPagesShip(actor(), { project: "prs", title: "Doc", html: "<html><body>x</body></html>" }, "tok_1", deps);
    expect(recorded.uploads[0]!.body).toBe('<html lang="en"><body>kit</body></html>');
  });

  test("creates the project's default host when it has none", async () => {
    const { deps, recorded } = makeDeps({ findDefaultSite: async () => null });
    const output = await runPagesShip(actor(), { project: "prs", title: "T", body: "x", visibility: "public" }, "tok_1", deps);
    expect(output.createdHost).toBe(true);
    expect(recorded.createdSites[0]).toMatchObject({ project: { id: PROJECT, slug: "prs" }, visibility: "public" });
  });

  test("a replayed confirmation returns the first publish instead of uploading again", async () => {
    const { deps, recorded } = makeDeps({ findUploadSessionId: async () => ({ id: "upload-0", status: "finalized" }) });
    const output = await runPagesShip(actor(), { project: "prs", title: "T", body: "x" }, "tok_1", deps);
    expect(output.artifactId).toBe("artifact-1");
    expect(recorded.sessions).toHaveLength(0);
    expect(recorded.uploads).toHaveLength(0);
    expect(recorded.finalizes[0]).toMatchObject({ uploadSessionId: "upload-0" });
  });

  test("refuses people who cannot publish, and projects they cannot write", async () => {
    const { deps } = makeDeps();
    expect((await rejection(runPagesShip(actor({ orgRole: testRole("member") }), { project: "prs", title: "T", body: "x" }, "t", deps))).payload).toMatchObject({
      error: "operation_forbidden",
    });
    const noProject = makeDeps({ findProject: (async () => null) as unknown as PagesShipDeps["findProject"] });
    expect((await rejection(runPagesShip(actor(), { project: "prs", title: "T", body: "x" }, "t", noProject.deps))).payload).toMatchObject({
      error: "operation_forbidden",
    });
    expect(noProject.recorded.sessions).toHaveLength(0);
  });

  test("a cloud run stays in its own project", async () => {
    const { deps, recorded } = makeDeps();
    const error = await rejection(runPagesShip(actor({ boundProjectId: "other-project" }), { project: "prs", title: "T", body: "x" }, "t", deps));
    expect(error.payload).toMatchObject({ error: "operation_forbidden" });
    expect(recorded.sessions).toHaveLength(0);
  });

  test("K13: a cloud run ships private (the default) or a protected link, never public", async () => {
    const { deps, recorded } = makeDeps({ findDefaultSite: async () => null });
    const run = actor({ boundProjectId: PROJECT });
    const error = await rejection(runPagesShip(run, { project: "prs", title: "T", body: "x", visibility: "public" }, "t", deps));
    expect(error.payload).toEqual({ error: "operation_forbidden", reason: "A cloud run never publishes publicly." });
    expect(recorded.createdSites).toHaveLength(0);
    expect(recorded.sessions).toHaveLength(0);

    expect((await runPagesShip(run, { project: "prs", title: "T", body: "x" }, "t1", deps)).visibility).toBe("private");
    expect(recorded.createdSites[0]).toMatchObject({ visibility: "private" });
    expect((await runPagesShip(run, { project: "prs", title: "T", body: "x", visibility: "protected_link" }, "t2", deps)).visibility).toBe(
      "protected_link",
    );
    // A person may still publish publicly.
    expect((await runPagesShip(actor(), { project: "prs", title: "T", body: "x", visibility: "public" }, "t3", deps)).visibility).toBe("public");
  });

  test("refuses live Bases data on a public route before any upload", async () => {
    const { deps, recorded } = makeDeps({ runKit: async () => kitResult({ uses: ["ravi.bases.views.query"] }) });
    const error = await rejection(runPagesShip(actor(), { project: "prs", title: "T", body: "<ravi-view>", visibility: "public" }, "t", deps));
    expect(error.payload).toMatchObject({ error: "payload_invalid", fieldErrors: { visibility: expect.stringContaining("ravi.bases.views.query") } });
    expect(recorded.sessions).toHaveLength(0);
  });

  test("kit errors and bad input are payload_invalid", async () => {
    const kitBroken = makeDeps({
      runKit: async () => kitResult({ diagnostics: [{ severity: "error", code: "view_not_found", message: "View x is not available." }] }),
    });
    const error = await rejection(runPagesShip(actor(), { project: "prs", title: "T", body: "x" }, "t", kitBroken.deps));
    expect(error.payload).toMatchObject({ error: "payload_invalid", fieldErrors: { body: "View x is not available." } });

    const { deps } = makeDeps();
    await expect(runPagesShip(actor(), { project: "prs", title: "T", body: "x", html: "<html></html>" }, "t", deps)).rejects.toThrow();
    const route = await rejection(runPagesShip(actor(), { project: "prs", title: "T", body: "x", route: "/a?b" }, "t", deps));
    expect(route.payload).toMatchObject({ error: "payload_invalid", fieldErrors: { route: expect.any(String) } });
  });

  test("publish errors become codes the MCP Worker turns into tool errors", async () => {
    const unread = makeDeps({
      finalize: (async () => {
        throw new ConsoleApiError(409, { error: "publish_unread_comments", fieldErrors: { comments: "Read 2 unread Page comments before publishing." } });
      }) as unknown as PagesShipDeps["finalize"],
    });
    const error = await rejection(runPagesShip(actor(), { project: "prs", title: "T", body: "x" }, "t", unread.deps));
    expect(error.status).toBe(400);
    expect(error.payload).toMatchObject({ error: "payload_invalid", fieldErrors: { route: expect.stringContaining("Read 2 unread") } });

    const storage = makeDeps({ fetch: (async () => new Response(null, { status: 500 })) as unknown as typeof fetch });
    const storageError = await rejection(runPagesShip(actor(), { project: "prs", title: "T", body: "x" }, "t", storage.deps));
    expect(storageError.payload).toEqual({ error: "operation_unavailable" });
  });
});

const SHA = "a".repeat(64);
const FILES = [
  { path: "index.html", sha256: SHA, sizeBytes: 2048 },
  { path: "assets/app.js", sha256: "b".repeat(64), sizeBytes: 3 * 1024 * 1024, contentType: "text/javascript" },
];

describe("ravi.pages.ship files mode", () => {
  test("the preview opens an upload session for the files and returns the upload link, publishing nothing", async () => {
    const links: unknown[] = [];
    const { deps, recorded } = makeDeps({
      uploadLink: (input) => {
        links.push(input);
        return "https://console.test/api/public/pages/mcp-uploads/rpu1.x.y";
      },
    });
    const prepared = await preparePagesShipUpload(
      { actor: actor(), input: { project: "prs", title: "App", files: FILES, route: "/desktop" }, tokenId: "tok_1", expiresAtMs: 1_000 },
      deps,
    );

    expect(prepared?.input).toEqual({ project: PROJECT, title: "App", route: "/desktop", visibility: "private", staged: true });
    expect(prepared?.changes).toContainEqual({ label: "arquivos", value: "2 arquivos, 3.0 MB, entrada index.html, publicados como enviados (sem tema)" });
    // The link is the model's step before the confirmation, never a line of what the person is asked to confirm.
    expect(prepared?.changes.some((line) => line.label === "envio")).toBe(false);
    expect(prepared?.callerSteps).toHaveLength(1);
    expect(prepared?.callerSteps?.[0]).toMatchObject({ label: "envio" });
    expect(prepared?.callerSteps?.[0]?.value).toContain("GET https://console.test/api/public/pages/mcp-uploads/rpu1.x.y");
    expect(links).toEqual([{ uploadSessionId: "upload-1", organizationId: "org", userId: "user-1", expiresAtMs: 1_000 }]);

    const session = recorded.sessions[0] as { input: Record<string, unknown> };
    expect(session.input).toMatchObject({
      projectRef: PROJECT,
      packageManifest: { entrypoint: "index.html", files: [FILES[0], FILES[1]] },
    });
    expect(session.input.siteRef).toBeUndefined();
    expect(recorded.kitBodies).toHaveLength(0);
    expect(recorded.uploads).toHaveLength(0);
    expect(recorded.finalizes).toHaveLength(0);
  });

  test("the confirmed call publishes the uploaded session as is, keyed by the same token id", async () => {
    const manifest = { entrypoint: "index.html", basePath: "/", files: FILES };
    const lookups: Array<Record<string, unknown>> = [];
    const { deps, recorded } = makeDeps({
      uploadLink: () => "https://console.test/u",
      findUploadSessionId: async (input) => {
        lookups.push(input);
        return { id: "upload-1", status: "created", fileManifestJson: manifest };
      },
    });
    const prepared = await preparePagesShipUpload(
      { actor: actor(), input: { project: "prs", title: "App", files: FILES, route: "/desktop" }, tokenId: "tok_1", expiresAtMs: 1_000 },
      deps,
    );
    const output = await runPagesShip(actor(), prepared!.input, "tok_1", deps);

    expect(output).toMatchObject({ url: "https://acme-prs.servico.example.test/desktop", route: "/desktop", visibility: "private", artifactId: "artifact-1" });
    const key = (recorded.sessions[0] as { input: { idempotencyKey: string } }).input.idempotencyKey;
    expect(lookups[0]).toMatchObject({ projectId: PROJECT, idempotencyKey: key });
    expect(recorded.finalizes[0]).toMatchObject({
      uploadSessionId: "upload-1",
      idempotencyKey: key,
      packageManifest: manifest,
      publish: { siteRef: SITE.id, activate: true, route: { path: "/desktop", visibility: "private" } },
    });
    expect(recorded.kitBodies).toHaveLength(0);
    expect(recorded.uploads).toHaveLength(0);
  });

  test("files never publish without the preview, and a missing upload says what to do", async () => {
    const { deps } = makeDeps();
    const direct = await rejection(runPagesShip(actor(), { project: "prs", title: "App", files: FILES }, "tok_1", deps));
    expect(direct.payload).toMatchObject({ error: "payload_invalid", fieldErrors: { files: expect.stringContaining("upload link") } });

    const staged = { project: PROJECT, title: "App", route: "/", visibility: "private", staged: true };
    const gone = await rejection(runPagesShip(actor(), staged, "tok_1", deps));
    expect(gone.payload).toMatchObject({ error: "payload_invalid", fieldErrors: { files: expect.stringContaining("new upload link") } });

    const missing = makeDeps({
      findUploadSessionId: async () => ({ id: "upload-1", status: "created", fileManifestJson: { entrypoint: "index.html", files: FILES } }),
      finalize: (async () => {
        throw new ConsoleApiError(400, { error: "publish_storage_failed" });
      }) as unknown as PagesShipDeps["finalize"],
    });
    const notUploaded = await rejection(runPagesShip(actor(), staged, "tok_1", missing.deps));
    // Read before toMatchObject, which can leave its matcher in the received object.
    const missingText = String((notUploaded.payload.fieldErrors as Record<string, unknown>).files);
    expect(notUploaded.payload).toMatchObject({ error: "payload_invalid", fieldErrors: { files: expect.stringContaining("PUT every file") } });
    // The confirm spent its single-use token: the text asks for a new preview, never for the same token again.
    expect(missingText).toContain("this confirmationToken is used up");
    expect(missingText).toContain("Call again without confirmationToken for a new preview and upload link");
    expect(missingText).not.toContain("same confirmationToken");

    const outsider = await rejection(runPagesShip(actor({ orgRole: testRole("member") }), staged, "tok_1", deps));
    expect(outsider.payload).toMatchObject({ error: "operation_forbidden" });
  });

  test("K13 holds in files mode: a cloud run never stages nor confirms a public ship", async () => {
    const { deps, recorded } = makeDeps({ uploadLink: () => "https://console.test/u" });
    const run = actor({ boundProjectId: PROJECT });
    const prepared = await rejection(
      preparePagesShipUpload({ actor: run, input: { project: "prs", title: "App", files: FILES, visibility: "public" }, tokenId: "t", expiresAtMs: 1 }, deps),
    );
    expect(prepared.payload).toEqual({ error: "operation_forbidden", reason: "A cloud run never publishes publicly." });
    expect(recorded.sessions).toHaveLength(0);

    const staged = { project: PROJECT, title: "App", route: "/", visibility: "public", staged: true };
    const confirmed = await rejection(runPagesShip(run, staged, "t", deps));
    expect(confirmed.payload).toEqual({ error: "operation_forbidden", reason: "A cloud run never publishes publicly." });
    expect(recorded.finalizes).toHaveLength(0);
  });

  test("the preview refuses a path whose decoded form would decode again, before any session or link", async () => {
    // The confirmed call finalizes the manifest the session keeps, decoded, and the finalize decodes it once more: such a
    // path was previewed, uploaded and confirmed, and then could never publish.
    const links: unknown[] = [];
    const { deps, recorded } = makeDeps({
      uploadLink: (input) => {
        links.push(input);
        return "https://console.test/u";
      },
    });
    const prepare = (input: Record<string, unknown>) =>
      preparePagesShipUpload({ actor: actor(), input: { project: "prs", title: "App", ...input }, tokenId: "t", expiresAtMs: 1 }, deps);
    for (const path of ["assets/100%25.css", "assets/a%2520.css"]) {
      expect((await rejection(prepare({ files: [FILES[0], { ...FILES[1], path }] }))).payload).toEqual({
        error: "payload_invalid",
        fieldErrors: { files: expect.stringContaining("decoded once") },
      });
    }
    expect((await rejection(prepare({ files: [{ ...FILES[0], path: "home%2520.html" }], entrypoint: "home%2520.html" }))).payload).toMatchObject({
      error: "payload_invalid",
      fieldErrors: { files: expect.stringContaining("decoded once") },
    });
    expect(recorded.sessions).toHaveLength(0);
    expect(links).toHaveLength(0);
    // A path that decodes once to a stable form still opens its session.
    expect(await prepare({ files: [FILES[0], { ...FILES[1], path: "assets/dark%20mode.js" }] })).not.toBeNull();
    expect(recorded.sessions).toHaveLength(1);
  });

  test("files go alone, include the entrypoint and take no theme", async () => {
    const { deps } = makeDeps({ uploadLink: () => "https://console.test/u" });
    const prepare = (input: Record<string, unknown>) =>
      preparePagesShipUpload({ actor: actor(), input: { project: "prs", title: "App", ...input }, tokenId: "t", expiresAtMs: 1 }, deps);
    await expect(prepare({ files: FILES, body: "x" })).rejects.toThrow();
    await expect(prepare({ files: FILES, theme: "none" })).rejects.toThrow();
    await expect(prepare({ files: [FILES[1]] })).rejects.toThrow();
    await expect(prepare({ files: [{ ...FILES[0], sha256: "XYZ" }] })).rejects.toThrow();
    expect(await prepare({ files: [FILES[1]], entrypoint: "assets/app.js" })).not.toBeNull();
    expect(await prepare({ body: "x" })).toBeNull();
    const asText = await prepare({ files: JSON.stringify(FILES) });
    expect(asText?.changes).toContainEqual({ label: "arquivos", value: "2 arquivos, 3.0 MB, entrada index.html, publicados como enviados (sem tema)" });
    await expect(prepare({ files: "not json" })).rejects.toThrow();
  });
});

describe("ravi.pages.ship with the files extension", () => {
  // See `.ravi/specs/console/mcp-bridges/SPEC.md` (Files) and CHECKS.md (Files).
  const HTML_BYTES = Buffer.from("<!doctype html><h1>Oi</h1>");
  const JS_BYTES = Buffer.from("console.log('oi')");
  const digestOf = (bytes: Buffer) => ({ algorithm: "sha-256", value: createHash("sha256").update(bytes).digest("base64url") });
  const hexOf = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const FILE_INPUTS = [
    { id: "f1", name: "index.html", mimeType: "text/html", size: HTML_BYTES.byteLength, digest: digestOf(HTML_BYTES) },
    { id: "f2", name: "app.js", mimeType: "application/octet-stream", size: JS_BYTES.byteLength, digest: digestOf(JS_BYTES) },
  ];
  const ARGS = { project: "prs", title: "App", route: "/app", files: FILE_INPUTS, paths: ["index.html", "assets/app.js"] };
  const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  /** 43 characters carry 258 bits for 256: the last character's two low bits must be zero, so setting one decodes alike. */
  const withSpareBitsSet = (value: string) => `${value.slice(0, 42)}${BASE64URL[BASE64URL.indexOf(value.at(-1)!) | 1]}`;
  const NOW = Date.parse("2026-11-25T12:00:00Z");
  /** The stage upload token's expiry, and the later one of its upload session. */
  const EXPIRES = NOW + 60 * 60_000;
  const SESSION_EXPIRES = NOW + 75 * 60_000;

  function stagingDeps(overrides: Partial<PagesShipDeps> = {}, policyFile?: (file: { path: string; contentType?: string }) => Record<string, unknown>) {
    const sessions: Array<{ input: Record<string, unknown>; ttlSeconds?: number }> = [];
    const made = makeDeps({
      now: () => NOW,
      createUploadSession: (async (call: { input: { packageManifest: { files: Array<{ path: string; contentType?: string }> } }; ttlSeconds?: number }) => {
        sessions.push(call as never);
        return {
          uploadSession: { id: "upload-1" },
          uploadPolicy: {
            driver: "object_storage",
            expiresAt: new Date(SESSION_EXPIRES).toISOString(),
            files: call.input.packageManifest.files.map(
              (file) =>
                policyFile?.(file) ?? {
                  path: file.path,
                  method: "PUT",
                  url: `https://r2.test/staging/${file.path}?X-Amz-Signature=sig`,
                  headers: { "content-type": file.contentType ?? "text/javascript", "x-amz-meta-ravi-path": file.path },
                },
            ),
          },
        };
      }) as unknown as PagesShipDeps["createUploadSession"],
      ...overrides,
    });
    return { ...made, sessions };
  }

  test("the variant is listed only on request; x-mcp-file marks the array items, never the schema root", () => {
    const plain = pagesShipJsonSchema("mcp");
    expect(pagesShipJsonSchema("mcp", {})).toEqual(plain);
    expect(JSON.stringify(plain)).not.toContain("x-mcp-file");
    expect(Object.keys(plain.properties!)).toEqual(["project", "title", "body", "html", "files", "entrypoint", "route", "visibility", "theme"]);

    const variant = pagesShipJsonSchema("mcp", { filesExtension: true });
    expect(Object.keys(variant)).toEqual(Object.keys(plain));
    expect(variant).not.toHaveProperty("x-mcp-file");
    expect(Object.keys(variant.properties!)).toEqual(["project", "title", "body", "html", "files", "paths", "entrypoint", "route", "visibility", "theme"]);
    const files = variant.properties!.files as Record<string, any>;
    expect(files).toMatchObject({ type: "array", minItems: 1, maxItems: 10 });
    expect(files).not.toHaveProperty("x-mcp-file");
    expect(files.items["x-mcp-file"]).toEqual({ maxSize: 50 * 1024 * 1024 });
    expect(files.items.required).toEqual(["id", "mimeType", "size", "digest"]);
    expect(Object.keys(files.items.properties)).toEqual(["id", "mimeType", "size", "name", "digest", "data"]);
    expect(variant.properties!.paths).toMatchObject({ type: "array", maxItems: 10, items: { type: "string" } });
    // Everything else is today's schema.
    for (const key of ["project", "title", "body", "html", "entrypoint", "route", "visibility", "theme"]) {
      expect(variant.properties![key]).toEqual(plain.properties![key]);
    }
    expect(variant.required).toEqual(plain.required);
    expect(variant.additionalProperties).toBe(false);
  });

  test("file inputs become the manifest: the base64url digest round-trips to the stored hex", () => {
    expect(pagesShipFromFileInputs(ARGS)).toEqual({
      project: "prs",
      title: "App",
      route: "/app",
      files: [
        { path: "index.html", sha256: hexOf(HTML_BYTES), sizeBytes: HTML_BYTES.byteLength, contentType: "text/html" },
        // application/octet-stream says nothing: the path decides the content type.
        { path: "assets/app.js", sha256: hexOf(JS_BYTES), sizeBytes: JS_BYTES.byteLength },
      ],
    });
    const hex = hexOf(HTML_BYTES);
    expect(Buffer.from(Buffer.from(hex, "hex").toString("base64url"), "base64url").toString("hex")).toBe(hex);
  });

  test("inline data, paths that do not align, a duplicate id or a digest that is not one SHA-256 are payload_invalid", () => {
    const refused = (input: Record<string, unknown>) => {
      try {
        pagesShipFromFileInputs(input);
      } catch (error) {
        expect(error).toBeInstanceOf(ConsoleApiError);
        return (error as ConsoleApiError).payload;
      }
      throw new Error("expected a refusal");
    };
    expect(refused({ ...ARGS, files: [{ ...FILE_INPUTS[0], data: HTML_BYTES.toString("base64") }, FILE_INPUTS[1]] })).toMatchObject({
      error: "payload_invalid",
      fieldErrors: { "files.0": expect.stringContaining("Inline file data is not accepted") },
    });
    expect(refused({ ...ARGS, paths: ["index.html"] })).toMatchObject({ fieldErrors: { paths: expect.any(String) } });
    expect(refused({ ...ARGS, paths: undefined })).toMatchObject({ fieldErrors: { paths: expect.any(String) } });
    expect(refused({ ...ARGS, files: [FILE_INPUTS[0], { ...FILE_INPUTS[1], id: "f1" }] })).toMatchObject({ fieldErrors: { "files.1.id": expect.any(String) } });
    const badDigests = [
      { algorithm: "sha-1", value: digestOf(HTML_BYTES).value },
      { algorithm: "sha-256", value: hexOf(HTML_BYTES) },
      { algorithm: "sha-256", value: `${digestOf(HTML_BYTES).value}=` },
      // The same bytes spelled with the last character's spare bits set: not the canonical encoding.
      { algorithm: "sha-256", value: withSpareBitsSet(digestOf(HTML_BYTES).value) },
      "sha-256",
    ];
    for (const digest of badDigests) {
      const payload = refused({ ...ARGS, files: [{ ...FILE_INPUTS[0], digest }, FILE_INPUTS[1]] });
      expect(payload).toMatchObject({ error: "payload_invalid", fieldErrors: { "files.0.digest": expect.any(String) } });
    }
    expect(refused({ ...ARGS, files: [{ ...FILE_INPUTS[0], size: -1 }, FILE_INPUTS[1]] })).toMatchObject({ fieldErrors: { "files.0.size": expect.any(String) } });
    expect(refused({ ...ARGS, files: [{ ...FILE_INPUTS[0], mimeType: "text/html\r\nx: y" }, FILE_INPUTS[1]] })).toMatchObject({
      fieldErrors: { "files.0.mimeType": expect.any(String) },
    });
    expect(refused({ ...ARGS, files: Array.from({ length: 11 }, (_, index) => ({ ...FILE_INPUTS[0], id: `f${index}` })) })).toMatchObject({
      fieldErrors: { files: expect.any(String) },
    });
  });

  test("files and paths as JSON text are payload_invalid: the Worker matches targets only to a real array of file inputs", () => {
    for (const [input, field] of [
      [{ ...ARGS, files: JSON.stringify(FILE_INPUTS) }, "files"],
      [{ ...ARGS, paths: JSON.stringify(ARGS.paths) }, "paths"],
      [{ ...ARGS, files: JSON.stringify(FILE_INPUTS), paths: JSON.stringify(ARGS.paths) }, "files"],
    ] as const) {
      expect(() => pagesShipFromFileInputs(input)).toThrow(ConsoleApiError);
      try {
        pagesShipFromFileInputs(input);
      } catch (error) {
        expect((error as ConsoleApiError).payload).toEqual({ error: "payload_invalid", fieldErrors: { [field]: expect.stringContaining("not as JSON text") } });
      }
    }
  });

  test("tells file inputs from the manifest form and from a page without files", () => {
    expect(pagesShipFilesIn(ARGS)).toBe("file_inputs");
    expect(pagesShipFilesIn({ ...ARGS, files: JSON.stringify(FILE_INPUTS) })).toBe("file_inputs");
    expect(pagesShipFilesIn({ project: "prs", title: "App", files: FILES })).toBe("own");
    expect(pagesShipFilesIn({ project: "prs", title: "App", body: "<p>x</p>" })).toBe("none");
    expect(pagesShipNeedsUpload(ARGS)).toBe(true);
    expect(pagesShipNeedsUpload({ ...ARGS, files: FILE_INPUTS.map((file) => ({ ...file, data: "eA==" })) })).toBe(false);
    expect(pagesShipNeedsUpload({ ...ARGS, files: [{ ...FILE_INPUTS[0], size: 0 }] })).toBe(false);
  });

  test("before the person is asked: role, route, visibility and project, with nothing staged", async () => {
    const { deps, sessions } = stagingDeps();
    await checkPagesShipFiles(actor(), pagesShipFromFileInputs(ARGS), deps);
    expect((await rejection(checkPagesShipFiles(actor({ orgRole: testRole("member") }), pagesShipFromFileInputs(ARGS), deps))).payload).toMatchObject({
      error: "operation_forbidden",
    });
    const run = actor({ boundProjectId: PROJECT });
    expect((await rejection(checkPagesShipFiles(run, pagesShipFromFileInputs({ ...ARGS, visibility: "public" }), deps))).payload).toEqual({
      error: "operation_forbidden",
      reason: "A cloud run never publishes publicly.",
    });
    const cannotWrite = stagingDeps({ findProject: (async () => null) as unknown as PagesShipDeps["findProject"] });
    expect((await rejection(checkPagesShipFiles(actor(), pagesShipFromFileInputs(ARGS), cannotWrite.deps))).payload).toMatchObject({
      error: "operation_forbidden",
    });
    expect(sessions).toHaveLength(0);
  });

  test("before the person is asked: a manifest the upload session would refuse (paths, sizes, count) is payload_invalid", async () => {
    const { deps, sessions } = stagingDeps();
    const withPaths = (paths: string[]) => pagesShipFromFileInputs({ ...ARGS, paths });
    for (const paths of [["index.html", "index.html"], ["index.html", "../etc/passwd"], ["index.html", "/abs.js"], ["index.html", "./index.html"]]) {
      expect((await rejection(checkPagesShipFiles(actor(), withPaths(paths), deps))).payload).toEqual({
        error: "payload_invalid",
        fieldErrors: { paths: expect.stringContaining("distinct relative file path") },
      });
    }
    const huge = pagesShipFromFileInputs({ ...ARGS, files: [{ ...FILE_INPUTS[0], size: 50 * 1024 * 1024 + 1 }, FILE_INPUTS[1]] });
    expect((await rejection(checkPagesShipFiles(actor(), huge, deps))).payload).toEqual({
      error: "payload_invalid",
      fieldErrors: { files: expect.stringContaining("over the Pages upload limits") },
    });
    const previous = process.env.RAVI_PAGES_MAX_TOTAL_BYTES;
    process.env.RAVI_PAGES_MAX_TOTAL_BYTES = String(HTML_BYTES.byteLength);
    try {
      expect((await rejection(checkPagesShipFiles(actor(), pagesShipFromFileInputs(ARGS), deps))).payload).toMatchObject({
        fieldErrors: { files: expect.stringContaining("over the Pages upload limits") },
      });
    } finally {
      if (previous === undefined) delete process.env.RAVI_PAGES_MAX_TOTAL_BYTES;
      else process.env.RAVI_PAGES_MAX_TOTAL_BYTES = previous;
    }
    expect(sessions).toHaveLength(0);
  });

  test("before the person is asked: a path whose decoded form would decode again differently is payload_invalid", async () => {
    // The session keeps the decoded path and the finalize normalizes that stored path once more: "100%25.css" is kept as
    // "100%.css", which no longer decodes, and "a%2520.css" is kept as "a%20.css", which decodes to "a .css". Neither publish
    // could finish, so neither is confirmed.
    const { deps } = stagingDeps();
    const withPaths = (paths: string[]) => pagesShipFromFileInputs({ ...ARGS, paths });
    for (const paths of [["index.html", "assets/100%25.css"], ["index.html", "assets/a%2520.css"]]) {
      expect((await rejection(checkPagesShipFiles(actor(), withPaths(paths), deps))).payload).toEqual({
        error: "payload_invalid",
        fieldErrors: { paths: expect.stringContaining("decoded once") },
      });
    }
    // A path that decodes once to a stable form is accepted.
    await checkPagesShipFiles(actor(), withPaths(["index.html", "assets/dark%20mode.css"]), deps);
  });

  test("after the confirmation: one PUT target per file, by id, from a session keyed by the seed that outlives the state", async () => {
    const { deps, sessions, recorded } = stagingDeps();
    const opened = await openPagesShipFileUpload(
      { actor: actor(), input: ARGS, seed: "seed-1", expiresAtMs: EXPIRES, sessionExpiresAtMs: SESSION_EXPIRES },
      deps,
    );

    expect(opened.input).toEqual({ project: PROJECT, title: "App", route: "/app", visibility: "private", staged: true, upload: "files_extension" });
    expect(opened.uploads).toEqual([
      {
        fileId: "f1",
        url: "https://r2.test/staging/index.html?X-Amz-Signature=sig",
        method: "PUT",
        headers: { "content-type": "text/html", "x-amz-meta-ravi-path": "index.html" },
        credentials: "omit",
        expiresAt: new Date(SESSION_EXPIRES).toISOString(),
      },
      {
        fileId: "f2",
        url: "https://r2.test/staging/assets/app.js?X-Amz-Signature=sig",
        method: "PUT",
        headers: { "content-type": "text/javascript", "x-amz-meta-ravi-path": "assets/app.js" },
        credentials: "omit",
        expiresAt: new Date(SESSION_EXPIRES).toISOString(),
      },
    ]);
    expect(sessions).toHaveLength(1);
    // 15 minutes past the state, so a retry the state still accepts finds the session alive at the finalize.
    expect(sessions[0]!.ttlSeconds).toBe(75 * 60);
    expect(sessions[0]!.input).toMatchObject({
      projectRef: PROJECT,
      packageManifest: {
        entrypoint: "index.html",
        files: [
          { path: "index.html", sha256: hexOf(HTML_BYTES), sizeBytes: HTML_BYTES.byteLength, contentType: "text/html" },
          { path: "assets/app.js", sha256: hexOf(JS_BYTES), sizeBytes: JS_BYTES.byteLength },
        ],
      },
    });
    // Keyed by the seed the same way a confirmed staged publish finds it.
    const other = await openPagesShipFileUpload(
      { actor: actor(), input: ARGS, seed: "seed-2", expiresAtMs: EXPIRES, sessionExpiresAtMs: SESSION_EXPIRES },
      deps,
    );
    expect(other.uploads).toHaveLength(2);
    expect(sessions[1]!.input.idempotencyKey).not.toBe(sessions[0]!.input.idempotencyKey);
    expect(recorded.finalizes).toHaveLength(0);
    expect(recorded.kitBodies).toHaveLength(0);
  });

  test("targets are paired with files by the normalized path the session lists, so a percent-encoded path keeps its file's id", async () => {
    // The session lists each path as validateManifestFilePath normalizes it: percent-encoding decoded.
    const { deps } = stagingDeps({}, (file) => {
      const path = decodeURIComponent(file.path);
      return { path, method: "PUT", url: `https://r2.test/staging/${encodeURI(path)}?X-Amz-Signature=sig`, headers: { "x-amz-meta-ravi-path": path } };
    });
    const input = { ...ARGS, paths: ["index.html", "assets/caf%C3%A9%20noir.js"] };
    const opened = await openPagesShipFileUpload({ actor: actor(), input, seed: "s", expiresAtMs: EXPIRES, sessionExpiresAtMs: SESSION_EXPIRES }, deps);
    expect(opened.uploads.map((target) => [target.fileId, target.headers["x-amz-meta-ravi-path"]])).toEqual([
      ["f1", "index.html"],
      ["f2", "assets/café noir.js"],
    ]);
  });

  test("a storage without upload URLs, a target that is not https or carries a forbidden header is unavailable, never handed out", async () => {
    const cases: Array<(file: { path: string }) => Record<string, unknown>> = [
      (file) => ({ path: file.path, method: "metadata", headers: {} }),
      (file) => ({ path: file.path, method: "PUT", url: `http://r2.test/${file.path}`, headers: {} }),
      (file) => ({ path: file.path, method: "PUT", url: `https://user:pw@r2.test/${file.path}`, headers: {} }),
      (file) => ({ path: file.path, method: "PUT", url: `https://r2.test/${file.path}`, headers: { authorization: "AWS4 x" } }),
      (file) => ({ path: file.path, method: "PUT", url: `https://r2.test/${file.path}`, headers: { cookie: "a=b" } }),
      (file) => ({ path: "other.html", method: "PUT", url: `https://r2.test/${file.path}`, headers: {} }),
    ];
    for (const policyFile of cases) {
      const { deps } = stagingDeps({}, policyFile);
      const refused = await rejection(
        openPagesShipFileUpload({ actor: actor(), input: ARGS, seed: "s", expiresAtMs: EXPIRES, sessionExpiresAtMs: SESSION_EXPIRES }, deps),
      );
      expect(refused.payload).toEqual({ error: "operation_unavailable", reason: "upload_targets_unavailable" });
    }
    for (const name of ["Authorization", "Cookie", "Host", "Content-Length", "Origin", "Proxy-Authorization", "Sec-Fetch-Mode", "X-Forwarded-For", "Forwarded", "X-HTTP-Method-Override"]) {
      expect(uploadTargetHeadersAllowed({ [name]: "x" })).toBe(false);
    }
    expect(uploadTargetHeadersAllowed({ "content-type": "text/html", "x-amz-meta-ravi-sha256": "a".repeat(64) })).toBe(true);
    expect(uploadTargetHeadersAllowed({ "content-type": "text/html\r\nx: y" })).toBe(false);
  });

  test("a state already expired opens nothing", async () => {
    const { deps, sessions } = stagingDeps();
    const refused = await rejection(openPagesShipFileUpload({ actor: actor(), input: ARGS, seed: "s", expiresAtMs: NOW, sessionExpiresAtMs: NOW }, deps));
    expect(refused.payload).toEqual({ error: "operation_unavailable" });
    expect(sessions).toHaveLength(0);
  });

  test("the retry publishes what arrived; missing bytes publish nothing and say to start over, without a token", async () => {
    const manifest = { entrypoint: "index.html", basePath: "/", files: [] };
    const staged = { project: PROJECT, title: "App", route: "/app", visibility: "private", staged: true, upload: "files_extension" };
    const found = { findUploadSessionId: async () => ({ id: "upload-1", status: "created", fileManifestJson: manifest }) };
    const ok = makeDeps(found);
    expect(await runPagesShip(actor(), staged, "seed-1", ok.deps)).toMatchObject({ url: "https://acme-prs.servico.example.test/app", artifactId: "artifact-1" });

    const missing = makeDeps({
      ...found,
      finalize: (async () => {
        throw new ConsoleApiError(502, { error: "publish_storage_failed" });
      }) as unknown as PagesShipDeps["finalize"],
    });
    const refused = await rejection(runPagesShip(actor(), staged, "seed-1", missing.deps));
    const text = String((refused.payload.fieldErrors as Record<string, unknown>).files);
    expect(refused.payload.error).toBe("payload_invalid");
    expect(text).toContain("Nothing was published");
    expect(text).toContain("your client uploads every file again");
    expect(text).not.toContain("confirmationToken");
  });

  test("a staged publish asks its caller before the default host and the finalize: a refusal there changes nothing", async () => {
    const staged = { project: PROJECT, title: "App", route: "/app", visibility: "private", staged: true, upload: "files_extension" };
    const calls: string[] = [];
    const { deps, recorded } = makeDeps({
      findUploadSessionId: async () => ({ id: "upload-1", status: "created", fileManifestJson: { entrypoint: "index.html", files: [] } }),
      // A project without its default host yet: the publish would create it.
      findDefaultSite: async () => null,
      beforeCommit: async () => {
        calls.push("beforeCommit");
        throw new Error("task_no_longer_working");
      },
    });
    await expect(runPagesShip(actor(), staged, "seed-1", deps)).rejects.toThrow("task_no_longer_working");
    expect(calls).toEqual(["beforeCommit"]);
    expect(recorded.createdSites).toHaveLength(0);
    expect(recorded.finalizes).toHaveLength(0);
  });
});

describe("ship HTML helpers", () => {
  test("wraps a body and sets lang only when the html tag has none", () => {
    const doc = wrapHtml5Document("A & B", "  <p>x</p>  ");
    expect(doc).toContain("<title>A &amp; B</title>");
    expect(doc).toContain("<body>\n<p>x</p>\n</body>");
    expect(withHtmlLang(doc, "pt-BR")).toContain('<html lang="pt-BR">');
    expect(withHtmlLang('<html lang="en">', "pt-BR")).toBe('<html lang="en">');
  });
});
