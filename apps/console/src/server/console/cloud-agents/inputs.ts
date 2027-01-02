// File inputs (F1): files sent with `runs start`, uploaded to the provider and
// mounted read-only at `/mnt/session/inputs/<name>`. The ids are kept in
// `files_json` and the files are deleted when the run ends.

import { eq } from "drizzle-orm";

import { db, schema } from "@/server/db";
import type { JsonRecord } from "@/server/db/schema";

import type { ResolvedCloudDeps } from "./access";
import { billingModeOf, callProvider, organizationProvider } from "./credential";
import { cloudError } from "./errors";
import type { CloudRunLaunch } from "./extensions";
import type { CloudRunRow } from "./lifecycle";
import type { ProviderFileResource } from "./providers/types";
import type { CloudRunFile } from "./types";

export const CLOUD_INPUTS_DIR = "/mnt/session/inputs";
export const CLOUD_INPUT_MAX_FILES = 10;
export const CLOUD_INPUT_MAX_BYTES = 3 * 1024 * 1024;

const NAME_MAX = 120;
const MIME_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i;
const BASE64_PATTERN = /^[A-Za-z0-9+/_-]*={0,2}$/;

export type CloudRunFileInput = { name: string; bytes: Uint8Array; mimeType: string | null };

/** What `files_json` keeps per file; `deletedAt` once the provider copy is gone. */
type StoredRunFile = CloudRunFile & { deletedAt?: string };

/** The files of a `runs start` body. Throws `validation_failed` past the limits. */
export function parseRunFiles(raw: unknown): CloudRunFileInput[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > CLOUD_INPUT_MAX_FILES) {
    throw invalid(`files is a list of at most ${CLOUD_INPUT_MAX_FILES} files: [{ name, contentBase64, mimeType? }].`);
  }
  const files: CloudRunFileInput[] = [];
  const taken = new Set<string>();
  let total = 0;
  for (const [index, entry] of raw.entries()) {
    const label = `files[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw invalid(`${label} is { name, contentBase64, mimeType? }.`);
    const file = entry as Record<string, unknown>;
    const unknown = Object.keys(file).filter((key) => key !== "name" && key !== "contentBase64" && key !== "mimeType");
    if (unknown.length > 0) throw invalid(`${label} takes only name, contentBase64 and mimeType; remove ${unknown.slice(0, 3).join(", ")}.`);
    if (typeof file.name !== "string" || !file.name.trim() || file.name.length > 255) throw invalid(`${label}.name is the file's name.`);
    if (typeof file.contentBase64 !== "string") throw invalid(`${label}.contentBase64 is the file's bytes in base64.`);
    let mimeType: string | null = null;
    if (file.mimeType !== undefined && file.mimeType !== null) {
      if (typeof file.mimeType !== "string" || !MIME_PATTERN.test(file.mimeType)) throw invalid(`${label}.mimeType is a media type such as text/csv.`);
      mimeType = file.mimeType.toLowerCase();
    }
    const encoded = file.contentBase64.replace(/\s+/g, "");
    // Checked before decoding, so an oversized body never becomes a buffer.
    if (encoded.length > Math.ceil(((CLOUD_INPUT_MAX_BYTES - total) * 4) / 3) + 4) throw tooLarge();
    if (!BASE64_PATTERN.test(encoded) || encoded.length % 4 === 1) throw invalid(`${label}.contentBase64 is not base64.`);
    const bytes = new Uint8Array(Buffer.from(encoded.replace(/-/g, "+").replace(/_/g, "/"), "base64"));
    if (bytes.byteLength === 0) throw invalid(`${label} is empty.`);
    total += bytes.byteLength;
    if (total > CLOUD_INPUT_MAX_BYTES) throw tooLarge();
    const name = uniqueName(sanitizeFileName(file.name), taken);
    taken.add(name.toLowerCase());
    files.push({ name, bytes, mimeType });
  }
  return files;
}

/**
 * A name that is safe as one path segment under the inputs folder and in a
 * shell: the last segment only, accents dropped, only ASCII letters, digits,
 * `.`, `_` and `-`, no leading dot, the extension kept when shortened.
 */
export function sanitizeFileName(raw: string): string {
  const last = raw.split(/[\\/]/).pop() ?? "";
  const cleaned = last
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._-]+/, "")
    .replace(/[._]+$/, "");
  if (!cleaned) return "file";
  if (cleaned.length <= NAME_MAX) return cleaned;
  const dot = cleaned.lastIndexOf(".");
  const extension = dot > 0 && cleaned.length - dot <= 16 ? cleaned.slice(dot) : "";
  return `${cleaned.slice(0, NAME_MAX - extension.length)}${extension}`;
}

/** The prompt the agent gets: the person's, then where their files are. */
export function promptWithInputFiles(prompt: string, files: readonly CloudRunFile[]) {
  if (files.length === 0) return prompt;
  const list = files.map((file) => `- ${CLOUD_INPUTS_DIR}/${file.name} (${file.size} bytes)`).join("\n");
  return `${prompt}\n\nFiles sent with this request, read-only:\n${list}`;
}

function uniqueName(name: string, taken: ReadonlySet<string>) {
  if (!taken.has(name.toLowerCase())) return name;
  const dot = name.lastIndexOf(".");
  const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let copy = 2; ; copy += 1) {
    const candidate = `${stem.slice(0, NAME_MAX - extension.length - 4)}-${copy}${extension}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/** Uploads the files; `created` gets each file id as soon as it exists, for cleanup. */
export async function uploadRunFiles(
  launch: CloudRunLaunch,
  files: readonly CloudRunFileInput[],
  created: string[],
): Promise<{ resources: ProviderFileResource[]; stored: CloudRunFile[] }> {
  if (files.length === 0) return { resources: [], stored: [] };
  if (!launch.provider.capabilities.files) {
    throw cloudError("cloud_agent_provider_unsupported", "This agent's provider takes no file inputs.", { reason: "files" });
  }
  if (launch.config.placement === "installation") {
    // A self-hosted session mounts nothing but memory stores.
    throw cloudError("validation_failed", "File inputs need an agent with placement cloud; this one runs on a Ravi installation.");
  }
  const organizationId = launch.run.organizationId;
  const resources: ProviderFileResource[] = [];
  const stored: CloudRunFile[] = [];
  for (const file of files) {
    const { fileId } = await callProvider(organizationId, launch.deps, () =>
      launch.provider.uploadFile({ name: file.name, bytes: file.bytes, mimeType: file.mimeType }),
    );
    created.push(fileId);
    resources.push({ fileId, mountPath: `${CLOUD_INPUTS_DIR}/${file.name}` });
    stored.push({ fileId, name: file.name, size: file.bytes.byteLength });
  }
  return { resources, stored };
}

/** Deletes an ended run's uploaded files. Never throws; a file already gone counts as deleted. */
export async function deleteRunFiles(run: CloudRunRow, deps: ResolvedCloudDeps): Promise<void> {
  const files = ((run.filesJson ?? []) as unknown as StoredRunFile[]).filter((file) => file && typeof file.fileId === "string");
  const pending = files.filter((file) => !file.deletedAt);
  if (pending.length === 0) return;
  let provider;
  try {
    provider = (await organizationProvider(run.organizationId, deps, billingModeOf(run))).provider;
  } catch {
    // No usable key: nothing can reach these files; the next finish tries again.
    return;
  }
  const deletedAt = deps.now().toISOString();
  const done = new Set<string>();
  for (const file of pending) {
    try {
      await callProvider(run.organizationId, deps, () => provider.deleteFile(file.fileId));
      done.add(file.fileId);
    } catch {
      // Kept as pending; a later finish of the same run retries it.
    }
  }
  if (done.size === 0) return;
  const next = files.map((file) => (done.has(file.fileId) ? { ...file, deletedAt } : file));
  await db
    .update(schema.cloudAgentRuns)
    .set({ filesJson: next as unknown as JsonRecord[] })
    .where(eq(schema.cloudAgentRuns.id, run.id));
}

function invalid(message: string) {
  return cloudError("validation_failed", message);
}

function tooLarge() {
  return cloudError("validation_failed", `Input files are at most ${CLOUD_INPUT_MAX_BYTES / (1024 * 1024)} MB in total.`);
}
