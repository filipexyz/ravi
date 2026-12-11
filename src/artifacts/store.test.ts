import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { attachTagSlugsToAsset, dbFindTagBindings } from "../tags/index.js";
import { setArtifactLifecycleEventPublisherForTests } from "./events.js";
import {
  ArtifactChangedError,
  ArtifactInputError,
  appendArtifactEvent,
  attachArtifact,
  createArtifact,
  createArtifactPackage,
  createArtifactVersion,
  getArtifact,
  getArtifactDetails,
  getArtifactVersion,
  inspectArtifactPublishStateReadOnly,
  listArtifactEvents,
  listArtifactVersions,
  listArtifacts,
  listArtifactsPage,
  restoreArtifactVersion,
  updateArtifact,
} from "./store.js";

let stateDir: string | null = null;

describe("artifact store", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-artifacts-test-");
  });

  afterEach(async () => {
    setArtifactLifecycleEventPublisherForTests();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("refuses a compare-and-set update when the artifact changed after it was read", () => {
    const artifact = createArtifact({ kind: "image", status: "pending", title: "x" });
    const changed = updateArtifact(artifact.id, { status: "running" });
    expect(() =>
      updateArtifact(artifact.id, { status: "failed" }, { expectedUpdatedAt: artifact.updatedAt - 1 }),
    ).toThrow(ArtifactChangedError);
    expect(getArtifact(artifact.id)?.status).toBe("running");
    const ok = updateArtifact(artifact.id, { status: "failed" }, { expectedUpdatedAt: changed.updatedAt });
    expect(ok.status).toBe("failed");
  });

  it("inspects publish state without creating the artifact schema", () => {
    const dbPath = join(stateDir!, "ravi.db");

    expect(inspectArtifactPublishStateReadOnly("art_missing_target")).toEqual({
      artifactExists: false,
      versionExists: null,
      artifact: null,
      version: null,
      publishedEvents: [],
      candidates: [],
    });
    expect(existsSync(dbPath)).toBe(false);
  });

  it("keeps an existing artifact visible when later artifact tables are absent", () => {
    const artifact = createArtifact({ kind: "report", title: "Partial schema report" });
    const db = new Database(join(stateDir!, "ravi.db"));
    db.exec(`
      DROP TABLE artifact_version_assets;
      DROP TABLE artifact_versions;
      DROP TABLE artifact_events;
    `);
    db.close();

    const inspection = inspectArtifactPublishStateReadOnly(artifact.id);

    expect(inspection).toMatchObject({
      artifactExists: true,
      versionExists: null,
      artifact: { id: artifact.id, kind: "report", title: "Partial schema report" },
      version: null,
      publishedEvents: [],
    });
    expect(inspection.candidates).toContain(artifact.id);
  });

  it("creates a generic artifact, stores file blob metadata and indexes lineage", () => {
    const filePath = join(stateDir!, "diagram.png");
    writeFileSync(filePath, "fake-png");

    const artifact = createArtifact({
      kind: "image",
      title: "Diagrama do Ravi Artifacts",
      filePath,
      provider: "openai",
      model: "gpt-image-2",
      prompt: "desenhe o sistema",
      sessionName: "dev",
      durationMs: 1234,
      totalTokens: 42,
      metadata: { outputFormat: "png" },
      lineage: { source: "ravi image generate" },
      tags: ["image", "generated"],
    });

    expect(artifact.id.startsWith("art_")).toBe(true);
    expect(artifact.sha256).toHaveLength(64);
    expect(artifact.blobPath).toContain("/artifacts/blobs/");
    expect(existsSync(artifact.blobPath!)).toBe(true);
    expect(artifact.metadata).toEqual({ outputFormat: "png" });

    const listed = listArtifacts({ session: "dev", tag: "image" });
    expect(listed.map((item) => item.id)).toEqual([artifact.id]);

    const mirroredBindings = dbFindTagBindings({ assetType: "artifact", assetId: artifact.id });
    expect(mirroredBindings.map((binding) => binding.tagSlug).sort()).toEqual(["generated", "image"]);
    expect(mirroredBindings.map((binding) => binding.source)).toEqual(["artifacts.tags_json", "artifacts.tags_json"]);

    attachTagSlugsToAsset({
      assetType: "artifact",
      assetId: artifact.id,
      tags: ["evidence"],
      source: "test",
      createdBy: "test",
    });
    expect(listArtifacts({ tag: "evidence" }).map((item) => item.id)).toEqual([artifact.id]);
  }, 15_000);

  it("defaults artifact kind when no semantic kind is provided", () => {
    const artifact = createArtifact({
      title: "Untyped note",
      summary: "Created without requiring a kind",
    });

    expect(artifact.kind).toBe("artifact");
    expect(getArtifactDetails(artifact.id)?.artifact.kind).toBe("artifact");
  });

  it("edits metadata and attaches artifacts to arbitrary targets", () => {
    const artifact = createArtifact({
      kind: "report",
      title: "Review",
      metadata: { severity: "p1" },
      tags: ["initial"],
    });

    const updated = updateArtifact(
      artifact.id,
      { summary: "Review completo", metadata: { gate: "request_changes" } },
      { mergeMetadata: true },
    );
    expect(updated.summary).toBe("Review completo");
    expect(updated.metadata).toEqual({ severity: "p1", gate: "request_changes" });
    expect(updated.tags).toEqual(["initial"]);

    const retagged = updateArtifact(artifact.id, { tags: ["review"] });
    expect(retagged.tags).toEqual(["review"]);
    expect(
      dbFindTagBindings({ assetType: "artifact", assetId: artifact.id }).map((binding) => binding.tagSlug),
    ).toEqual(["review"]);

    const link = attachArtifact(artifact.id, "task", "task-123", "evidence", { required: true });
    expect(link).toMatchObject({ targetType: "task", targetId: "task-123", relation: "evidence" });

    const details = getArtifactDetails(artifact.id);
    expect(details?.links).toHaveLength(1);
    expect(details?.events.map((event) => event.eventType)).toContain("attached");
  });

  it("stores ordered lifecycle events with status, message, source and payload", () => {
    const artifact = createArtifact({
      kind: "image",
      title: "Async image",
      status: "pending",
    });

    appendArtifactEvent(artifact.id, {
      eventType: "started",
      status: "running",
      message: "Generation started",
      source: "test",
      payload: { provider: "openai" },
      actor: "dev",
    });
    appendArtifactEvent(artifact.id, {
      eventType: "completed",
      status: "completed",
      message: "Generation completed",
      source: "test",
      payload: { filePath: "/tmp/image.png" },
      actor: "dev",
    });

    const events = listArtifactEvents(artifact.id);
    expect(events.map((event) => event.eventType)).toEqual(["created", "started", "completed"]);
    expect(events[1]).toMatchObject({
      eventType: "started",
      status: "running",
      message: "Generation started",
      source: "test",
      actor: "dev",
      payload: { provider: "openai" },
    });
  });

  it("projects artifact lifecycle events to canonical subjects", () => {
    const published: Array<{ subject: string; payload: Record<string, unknown> }> = [];
    setArtifactLifecycleEventPublisherForTests((subject, payload) => {
      published.push({ subject, payload });
    });

    const artifact = createArtifact({
      kind: "image",
      title: "Async image",
      status: "pending",
    });

    updateArtifact(artifact.id, { status: "running" });
    updateArtifact(artifact.id, { status: "completed" });

    expect(published.map((event) => event.subject)).toEqual([
      "ravi.artifacts.created",
      "ravi.artifacts.running",
      "ravi.artifacts.completed",
    ]);
    expect(published[2]?.payload).toMatchObject({
      lifecycle: "completed",
      artifact: { id: artifact.id, kind: "image", status: "completed" },
      event: { eventType: "updated", status: "completed" },
    });
  });

  it("creates immutable content versions on create and content updates", () => {
    const firstPath = join(stateDir!, "artifact-v1.txt");
    const secondPath = join(stateDir!, "artifact-v2.txt");
    writeFileSync(firstPath, "version one");
    writeFileSync(secondPath, "version two");

    const artifact = createArtifact({
      kind: "report",
      title: "Hosted report",
      filePath: firstPath,
      output: { revision: 1 },
    });

    const initialVersions = listArtifactVersions(artifact.id);
    expect(initialVersions).toHaveLength(1);
    expect(initialVersions[0]?.versionNumber).toBe(1);
    expect(initialVersions[0]?.assets[0]).toMatchObject({
      path: "artifact-v1.txt",
      role: "primary",
      visibility: "inherit",
      sha256: artifact.sha256,
    });
    expect(initialVersions[0]?.manifest).toMatchObject({
      artifact: { id: artifact.id, kind: "report", title: "Hosted report" },
      version: { number: 1 },
      output: { revision: 1 },
    });

    const metadataOnly = updateArtifact(artifact.id, { metadata: { reviewed: true } }, { mergeMetadata: true });
    expect(metadataOnly.metadata).toEqual({ reviewed: true });
    expect(listArtifactVersions(artifact.id)).toHaveLength(1);

    const updated = updateArtifact(artifact.id, { filePath: secondPath, output: { revision: 2 } }, { actor: "dev" });
    const versions = listArtifactVersions(artifact.id);

    expect(updated.sha256).not.toBe(artifact.sha256);
    expect(versions.map((version) => version.versionNumber)).toEqual([1, 2]);
    expect(versions[0]?.assets[0]?.sha256).toBe(artifact.sha256);
    expect(versions[1]?.assets[0]).toMatchObject({
      path: "artifact-v2.txt",
      role: "primary",
      sha256: updated.sha256,
    });
    expect(versions[1]?.createdBy).toBe("dev");
    expect(versions[1]?.metadata).toEqual({ updates: ["filePath", "output"] });

    const latest = getArtifactVersion(artifact.id);
    expect(latest?.versionNumber).toBe(2);
    expect(latest?.assets[0]?.blobPath).toBe(updated.blobPath);
  });

  it("creates a local package artifact from a directory with immutable version assets", () => {
    const packageDir = join(stateDir!, "site");
    mkdirSync(join(packageDir, "assets"), { recursive: true });
    writeFileSync(join(packageDir, "index.html"), "<h1>Hello</h1>");
    writeFileSync(join(packageDir, "assets", "app.js"), "console.log('hello');");

    const result = createArtifactPackage({
      rootPath: packageDir,
      artifact: {
        title: "Site Artifact",
        summary: "Local package",
        tags: ["site"],
      },
    });

    expect(result.artifact.id.startsWith("art_")).toBe(true);
    expect(result.artifact.kind).toBe("artifact");
    expect(result.artifact.filePath).toBeUndefined();
    expect(result.artifact.blobPath).toBeUndefined();
    expect(result.package).toMatchObject({
      entrypoint: "index.html",
      fileCount: 2,
      isDirectory: true,
    });
    expect(result.version.versionNumber).toBe(1);
    expect(result.version.manifest).toMatchObject({
      entrypoint: "index.html",
      package: { fileCount: 2, entrypoint: "index.html" },
    });
    expect(result.version.assets.map((asset) => asset.path)).toEqual(["index.html", "assets/app.js"]);
    expect(result.version.assets.find((asset) => asset.path === "index.html")).toMatchObject({
      role: "primary",
      visibility: "inherit",
    });
    expect(result.version.assets.every((asset) => asset.blobPath && existsSync(asset.blobPath))).toBe(true);

    rmSync(packageDir, { recursive: true, force: true });
    const latest = getArtifactVersion(result.artifact.id);
    expect(latest?.assets.map((asset) => asset.path)).toEqual(["index.html", "assets/app.js"]);
    expect(latest?.assets.every((asset) => asset.blobPath && existsSync(asset.blobPath))).toBe(true);
  });

  it("rejects unsafe local package paths", () => {
    const hiddenDir = join(stateDir!, "hidden-package");
    mkdirSync(hiddenDir, { recursive: true });
    writeFileSync(join(hiddenDir, "index.html"), "<h1>Hello</h1>");
    writeFileSync(join(hiddenDir, ".env"), "SECRET=1");

    expect(() =>
      createArtifactPackage({
        rootPath: hiddenDir,
        artifact: { title: "Hidden package" },
      }),
    ).toThrow(/Invalid artifact package asset path/);

    const symlinkDir = join(stateDir!, "symlink-package");
    const outsideFile = join(stateDir!, "outside.txt");
    mkdirSync(symlinkDir, { recursive: true });
    writeFileSync(join(symlinkDir, "index.html"), "<h1>Hello</h1>");
    writeFileSync(outsideFile, "outside");
    symlinkSync(outsideFile, join(symlinkDir, "linked.txt"));

    expect(() =>
      createArtifactPackage({
        rootPath: symlinkDir,
        artifact: { title: "Symlink package" },
      }),
    ).toThrow(/symlink/);
  });

  it("throws typed ArtifactInputError for caller-input failures without writing ledger rows", () => {
    const expectInputError = (run: () => unknown, field: string, message: RegExp) => {
      let caught: unknown;
      try {
        run();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ArtifactInputError);
      expect((caught as InstanceType<typeof ArtifactInputError>).field).toBe(field);
      expect((caught as Error).message).toMatch(message);
    };

    expectInputError(
      () => createArtifact({ title: "Missing file", filePath: join(stateDir!, "missing.md") }),
      "path",
      /^Artifact file not found:/,
    );

    const emptyDir = join(stateDir!, "empty-package");
    mkdirSync(emptyDir, { recursive: true });
    expectInputError(
      () => createArtifactPackage({ rootPath: emptyDir, artifact: { title: "Empty" } }),
      "path",
      /^Artifact package directory is empty:/,
    );

    const noIndexDir = join(stateDir!, "no-index-package");
    mkdirSync(noIndexDir, { recursive: true });
    writeFileSync(join(noIndexDir, "page.html"), "<h1>Hello</h1>");
    expectInputError(
      () => createArtifactPackage({ rootPath: noIndexDir, artifact: { title: "No index" } }),
      "entrypoint",
      /^Artifact package entrypoint is not included in files: index\.html$/,
    );

    expect(listArtifactsPage().total).toBe(0);
  });

  it("restores an old version as a new audit-preserving version", () => {
    const firstPath = join(stateDir!, "restore-v1.txt");
    const secondPath = join(stateDir!, "restore-v2.txt");
    writeFileSync(firstPath, "restore version one");
    writeFileSync(secondPath, "restore version two");

    const original = createArtifact({
      kind: "report",
      title: "Restore smoke",
      filePath: firstPath,
      output: { revision: 1 },
    });
    const updated = updateArtifact(original.id, { filePath: secondPath, output: { revision: 2 } }, { actor: "dev" });

    expect(updated.sha256).not.toBe(original.sha256);

    const restored = restoreArtifactVersion(original.id, 1, { actor: "dev" });
    const versions = listArtifactVersions(original.id);

    expect(restored.restoredFrom.versionNumber).toBe(1);
    expect(restored.artifact.sha256).toBe(original.sha256);
    expect(restored.artifact.blobPath).toBe(original.blobPath);
    expect(restored.artifact.output).toEqual({ revision: 1 });
    expect(restored.restoreVersion.versionNumber).toBe(3);
    expect(restored.restoreVersion.assets[0]?.sha256).toBe(original.sha256);
    expect(restored.restoreVersion.metadata).toEqual({
      restoredFromVersionId: restored.restoredFrom.id,
      restoredFromVersionNumber: 1,
    });
    expect(versions.map((version) => version.versionNumber)).toEqual([1, 2, 3]);

    const events = listArtifactEvents(original.id);
    expect(events.map((event) => event.eventType)).toContain("version_restored");
  });

  it("supports manual snapshots for artifacts without file content", () => {
    const artifact = createArtifact({
      kind: "note",
      title: "Draft",
      metadata: { audience: "internal" },
    });
    expect(listArtifactVersions(artifact.id)).toEqual([]);

    const version = createArtifactVersion(artifact.id, {
      label: "first draft",
      manifest: { checkpoint: { reason: "draft" } },
      metadata: { reason: "manual checkpoint" },
      createdBy: "dev",
    });

    expect(version.versionNumber).toBe(1);
    expect(version.assets).toEqual([]);
    expect(version.label).toBe("first draft");
    expect(version.createdBy).toBe("dev");
    expect(version.manifest).toMatchObject({
      artifact: { id: artifact.id, kind: "note", title: "Draft" },
      checkpoint: { reason: "draft" },
      version: { number: 1 },
    });

    const details = getArtifactDetails(artifact.id);
    expect(details?.versions.map((item) => item.id)).toEqual([version.id]);
    expect(details?.events.map((event) => event.eventType)).toContain("version_created");
  });

  it("rejects absolute or traversal paths in version assets", () => {
    const artifact = createArtifact({ kind: "report", title: "Path hardening" });

    expect(() =>
      createArtifactVersion(artifact.id, {
        assets: [{ path: "/etc/passwd", role: "primary" }],
      }),
    ).toThrow(/Invalid artifact version asset path/);

    expect(() =>
      createArtifactVersion(artifact.id, {
        assets: [{ path: "assets/../secret.txt", role: "primary" }],
      }),
    ).toThrow(/Invalid artifact version asset path/);
  });

  it("paginates artifact lists while exposing the filtered total", () => {
    const first = createArtifact({ kind: "image", title: "First", status: "completed", agentId: "main" });
    const second = createArtifact({ kind: "image", title: "Second", status: "completed", agentId: "main" });
    createArtifact({ kind: "report", title: "Other", status: "completed", agentId: "other" });

    const page = listArtifactsPage({ kind: "image", agentId: "main", lifecycle: "completed", limit: 1, offset: 1 });

    expect(page.total).toBe(2);
    expect(page.limit).toBe(1);
    expect(page.offset).toBe(1);
    expect(page.items).toHaveLength(1);
    expect([first.id, second.id]).toContain(page.items[0]?.id);
  });

  it("can order artifact lists by latest update", async () => {
    const first = createArtifact({ kind: "image", title: "First" });
    await new Promise((resolve) => setTimeout(resolve, 2));
    createArtifact({ kind: "image", title: "Second" });
    await new Promise((resolve) => setTimeout(resolve, 2));
    updateArtifact(first.id, { summary: "Updated after creation" });

    const updated = listArtifactsPage({ kind: "image", orderBy: "updatedAt", limit: 2 });

    expect(updated.items.map((item) => item.id)[0]).toBe(first.id);
  });
});
