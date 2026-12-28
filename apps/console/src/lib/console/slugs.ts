import { trimRuns, trimTrailingRuns } from "./trim-runs";

export function suggestConsoleSlug(value: string, maxLength = 63) {
  const normalized = value
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-");

  return trimTrailingRuns(trimRuns(normalized, "-").slice(0, maxLength), "-");
}
