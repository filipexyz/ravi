import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as Sentry from "@sentry/nextjs";

import type { ConsoleAuthState } from "@/lib/auth/session";
import { consumePagesClaimCode, createPagesClaimCode, setPagesLineageCutoffForTests } from "./auth";
import { inMemoryPagesPrivateAuthRepository } from "./auth.test-helpers";
import { SALAS_AGENTS_LIST_ACTION_ID, SALAS_AGENTS_CREATE_ACTION_ID } from "./connectors/catalog";
import { connectorUsesForOrigin } from "./connectors/origin-policy";
import { execPagesConnector, getPagesConnectorCatalog, type PagesConnectorHostDeps } from "./connectors/host";
import { ConsoleApiError } from "@/server/console/api-error";
import type {
  PagesPasswordAccessRepository,
  PagesPasswordPolicyRecord,
} from "@/server/console/pages/password-access";
import {
  activatePageSiteRelease as activatePageSiteReleaseWithHook,
  comparePageSiteReleases,
  createPageObjectStorageFromEnv,
  createPageSiteRelease as createPageSiteReleaseWithHook,
  createPageUploadSession,
  finalizePageUploadSession as finalizePageUploadSessionWithHook,
  getPageSiteReleaseFileDiff,
  repairActiveSiteEdgeManifest as repairActiveSiteEdgeManifestWithHook,
  routeConfigJsonForInput,
  type PageKnowledgeHook,
  type PageObjectStorage,
  type PagePublishContext,
  type PageReleaseRouteSpec,
  type PagePublishRepository,
} from "./publish";
import { testRole } from "@/server/console/authorization/test-helpers";
import { runTimed, safeRequestRef, timed } from "./stage-timings";

// Every publish call gets a recording no-op Knowledge hook: the default
// schedules a capture that reads the real database.
const knowledgeHookCalls: Array<Parameters<PageKnowledgeHook>[0]> = [];
const noopKnowledgeHook: PageKnowledgeHook = (input) => {
  knowledgeHookCalls.push(input);
};
function withNoopKnowledgeHook<Args extends { knowledgeHook?: PageKnowledgeHook }, Result>(run: (args: Args) => Promise<Result>) {
  return (args: Args) => run({ knowledgeHook: noopKnowledgeHook, ...args });
}
const finalizePageUploadSession = withNoopKnowledgeHook(finalizePageUploadSessionWithHook);
const createPageSiteRelease = withNoopKnowledgeHook(createPageSiteReleaseWithHook);
const activatePageSiteRelease = withNoopKnowledgeHook(activatePageSiteReleaseWithHook);
const repairActiveSiteEdgeManifest = withNoopKnowledgeHook(repairActiveSiteEdgeManifestWithHook);

describe("Knowledge in the publish service", () => {
  test("routeConfigJsonForInput strips the reserved knowledge key", () => {
    expect(routeConfigJsonForInput({ routeConfigJson: { knowledge: {}, x: 1 } } as unknown as PageReleaseRouteSpec)).toEqual({ x: 1 });
  });
});

describe("Ravi Pages publish service", () => {
  test("publishes to the project default Pages host when siteRef is omitted", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();

    const upload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", packageManifest: packageManifest("default-host") },
      repository,
      requestId: "req_upload_default_host",
      storage,
    });

    const result = await finalizePageUploadSession({
      context,
      input: {
        uploadSessionId: upload.uploadSession.id,
        idempotencyKey: "finalize-default-host",
        packageManifest: packageManifest("default-host"),
        artifact: { slug: "default-host", name: "Default Host" },
        publish: {
          route: { path: "/docs", matchType: "spa" },
          replaceRelease: true,
        },
      },
      repository,
      requestId: "req_finalize_default_host",
      storage,
    });

    expect(upload.uploadSession.siteId).toBeNull();
    expect(result.site?.id).toBe("site_1");
    expect(result.url).toBe("https://demo.servico.example.test/docs");
    expect(result.publish.siteId).toBe("site_1");
  });

  test("persists route-scoped device motion and includes it in the release manifest hash", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();
    const manifest = packageManifest("device-motion");
    const upload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: manifest },
      repository,
      requestId: "req_upload_device_motion",
      storage,
    });

    const optedIn = await finalizePageUploadSession({
      context,
      input: {
        uploadSessionId: upload.uploadSession.id,
        idempotencyKey: "finalize-device-motion",
        packageManifest: manifest,
        artifact: { slug: "device-motion", name: "Device Motion" },
        publish: {
          siteRef: "site_1",
          route: { path: "/motion", matchType: "spa", allowDeviceMotion: true },
          replaceRelease: true,
        },
      },
      repository,
      requestId: "req_finalize_device_motion",
      storage,
    });

    expect(optedIn.routes[0]?.routeConfigJson).toEqual({
      browserPermissions: { deviceMotion: "self" },
    });
    const optedInManifest = storage.siteManifests.get("sites/demo.servico.example.test/active.json") as {
      routes?: Array<Record<string, unknown>>;
    };
    expect(optedInManifest.routes?.[0]).toMatchObject({
      browserPermissions: { deviceMotion: "self" },
    });
    expect(optedInManifest.routes?.[0]).not.toHaveProperty("headers");

    const optedOut = await createPageSiteRelease({
      context,
      input: {
        projectRef: "proj_1",
        siteRef: "site_1",
        replaceRelease: true,
        routes: [
          {
            path: "/motion",
            matchType: "spa",
            artifactVersionId: optedIn.artifactVersion.id,
            allowDeviceMotion: false,
          },
        ],
      },
      repository,
      requestId: "req_release_without_device_motion",
      storage,
    });

    expect(optedOut.routes[0]?.routeConfigJson).toEqual({});
    expect(optedOut.release.manifestHash).not.toBe(optedIn.release?.manifestHash);
  });

  test("publishes one route while preserving other active release routes", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();

    const rootUpload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: packageManifest("home") },
      repository,
      requestId: "req_upload_root",
      storage,
    });
    const root = await finalizePageUploadSession({
      context,
      input: {
        uploadSessionId: rootUpload.uploadSession.id,
        idempotencyKey: "finalize-root",
        packageManifest: packageManifest("home"),
        artifact: { slug: "home", name: "Home" },
        publish: {
          siteRef: "site_1",
          route: { path: "/", matchType: "spa" },
          replaceRelease: true,
        },
      },
      repository,
      requestId: "req_finalize_root",
      storage,
    });

    const pitchUpload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: packageManifest("pitch") },
      repository,
      requestId: "req_upload_pitch",
      storage,
    });
    const pitch = await finalizePageUploadSession({
      context,
      input: {
        uploadSessionId: pitchUpload.uploadSession.id,
        idempotencyKey: "finalize-pitch",
        packageManifest: packageManifest("pitch"),
        artifact: { slug: "pitch", name: "Pitch" },
        publish: {
          siteRef: "site_1",
          route: { path: "/pitch", matchType: "prefix" },
        },
      },
      repository,
      requestId: "req_finalize_pitch",
      storage,
    });

    expect(root.release?.id).not.toBe(pitch.release?.id);
    expect(root.url).toBe("https://demo.servico.example.test/");
    expect(pitch.url).toBe("https://demo.servico.example.test/pitch");
    expect(repository.sites.find((site) => site.id === "site_1")?.activeReleaseId).toBe(pitch.release?.id);
    expect(pitch.routes.map((route) => route.path).sort()).toEqual(["/", "/pitch"]);
  });

  test("requires the exact password policy and keeps generic artifact records private", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();

    const publicUpload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: packageManifest("public-root") },
      repository,
      requestId: "req_upload_public_root",
      storage,
    });
    const publicResult = await finalizePageUploadSession({
      context,
      input: {
        uploadSessionId: publicUpload.uploadSession.id,
        packageManifest: packageManifest("public-root"),
        artifact: { slug: "public-root", name: "Public Root" },
        publish: {
          siteRef: "site_1",
          route: { path: "/", matchType: "spa" },
          replaceRelease: true,
        },
      },
      repository,
      requestId: "req_finalize_public_root",
      storage,
    });
    const routeId = publicResult.routes[0]?.routeId;
    expect(routeId).toBeTruthy();

    await expect(createPageSiteRelease({
      context,
      input: {
        projectRef: "proj_1",
        siteRef: "site_1",
        replaceRelease: true,
        routes: [{
          path: "/",
          matchType: "spa",
          artifactVersionId: publicResult.artifactVersion.id,
          visibility: "password",
        }],
      },
      passwordRepository: passwordPolicyRepository(null),
      repository,
      requestId: "req_password_policy_missing",
      storage,
    })).rejects.toMatchObject({ payload: { error: "password_policy_required" } });

    const passwordUpload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: packageManifest("password-root") },
      repository,
      requestId: "req_upload_password_root",
      storage,
    });
    const passwordResult = await finalizePageUploadSession({
      context,
      input: {
        uploadSessionId: passwordUpload.uploadSession.id,
        packageManifest: packageManifest("password-root"),
        artifact: { slug: "password-root", name: "Password Root" },
        publish: {
          siteRef: "site_1",
          route: { path: "/", matchType: "spa", visibility: "password" },
          replaceRelease: true,
        },
      },
      passwordRepository: passwordPolicyRepository(activePasswordPolicy(routeId!)),
      repository,
      requestId: "req_finalize_password_root",
      storage,
    });

    expect(passwordResult.routes[0]?.visibility).toBe("password");
    expect(passwordResult.artifact.visibility).toBe("private");
    expect(passwordResult.publish.visibility).toBe("private");
  });

  test("blocks active publishes until unread route comments are read", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();

    const upload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: packageManifest("comment-gate") },
      repository,
      requestId: "req_upload_comment_gate",
      storage,
    });
    repository.pageComments.push({
      id: "comment_1",
      body: "Ajustar antes de publicar",
      path: "/",
      siteId: "site_1",
      status: "open",
      createdAt: new Date("2026-05-10T12:01:00.000Z"),
      createdByUserId: "user_2",
      createdByDisplayName: "Thiago",
    });

    await expect(
      finalizePageUploadSession({
        context,
        input: {
          uploadSessionId: upload.uploadSession.id,
          idempotencyKey: "comment-gate",
          packageManifest: packageManifest("comment-gate"),
          artifact: { slug: "comment-gate", name: "Comment Gate" },
          publish: {
            siteRef: "site_1",
            route: { path: "/", matchType: "spa" },
            replaceRelease: true,
          },
        },
        repository,
        requestId: "req_finalize_comment_gate_blocked",
        storage,
      }),
    ).rejects.toMatchObject({
      payload: { error: "publish_unread_comments" },
    });
    expect(repository.publishes).toHaveLength(0);
    expect(repository.sites.find((site) => site.id === "site_1")?.activeReleaseId).toBeNull();

    repository.pageCommentReadReceipts.push({
      id: "receipt_1",
      path: "/",
      siteId: "site_1",
      userId: "user_1",
      lastReadAt: new Date("2026-05-10T12:02:00.000Z"),
      lastReadCommentCreatedAt: new Date("2026-05-10T12:01:00.000Z"),
    });

    const result = await finalizePageUploadSession({
      context,
      input: {
        uploadSessionId: upload.uploadSession.id,
        idempotencyKey: "comment-gate",
        packageManifest: packageManifest("comment-gate"),
        artifact: { slug: "comment-gate", name: "Comment Gate" },
        publish: {
          siteRef: "site_1",
          route: { path: "/", matchType: "spa" },
          replaceRelease: true,
        },
      },
      repository,
      requestId: "req_finalize_comment_gate_read",
      storage,
    });

    expect(result.url).toBe("https://demo.servico.example.test/");
    expect(repository.sites.find((site) => site.id === "site_1")?.activeReleaseId).toBe(result.release?.id);
  });

  test("bypasses unread comments for CLI route-visibility release reuse", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();
    const home = await finalizeUnpublishedArtifact(repository, context, storage, "cli-visibility");
    repository.pageComments.push({
      id: "comment_cli_visibility",
      body: "Unread comments must not block visibility-only reuse",
      path: "/",
      siteId: "site_1",
      status: "open",
      createdAt: new Date("2026-05-10T12:01:00.000Z"),
      createdByUserId: "user_2",
      createdByDisplayName: "Thiago",
    });

    const result = await createPageSiteRelease({
      context,
      repository,
      requestId: "req_cli_visibility_bypass",
      storage,
      input: {
        projectRef: "proj_1",
        reason: "cli_visibility_update",
        siteRef: "site_1",
        activate: true,
        replaceRelease: true,
        routes: [
          {
            path: "/",
            matchType: "spa",
            artifactVersionId: home.artifactVersion.id,
            visibility: "public",
          },
        ],
      },
    });

    expect(result.release.status).toBe("active");
    expect(result.routes[0]?.visibility).toBe("public");
    expect(result.url).toBe("https://demo.servico.example.test/");
    expect(repository.sites.find((site) => site.id === "site_1")?.activeReleaseId).toBe(result.release?.id);
  });

  test("records provider-neutral usage events for each stored asset and release", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();

    const upload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: packageManifest("metered") },
      repository,
      requestId: "req_upload_metered",
      storage,
    });

    const result = await finalizePageUploadSession({
      context,
      input: {
        uploadSessionId: upload.uploadSession.id,
        idempotencyKey: "finalize-metered",
        packageManifest: packageManifest("metered"),
        artifact: { slug: "metered", name: "Metered" },
        publish: {
          siteRef: "site_1",
          route: { path: "/", matchType: "spa" },
          replaceRelease: true,
        },
      },
      repository,
      requestId: "req_finalize_metered",
      storage,
    });

    const assetEvents = repository.usageEvents.filter((event) => event.eventType === "pages.asset_stored");
    expect(assetEvents).toHaveLength(2);
    expect(assetEvents.map((event) => event.quantity)).toEqual(["100", "50"]);
    expect(assetEvents.every((event) => event.publishId === result.publish.id)).toBe(true);
    expect(assetEvents.every((event) => event.siteId === result.site?.id)).toBe(true);
    expect(repository.usageEvents.some((event) => event.eventType === "pages.manifest_stored")).toBe(true);
    expect(repository.usageEvents.some((event) => event.eventType === "pages.release_activated")).toBe(true);
    expect(JSON.stringify(repository.usageEvents)).not.toContain("Cloudflare");
    expect(JSON.stringify(repository.usageEvents)).not.toContain("R2");
  });

  test("activates an existing release without creating a new publish or upload", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();

    const rootUpload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: packageManifest("home") },
      repository,
      requestId: "req_upload_root_activate",
      storage,
    });
    const root = await finalizePageUploadSession({
      context,
      input: {
        uploadSessionId: rootUpload.uploadSession.id,
        idempotencyKey: "finalize-root-activate",
        packageManifest: packageManifest("home"),
        artifact: { slug: "home-activate", name: "Home" },
        publish: {
          siteRef: "site_1",
          route: { path: "/", matchType: "spa" },
          replaceRelease: true,
        },
      },
      repository,
      requestId: "req_finalize_root_activate",
      storage,
    });

    const pitchUpload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: packageManifest("pitch") },
      repository,
      requestId: "req_upload_pitch_activate",
      storage,
    });
    const pitch = await finalizePageUploadSession({
      context,
      input: {
        uploadSessionId: pitchUpload.uploadSession.id,
        idempotencyKey: "finalize-pitch-activate",
        packageManifest: packageManifest("pitch"),
        artifact: { slug: "pitch-activate", name: "Pitch" },
        publish: {
          siteRef: "site_1",
          route: { path: "/pitch", matchType: "prefix" },
        },
      },
      repository,
      requestId: "req_finalize_pitch_activate",
      storage,
    });

    const uploadCount = repository.uploadSessions.length;
    const publishCount = repository.publishes.length;
    const releaseCount = repository.releases.length;
    const releaseUsageCount = repository.usageEvents.filter((event) => event.eventType === "pages.release_activated").length;
    const rootReleaseId = root.release?.id;
    const pitchReleaseId = pitch.release?.id;
    if (!rootReleaseId || !pitchReleaseId) throw new Error("Expected test releases to exist.");
    repository.pageComments.push({
      id: "comment_activate",
      body: "Confirm rollback context",
      path: "/",
      siteId: "site_1",
      status: "open",
      createdAt: new Date("2026-05-10T12:10:00.000Z"),
      createdByUserId: "user_2",
      createdByDisplayName: "Thiago",
    });

    await expect(
      activatePageSiteRelease({
        context,
        repository,
        requestId: "req_activate_root_release_blocked",
        storage,
        input: {
          siteRef: "site_1",
          releaseId: rootReleaseId,
        },
      }),
    ).rejects.toMatchObject({
      payload: { error: "publish_unread_comments" },
    });
    expect(repository.uploadSessions).toHaveLength(uploadCount);
    expect(repository.publishes).toHaveLength(publishCount);
    expect(repository.releases).toHaveLength(releaseCount);

    repository.pageCommentReadReceipts.push({
      id: "receipt_activate",
      path: "/",
      siteId: "site_1",
      userId: "user_1",
      lastReadAt: new Date("2026-05-10T12:11:00.000Z"),
      lastReadCommentCreatedAt: new Date("2026-05-10T12:10:00.000Z"),
    });

    const activated = await activatePageSiteRelease({
      context,
      repository,
      requestId: "req_activate_root_release",
      storage,
      input: {
        siteRef: "site_1",
        releaseId: rootReleaseId,
      },
    });

    expect(activated.release.id).toBe(rootReleaseId);
    expect(activated.site.activeReleaseId).toBe(rootReleaseId);
    expect(activated.url).toBe("https://demo.servico.example.test/");
    expect(repository.sites.find((site) => site.id === "site_1")?.activeReleaseId).toBe(rootReleaseId);
    expect(repository.uploadSessions).toHaveLength(uploadCount);
    expect(repository.publishes).toHaveLength(publishCount);
    expect(repository.releases).toHaveLength(releaseCount);
    expect(repository.usageEvents.filter((event) => event.eventType === "pages.release_activated")).toHaveLength(releaseUsageCount + 1);
    expect(repository.usageEvents.at(-1)).toMatchObject({
      eventType: "pages.release_activated",
      releaseId: rootReleaseId,
      publishId: null,
      requestId: "req_activate_root_release",
    });
    expect(repository.releases.find((release) => release.id === rootReleaseId)?.status).toBe("active");
    expect(repository.releases.find((release) => release.id === pitchReleaseId)?.status).toBe("archived");
    expect(
      repository.auditEvents.find(
        (event) =>
          event.action === "page_site_release.activated" &&
          event.targetId === rootReleaseId &&
          event.requestId === "req_activate_root_release",
      ),
    ).toMatchObject({
      action: "page_site_release.activated",
      targetId: rootReleaseId,
      metadataJson: {
        previousReleaseId: pitchReleaseId,
        activeReleaseChanged: true,
      },
    });
    expect(repository.auditEvents.at(-1)).toMatchObject({
      action: "page_site.edge_manifest_written",
      targetId: "site_1",
      metadataJson: {
        manifestKey: "sites/demo.servico.example.test/active.json",
        releaseId: rootReleaseId,
      },
    });
  });

  test("compares releases by route and file, and diffs a text file between them", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();
    const publishRoute = async (label: string, slug: string, route: { path: string; matchType: "spa" | "prefix" }, replaceRelease?: boolean) => {
      const upload = await createPageUploadSession({
        context,
        input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: packageManifest(label) },
        repository,
        requestId: `req_upload_${label}`,
        storage,
      });
      const result = await finalizePageUploadSession({
        context,
        input: {
          uploadSessionId: upload.uploadSession.id,
          idempotencyKey: `finalize-${label}`,
          packageManifest: packageManifest(label),
          artifact: { slug, name: slug },
          publish: { siteRef: "site_1", route, ...(replaceRelease ? { replaceRelease } : {}) },
        },
        repository,
        requestId: `req_finalize_${label}`,
        storage,
      });
      if (!result.release) throw new Error("Expected a release.");
      return result.release.id;
    };

    const first = await publishRoute("diff-home", "diff-home", { path: "/", matchType: "spa" }, true);
    const second = await publishRoute("diff-pitch", "diff-pitch", { path: "/pitch", matchType: "prefix" });
    const third = await publishRoute("diff-home-2", "diff-home", { path: "/", matchType: "spa" });

    const added = await comparePageSiteReleases({ context, repository, input: { siteRef: "site_1", releaseId: second } });
    expect(added.base?.id).toBe(first);
    expect(added.summary).toMatchObject({ routesAdded: 1, routesUnchanged: 1, filesAdded: 2 });
    expect(added.routes[0]).toMatchObject({ path: "/pitch", status: "added" });

    const changed = await comparePageSiteReleases({ context, repository, input: { siteRef: "site_1", releaseId: third } });
    expect(changed.base?.id).toBe(second);
    expect(changed.routes[0]).toMatchObject({ path: "/", status: "changed", changes: ["content"], unchangedFileCount: 0 });
    expect(changed.routes[0]?.files.map((file) => [file.path, file.status, file.textDiffAvailable])).toEqual([
      ["assets/app.js", "changed", true],
      ["index.html", "changed", true],
    ]);
    expect(changed.summary).toMatchObject({ routesChanged: 1, routesUnchanged: 1, filesChanged: 2 });

    const restorePreview = await comparePageSiteReleases({
      context,
      repository,
      input: { siteRef: "site_1", releaseId: first, baseReleaseId: third },
    });
    expect(restorePreview.activeReleaseId).toBe(third);
    expect(restorePreview.routes.map((route) => [route.path, route.status])).toEqual([
      ["/", "changed"],
      ["/pitch", "removed"],
    ]);

    const readKeys: string[] = [];
    const readable: PageObjectStorage = {
      ...storage,
      async readObjectText({ key }) {
        readKeys.push(key);
        return `<h1>shared</h1>\n<p>${key.includes(changed.routes[0]?.target?.artifactVersionId ?? "?") ? "new" : "old"}</p>\n`;
      },
    };
    const fileDiff = await getPageSiteReleaseFileDiff({
      context,
      repository,
      storage: readable,
      input: { siteRef: "site_1", releaseId: third, routePath: "/", file: "index.html" },
    });
    expect(readKeys).toHaveLength(2);
    expect(fileDiff).toMatchObject({ status: "changed", diff: { kind: "text", added: 1, removed: 1, truncated: false } });
    if (fileDiff.diff.kind !== "text") throw new Error("Expected a text diff.");
    expect(fileDiff.diff.hunks[0]?.lines.map((line) => [line.type, line.text])).toEqual([
      ["context", "<h1>shared</h1>"],
      ["removed", "<p>old</p>"],
      ["added", "<p>new</p>"],
    ]);

    const noBytes = await getPageSiteReleaseFileDiff({
      context,
      repository,
      storage,
      input: { siteRef: "site_1", releaseId: third, routePath: "/", file: "index.html" },
    });
    expect(noBytes.diff).toEqual({ kind: "unavailable" });

    await expect(
      comparePageSiteReleases({
        context: { ...context, actorId: "user_outside", membershipRole: testRole("member") },
        repository,
        input: { siteRef: "site_1", releaseId: third },
      }),
    ).rejects.toMatchObject({ payload: { error: "publish_forbidden" } });
  });

  test("keeps activation authoritative and marks edge manifest failed when ready write fails after commit", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();
    const flakyStorage: PageObjectStorage = {
      ...storage,
      async writeSiteManifest(input) {
        if ((input.manifest as { edgeState?: string }).edgeState === "ready") {
          throw new Error("r2 active manifest write denied");
        }
        return storage.writeSiteManifest(input);
      },
    };

    const upload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: packageManifest("edge-fail") },
      repository,
      requestId: "req_upload_edge_fail",
      storage: flakyStorage,
    });
    const result = await finalizePageUploadSession({
      context,
      input: {
        uploadSessionId: upload.uploadSession.id,
        idempotencyKey: "edge-fail",
        packageManifest: packageManifest("edge-fail"),
        artifact: { slug: "edge-fail", name: "Edge Fail" },
        publish: {
          siteRef: "site_1",
          route: { path: "/", matchType: "spa" },
          replaceRelease: true,
        },
      },
      repository,
      requestId: "req_finalize_edge_fail",
      storage: flakyStorage,
    });

    const site = repository.sites.find((item) => item.id === "site_1");
    expect(result.release?.id).toBeTruthy();
    expect(site?.activeReleaseId).toBe(result.release?.id);
    expect((site?.metadataJson as { edgeManifest?: { status?: string; releaseId?: string } }).edgeManifest).toMatchObject({
      status: "failed",
      releaseId: result.release?.id,
    });
    expect(repository.auditEvents.some((event) => event.action === "page_site.edge_manifest_pending")).toBe(true);
    expect(repository.auditEvents.some((event) => event.action === "page_site.edge_manifest_failed")).toBe(true);
  });

  test("rewrites a pending barrier when a ready edge manifest write is superseded", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();
    const supersedingReleaseId = "release_superseding";
    const raceStorage: PageObjectStorage = {
      ...storage,
      async writeSiteManifest(input) {
        const result = await storage.writeSiteManifest(input);
        if ((input.manifest as { edgeState?: string }).edgeState === "ready") {
          const site = repository.sites.find((item) => item.id === "site_1");
          const release = repository.releases.find((item) => item.id === (input.manifest as { release?: { id?: string } }).release?.id);
          if (!site || !release) throw new Error("Expected site and release for superseded test.");
          repository.releases.push({
            ...release,
            id: supersedingReleaseId,
            releaseNumber: 999,
            status: "active",
          });
          site.activeReleaseId = supersedingReleaseId;
        }
        return result;
      },
    };

    await finalizeUnpublishedArtifact(repository, context, storage, "superseded-seed");
    const upload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: packageManifest("superseded") },
      repository,
      requestId: "req_upload_superseded",
      storage: raceStorage,
    });

    await finalizePageUploadSession({
      context,
      input: {
        uploadSessionId: upload.uploadSession.id,
        idempotencyKey: "superseded",
        packageManifest: packageManifest("superseded"),
        artifact: { slug: "superseded", name: "Superseded" },
        publish: {
          siteRef: "site_1",
          route: { path: "/", matchType: "spa" },
          replaceRelease: true,
        },
      },
      repository,
      requestId: "req_finalize_superseded",
      storage: raceStorage,
    });

    const activeManifest = storage.siteManifests.get("sites/demo.servico.example.test/active.json") as {
      edgeState?: string;
      release?: { id?: string };
      routes?: unknown[];
    };
    expect(activeManifest.edgeState).toBe("pending");
    expect(activeManifest.release?.id).toBe(supersedingReleaseId);
    expect(activeManifest.routes).toEqual([]);
  });

  test("re-running finalize with the same idempotency key returns the original publish", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();
    const upload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", siteRef: "site_1", idempotencyKey: "upload-idem", packageManifest: packageManifest("idem") },
      repository,
      requestId: "req_upload",
      storage,
    });

    const input = {
      uploadSessionId: upload.uploadSession.id,
      idempotencyKey: "finalize-idem",
      packageManifest: packageManifest("idem"),
      artifact: { slug: "idem", name: "Idem" },
      publish: {
        siteRef: "site_1",
        route: { path: "/", matchType: "spa" as const },
      },
    };

    const first = await finalizePageUploadSession({ context, input, repository, requestId: "req_first", storage });
    const second = await finalizePageUploadSession({ context, input, repository, requestId: "req_second", storage });

    expect(second.publish.id).toBe(first.publish.id);
    expect(second.url).toBe("https://demo.servico.example.test/");
    expect(second.artifactVersion.id).toBe(first.artifactVersion.id);
    expect(repository.artifactVersions).toHaveLength(1);
    expect(repository.publishes).toHaveLength(1);
  });

  test("an upload session's ttlSeconds sets its expiry; a session found again by its idempotency key keeps its own", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();
    const create = (ttlSeconds?: number) =>
      createPageUploadSession({
        context,
        input: { projectRef: "proj_1", siteRef: "site_1", idempotencyKey: "upload-ttl", packageManifest: packageManifest("ttl") },
        repository,
        requestId: "req_upload",
        storage,
        ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
      });
    const before = Date.now();
    await create(75 * 60);
    const expiryOf = (session: unknown) => (session as { expiresAt: Date }).expiresAt.getTime();
    const createdExpiry = expiryOf(repository.uploadSessions.at(-1));
    const expiresInMs = createdExpiry - before;
    expect(expiresInMs).toBeGreaterThanOrEqual(75 * 60 * 1000 - 1000);
    expect(expiresInMs).toBeLessThanOrEqual(75 * 60 * 1000 + 1000);

    await create(60);
    expect(repository.uploadSessions).toHaveLength(1);
    expect(expiryOf(repository.uploadSessions[0])).toBe(createdExpiry);

    // Anything but a positive whole number of seconds keeps the default.
    for (const ttl of [0, -5, 1.5]) {
      await createPageUploadSession({
        context,
        input: { projectRef: "proj_1", siteRef: "site_1", idempotencyKey: `upload-ttl-${ttl}`, packageManifest: packageManifest("ttl") },
        repository,
        requestId: "req_upload",
        storage,
        ttlSeconds: ttl,
      });
      expect(expiryOf(repository.uploadSessions.at(-1)) - Date.now()).toBeLessThan(75 * 60 * 1000 - 60_000);
    }
  });

  test("rejects finalize attempts from a different actor than the upload session owner", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();
    const upload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: packageManifest("actor-bound") },
      repository,
      requestId: "req_actor_upload",
      storage,
    });

    await expect(
      finalizePageUploadSession({
        context: {
          ...context,
          actorId: "user_2",
        },
        input: {
          uploadSessionId: upload.uploadSession.id,
          packageManifest: packageManifest("actor-bound"),
          artifact: { slug: "actor-bound", name: "Actor Bound" },
        },
        repository,
        requestId: "req_actor_finalize",
        storage,
      }),
    ).rejects.toMatchObject({
      payload: { error: "publish_upload_missing" },
    });
  });

  test("creates a direct per-file upload policy from the package manifest", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();

    const upload = await createPageUploadSession({
      context,
      input: {
        projectRef: "proj_1",
        siteRef: "site_1",
        idempotencyKey: "upload-policy",
        packageManifest: packageManifest("policy"),
      },
      repository,
      requestId: "req_upload_policy",
      storage,
    });

    expect(upload.uploadPolicy).toMatchObject({
      directUpload: true,
      driver: "memory",
      stagingPrefix: upload.uploadSession.stagingPrefix,
    });
    expect(upload.uploadPolicy.files).toEqual([
      expect.objectContaining({
        path: "index.html",
        stagingKey: `${upload.uploadSession.stagingPrefix}/index.html`,
        method: "PUT",
        headers: expect.objectContaining({
          "x-amz-meta-ravi-sha256": shaFor("policy", "html"),
          "x-amz-meta-ravi-size-bytes": "100",
        }),
      }),
      expect.objectContaining({
        path: "assets/app.js",
        stagingKey: `${upload.uploadSession.stagingPrefix}/assets/app.js`,
        method: "PUT",
      }),
    ]);
    expect(upload.uploadSession.fileManifestJson).toMatchObject({
      entrypoint: "index.html",
      files: expect.arrayContaining([expect.objectContaining({ path: "index.html" })]),
    });
    expect(upload.uploadSession).not.toHaveProperty("uploadPolicyJson");
    const storedPolicy = repository.uploadSessions.at(-1)?.uploadPolicyJson as { files?: Array<Record<string, unknown>> };
    expect(storedPolicy).toMatchObject({
      driver: "memory",
    });
    expect(storedPolicy.files?.every((file) => !("url" in file))).toBe(true);
  });

  test("allows CLI publish sessions using publish scope and an authorized role", async () => {
    const repository = createInMemoryPublishRepository();
    const context: PagePublishContext = {
      ...publishContext(),
      actorType: "cli",
      membershipRole: testRole("developer"),
      scopes: ["artifacts.publish"],
    };
    const storage = memoryStorage();

    const upload = await createPageUploadSession({
      context,
      input: {
        projectRef: "proj_1",
        siteRef: "site_1",
        packageManifest: packageManifest("cli-scope"),
      },
      repository,
      requestId: "req_cli_scope",
      storage,
    });

    expect(upload.uploadSession.createdByActorType).toBe("cli");
    expect(upload.uploadPolicy.files).toHaveLength(2);
  });

  test("allows CLI project publishes for organization developers without explicit project membership", async () => {
    const repository = createInMemoryPublishRepository();
    const context: PagePublishContext = {
      ...publishContext(),
      actorId: "user_without_project",
      actorType: "cli",
      membershipRole: testRole("developer"),
      scopes: ["artifacts.publish"],
    };
    const storage = memoryStorage();

    const upload = await createPageUploadSession({
      context,
      input: {
        projectRef: "proj_1",
        siteRef: "site_1",
        packageManifest: packageManifest("cli-org-dev-project"),
      },
      repository,
      requestId: "req_cli_org_dev_project",
      storage,
    });

    expect(upload.uploadSession.createdByActorId).toBe("user_without_project");
    expect(upload.uploadPolicy.files).toHaveLength(2);
  });

  test("rejects stale upload-session idempotency retries instead of reissuing expired policies", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();
    await createPageUploadSession({
      context,
      input: {
        projectRef: "proj_1",
        siteRef: "site_1",
        idempotencyKey: "stale-upload",
        packageManifest: packageManifest("stale"),
      },
      repository,
      requestId: "req_stale_upload",
      storage,
    });
    Object.assign(repository.uploadSessions.at(-1) ?? {}, { expiresAt: new Date("2000-01-01T00:00:00.000Z") });

    await expect(
      createPageUploadSession({
        context,
        input: {
          projectRef: "proj_1",
          siteRef: "site_1",
          idempotencyKey: "stale-upload",
          packageManifest: packageManifest("stale"),
        },
        repository,
        requestId: "req_stale_retry",
        storage,
      }),
    ).rejects.toMatchObject({
      payload: { error: "publish_upload_missing" },
    });
  });

  test("rejects CLI publish sessions when scope exists but membership role cannot publish", async () => {
    const repository = createInMemoryPublishRepository();
    const context: PagePublishContext = {
      ...publishContext(),
      actorType: "cli",
      membershipRole: testRole("member"),
      scopes: ["artifacts.publish"],
    };
    const storage = memoryStorage();

    await expect(
      createPageUploadSession({
        context,
        input: {
          projectRef: "proj_1",
          siteRef: "site_1",
          packageManifest: packageManifest("cli-role-denied"),
        },
        repository,
        requestId: "req_cli_role_denied",
        storage,
      }),
    ).rejects.toMatchObject({
      payload: { error: "publish_forbidden" },
    });
  });

  test("rejects CLI publish sessions without the artifact publish scope", async () => {
    const repository = createInMemoryPublishRepository();
    const context: PagePublishContext = {
      ...publishContext(),
      actorType: "cli",
      membershipRole: testRole("owner"),
      scopes: ["console.projects.read"],
    };
    const storage = memoryStorage();

    await expect(
      createPageUploadSession({
        context,
        input: {
          projectRef: "proj_1",
          siteRef: "site_1",
          packageManifest: packageManifest("cli-denied"),
        },
        repository,
        requestId: "req_cli_denied",
        storage,
      }),
    ).rejects.toMatchObject({
      payload: { error: "publish_forbidden" },
    });
  });

  test("server-controlled upload policy fields override caller-provided policy hints", async () => {
    const mutableEnv = process.env as Record<string, string | undefined>;
    const previousDriver = process.env.RAVI_PAGES_STORAGE_DRIVER;
    const previousNodeEnv = mutableEnv.NODE_ENV;
    process.env.RAVI_PAGES_STORAGE_DRIVER = "metadata";
    mutableEnv.NODE_ENV = "test";
    try {
      const storage = createPageObjectStorageFromEnv();
      const policy = await storage.createUploadPolicy({
        stagingPrefix: "staging/safe",
        expiresAt: new Date("2026-05-10T12:10:00.000Z"),
        files: [
          {
            path: "index.html",
            sha256: shaFor("policy", "html"),
            sizeBytes: 100,
            contentType: "text/html; charset=utf-8",
            stagingKey: null,
            cache: "entrypoint",
          },
        ],
        uploadPolicy: {
          driver: "client",
          directUpload: true,
          stagingPrefix: "staging/evil",
          files: [{ path: "index.html", stagingKey: "staging/evil/index.html" }],
          trace: "kept",
        },
      });

      expect(policy).toMatchObject({
        driver: "metadata",
        directUpload: false,
        stagingPrefix: "staging/safe",
        trace: "kept",
      });
      expect(policy.files).toEqual([
        expect.objectContaining({
          path: "index.html",
          stagingKey: "staging/safe/index.html",
          method: "metadata",
        }),
      ]);
    } finally {
      if (previousDriver === undefined) {
        delete process.env.RAVI_PAGES_STORAGE_DRIVER;
      } else {
        process.env.RAVI_PAGES_STORAGE_DRIVER = previousDriver;
      }
      if (previousNodeEnv === undefined) {
        delete mutableEnv.NODE_ENV;
      } else {
        mutableEnv.NODE_ENV = previousNodeEnv;
      }
    }
  });

  test("R2 manifest writes include content-length for storage providers that reject chunked PUT", async () => {
    const mutableEnv = process.env as Record<string, string | undefined>;
    const envKeys = [
      "RAVI_PAGES_STORAGE_DRIVER",
      "RAVI_PAGES_ALLOW_METADATA_STORAGE",
      "RAVI_PAGES_R2_BUCKET",
      "RAVI_PAGES_R2_ACCOUNT_ID",
      "RAVI_PAGES_R2_ENDPOINT",
      "RAVI_PAGES_R2_REGION",
      "RAVI_PAGES_R2_ACCESS_KEY_ID",
      "RAVI_PAGES_R2_SECRET_ACCESS_KEY",
    ];
    const previousEnv = Object.fromEntries(envKeys.map((key) => [key, mutableEnv[key]]));
    const originalFetch = globalThis.fetch;
    const requests: Request[] = [];
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request);
      return new Response("", { status: 200 });
    }) as unknown as typeof fetch;

    try {
      delete mutableEnv.RAVI_PAGES_STORAGE_DRIVER;
      delete mutableEnv.RAVI_PAGES_ALLOW_METADATA_STORAGE;
      mutableEnv.RAVI_PAGES_R2_BUCKET = "ravi-pages-assets";
      mutableEnv.RAVI_PAGES_R2_ACCOUNT_ID = "account123";
      delete mutableEnv.RAVI_PAGES_R2_ENDPOINT;
      mutableEnv.RAVI_PAGES_R2_REGION = "auto";
      mutableEnv.RAVI_PAGES_R2_ACCESS_KEY_ID = "access";
      mutableEnv.RAVI_PAGES_R2_SECRET_ACCESS_KEY = "secret";

      const storage = createPageObjectStorageFromEnv();
      await storage.writeManifest({
        organizationId: "org_1",
        projectId: "proj_1",
        artifactId: "art_1",
        artifactVersionId: "ver_1",
        manifest: { files: [], entrypoint: "index.html" },
      });
      await storage.writeSiteManifest({
        hostname: "demo.servico.example.test",
        manifest: { edgeState: "ready", release: { id: "rel_1" } },
      });

      expect(requests).toHaveLength(2);
      for (const request of requests) {
        const body = await request.clone().text();
        expect(request.headers.get("content-length")).toBe(String(Buffer.byteLength(body)));
      }
    } finally {
      globalThis.fetch = originalFetch;
      for (const key of envKeys) {
        const previous = previousEnv[key];
        if (previous === undefined) {
          delete mutableEnv[key];
        } else {
          mutableEnv[key] = previous;
        }
      }
    }
  });

  test("R2 staged object verification uses bounded concurrency for multi-file publishes", async () => {
    const mutableEnv = process.env as Record<string, string | undefined>;
    const envKeys = [
      "RAVI_PAGES_STORAGE_CONCURRENCY",
      "RAVI_PAGES_STORAGE_DRIVER",
      "RAVI_PAGES_ALLOW_METADATA_STORAGE",
      "RAVI_PAGES_R2_BUCKET",
      "RAVI_PAGES_R2_ACCOUNT_ID",
      "RAVI_PAGES_R2_ENDPOINT",
      "RAVI_PAGES_R2_REGION",
      "RAVI_PAGES_R2_ACCESS_KEY_ID",
      "RAVI_PAGES_R2_SECRET_ACCESS_KEY",
    ];
    const previousEnv = Object.fromEntries(envKeys.map((key) => [key, mutableEnv[key]]));
    const originalFetch = globalThis.fetch;
    const files = Array.from({ length: 10 }, (_, index) => {
      const body = `file-${index}`;
      return {
        path: `assets/file-${index}.txt`,
        body,
        sha256: createHash("sha256").update(body).digest("hex"),
        sizeBytes: Buffer.byteLength(body),
        contentType: "text/plain",
      };
    });
    let activeFetches = 0;
    let maxActiveFetches = 0;

    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      activeFetches += 1;
      maxActiveFetches = Math.max(maxActiveFetches, activeFetches);
      await delay(2);
      activeFetches -= 1;

      const pathname = decodeURIComponent(new URL(request.url).pathname);
      const file = files.find((candidate) => pathname.endsWith(`/${candidate.path}`));
      if (!file) return new Response("not found", { status: 404 });

      if (request.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: {
            "content-length": String(file.sizeBytes),
            "x-amz-meta-ravi-sha256": file.sha256,
          },
        });
      }

      return new Response(file.body, { status: 200 });
    }) as unknown as typeof fetch;

    try {
      mutableEnv.RAVI_PAGES_STORAGE_CONCURRENCY = "4";
      delete mutableEnv.RAVI_PAGES_STORAGE_DRIVER;
      delete mutableEnv.RAVI_PAGES_ALLOW_METADATA_STORAGE;
      mutableEnv.RAVI_PAGES_R2_BUCKET = "ravi-pages-assets";
      mutableEnv.RAVI_PAGES_R2_ACCOUNT_ID = "account123";
      delete mutableEnv.RAVI_PAGES_R2_ENDPOINT;
      mutableEnv.RAVI_PAGES_R2_REGION = "auto";
      mutableEnv.RAVI_PAGES_R2_ACCESS_KEY_ID = "access";
      mutableEnv.RAVI_PAGES_R2_SECRET_ACCESS_KEY = "secret";

      const storage = createPageObjectStorageFromEnv();
      await storage.verifyStagedObjects({
        uploadSession: {
          stagingPrefix: "staging/org/org_1/project/proj_1/upload/upl_1",
        } as never,
        files: files.map((file) => ({
          ...file,
          cache: "static",
          stagingKey: `staging/org/org_1/project/proj_1/upload/upl_1/${file.path}`,
        })),
      });

      expect(maxActiveFetches).toBeGreaterThan(1);
      expect(maxActiveFetches).toBeLessThanOrEqual(4);
    } finally {
      globalThis.fetch = originalFetch;
      for (const key of envKeys) {
        const previous = previousEnv[key];
        if (previous === undefined) {
          delete mutableEnv[key];
        } else {
          mutableEnv[key] = previous;
        }
      }
    }
  });

  test("finalize promotes multi-file packages with bounded concurrency", async () => {
    const mutableEnv = process.env as Record<string, string | undefined>;
    const previousConcurrency = mutableEnv.RAVI_PAGES_STORAGE_CONCURRENCY;
    mutableEnv.RAVI_PAGES_STORAGE_CONCURRENCY = "3";
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const baseStorage = memoryStorage();
    let activePromotions = 0;
    let maxActivePromotions = 0;
    const storage: MemoryPageObjectStorage = {
      ...baseStorage,
      async promoteObject(input) {
        activePromotions += 1;
        maxActivePromotions = Math.max(maxActivePromotions, activePromotions);
        await delay(2);
        try {
          return await baseStorage.promoteObject(input);
        } finally {
          activePromotions -= 1;
        }
      },
    };
    const manifest = multiFilePackageManifest("parallel-promote", 9);

    try {
      const upload = await createPageUploadSession({
        context,
        input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: manifest },
        repository,
        requestId: "req_upload_parallel_promote",
        storage,
      });

      await finalizePageUploadSession({
        context,
        input: {
          uploadSessionId: upload.uploadSession.id,
          idempotencyKey: "finalize-parallel-promote",
          packageManifest: manifest,
          artifact: { slug: "parallel-promote", name: "Parallel Promote" },
          publish: {
            siteRef: "site_1",
            route: { path: "/parallel-promote", matchType: "spa" },
          },
        },
        repository,
        requestId: "req_finalize_parallel_promote",
        storage,
      });

      expect(maxActivePromotions).toBeGreaterThan(1);
      expect(maxActivePromotions).toBeLessThanOrEqual(3);
    } finally {
      if (previousConcurrency === undefined) {
        delete mutableEnv.RAVI_PAGES_STORAGE_CONCURRENCY;
      } else {
        mutableEnv.RAVI_PAGES_STORAGE_CONCURRENCY = previousConcurrency;
      }
    }
  });

  test("fails closed when staged object verification fails", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage({ skipStagePaths: ["assets/app.js"] });

    const upload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: packageManifest("missing") },
      repository,
      requestId: "req_upload_missing",
      storage,
    });

    await expect(
      finalizePageUploadSession({
        context,
        repository,
        requestId: "req_missing",
        storage,
        input: {
          uploadSessionId: upload.uploadSession.id,
          idempotencyKey: "missing-staged",
          artifact: { slug: "missing-staged" },
          packageManifest: packageManifest("missing"),
          publish: {
            siteRef: "site_1",
            route: { path: "/", matchType: "spa" },
          },
        },
      }),
    ).rejects.toMatchObject({
      payload: { error: "publish_storage_failed" },
    });

    expect(repository.sites.find((site) => site.id === "site_1")?.activeReleaseId).toBeNull();
    expect(repository.uploadSessions.at(-1)?.status).toBe("failed");
  });

  test("repairs the active edge manifest when finalize fails after writing a pending barrier", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();

    const activeUpload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: packageManifest("active-before-fail") },
      repository,
      requestId: "req_upload_active_before_fail",
      storage,
    });
    const active = await finalizePageUploadSession({
      context,
      input: {
        uploadSessionId: activeUpload.uploadSession.id,
        idempotencyKey: "active-before-fail",
        packageManifest: packageManifest("active-before-fail"),
        artifact: { slug: "active-before-fail", name: "Active Before Fail" },
        publish: {
          siteRef: "site_1",
          route: { path: "/", matchType: "spa" },
          replaceRelease: true,
        },
      },
      repository,
      requestId: "req_finalize_active_before_fail",
      storage,
    });
    expect((storage.siteManifests.get("sites/demo.servico.example.test/active.json") as { edgeState?: string }).edgeState).toBe("ready");

    const failingStorage: PageObjectStorage = {
      ...storage,
      async verifyStagedObjects() {
        throw new Error("staged object unavailable");
      },
    };
    const failedUpload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: packageManifest("fail-after-pending") },
      repository,
      requestId: "req_upload_fail_after_pending",
      storage,
    });

    await expect(
      finalizePageUploadSession({
        context,
        input: {
          uploadSessionId: failedUpload.uploadSession.id,
          idempotencyKey: "fail-after-pending",
          packageManifest: packageManifest("fail-after-pending"),
          artifact: { slug: "fail-after-pending", name: "Fail After Pending" },
          publish: {
            siteRef: "site_1",
            route: { path: "/", matchType: "spa" },
            replaceRelease: true,
          },
        },
        repository,
        requestId: "req_finalize_fail_after_pending",
        storage: failingStorage,
      }),
    ).rejects.toMatchObject({
      payload: { error: "publish_storage_failed" },
    });

    const activeManifest = storage.siteManifests.get("sites/demo.servico.example.test/active.json") as {
      edgeState?: string;
      release?: { id?: string };
    };
    expect(activeManifest.edgeState).toBe("ready");
    expect(activeManifest.release?.id).toBe(active.release?.id);
    expect(repository.sites.find((site) => site.id === "site_1")?.activeReleaseId).toBe(active.release?.id);
    expect(repository.uploadSessions.at(-1)?.status).toBe("failed");
  });

  test("publishes a manifest release across two sites in one project without cross-site activation", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();
    const home = await finalizeUnpublishedArtifact(repository, context, storage, "home");
    const docs = await finalizeUnpublishedArtifact(repository, context, storage, "docs");

    const release = await createPageSiteRelease({
      context,
      repository,
      requestId: "req_manifest",
      storage,
      input: {
        projectRef: "proj_1",
        siteRef: "site_2",
        activate: true,
        replaceRelease: true,
        routes: [
          {
            path: "/",
            matchType: "spa",
            artifactVersionId: home.artifactVersion.id,
          },
          {
            path: "/docs",
            matchType: "prefix",
            artifactVersionId: docs.artifactVersion.id,
          },
        ],
      },
    });

    expect(release.routes.map((route) => route.path).sort()).toEqual(["/", "/docs"]);
    expect(repository.sites.find((site) => site.id === "site_2")?.activeReleaseId).toBe(release.release.id);
    expect(repository.sites.find((site) => site.id === "site_1")?.activeReleaseId).toBeNull();
  });

  test("deduplicates artifact version files in active edge manifests", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();
    const home = await finalizeUnpublishedArtifact(repository, context, storage, "shared-home");

    await createPageSiteRelease({
      context,
      repository,
      requestId: "req_dedupe_manifest",
      storage,
      input: {
        projectRef: "proj_1",
        siteRef: "site_1",
        activate: true,
        replaceRelease: true,
        routes: [
          {
            path: "/",
            matchType: "spa",
            artifactVersionId: home.artifactVersion.id,
          },
          {
            path: "/landing",
            matchType: "prefix",
            artifactVersionId: home.artifactVersion.id,
          },
        ],
      },
    });

    const activeManifest = storage.siteManifests.get("sites/demo.servico.example.test/active.json") as {
      artifacts?: unknown[];
      routes?: Array<{ files?: unknown[] }>;
    };
    expect(activeManifest.artifacts).toHaveLength(1);
    expect(activeManifest.routes).toHaveLength(2);
    expect(activeManifest.routes?.every((route) => route.files === undefined)).toBe(true);
  });

  test("repairs the active edge manifest after a public fallback miss", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();
    const upload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: packageManifest("repair") },
      repository,
      requestId: "req_upload_repair",
      storage,
    });
    const publish = await finalizePageUploadSession({
      context,
      input: {
        uploadSessionId: upload.uploadSession.id,
        idempotencyKey: "repair",
        packageManifest: packageManifest("repair"),
        artifact: { slug: "repair", name: "Repair" },
        publish: {
          siteRef: "site_1",
          route: { path: "/", matchType: "spa" },
          replaceRelease: true,
        },
      },
      repository,
      requestId: "req_finalize_repair",
      storage,
    });

    storage.siteManifests.delete("sites/demo.servico.example.test/active.json");
    const hookCallsBeforeRepair = knowledgeHookCalls.length;
    const result = await repairActiveSiteEdgeManifest({
      organizationId: context.organizationId,
      reason: "manifest_missing",
      repository,
      requestId: "req_repair_missing_manifest",
      siteRef: "site_1",
      storage,
    });

    const activeManifest = storage.siteManifests.get("sites/demo.servico.example.test/active.json") as {
      edgeState?: string;
      release?: { id?: string };
    };
    expect(result).toMatchObject({
      status: "repaired",
      releaseId: publish.release?.id,
      siteId: "site_1",
    });
    expect(activeManifest.edgeState).toBe("ready");
    expect(activeManifest.release?.id).toBe(publish.release?.id);
    expect(knowledgeHookCalls.slice(hookCallsBeforeRepair)).toEqual([
      { siteId: "site_1", releaseId: publish.release!.id, requestId: "req_repair_missing_manifest" },
    ]);
    expect(repository.auditEvents.at(-1)).toMatchObject({
      action: "page_site.edge_manifest_repair",
      metadataJson: {
        reason: "manifest_missing",
        resultStatus: "repaired",
      },
    });
  });

  test("skips automatic edge manifest repair during recent failure cooldown", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();
    const site = repository.sites.find((item) => item.id === "site_1");
    if (!site) throw new Error("Expected test site.");
    site.activeReleaseId = "release_recent_failure";
    site.metadataJson = {
      edgeManifest: {
        status: "failed",
        releaseId: "release_recent_failure",
        updatedAt: new Date().toISOString(),
      },
    };

    const result = await repairActiveSiteEdgeManifest({
      organizationId: context.organizationId,
      reason: "manifest_invalid",
      repository,
      requestId: "req_repair_cooldown",
      siteRef: "site_1",
      storage,
    });

    expect(result).toMatchObject({
      status: "skipped",
      reason: "cooldown_failed",
      releaseId: "release_recent_failure",
      siteId: "site_1",
    });
    expect(storage.siteManifests.has("sites/demo.servico.example.test/active.json")).toBe(false);
  });

  test("rejects invalid package paths with the coarse publish validation error", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();
    const upload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: packageManifest("bad-path") },
      repository,
      requestId: "req_upload_invalid",
      storage,
    });

    await expect(
      finalizePageUploadSession({
        context,
        repository,
        requestId: "req_invalid",
        input: {
          uploadSessionId: upload.uploadSession.id,
          idempotencyKey: "invalid-path",
          artifact: { slug: "bad-path" },
          packageManifest: {
            entrypoint: "index.html",
            files: [
              { path: "index.html", sizeBytes: 10 },
              { path: "../secret.txt", sizeBytes: 1 },
            ],
          },
          publish: {
            siteRef: "site_1",
            route: { path: "/", matchType: "spa" },
          },
        },
        storage,
      }),
    ).rejects.toMatchObject({
      payload: { error: "publish_validation_failed" },
    });

    expect(repository.sites.find((site) => site.id === "site_1")?.activeReleaseId).toBeNull();
  });

  test("converts storage failures into a coarse storage error and records failed state", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();
    const upload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: packageManifest("storage-fail") },
      repository,
      requestId: "req_upload_fail",
      storage,
    });

    const failingStorage: PageObjectStorage = {
      ...storage,
      async promoteObject() {
        throw new Error("r2 write denied");
      },
    };

    await expect(
      finalizePageUploadSession({
        context,
        repository,
        storage: failingStorage,
        requestId: "req_storage_fail",
        input: {
          uploadSessionId: upload.uploadSession.id,
          idempotencyKey: "storage-fail",
          artifact: { slug: "storage-fail" },
          packageManifest: packageManifest("storage-fail"),
          publish: {
            siteRef: "site_1",
            route: { path: "/", matchType: "spa" },
          },
        },
      }),
    ).rejects.toBeInstanceOf(ConsoleApiError);

    const publish = repository.publishes.at(-1);
    expect(publish?.status).toBe("failed");
    expect(publish?.errorCode).toBe("publish_storage_failed");
    expect(repository.uploadSessions.at(-1)?.status).toBe("failed");
    const failureAudit = repository.auditEvents.find((event) => event.action === "page_publish.failed");
    expect(failureAudit?.metadataJson).toMatchObject({
      phase: "promote_objects",
      reason: "publish_storage_failed",
    });
    expect(typeof (failureAudit?.metadataJson as Record<string, unknown> | undefined)?.durationMs).toBe("number");
  });

  test("rejects unknown manifesto connector uses before creating an upload session", async () => {
    const repository = createInMemoryPublishRepository();

    await expect(
      createPageUploadSession({
        context: publishContext(),
        input: {
          projectRef: "proj_1",
          packageManifest: {
            ...packageManifest("bad-uses"),
            uses: ["not.a.catalog.action"],
          },
        },
        repository,
        requestId: "req_bad_uses",
        storage: memoryStorage(),
      }),
    ).rejects.toMatchObject({
      payload: { error: "connector_capability_unsupported" },
    });
    expect(repository.uploadSessions).toHaveLength(0);
  });

  test("snapshots implemented connector uses onto the public package manifesto", async () => {
    const repository = createInMemoryPublishRepository();
    const upload = await createPageUploadSession({
      context: publishContext(),
      input: {
        projectRef: "proj_1",
        packageManifest: {
          ...packageManifest("good-uses"),
          uses: ["ravi.pages.sites.list", "ravi.pages.sites.list"],
        },
      },
      repository,
      requestId: "req_good_uses",
      storage: memoryStorage(),
    });

    expect(upload.uploadSession.fileManifestJson).toMatchObject({
      uses: ["ravi.pages.sites.list"],
    });
  });

  test("stores the connector allowlist sent on the finalize publish block", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();
    const upload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", packageManifest: packageManifest("publish-uses") },
      repository,
      requestId: "req_upload_publish_uses",
      storage,
    });

    const result = await finalizePageUploadSession({
      context,
      input: {
        uploadSessionId: upload.uploadSession.id,
        idempotencyKey: "finalize-publish-uses",
        packageManifest: packageManifest("publish-uses"),
        artifact: { slug: "publish-uses", name: "Publish uses" },
        publish: {
          route: { path: "/pipeline" },
          uses: ["ravi.bases.views.query", "ravi.bases.views.describe", "ravi.bases.views.query"],
        },
      },
      repository,
      requestId: "req_finalize_publish_uses",
      storage,
    });

    const connectors = {
      catalogSchemaVersion: 1,
      uses: [
        { id: "ravi.bases.views.query", revision: 1 },
        { id: "ravi.bases.views.describe", revision: 1 },
      ],
    };
    expect(result.release).not.toBeNull();
    expect(repository.publishes[0]?.metadataJson).toMatchObject({ connectors });
    expect(repository.artifactVersions[0]?.metadataJson).toMatchObject({
      connectors,
      packageManifest: { uses: ["ravi.bases.views.query", "ravi.bases.views.describe"] },
    });
  });

  test("refuses a finalize whose publish block and manifest name different connector uses", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();
    const manifest = { ...packageManifest("conflicting-uses"), uses: ["ravi.bases.views.query"] };
    const upload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", packageManifest: manifest },
      repository,
      requestId: "req_upload_conflicting_uses",
      storage,
    });
    const finalize = (uses: string[]) =>
      finalizePageUploadSession({
        context,
        input: {
          uploadSessionId: upload.uploadSession.id,
          idempotencyKey: `finalize-conflicting-uses-${uses.join(",")}`,
          packageManifest: manifest,
          artifact: { slug: "conflicting-uses", name: "Conflicting uses" },
          publish: { route: { path: "/" }, uses },
        },
        repository,
        requestId: "req_finalize_conflicting_uses",
        storage,
      });

    await expect(finalize(["ravi.bases.views.query", "ravi.bases.views.rows.update"])).rejects.toMatchObject({
      payload: { error: "publish_validation_failed" },
    });
    await expect(finalize(["not.a.catalog.action"])).rejects.toMatchObject({
      payload: { error: "connector_capability_unsupported" },
    });
    expect(repository.publishes).toHaveLength(0);

    await finalize(["ravi.bases.views.query"]);
    expect(repository.publishes[0]?.metadataJson).toMatchObject({
      connectors: { uses: [{ id: "ravi.bases.views.query", revision: 1 }] },
    });
  });

  test("stores the page kit presentation sent on the finalize publish block on the artifact version", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();
    const presentation = {
      v: 1,
      runtime: { version: "1.0.0", sha256: "a".repeat(64) },
      theme: { itemId: "6f1c0c1e-5b7a-4c39-9a51-0d6a3c1f2b10", ref: "org/acme", version: 3, hash: "b".repeat(64) },
      widgets: [{ itemId: "7a2d1d2f-6c8b-4d4a-8b62-1e7b4d2a3c21", ref: "org/pedido-card", version: 2 }],
    };
    const upload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", packageManifest: packageManifest("presentation") },
      repository,
      requestId: "req_upload_presentation",
      storage,
    });
    const before = upload.uploadSession.fileManifestJson;

    await finalizePageUploadSession({
      context,
      input: {
        uploadSessionId: upload.uploadSession.id,
        idempotencyKey: "finalize-presentation",
        packageManifest: packageManifest("presentation"),
        artifact: { slug: "presentation", name: "Presentation" },
        publish: { route: { path: "/" }, presentation },
      },
      repository,
      requestId: "req_finalize_presentation",
      storage,
    });

    expect(repository.artifactVersions[0]?.metadataJson).toMatchObject({ presentation });
    // Kept out of the package manifest and its hash.
    expect((repository.artifactVersions[0]?.metadataJson as { packageManifest?: Record<string, unknown> } | undefined)?.packageManifest?.presentation).toBeUndefined();
    expect(before).not.toHaveProperty("presentation");
  });

  test("refuses an invalid or oversized presentation before any publish row exists", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();
    const upload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", packageManifest: packageManifest("bad-presentation") },
      repository,
      requestId: "req_upload_bad_presentation",
      storage,
    });
    const finalize = (presentation: unknown) =>
      finalizePageUploadSession({
        context,
        input: {
          uploadSessionId: upload.uploadSession.id,
          idempotencyKey: `finalize-bad-presentation-${JSON.stringify(presentation).length}`,
          packageManifest: packageManifest("bad-presentation"),
          artifact: { slug: "bad-presentation", name: "Bad presentation" },
          publish: { route: { path: "/" }, presentation },
        },
        repository,
        requestId: "req_finalize_bad_presentation",
        storage,
      });
    const valid = { v: 1, runtime: null, theme: null, widgets: [] };

    for (const presentation of [
      { ...valid, extra: true },
      { ...valid, v: 2 },
      { ...valid, theme: { itemId: "not-a-uuid", ref: "org/acme", version: 1, hash: "b".repeat(64) } },
      // Schema-valid but over 16 KiB.
      { ...valid, widgets: Array.from({ length: 90 }, () => ({ itemId: "7a2d1d2f-6c8b-4d4a-8b62-1e7b4d2a3c21", ref: `org/${"a".repeat(190)}`, version: 1 })) },
      "presentation",
    ]) {
      await expect(finalize(presentation)).rejects.toMatchObject({ payload: { error: "publish_validation_failed" } });
    }
    expect(repository.publishes).toHaveLength(0);
    expect(repository.artifactVersions).toHaveLength(0);
  });
});

async function finalizeUnpublishedArtifact(
  repository: ReturnType<typeof createInMemoryPublishRepository>,
  context: PagePublishContext,
  storage: PageObjectStorage,
  slug: string,
  uses?: string[],
) {
  const manifest = { ...packageManifest(slug), ...(uses ? { uses } : {}) };
  const upload = await createPageUploadSession({
    context,
    input: { projectRef: "proj_1", packageManifest: manifest },
    repository,
    requestId: `req_upload_${slug}`,
    storage,
  });
  return finalizePageUploadSession({
    context,
    repository,
    requestId: `req_finalize_${slug}`,
    input: {
      uploadSessionId: upload.uploadSession.id,
      idempotencyKey: `finalize-${slug}`,
      artifact: { slug, name: slug },
      packageManifest: manifest,
    },
    storage,
  });
}

function packageManifest(label: string) {
  return {
    entrypoint: "index.html",
    files: [
      {
        path: "index.html",
        sha256: shaFor(label, "html"),
        sizeBytes: 100,
        contentType: "text/html; charset=utf-8",
      },
      {
        path: "assets/app.js",
        sha256: shaFor(label, "js"),
        sizeBytes: 50,
        contentType: "application/javascript",
      },
    ],
  };
}

function multiFilePackageManifest(label: string, count: number) {
  return {
    entrypoint: "index.html",
    files: Array.from({ length: count }, (_, index) => {
      const path = index === 0 ? "index.html" : `assets/file-${index}.txt`;
      return {
        path,
        sha256: shaFor(label, path),
        sizeBytes: 100 + index,
        contentType: index === 0 ? "text/html; charset=utf-8" : "text/plain",
      };
    }),
  };
}

describe("single-installation origin grant boundaries", () => {
  async function inMode(mode: string, run: () => Promise<void>) {
    const prior = process.env.RAVI_AUTH_MODE;
    process.env.RAVI_AUTH_MODE = mode;
    try { await run(); }
    finally { if (prior === undefined) delete process.env.RAVI_AUTH_MODE; else process.env.RAVI_AUTH_MODE = prior; }
  }
  async function publish(
    repository: ReturnType<typeof createInMemoryPublishRepository>, storage: MemoryPageObjectStorage,
    label: string, uses: string[] | undefined, siteRef = "site_1",
  ) {
    const manifest = { ...packageManifest(label), ...(uses === undefined ? {} : { uses }) };
    const upload = await createPageUploadSession({ context: publishContext(), input: { projectRef: "proj_1", siteRef, packageManifest: manifest }, repository, requestId: `upload-${label}`, storage });
    return finalizePageUploadSession({ context: publishContext(), input: {
      uploadSessionId: upload.uploadSession.id, idempotencyKey: `publish-${label}`, packageManifest: manifest,
      artifact: { slug: label, name: label }, publish: { siteRef, route: { path: `/${label}`, matchType: "prefix" } },
    }, repository, requestId: `publish-${label}`, storage });
  }

  for (const [mode, firstPath] of [["workos", "/a"], ["workos", "/b"], ["oidc", "/b"]] as const) {
    test(`Salas revision migration across two active routes (${mode}, ${firstPath} first)`, async () => {
      const prior = process.env.RAVI_PAGES_AUTH_SESSION_SECRET;
      process.env.RAVI_PAGES_AUTH_SESSION_SECRET = "test-pages-session-secret-32-bytes";
      // An OIDC claim carries its sign-in lineage; with no database here, the lineage reads as confirmed.
      setPagesLineageCutoffForTests(async () => Date.now() + 300_000);
      try {
        await inMode(mode, () => migrateSalasRoutes(mode, firstPath));
      } finally {
        setPagesLineageCutoffForTests(undefined);
        if (prior === undefined) delete process.env.RAVI_PAGES_AUTH_SESSION_SECRET;
        else process.env.RAVI_PAGES_AUTH_SESSION_SECRET = prior;
      }
    });
  }

  async function migrateSalasRoutes(mode: "workos" | "oidc", firstPath: "/a" | "/b") {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();
    const auth = inMemoryPagesPrivateAuthRepository();
    const host = auth.site.defaultHostname;
    const claim = await createPagesClaimCode({
      repository: auth, requestId: "login", returnTo: `https://${host}/a`,
      auth: (mode === "oidc"
        ? { mode, oidc: { issuer: "https://issuer.example.test", userId: "user_1", subject: "member", emailVerified: true, lineageId: "lineage-1" } }
        : { mode, initialAuth: { user: { id: "member" }, sessionId: "session" } }) as ConsoleAuthState,
      workspace: { mode, user: { id: "user_1" }, organization: { id: "org_1" }, membership: { role: testRole("owner") } },
    });
    const code = new URL(claim.claimUrl).searchParams.get("code")!;
    const session = await consumePagesClaimCode({ code, host, repository: auth, requestId: "claim" });
    if (!session) throw new Error("Expected a signed-in member");
    const list = SALAS_AGENTS_LIST_ACTION_ID;
    const create = SALAS_AGENTS_CREATE_ACTION_ID;
    const profile = { agentId: "0f8fad5b-d9cb-469f-a165-70867728950e", version: 1 };
    const listProfiles = mock(async () => ({ items: [profile] }));
    const deps: PagesConnectorHostDeps = {
      authRepository: auth,
      findSiteByHost: async () => ({ ...auth.site, activeReleaseId: (await repository.getActiveRelease(auth.site.id))!.id }),
      loadUsesSnapshot: async ({ releaseId }) => {
        const routes = await repository.listReleaseRoutes(releaseId!);
        expect(routes.map(route => route.path).sort()).toEqual(["/a", "/b"]);
        return connectorUsesForOrigin(routes.map(route =>
          repository.artifactVersions.find(version => version.id === route.artifactVersionId)!.metadataJson));
      },
      isRateLimited: () => false,
      insertAudit: async () => {},
      salasFeatureEnabled: async () => true,
      salas: {
        listAgentProfiles: listProfiles,
        createAgentProfile: async () => profile,
        updateAgentProfile: async () => { throw new Error("unexpected update"); },
        requestRoom: async () => { throw new Error("unexpected request"); },
        getRoomRequest: async () => { throw new Error("unexpected read"); },
      },
    };
    const request = { host, origin: `https://${host}`, pagesSession: session.sessionToken, requestId: "exec" };
    function listPin(artifactVersionId: string) {
      const version = repository.artifactVersions.find(row => row.id === artifactVersionId)!;
      const metadata = version.metadataJson as { connectors: { uses: Array<{ id: string; revision: number }> } };
      return metadata.connectors.uses.find(ref => ref.id === list)!;
    }

    async function verifyHost(enabled: boolean, revisions: number[]) {
      const active = await repository.getActiveRelease(auth.site.id);
      const routes = await repository.listReleaseRoutes(active!.id);
      expect(routes.map(route => listPin(route.artifactVersionId).revision).sort()).toEqual(revisions);
      const catalog = await getPagesConnectorCatalog(request, deps);
      expect(catalog.actions.find(action => action.id === list)?.executable).toBe(enabled);
      expect(catalog.actions.find(action => action.id === create)?.executable).toBe(true);
      const exec = execPagesConnector({ ...request, id: list }, deps);
      if (enabled) expect((await exec).output).toEqual({ items: [profile] });
      else await expect(exec).rejects.toMatchObject({ status: 400, payload: { error: "connector_capability_unsupported" } });
      expect(listProfiles).toHaveBeenCalledTimes(enabled ? 1 : 0);
      expect((await execPagesConnector({
        ...request, id: create, input: { name: "Agent", voice: "Voice", idempotencyKey: "migration-test" },
      }, deps)).output).toEqual(profile);
    }
    const release = (routes: PageReleaseRouteSpec[]) => createPageSiteRelease({
      context, storage, repository, requestId: "release",
      input: { projectRef: "proj_1", siteRef: "site_1", activate: true, routes },
    });
    async function route(path: string, revision: number): Promise<PageReleaseRouteSpec> {
      const result = await finalizeUnpublishedArtifact(repository, context, storage, path.slice(1) + "-v" + revision, [list, create]);
      const artifactVersionId = result.artifactVersion.id;
      // Only historical pins are synthetic. New versions must acquire v2 through normal manifest processing.
      if (revision === 1) listPin(artifactVersionId).revision = 1;
      return { path, matchType: "prefix", artifactVersionId, visibility: "private" };
    }
    const initial = await release([await route("/a", 1), await route("/b", 1)]);
    await verifyHost(false, [1, 1]);
    const first = await route(firstPath, 2);
    const second = await route(firstPath === "/a" ? "/b" : "/a", 2);
    if (mode === "oidc") {
      await expect(release([first])).rejects.toMatchObject({ status: 409, payload: { error: "publish_origin_grants_conflict" } });
      expect((await repository.getActiveRelease(auth.site.id))?.id).toBe(initial.release.id);
      await verifyHost(false, [1, 1]);
      await release([first, second]);
    } else {
      await release([first]);
      await verifyHost(false, [1, 2]);
      await release([second]);
    }
    await verifyHost(true, [2, 2]);
  }

  test("publish refuses incompatible sibling code, preserves active release, permits separate host", async () => {
    await inMode("oidc", async () => {
      const repository = createInMemoryPublishRepository();
      const storage = memoryStorage();
      const first = await publish(repository, storage, "same-origin-a", []);
      await expect(publish(repository, storage, "same-origin-b", ["ravi.projects.list"]))
        .rejects.toMatchObject({ status: 409, payload: { error: "publish_origin_grants_conflict" } });
      expect(repository.sites[0]?.activeReleaseId).toBe(first.release?.id);
      expect(repository.releases).toHaveLength(1);
      const second = await publish(repository, storage, "separate-origin", ["ravi.projects.list"], "site_2");
      expect(second.site?.defaultHostname).not.toBe(first.site?.defaultHostname);
      expect(second.release?.status).toBe("active");
    });
  });

  test("same-grant multi-route works and absent-vs-empty differs by effective grant", async () => {
    await inMode("oidc", async () => {
      const repository = createInMemoryPublishRepository();
      const storage = memoryStorage();
      await publish(repository, storage, "equal-a", []);
      const second = await publish(repository, storage, "equal-b", []);
      expect(second.routes).toHaveLength(2);
      await expect(publish(repository, storage, "absent-grants", undefined))
        .rejects.toMatchObject({ payload: { error: "publish_origin_grants_conflict" } });
      expect(repository.sites[0]?.activeReleaseId).toBe(second.release?.id);
    });
  });

  test("rollback to legacy incompatible release and incompatible drafts are refused", async () => {
    const repository = createInMemoryPublishRepository();
    const storage = memoryStorage();
    let firstVersion = "";
    let legacyRelease = "";
    await inMode("workos", async () => {
      const first = await publish(repository, storage, "legacy-a", []);
      firstVersion = first.artifactVersion.id;
      const second = await publish(repository, storage, "legacy-b", ["ravi.projects.list"]);
      legacyRelease = second.release!.id;
    });
    await inMode("oidc", async () => {
      const context = publishContext();
      const replacement = await createPageSiteRelease({ context, input: { projectRef: "proj_1", siteRef: "site_1", replaceRelease: true,
        routes: [{ path: "/safe", artifactVersionId: firstVersion }] }, repository, requestId: "safe-release", storage });
      await expect(activatePageSiteRelease({ context, input: { siteRef: "site_1", releaseId: legacyRelease }, repository, requestId: "unsafe-rollback", storage }))
        .rejects.toMatchObject({ status: 409, payload: { error: "publish_origin_grants_conflict" } });
      expect(repository.sites[0]?.activeReleaseId).toBe(replacement.release.id);
      const legacy = await repository.listReleaseRoutes(legacyRelease);
      await expect(createPageSiteRelease({ context, input: { projectRef: "proj_1", siteRef: "site_1", activate: false, replaceRelease: true,
        routes: legacy.map(({ path, artifactVersionId }) => ({ path, artifactVersionId })) }, repository, requestId: "unsafe-draft", storage }))
        .rejects.toMatchObject({ payload: { error: "publish_origin_grants_conflict" } });
      expect(repository.sites[0]?.activeReleaseId).toBe(replacement.release.id);
    });
  });

  test("release assembly obtains the site lock before reading active routes", async () => {
    const repository = createInMemoryPublishRepository();
    const calls: string[] = [];
    const originalRead = repository.getActiveRelease;
    repository.lockSiteReleaseSequence = async () => { calls.push("lock"); };
    repository.getActiveRelease = async (id) => { calls.push("read"); return originalRead(id); };
    await inMode("oidc", async () => { await publish(repository, memoryStorage(), "serialized", []); });
    expect(calls.lastIndexOf("lock")).toBeLessThan(calls.lastIndexOf("read"));
  });
});

describe("a publication reports the time of each stage", () => {
  afterEach(() => mock.restore());

  test("create release returns the stages it went through, names and milliseconds only", async () => {
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();
    const manifest = packageManifest("timed");
    const upload = await createPageUploadSession({
      context,
      input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: manifest },
      repository,
      requestId: "req_timed_upload",
      storage,
    });
    const finalized = await finalizePageUploadSession({
      context,
      input: {
        uploadSessionId: upload.uploadSession.id,
        idempotencyKey: "finalize-timed",
        packageManifest: manifest,
        artifact: { slug: "timed", name: "Timed" },
        publish: { siteRef: "site_1", route: { path: "/timed", matchType: "spa" }, replaceRelease: true },
      },
      repository,
      requestId: "req_timed_finalize",
      storage,
    });

    const stages = Object.keys(finalized.timingsMs ?? {});
    expect(stages).toEqual(
      expect.arrayContaining([
        "prepare", "pending_manifest", "verify_staged", "promote_objects", "persist_release",
        "release.lock", "release.normalize", "release.read_active", "release.checks", "release.create",
        "release.copy_routes", "release.activate", "release.audit_usage",
        "active_manifest", "manifest.build", "manifest.put", "total",
      ]),
    );
    for (const ms of Object.values(finalized.timingsMs ?? {})) expect(typeof ms === "number" && ms >= 0).toBe(true);
    // Inner stages of the release run inside the transaction phase, so they cannot exceed it.
    expect(finalized.timingsMs!["release.copy_routes"]!).toBeLessThanOrEqual(finalized.timingsMs!.persist_release! + 0.5);
    expect(finalized.timingsMs!.total!).toBeGreaterThanOrEqual(finalized.timingsMs!.persist_release! - 0.5);

    const released = await createPageSiteRelease({
      context,
      input: { projectRef: "proj_1", siteRef: "site_1", routes: [{ path: "/timed", matchType: "spa", artifactVersionId: finalized.artifactVersion.id }] },
      repository,
      requestId: "req_timed_release",
      storage,
    });
    expect(Object.keys(released.timingsMs ?? {})).toEqual(expect.arrayContaining(["persist_release", "release.copy_routes", "active_manifest", "total"]));
  });

  test("a reused upload session reports upload_policy too, once per operation", async () => {
    const info = spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const repository = createInMemoryPublishRepository();
      const context = publishContext();
      const storage = memoryStorage();
      const manifest = packageManifest("reuse");
      const input = { projectRef: "proj_1", packageManifest: manifest, idempotencyKey: "upload-reuse" };
      const first = await createPageUploadSession({ context, input, repository, requestId: "req_reuse_1", storage });
      const second = await createPageUploadSession({ context, input, repository, requestId: "req_reuse_2", storage });

      expect(second.uploadSession.id).toBe(first.uploadSession.id);
      const logs = info.mock.calls
        .map(([, payload]) => payload as { operation?: string; timingsMs?: Record<string, number> })
        .filter((payload) => payload.operation === "upload_session");
      expect(logs).toHaveLength(2);
      for (const log of logs) expect(log.timingsMs).toHaveProperty("upload_policy");
    } finally {
      info.mockRestore();
    }
  });

  test("an idempotent finalize replay stays valid", async () => {
    spyOn(console, "info").mockImplementation(() => undefined);
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();
    const manifest = packageManifest("replay");
    const upload = await createPageUploadSession({ context, input: { projectRef: "proj_1", packageManifest: manifest }, repository, requestId: "req_replay_upload", storage });
    const input = {
      uploadSessionId: upload.uploadSession.id,
      idempotencyKey: "finalize-replay",
      packageManifest: manifest,
      artifact: { slug: "replay", name: "Replay" },
    };
    const first = await finalizePageUploadSession({ context, input, repository, requestId: "req_replay_1", storage });
    const second = await finalizePageUploadSession({ context, input, repository, requestId: "req_replay_2", storage });
    expect(second.artifactVersion.id).toBe(first.artifactVersion.id);
  });
});

describe("stage clock", () => {
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  afterEach(() => mock.restore());

  test("adds the time of every call of a stage, keeps stages apart and reports the total", async () => {
    const info = spyOn(console, "info").mockImplementation(() => undefined);
    const { value, timingsMs } = await runTimed("finalize", "req_1", async () => {
      await timed("a", () => wait(15));
      await timed("b", () => wait(5));
      await timed("a", () => wait(15));
      return "done";
    });

    expect(value).toBe("done");
    expect(timingsMs.a).toBeGreaterThanOrEqual(25);
    expect(timingsMs.b).toBeGreaterThanOrEqual(4);
    expect(timingsMs.total).toBeGreaterThanOrEqual(timingsMs.a! + timingsMs.b! - 1);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0]).toEqual(["Ravi Pages publish timings", expect.objectContaining({ operation: "finalize", requestRef: safeRequestRef("req_1"), outcome: "ok" })]);
  });

  test("outside a timed run a stage just runs, and nothing is recorded or logged", async () => {
    const info = spyOn(console, "info").mockImplementation(() => undefined);
    await expect(timed("a", async () => 7)).resolves.toBe(7);
    expect(info).not.toHaveBeenCalled();
  });

  test("a failing stage and a failing run keep their error, and the run is logged as failed with the stages it reached", async () => {
    const info = spyOn(console, "info").mockImplementation(() => undefined);
    const boom = new Error("boom");

    await expect(
      runTimed("create_release", "req_2", async () => {
        await timed("copy", () => wait(3));
        await timed("lock", async () => {
          throw boom;
        });
      }),
    ).rejects.toBe(boom);

    const [, payload] = info.mock.calls[0]!;
    expect(payload).toMatchObject({ operation: "create_release", requestRef: safeRequestRef("req_2"), outcome: "failed" });
    expect((payload as { timingsMs: Record<string, number> }).timingsMs).toHaveProperty("copy");
    expect((payload as { timingsMs: Record<string, number> }).timingsMs).toHaveProperty("lock");
  });

  test("two publications keep their own clocks across awaits: each stage after the resume lands in the right run", async () => {
    spyOn(console, "info").mockImplementation(() => undefined);
    let openFirst!: () => void;
    let openSecond!: () => void;
    const firstGate = new Promise<void>((resolve) => (openFirst = resolve));
    const secondGate = new Promise<void>((resolve) => (openSecond = resolve));
    let started = 0;
    let bothStarted!: () => void;
    const bothRunning = new Promise<void>((resolve) => (bothStarted = resolve));
    const markStarted = () => {
      started += 1;
      if (started === 2) bothStarted();
    };

    const first = runTimed("finalize", "req_a", async () => {
      markStarted();
      await firstGate;
      await timed("after_first", async () => undefined);
    });
    const second = runTimed("finalize", "req_b", async () => {
      markStarted();
      await secondGate;
      await timed("after_second", async () => undefined);
    });
    await bothRunning; // both runs are open and suspended; resume them in the opposite order of their start
    openSecond();
    openFirst();
    const [a, b] = await Promise.all([first, second]);

    expect(Object.keys(a.timingsMs).sort()).toEqual(["after_first", "total"]);
    expect(Object.keys(b.timingsMs).sort()).toEqual(["after_second", "total"]);
  });

  test("the request id is the caller's text: it never reaches the log, on success or on failure, only a UUID or a digest does", async () => {
    const info = spyOn(console, "info").mockImplementation(() => undefined);
    const marker = "tenant-SECRET-<script>alert(1)</script>-marker";
    const repository = createInMemoryPublishRepository();
    const storage = memoryStorage();
    const route = { path: "/marker", matchType: "spa" as const, artifactVersionId: "missing" };

    // Failure: the project does not exist.
    await expect(
      createPageSiteRelease({ context: publishContext(), input: { projectRef: "no-such-project", siteRef: "site_1", routes: [route] }, repository, requestId: marker, storage }),
    ).rejects.toBeDefined();
    // Success of the clock itself with the same id.
    await runTimed("finalize", marker, async () => "ok");
    // A real publication, success.
    const manifest = packageManifest("marker");
    const upload = await createPageUploadSession({ context: publishContext(), input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: manifest }, repository, requestId: marker, storage });
    await finalizePageUploadSession({
      context: publishContext(),
      input: { uploadSessionId: upload.uploadSession.id, idempotencyKey: "finalize-marker", packageManifest: manifest, artifact: { slug: "marker", name: "Marker" }, publish: { siteRef: "site_1", route: { path: "/marker", matchType: "spa" }, replaceRelease: true } },
      repository,
      requestId: marker,
      storage,
    });

    const timingLogs = info.mock.calls.filter(([message]) => message === "Ravi Pages publish timings");
    expect(timingLogs.length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(timingLogs)).not.toContain("SECRET");
    expect(JSON.stringify(timingLogs)).not.toContain("script");
    expect(JSON.stringify(timingLogs)).not.toContain("requestId");
    expect(safeRequestRef(marker)).toMatch(/^sha256:[0-9a-f]{12}$/);
    expect(safeRequestRef("0F8FAD5B-D9CB-469F-A165-70867728950E")).toBe("0f8fad5b-d9cb-469f-a165-70867728950e");
    expect(timingLogs.every(([, payload]) => (payload as { requestRef: string }).requestRef === safeRequestRef(marker))).toBe(true);
  });

  test("the request id is the caller's text: no error log and no Sentry event of a publication carries it, only the requestRef", async () => {
    const marker = "tenant-SECRET-<script>alert(1)</script>-marker";
    const errors = spyOn(console, "error").mockImplementation(() => undefined);
    const infos = spyOn(console, "info").mockImplementation(() => undefined);
    const captured = spyOn(Sentry, "captureMessage").mockImplementation(() => "event");
    spyOn(Sentry, "flush").mockImplementation(async () => true);
    const context = publishContext();
    const repository = createInMemoryPublishRepository();
    const storage = memoryStorage();
    const manifest = packageManifest("marker-err");
    const upload = await createPageUploadSession({ context, input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: manifest }, repository, requestId: marker, storage });
    const failingStorage: PageObjectStorage = {
      ...storage,
      async promoteObject() {
        throw new Error("r2 write denied");
      },
    };
    const input = (key: string) => ({
      uploadSessionId: upload.uploadSession.id,
      idempotencyKey: key,
      artifact: { slug: "marker-err" },
      packageManifest: manifest,
      publish: { siteRef: "site_1", route: { path: "/", matchType: "spa" as const } },
    });

    // Failure: the finalize error log and the Sentry event.
    await expect(finalizePageUploadSession({ context, repository, storage: failingStorage, requestId: marker, input: input("marker-err") })).rejects.toBeInstanceOf(ConsoleApiError);
    expect(errors.mock.calls.some(([message]) => message === "Ravi Pages publish finalize failed")).toBe(true);
    expect(captured).toHaveBeenCalled();
    const ref = safeRequestRef(marker);
    const finalizeLog = errors.mock.calls.find(([message]) => message === "Ravi Pages publish finalize failed")?.[1] as Record<string, unknown>;
    expect(finalizeLog.requestRef).toBe(ref);
    expect(finalizeLog).not.toHaveProperty("requestId");
    const sentryContext = (captured.mock.calls[0]?.[1] as { contexts: { ravi_pages_publish: Record<string, unknown> } }).contexts.ravi_pages_publish;
    expect(sentryContext.requestRef).toBe(ref);
    expect(sentryContext).not.toHaveProperty("requestId");

    // Success with the same marker on a fresh session.
    const okRepository = createInMemoryPublishRepository();
    const okManifest = packageManifest("marker-ok");
    const okUpload = await createPageUploadSession({ context, input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: okManifest }, repository: okRepository, requestId: marker, storage });
    await finalizePageUploadSession({
      context,
      repository: okRepository,
      storage,
      requestId: marker,
      input: { ...input("marker-ok"), uploadSessionId: okUpload.uploadSession.id, artifact: { slug: "marker-ok" }, packageManifest: okManifest },
    });

    for (const sink of [errors, infos, captured]) {
      const text = JSON.stringify(sink.mock.calls, (_key, value) => (value instanceof Error ? value.message : value));
      expect(text).not.toContain("SECRET");
      expect(text).not.toContain("script");
      expect(text).not.toContain("requestId");
    }
  });
});

describe("requestRef reference vectors", () => {
  const upper = "0F8FAD5B-D9CB-469F-A165-70867728950E";
  test.each([
    ["empty", "", "sha256:e3b0c44298fc"],
    ["abc", "abc", "sha256:ba7816bf8f01"],
    ["uuid, upper case", upper, "0f8fad5b-d9cb-469f-a165-70867728950e"],
    ["uuid, mixed case", "0f8fad5b-D9CB-469f-A165-70867728950e", "0f8fad5b-d9cb-469f-a165-70867728950e"],
    ["nil uuid is kept: the shape does not prove the origin", "00000000-0000-0000-0000-000000000000", "00000000-0000-0000-0000-000000000000"],
  ])("%s", (_name, input, expected) => {
    expect(safeRequestRef(input)).toBe(expected);
  });

  test.each([
    ["no hyphens", "0f8fad5bd9cb469fa16570867728950e"],
    ["braces", "{0f8fad5b-d9cb-469f-a165-70867728950e}"],
    ["prefix", "x0f8fad5b-d9cb-469f-a165-70867728950e"],
    ["suffix", "0f8fad5b-d9cb-469f-a165-70867728950ex"],
    ["one character short", "0f8fad5b-d9cb-469f-a165-70867728950"],
    ["non hex letter", "0f8fad5b-d9cb-469f-a165-70867728950g"],
    ["two values", `${upper}, ${upper}`],
    ["already a digest", "sha256:ba7816bf8f01"],
    ["with spaces kept as received", ` ${upper} `],
  ])("%s becomes a digest of the value received", (_name, input) => {
    expect(safeRequestRef(input)).toBe(`sha256:${createHash("sha256").update(input).digest("hex").slice(0, 12)}`);
    expect(safeRequestRef(input)).toMatch(/^sha256:[0-9a-f]{12}$/);
  });
});

describe("secondary publish failures log the reference, never the caller's request id", () => {
  const marker = "tenant-SECRET-<script>alert(1)</script>-marker";
  afterEach(() => mock.restore());

  async function failedFinalize(options: { captureThrows?: boolean; healthyStorage?: boolean; tweak?: (repository: ReturnType<typeof createInMemoryPublishRepository>) => void; slug: string }) {
    const errors = spyOn(console, "error").mockImplementation(() => undefined);
    spyOn(Sentry, "captureMessage").mockImplementation(() => {
      if (options.captureThrows) throw new Error(`capture failed, params: ${marker}`);
      return "event";
    });
    spyOn(Sentry, "flush").mockImplementation(async () => true);
    const context = publishContext();
    const repository = createInMemoryPublishRepository();
    const storage = memoryStorage();
    const manifest = packageManifest(options.slug);
    const upload = await createPageUploadSession({ context, input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: manifest }, repository, requestId: marker, storage });
    options.tweak?.(repository);
    const failingStorage: PageObjectStorage = {
      ...storage,
      async promoteObject() {
        throw new Error("r2 write denied");
      },
    };
    await expect(
      finalizePageUploadSession({
        context,
        repository,
        storage: options.healthyStorage ? storage : failingStorage,
        requestId: marker,
        input: {
          uploadSessionId: upload.uploadSession.id,
          idempotencyKey: options.slug,
          artifact: { slug: options.slug },
          packageManifest: manifest,
          publish: { siteRef: "site_1", route: { path: "/", matchType: "spa" } },
        },
      }),
    ).rejects.toBeInstanceOf(ConsoleApiError);
    return errors;
  }

  const refOf = safeRequestRef(marker);
  const logged = (errors: ReturnType<typeof spyOn>, message: string) =>
    errors.mock.calls.find(([text]: unknown[]) => text === message)?.[1] as Record<string, unknown> | undefined;
  const noMarker = (errors: ReturnType<typeof spyOn>) => {
    const text = JSON.stringify(errors.mock.calls, (_key, value) => (value instanceof Error ? { message: value.message, name: value.name } : value));
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("alert(1)");
    expect(text).not.toContain("requestId");
  };

  test("persisting the failure fails with the marker in the database error", async () => {
    const errors = await failedFinalize({
      slug: "persist-fail",
      tweak(repository) {
        const original = repository.insertAudit.bind(repository);
        repository.insertAudit = (async (input: Parameters<typeof original>[0]) => {
          if (input.action === "page_publish.failed") throw new Error(`insert failed, params: ${marker}`);
          return original(input);
        }) as typeof repository.insertAudit;
      },
    });
    expect(logged(errors, "Failed to persist Ravi Pages publish failure")?.requestRef).toBe(refOf);
    noMarker(errors);
  });

  test("marking the artifact version as failed fails with the marker in the database error", async () => {
    const errors = await failedFinalize({
      slug: "mark-fail",
      tweak(repository) {
        const original = repository.updateArtifactVersionMetadata.bind(repository);
        repository.updateArtifactVersionMetadata = (async (input: Parameters<typeof original>[0]) => {
          if (input.status === "failed") throw new Error(`update failed, params: ${marker}`);
          return original(input);
        }) as typeof repository.updateArtifactVersionMetadata;
      },
    });
    expect(logged(errors, "Failed to mark Ravi Pages artifact version as failed")?.requestRef).toBe(refOf);
    noMarker(errors);
  });

  // The error Drizzle raises for a failed statement: the message repeats the parameters, the object keeps them too.
  class DrizzleLikeQueryError extends Error {
    constructor(readonly query: string, readonly params: unknown[]) {
      super(`Failed query: ${query}\nparams: ${params.join(",")}`);
      this.name = "DrizzleQueryError";
    }
  }
  const drizzleError = () => new DrizzleLikeQueryError('insert into "audit_events" ("request_id") values ($1)', ["org_1", marker]);

  test("the audit insert of a successful finalize fails with a Drizzle error: log, failure persistence and Sentry carry no marker", async () => {
    const captured = spyOn(Sentry, "captureMessage").mockImplementation(() => "event");
    const errors = await failedFinalize({
      slug: "drizzle-audit",
      healthyStorage: true,
      tweak(repository) {
        const original = repository.insertAudit.bind(repository);
        repository.insertAudit = (async (input: Parameters<typeof original>[0]) => {
          if (input.action === "page_publish.completed") throw drizzleError();
          return original(input);
        }) as typeof repository.insertAudit;
      },
    });
    expect(logged(errors, "Ravi Pages publish finalize failed")?.requestRef).toBe(refOf);
    noMarker(errors);
    expect(JSON.stringify(captured.mock.calls)).not.toContain("SECRET");
  });

  test("the Sentry capture itself throws with the marker in its message", async () => {
    const errors = await failedFinalize({ slug: "capture-fail", captureThrows: true });
    expect(logged(errors, "Ravi Pages publish diagnostic capture failed")?.requestRef).toBe(refOf);
    noMarker(errors);
  });

  async function publishWithFlakyManifest(edgeState: string, slug: string) {
    const errors = spyOn(console, "error").mockImplementation(() => undefined);
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();
    const flaky: PageObjectStorage = {
      ...storage,
      async writeSiteManifest(input) {
        if ((input.manifest as { edgeState?: string }).edgeState === edgeState) throw new Error("r2 manifest write denied");
        return storage.writeSiteManifest(input);
      },
    };
    const manifest = packageManifest(slug);
    const upload = await createPageUploadSession({ context, input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: manifest }, repository, requestId: marker, storage: flaky });
    const outcome = await finalizePageUploadSession({
      context,
      repository,
      storage: flaky,
      requestId: marker,
      input: { uploadSessionId: upload.uploadSession.id, idempotencyKey: slug, artifact: { slug }, packageManifest: manifest, publish: { siteRef: "site_1", route: { path: "/", matchType: "spa" }, replaceRelease: true } },
    }).then(() => "ok", () => "failed");
    return { errors, outcome };
  }

  test("a failed active edge manifest write logs the reference", async () => {
    const { errors, outcome } = await publishWithFlakyManifest("ready", "edge-ready");
    expect(outcome).toBe("ok");
    expect(logged(errors, "Ravi Pages active edge manifest write failed")?.requestRef).toBe(refOf);
    noMarker(errors);
  });

  test("a failed pending edge manifest write logs the reference", async () => {
    const { errors, outcome } = await publishWithFlakyManifest("pending", "edge-pending");
    expect(outcome).toBe("failed");
    expect(logged(errors, "Ravi Pages pending edge manifest write failed")?.requestRef).toBe(refOf);
    noMarker(errors);
  });

  test("a Knowledge hook that throws logs the reference", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => undefined);
    const repository = createInMemoryPublishRepository();
    const context = publishContext();
    const storage = memoryStorage();
    const manifest = packageManifest("hook-throws");
    const upload = await createPageUploadSession({ context, input: { projectRef: "proj_1", siteRef: "site_1", packageManifest: manifest }, repository, requestId: marker, storage });
    await finalizePageUploadSession({
      context,
      repository,
      storage,
      requestId: marker,
      knowledgeHook: () => {
        throw new Error("hook failed");
      },
      input: { uploadSessionId: upload.uploadSession.id, idempotencyKey: "hook-throws", artifact: { slug: "hook-throws" }, packageManifest: manifest, publish: { siteRef: "site_1", route: { path: "/", matchType: "spa" }, replaceRelease: true } },
    });
    expect(logged(errors, "Ravi Pages knowledge capture hook failed")?.requestRef).toBe(refOf);
    noMarker(errors);
  });

  test("a null body is the caller's error, for a release and for a finalize", async () => {
    await expect(createPageSiteRelease({ context: publishContext(), input: null as never, repository: createInMemoryPublishRepository(), requestId: marker, storage: memoryStorage() })).rejects.toMatchObject({ status: 400 });
    await expect(finalizePageUploadSession({ context: publishContext(), input: null as never, repository: createInMemoryPublishRepository(), requestId: marker, storage: memoryStorage() })).rejects.toMatchObject({ status: 404 });
  });

  test("a release without a route list is the caller's error and logs nothing unexpected", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => undefined);
    const repository = createInMemoryPublishRepository();
    for (const routes of [undefined, null, "x", [null], [[]]]) {
      await expect(
        createPageSiteRelease({ context: publishContext(), input: { projectRef: "proj_1", siteRef: "site_1", routes } as never, repository, requestId: marker, storage: memoryStorage() }),
      ).rejects.toMatchObject({ status: 400, payload: { error: "publish_validation_failed" } });
    }
    expect(errors).not.toHaveBeenCalled();
  });

  test("an empty route list is refused before any storage write, edge state update or audit row", async () => {
    const repository = createInMemoryPublishRepository();
    const storage = memoryStorage();
    const manifestWrites = spyOn(storage, "writeSiteManifest");
    const edgeStateUpdates = spyOn(repository, "updateSiteEdgeManifestState");
    const auditsBefore = repository.auditEvents.length;
    await expect(
      createPageSiteRelease({ context: publishContext(), input: { projectRef: "proj_1", siteRef: "site_1", routes: [] } as never, repository, requestId: marker, storage }),
    ).rejects.toMatchObject({ status: 400, payload: { error: "publish_validation_failed" } });
    expect(manifestWrites).not.toHaveBeenCalled();
    expect(edgeStateUpdates).not.toHaveBeenCalled();
    expect(repository.auditEvents.length).toBe(auditsBefore);
  });

  test("a finalize with an upload session id that is not a UUID is a missing session, not a storage failure", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => undefined);
    const captured = spyOn(Sentry, "captureMessage").mockImplementation(() => "event");
    await expect(
      finalizePageUploadSession({
        context: publishContext(),
        repository: createInMemoryPublishRepository(),
        storage: memoryStorage(),
        requestId: marker,
        input: { uploadSessionId: marker, idempotencyKey: "k", artifact: { slug: "x" }, packageManifest: packageManifest("x"), publish: { siteRef: "site_1", route: { path: "/", matchType: "spa" } } },
      }),
    ).rejects.toMatchObject({ status: 404, payload: { error: "publish_upload_missing" } });
    expect(errors).not.toHaveBeenCalled();
    expect(captured).not.toHaveBeenCalled();
  });
});

describe("the cost of a publication does not grow with the routes of the site", () => {
  const FILES = ["index.html", "assets/app.js"];
  const activeManifestKey = (repository: ReturnType<typeof createInMemoryPublishRepository>, siteId: string) =>
    `sites/${repository.sites.find((site) => site.id === siteId)!.defaultHostname}/active.json`;

  /** An active release of `count` routes (`/p/<i>`); every tenth route reuses the version of the one before it. */
  function seedActiveSite(repository: ReturnType<typeof createInMemoryPublishRepository>, count: number, siteId = "site_1") {
    const site = repository.sites.find((item) => item.id === siteId)!;
    const releaseId = `release_seed_${siteId}`;
    const prefix = siteId === "site_1" ? "" : `${siteId}_`;
    const versionOf = (index: number) => (index % 10 === 9 ? index - 1 : index);
    const addVersion = (index: number, withFiles = true) => {
      const artifactId = `${prefix}a_${index}`;
      const versionId = `${prefix}v_${index}`;
      repository.artifacts.push({ id: artifactId, projectId: "proj_1", slug: `a-${index}`, status: "active" });
      repository.artifactVersions.push({
        id: versionId,
        artifactId,
        versionNumber: 1,
        status: "ready",
        sha256: shaFor(versionId, "version"),
        metadataJson: { packageManifest: { entrypoint: "index.html", files: FILES.map((path) => ({ path })) } },
      });
      if (!withFiles) return;
      for (const path of FILES) {
        repository.assets.push({
          artifactId,
          artifactVersionId: versionId,
          path,
          mimeType: "text/plain",
          sizeBytes: 10,
          sha256: shaFor(versionId, path),
          storageJson: { r2Key: `org/org_1/project/proj_1/artifact/${artifactId}/version/${versionId}/${path}` },
          metadataJson: {},
        });
      }
    };
    for (let index = 0; index < count; index += 1) {
      if (versionOf(index) === index) addVersion(index);
      const shared = versionOf(index);
      repository.routes.push({
        id: `${prefix}r_${index}`, organizationId: "org_1", projectId: "proj_1", siteId, path: `/p/${index}`, matchType: "exact",
        priority: 0, visibility: "private", defaultVisibility: "private", status: "active", routeConfigJson: {},
      });
      repository.releaseRoutes.push({
        id: `rr_${siteId}_${index}`, organizationId: "org_1", projectId: "proj_1", siteId, releaseId, routeId: `${prefix}r_${index}`,
        path: `/p/${index}`, matchType: "exact", priority: 0, artifactId: `${prefix}a_${shared}`, artifactVersionId: `${prefix}v_${shared}`,
        entrypoint: "index.html", assetBase: `/_ravi/assets/${prefix}a_${shared}/${prefix}v_${shared}/`, visibility: "private", routeConfigJson: {},
      });
    }
    addVersion(count); // the candidate to publish
    addVersion(count + 1, false); // a version whose files are gone
    repository.releases.push({
      id: releaseId, organizationId: "org_1", projectId: "proj_1", siteId, releaseNumber: 1, previousReleaseId: null, status: "active",
      reason: "seed", manifestHash: "seed", createdByActorType: "user", createdByActorId: "user_1", activatedAt: new Date(), createdAt: new Date(),
    });
    Object.assign(site, { activeReleaseId: releaseId });
    return { releaseId, versionOf, candidateVersionId: `${prefix}v_${count}`, filelessVersionId: `${prefix}v_${count + 1}` };
  }

  async function publishCandidate(count: number, input: Partial<Parameters<typeof createPageSiteRelease>[0]["input"]> = {}) {
    const repository = createInMemoryPublishRepository();
    const seed = seedActiveSite(repository, count);
    const storage = memoryStorage();
    const result = await createPageSiteRelease({
      context: publishContext(),
      input: {
        projectRef: "proj_1",
        siteRef: "site_1",
        routes: [{ path: "/p/3", matchType: "exact", artifactVersionId: seed.candidateVersionId, visibility: "private" }],
        ...input,
      },
      repository,
      requestId: `req_scale_${count}`,
      storage,
    });
    const manifest = storage.siteManifests.get(activeManifestKey(repository, "site_1")) as {
      artifacts: Array<{ id: string; versionId: string; files: Array<{ path: string; r2Key: string }> }>;
      routes: Array<{ path: string; artifact: { id: string; versionId: string } }>;
    };
    return { manifest, repository, result, seed, storage };
  }

  test("a publication reads and writes the site in a fixed number of repository calls, whatever its size", async () => {
    const small = await publishCandidate(10);
    const large = await publishCandidate(1500);

    // The route is replaced, never added: the size of the release is the size of the site.
    expect(small.result.routes).toHaveLength(10);
    expect(large.result.routes).toHaveLength(1500);
    expect(large.manifest.routes).toHaveLength(1500);
    for (const run of [small, large]) {
      expect(run.repository.calls).toEqual({
        findArtifactVersion: 1,
        createReleaseRoutes: 1,
        listArtifactVersionFilesForVersions: 1,
      });
    }
  });

  test("the release keeps the other routes in order, swaps the republished one and appends no duplicate", async () => {
    const { manifest, result, seed } = await publishCandidate(25);
    const expectedPaths = [...Array.from({ length: 25 }, (_, index) => `/p/${index}`).filter((path) => path !== "/p/3"), "/p/3"];

    expect(result.routes.map((route) => route.path)).toEqual(expectedPaths);
    expect(manifest.routes.map((route) => route.path)).toEqual(expectedPaths);
    for (const route of result.routes) {
      const index = Number(route.path.slice("/p/".length));
      const expectedVersion = route.path === "/p/3" ? seed.candidateVersionId : `v_${seed.versionOf(index)}`;
      expect(route.artifactVersionId).toBe(expectedVersion);
    }
    expect(result.release.releaseNumber).toBe(2);
    expect(result.release.previousReleaseId).toBe(seed.releaseId);
  });

  test("the manifest lists each artifact version once, in the order of the routes that first use it, with every file of its own version", async () => {
    const { manifest, result } = await publishCandidate(25);
    const firstUse: string[] = [];
    for (const route of result.routes) if (!firstUse.includes(route.artifactVersionId)) firstUse.push(route.artifactVersionId);

    expect(manifest.artifacts.map((artifact) => artifact.versionId)).toEqual(firstUse);
    expect(manifest.artifacts.length).toBeLessThan(result.routes.length); // every tenth route shares a version
    for (const artifact of manifest.artifacts) {
      expect(artifact.files.map((file) => file.path)).toEqual(["assets/app.js", "index.html"]);
      for (const file of artifact.files) {
        expect(file.r2Key).toBe(`org/org_1/project/proj_1/artifact/${artifact.id}/version/${artifact.versionId}/${file.path}`);
      }
    }
    for (const route of manifest.routes) expect(route.artifact.id).toBe(`a_${route.artifact.versionId.slice(2)}`);
  });

  test("replaceRelease drops the other routes from the release and from the manifest", async () => {
    const { manifest, result, repository } = await publishCandidate(25, { replaceRelease: true });

    expect(result.routes.map((route) => route.path)).toEqual(["/p/3"]);
    expect(manifest.routes.map((route) => route.path)).toEqual(["/p/3"]);
    expect(manifest.artifacts).toHaveLength(1);
    expect(repository.releaseRoutes.filter((route) => route.releaseId === result.release.id)).toHaveLength(1);
    // The previous release is untouched, so it stays available to roll back to.
    expect(repository.releaseRoutes.filter((route) => route.releaseId === "release_seed_site_1")).toHaveLength(25);
  });

  test("a publication on one site leaves the routes and manifest of another site of the organization alone", async () => {
    const repository = createInMemoryPublishRepository();
    const first = seedActiveSite(repository, 12, "site_1");
    const second = seedActiveSite(repository, 7, "site_2");
    const storage = memoryStorage();
    const before = repository.releaseRoutes.filter((route) => route.releaseId === second.releaseId).map((route) => ({ ...route }));

    const result = await createPageSiteRelease({
      context: publishContext(),
      input: { projectRef: "proj_1", siteRef: "site_1", routes: [{ path: "/p/2", matchType: "exact", artifactVersionId: first.candidateVersionId }] },
      repository,
      requestId: "req_isolation",
      storage,
    });

    expect(result.routes).toHaveLength(12);
    expect(repository.releaseRoutes.filter((route) => route.releaseId === second.releaseId)).toEqual(before);
    expect(repository.sites.find((site) => site.id === "site_2")?.activeReleaseId).toBe(second.releaseId);
    expect(storage.siteManifests.has(activeManifestKey(repository, "site_2"))).toBe(false);
  });

  test("a version of another project cannot enter the release", async () => {
    const repository = createInMemoryPublishRepository();
    seedActiveSite(repository, 5);
    repository.artifacts.push({ id: "a_foreign", projectId: "proj_other", slug: "foreign", status: "active" });
    repository.artifactVersions.push({ id: "v_foreign", artifactId: "a_foreign", versionNumber: 1, status: "ready", metadataJson: {} });

    await expect(
      createPageSiteRelease({
        context: publishContext(),
        input: { projectRef: "proj_1", siteRef: "site_1", routes: [{ path: "/p/1", artifactVersionId: "v_foreign" }] },
        repository,
        requestId: "req_foreign",
        storage: memoryStorage(),
      }),
    ).rejects.toMatchObject({ status: 404, payload: { error: "publish_validation_failed" } });
    expect(repository.releases).toHaveLength(1);
  });

  test("a version with no files fails the edge manifest as it did, and the release stays", async () => {
    const repository = createInMemoryPublishRepository();
    const seed = seedActiveSite(repository, 5);
    repository.releaseRoutes.find((route) => route.path === "/p/2")!.artifactVersionId = seed.filelessVersionId;
    repository.releaseRoutes.find((route) => route.path === "/p/2")!.artifactId = `a_${seed.filelessVersionId.slice(2)}`;
    const storage = memoryStorage();

    await createPageSiteRelease({
      context: publishContext(),
      input: { projectRef: "proj_1", siteRef: "site_1", routes: [{ path: "/p/3", matchType: "exact", artifactVersionId: seed.candidateVersionId }] },
      repository,
      requestId: "req_no_files",
      storage,
    });

    const site = repository.sites.find((item) => item.id === "site_1");
    expect((site?.metadataJson as { edgeManifest?: Record<string, unknown> }).edgeManifest).toMatchObject({
      status: "failed",
      errorCode: "publish_validation_failed",
    });
    expect(site?.activeReleaseId).not.toBe(seed.releaseId);
  });

  test("with isolated origins the grants of every version are read in one call", async () => {
    const prior = process.env.RAVI_AUTH_MODE;
    process.env.RAVI_AUTH_MODE = "oidc";
    try {
      const repository = createInMemoryPublishRepository();
      const seed = seedActiveSite(repository, 40);
      await createPageSiteRelease({
        context: publishContext(),
        input: { projectRef: "proj_1", siteRef: "site_1", routes: [{ path: "/p/3", matchType: "exact", artifactVersionId: seed.candidateVersionId }] },
        repository,
        requestId: "req_origin",
        storage: memoryStorage(),
      });
      expect(repository.calls.findArtifactVersions).toBe(1);
      expect(repository.calls.findArtifactVersion).toBe(1);
    } finally {
      if (prior === undefined) delete process.env.RAVI_AUTH_MODE;
      else process.env.RAVI_AUTH_MODE = prior;
    }
  });
});

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shaFor(label: string, suffix: string) {
  return createHash("sha256").update(`${label}:${suffix}`).digest("hex");
}

function publishContext(): PagePublishContext {
  return {
    actorId: "user_1",
    actorType: "user",
    membershipRole: testRole("owner"),
    organizationId: "org_1",
  };
}

function activePasswordPolicy(routeId: string): PagesPasswordPolicyRecord {
  return {
    id: "password_policy_1",
    organizationId: "org_1",
    projectId: "proj_1",
    siteId: "site_1",
    routeId,
    passwordHash: "$argon2id$v=19$m=19456,t=2,p=1$test$test",
    version: 1,
    status: "active",
    configuredByUserId: "user_1",
    rotatedAt: new Date("2026-05-10T12:00:00.000Z"),
    disabledAt: null,
    createdAt: new Date("2026-05-10T12:00:00.000Z"),
    updatedAt: new Date("2026-05-10T12:00:00.000Z"),
  };
}

function passwordPolicyRepository(
  policy: PagesPasswordPolicyRecord | null,
): PagesPasswordAccessRepository {
  return {
    async findPolicyForScope(input) {
      return policy?.siteId === input.siteId && policy.routeId === input.routeId ? policy : null;
    },
  } as PagesPasswordAccessRepository;
}

type MemoryPageObjectStorage = PageObjectStorage & {
  siteManifests: Map<string, Record<string, unknown>>;
};

function memoryStorage(options: { skipStagePaths?: string[] } = {}): MemoryPageObjectStorage {
  const objects = new Map<string, { sha256: string; sizeBytes: number }>();
  const siteManifests = new Map<string, Record<string, unknown>>();
  const skipStagePaths = new Set(options.skipStagePaths ?? []);

  return {
    siteManifests,
    stagingPrefix(input) {
      return `staging/${input.uploadSessionId}`;
    },
    async createUploadPolicy(input) {
      const files = input.files.map((file) => {
        const stagingKey = `${input.stagingPrefix}/${file.path}`;
        if (!skipStagePaths.has(file.path)) {
          objects.set(stagingKey, { sha256: file.sha256, sizeBytes: file.sizeBytes });
        }
        return {
          path: file.path,
          stagingKey,
          method: "PUT",
          url: `memory://${stagingKey}`,
          headers: {
            "content-type": file.contentType,
            "x-amz-meta-ravi-path": file.path,
            "x-amz-meta-ravi-sha256": file.sha256,
            "x-amz-meta-ravi-size-bytes": String(file.sizeBytes),
          },
        };
      });
      return {
        driver: "memory",
        directUpload: true,
        stagingPrefix: input.stagingPrefix,
        expiresAt: input.expiresAt.toISOString(),
        files,
      };
    },
    async verifyStagedObjects(input) {
      for (const file of input.files) {
        const staged = objects.get(`${input.uploadSession.stagingPrefix}/${file.path}`);
        if (!staged || staged.sizeBytes !== file.sizeBytes || staged.sha256 !== file.sha256) {
          throw new Error(`missing staged object: ${file.path}`);
        }
      }
    },
    async promoteObject(input) {
      const stagingKey = `${input.stagingPrefix}/${input.path}`;
      if (!objects.has(stagingKey)) throw new Error(`missing staged object: ${input.path}`);
      const finalKey = `org/${input.organizationId}/project/${input.projectId}/artifact/${input.artifactId}/version/${input.artifactVersionId}/${input.path}`;
      objects.set(finalKey, { sha256: input.sha256, sizeBytes: input.sizeBytes });
      return {
        r2Key: finalKey,
      };
    },
    async writeManifest(input) {
      const key = `org/${input.organizationId}/project/${input.projectId}/artifact/${input.artifactId}/version/${input.artifactVersionId}/manifest.json`;
      objects.set(key, { sha256: "manifest", sizeBytes: JSON.stringify(input.manifest).length });
      return {
        r2Key: key,
      };
    },
    async writeSiteManifest(input) {
      const key = `sites/${input.hostname.toLowerCase()}/active.json`;
      siteManifests.set(key, input.manifest);
      objects.set(key, { sha256: "site-manifest", sizeBytes: JSON.stringify(input.manifest).length });
      return {
        r2Key: key,
      };
    },
  };
}

function createInMemoryPublishRepository() {
  const now = () => new Date("2026-05-10T12:00:00.000Z");
  const projects = [
    {
      id: "proj_1",
      organizationId: "org_1",
      slug: "demo",
      defaultVisibility: "public",
    },
  ];
  const projectMemberships = [
    {
      projectId: "proj_1",
      userId: "user_1",
      role: "developer",
      status: "active",
    },
  ];
  const sites = [
    {
      id: "site_1",
      organizationId: "org_1",
      projectId: "proj_1",
      slug: "demo",
      defaultHostname: "demo.servico.example.test",
      defaultVisibility: "public",
      activeReleaseId: null,
      isDefault: true,
      status: "active",
      createdByActorType: "user",
      createdByActorId: "user_1",
      metadataJson: {},
      createdAt: now(),
      updatedAt: now(),
    },
    {
      id: "site_2",
      organizationId: "org_1",
      projectId: "proj_1",
      slug: "docs",
      defaultHostname: "docs.servico.example.test",
      defaultVisibility: "public",
      activeReleaseId: null,
      isDefault: false,
      status: "active",
      createdByActorType: "user",
      createdByActorId: "user_1",
      metadataJson: {},
      createdAt: now(),
      updatedAt: now(),
    },
  ];
  const uploadSessions: Array<Record<string, unknown>> = [];
  const publishes: Array<Record<string, unknown>> = [];
  const artifacts: Array<Record<string, unknown>> = [];
  const artifactVersions: Array<Record<string, unknown>> = [];
  const assets: Array<Record<string, unknown>> = [];
  const usageEvents: Array<Record<string, unknown>> = [];
  const routes: Array<Record<string, unknown>> = [];
  const releases: Array<Record<string, unknown>> = [];
  const releaseRoutes: Array<Record<string, unknown>> = [];
  const auditEvents: Array<Record<string, unknown>> = [];
  const pageComments: Array<Record<string, unknown>> = [];
  const pageCommentReadReceipts: Array<Record<string, unknown>> = [];

  /** Calls per repository method, to prove how many statements a publication costs whatever the size of the site. */
  const calls: Record<string, number> = {};
  const count = (method: string) => {
    calls[method] = (calls[method] ?? 0) + 1;
  };

  const filesOf = (input: { artifactId: string; artifactVersionId: string }) => {
    const artifact = artifacts.find((item) => item.id === input.artifactId);
    const artifactVersion = artifactVersions.find((version) => version.id === input.artifactVersionId);
    if (!artifact || !artifactVersion) return [];
    return assets
      .filter((asset) => asset.artifactId === input.artifactId && asset.artifactVersionId === input.artifactVersionId)
      .sort((left, right) => String(left.path).localeCompare(String(right.path)))
      .map((asset) => ({
        artifactStatus: artifact.status,
        versionStatus: artifactVersion.status,
        versionNumber: artifactVersion.versionNumber,
        versionSha256: artifactVersion.sha256,
        path: asset.path,
        mimeType: asset.mimeType,
        sizeBytes: asset.sizeBytes,
        sha256: asset.sha256,
        storageJson: asset.storageJson,
        metadataJson: asset.metadataJson,
      }));
  };

  const repository: PagePublishRepository & {
    auditEvents: Array<Record<string, unknown>>;
    artifactVersions: Array<Record<string, unknown>>;
    artifacts: Array<Record<string, unknown>>;
    assets: Array<Record<string, unknown>>;
    calls: Record<string, number>;
    releaseRoutes: Array<Record<string, unknown>>;
    routes: Array<Record<string, unknown>>;
    pageCommentReadReceipts: Array<Record<string, unknown>>;
    pageComments: Array<Record<string, unknown>>;
    publishes: Array<Record<string, unknown>>;
    releases: Array<Record<string, unknown>>;
    sites: Array<Record<string, unknown>>;
    uploadSessions: Array<Record<string, unknown>>;
    usageEvents: Array<Record<string, unknown>>;
  } = {
    auditEvents,
    artifactVersions,
    artifacts,
    assets,
    calls,
    releaseRoutes,
    routes,
    pageCommentReadReceipts,
    pageComments,
    publishes,
    releases,
    sites,
    uploadSessions,
    usageEvents,

    async withTransaction(fn) {
      return fn(repository);
    },

    async findProjectByRef(organizationId, projectRef) {
      return (projects.find((project) => project.organizationId === organizationId && (project.id === projectRef || project.slug === projectRef)) ?? null) as never;
    },

    async findSiteByRef(organizationId, siteRef) {
      return (sites.find((site) => site.organizationId === organizationId && (site.id === siteRef || site.slug === siteRef)) ?? null) as never;
    },

    async findDefaultSite(projectId) {
      return (sites.find((site) => site.projectId === projectId && site.isDefault) ?? null) as never;
    },

    async findSiteByHost(organizationId, host) {
      return (
        sites.find(
          (site) =>
            site.organizationId === organizationId &&
            (site.defaultHostname === host || `${site.slug}.servico.example.test` === host),
        ) ?? null
      ) as never;
    },

    async updateSiteEdgeManifestState(input) {
      const site = requireRecord(sites, input.siteId);
      Object.assign(site, {
        metadataJson: {
          ...(site.metadataJson as Record<string, unknown>),
          edgeManifest: input.edgeManifest,
        },
        updatedAt: input.now,
      });
    },

    async findProjectMembership(projectId, userId) {
      return (
        projectMemberships.find(
          (membership) => membership.projectId === projectId && membership.userId === userId && membership.status === "active",
        ) ?? null
      ) as never;
    },

    async findUploadSession(input) {
      return (
        uploadSessions.find(
          (session) =>
            session.organizationId === input.organizationId &&
            session.id === input.uploadSessionId &&
            session.createdByActorType === input.actorType &&
            session.createdByActorId === input.actorId,
        ) ?? null
      ) as never;
    },

    async findUploadSessionByIdempotencyKey(input) {
      return (uploadSessions.find((session) => matchesIdempotency(session, input)) ?? null) as never;
    },

    async createUploadSession(input) {
      const session = {
        ...input,
        status: "created",
        errorCode: null,
        finalizedAt: null,
        createdAt: now(),
        updatedAt: now(),
      };
      uploadSessions.push(session);
      return session as never;
    },

    async updateUploadSession(input) {
      Object.assign(requireRecord(uploadSessions, input.id), input, { updatedAt: now() });
    },

    async findPublishByIdempotencyKey(input) {
      return (publishes.find((publish) => matchesIdempotency(publish, input)) ?? null) as never;
    },

    async findPublish(id) {
      return (publishes.find((publish) => publish.id === id) ?? null) as never;
    },

    async createPublish(input) {
      const publish = {
        id: `publish_${publishes.length + 1}`,
        ...input,
        errorCode: input.errorCode ?? null,
        completedAt: input.completedAt ?? null,
        createdAt: now(),
        updatedAt: now(),
      };
      publishes.push(publish);
      return publish as never;
    },

    async updatePublish(input) {
      const publish = requireRecord(publishes, input.id);
      Object.assign(publish, input, { updatedAt: now() });
      return publish as never;
    },

    async findArtifactByRef(projectId, artifactRef) {
      return (artifacts.find(
        (artifact) =>
          artifact.projectId === projectId &&
          (artifact.id === artifactRef || artifact.slug === artifactRef || artifact.localArtifactId === artifactRef),
      ) ?? null) as never;
    },

    async createArtifact(input) {
      const artifact = {
        id: `artifact_${artifacts.length + 1}`,
        ...input,
        status: "active",
        lastLocalVersion: null,
        lastCloudVersion: null,
        syncStatus: "cloud_synced",
        syncMetadataJson: {},
        createdAt: now(),
        updatedAt: now(),
      };
      artifacts.push(artifact);
      return artifact as never;
    },

    async updateArtifactVersionState(input) {
      Object.assign(requireRecord(artifacts, input.artifactId), {
        lastCloudVersion: input.lastCloudVersion,
        syncMetadataJson: input.syncMetadataJson,
        updatedAt: now(),
      });
    },

    async lockArtifactVersionSequence() {
      return undefined;
    },

    async nextArtifactVersionNumber(artifactId) {
      const versions = artifactVersions.filter((version) => version.artifactId === artifactId);
      return Math.max(0, ...versions.map((version) => Number(version.versionNumber))) + 1;
    },

    async createArtifactVersion(input) {
      const version = {
        id: `version_${artifactVersions.length + 1}`,
        ...input,
        status: input.status ?? "created",
        createdAt: now(),
      };
      artifactVersions.push(version);
      return version as never;
    },

    async updateArtifactVersionMetadata(input) {
      Object.assign(requireRecord(artifactVersions, input.artifactVersionId), {
        metadataJson: input.metadataJson,
        ...(input.status ? { status: input.status } : {}),
      });
    },

    async createAsset(input) {
      const asset = { id: `asset_${assets.length + 1}`, ...input, createdAt: now(), updatedAt: now() };
      assets.push(asset);
      return asset as never;
    },

    async createUsageEvent(input) {
      if (input.idempotencyKey && usageEvents.some((event) => event.organizationId === input.organizationId && event.eventType === input.eventType && event.idempotencyKey === input.idempotencyKey)) {
        return;
      }
      usageEvents.push({ id: `usage_${usageEvents.length + 1}`, ...input, createdAt: now() });
    },

    async findArtifactVersion(input) {
      count("findArtifactVersion");
      const artifactVersion = artifactVersions.find((version) => version.id === input.artifactVersionId);
      const artifact = artifactVersion ? artifacts.find((item) => item.id === artifactVersion.artifactId) : null;
      const project = artifact ? projects.find((item) => item.id === artifact.projectId) : null;
      if (!artifactVersion || !artifact || !project || project.id !== input.projectId || project.organizationId !== input.organizationId) {
        return null;
      }
      return { artifact, artifactVersion } as never;
    },

    async findArtifactVersions(input) {
      count("findArtifactVersions");
      const found = new Map<string, never>();
      for (const id of input.artifactVersionIds) {
        const artifactVersion = artifactVersions.find((version) => version.id === id);
        const artifact = artifactVersion ? artifacts.find((item) => item.id === artifactVersion.artifactId) : null;
        const project = artifact ? projects.find((item) => item.id === artifact.projectId) : null;
        if (!artifactVersion || !artifact || !project || project.id !== input.projectId || project.organizationId !== input.organizationId) continue;
        found.set(id, { artifact, artifactVersion } as never);
      }
      return found;
    },

    async listArtifactVersionFilesForVersions(versions) {
      count("listArtifactVersionFilesForVersions");
      const found = new Map<string, never>();
      for (const version of versions) {
        const key = `${version.artifactId}:${version.artifactVersionId}`;
        if (!found.has(key)) found.set(key, filesOf(version) as never);
      }
      return found;
    },

    async findRoute(input) {
      return (routes.find((route) => route.siteId === input.siteId && route.path === input.path && route.matchType === input.matchType) ?? null) as never;
    },

    async createRoute(input) {
      const route = {
        id: `route_${routes.length + 1}`,
        ...input,
        status: "active",
        createdAt: now(),
        updatedAt: now(),
      };
      routes.push(route);
      return route as never;
    },

    async getActiveRelease(siteId) {
      const site = sites.find((item) => item.id === siteId);
      return (site?.activeReleaseId ? releases.find((release) => release.id === site.activeReleaseId) : null) as never;
    },

    async listReleaseRoutes(releaseId) {
      return releaseRoutes.filter((route) => route.releaseId === releaseId) as never;
    },

    async listUnreadPageCommentsForRoutes(input) {
      const receiptsByPath = new Map(
        pageCommentReadReceipts
          .filter((receipt) => receipt.siteId === input.siteId && receipt.userId === input.userId)
          .map((receipt) => [receipt.path, receipt]),
      );
      return pageComments
        .filter((comment) => {
          if (comment.siteId !== input.siteId) return false;
          if (!input.paths.includes(String(comment.path))) return false;
          if (comment.status !== "open") return false;
          if (comment.createdByUserId === input.userId) return false;
          const receipt = receiptsByPath.get(comment.path);
          const lastRead = receipt?.lastReadCommentCreatedAt;
          return !lastRead || (comment.createdAt as Date) > (lastRead as Date);
        })
        .sort((left, right) => Number(right.createdAt) - Number(left.createdAt))
        .slice(0, input.limit) as never;
    },

    async getRelease(input) {
      return (releases.find((release) => release.organizationId === input.organizationId && release.siteId === input.siteId && release.id === input.releaseId) ?? null) as never;
    },

    async lockSiteReleaseSequence() {
      return undefined;
    },

    async nextReleaseNumber(siteId) {
      const siteReleases = releases.filter((release) => release.siteId === siteId);
      return Math.max(0, ...siteReleases.map((release) => Number(release.releaseNumber))) + 1;
    },

    async createRelease(input) {
      const release = {
        id: `release_${releases.length + 1}`,
        ...input,
        createdAt: now(),
      };
      releases.push(release);
      return release as never;
    },

    async createReleaseRoutes(inputs) {
      count("createReleaseRoutes");
      return inputs.map((input) => {
        const route = {
          id: `release_route_${releaseRoutes.length + 1}`,
          ...input,
          createdAt: now(),
        };
        releaseRoutes.push(route);
        return route;
      }) as never;
    },

    async activateRelease(input) {
      for (const release of releases) {
        if (release.siteId === input.siteId && release.status === "active") {
          Object.assign(release, { status: "archived" });
        }
      }
      Object.assign(requireRecord(sites, input.siteId), { activeReleaseId: input.releaseId, updatedAt: input.now });
      Object.assign(requireRecord(releases, input.releaseId), { status: "active", activatedAt: input.now });
    },

    async insertAudit(input) {
      auditEvents.push({ id: `audit_${auditEvents.length + 1}`, ...input, createdAt: now() });
    },
  };

  return repository;
}

function matchesIdempotency(record: Record<string, unknown>, input: Parameters<PagePublishRepository["findPublishByIdempotencyKey"]>[0]) {
  return (
    record.organizationId === input.organizationId &&
    record.projectId === input.projectId &&
    record.createdByActorType === input.actorType &&
    record.createdByActorId === input.actorId &&
    record.idempotencyKey === input.idempotencyKey
  );
}

function requireRecord(records: Array<Record<string, unknown>>, id: string) {
  const record = records.find((item) => item.id === id);
  if (!record) throw new Error(`Missing test record: ${id}`);
  return record;
}
