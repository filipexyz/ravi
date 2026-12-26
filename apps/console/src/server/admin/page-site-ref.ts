import { trimTrailingRuns } from "@/lib/console/trim-runs";

export function normalizePageSiteRef(siteRef: string) {
  const raw = siteRef.trim();
  let value = raw.toLowerCase();
  try {
    value = new URL(value.includes("://") ? value : `https://${value}`).hostname.toLowerCase();
  } catch {
    value = trimTrailingRuns(raw.toLowerCase(), "/");
  }

  const hostname = value.endsWith(".ravi.page") ? value : `${value}.ravi.page`;
  const slug = value.endsWith(".ravi.page") ? value.slice(0, -".ravi.page".length) : value;
  return { hostname, raw, slug };
}
