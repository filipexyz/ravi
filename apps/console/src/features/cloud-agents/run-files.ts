// Files a person attaches when starting a run: checked against the limits of
// `runs start` (at most 10 files, 3 MB together) and sent as base64. The
// agent reads them, read-only, under /mnt/session/inputs/.

export const RUN_FILES_MAX_COUNT = 10;
export const RUN_FILES_MAX_BYTES = 3 * 1024 * 1024;
export const RUN_INPUTS_DIR = "/mnt/session/inputs";

export type RunFileInput = { name: string; contentBase64: string; mimeType?: string };

/** The name a file is mounted under: no folders, only safe characters. */
export function cleanFileName(name: string) {
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\w.-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._]+/, "")
    .slice(0, 120);
  return cleaned || "file";
}

/** Why these files can't go with a run, or null when they can. */
export function checkRunFiles(files: ReadonlyArray<{ name: string; size: number }>): string | null {
  if (files.length > RUN_FILES_MAX_COUNT) return `At most ${RUN_FILES_MAX_COUNT} files per run. Remove ${files.length - RUN_FILES_MAX_COUNT}.`;
  const total = files.reduce((sum, file) => sum + file.size, 0);
  if (total > RUN_FILES_MAX_BYTES) return `The files add up to ${megabytes(total)}; a run takes at most 3 MB.`;
  const seen = new Set<string>();
  for (const file of files) {
    if (file.size === 0) return `${file.name} is empty.`;
    const name = cleanFileName(file.name);
    if (seen.has(name)) return `Two files would be saved as ${name}. Rename one.`;
    seen.add(name);
  }
  return null;
}

function megabytes(bytes: number) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Adds picked files to the ones already chosen; a file picked twice is kept once. */
export function mergeFiles<T extends { name: string; size: number; lastModified?: number }>(current: readonly T[], added: readonly T[]) {
  const key = (file: T) => `${file.name}\u0000${file.size}\u0000${file.lastModified ?? 0}`;
  const known = new Set(current.map(key));
  return [...current, ...added.filter((file) => !known.has(key(file)))];
}

export function bytesToBase64(bytes: Uint8Array) {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

/** The `files` of a `runs start` body. Throws the limit error when the files don't fit. */
export async function encodeRunFiles(files: readonly File[]): Promise<RunFileInput[]> {
  const error = checkRunFiles(files);
  if (error) throw new Error(error);
  return Promise.all(
    files.map(async (file) => ({
      name: cleanFileName(file.name),
      contentBase64: bytesToBase64(new Uint8Array(await file.arrayBuffer())),
      ...(file.type ? { mimeType: file.type } : {}),
    })),
  );
}
