import { trimRuns } from "@/lib/console/trim-runs";

export function normalizeTags(value: string[] | string | undefined): string[] {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  return [...new Set(raw.map(normalizeTag).filter(Boolean))].slice(0, 12);
}

export function normalizeTag(value: string) {
  return trimRuns(
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._:-]+/g, "-"),
    "-",
  ).slice(0, 40);
}
