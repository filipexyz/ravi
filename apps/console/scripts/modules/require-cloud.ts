// The Vercel build of console.ravi.bot refuses, before any migration, a composition root
// that is not the cloud distribution with the six cloud modules and billing wired in.
// The list is fixed here on purpose: it does not come from the manifests on disk, so a
// missing manifest cannot shrink what is required.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COMPOSITION_ROOT } from "./contract";

export const REQUIRED_CLOUD_MODULES = ["billing", "channels", "cloud-agents", "managed-runtime", "metrics", "platform"] as const;

/** The reasons `text` (a composition root) is not the hosted cloud build; empty when it is. */
export function cloudCompositionProblems(text: string): string[] {
  const problems: string[] = [];
  if (!text.includes('export const INSTALLED_DISTRIBUTION: "oss" | "cloud" = "cloud";')) {
    problems.push("the composition root is not the cloud distribution");
  }
  const modulesLine = text.split("\n").find((line) => line.startsWith("export const INSTALLED_MODULES"));
  let installed: string[] = [];
  if (modulesLine) {
    try {
      installed = JSON.parse(modulesLine.slice(modulesLine.indexOf("=") + 1).trim().replace(/;$/, "")) as string[];
    } catch {
      problems.push("INSTALLED_MODULES cannot be read");
    }
  } else {
    problems.push("INSTALLED_MODULES is missing");
  }
  for (const id of REQUIRED_CLOUD_MODULES) {
    if (!installed.includes(id)) problems.push(`cloud module ${id} is not installed`);
  }
  if (!/"core\/entitlements": billing_billingEntitlements,/.test(text)) {
    problems.push("billing does not provide core/entitlements");
  }
  if (!/"organization\.created": \[[^\]]*billing_openBillingAccount/.test(text)) {
    problems.push("billing does not consume organization.created");
  }
  return problems;
}

if (import.meta.main) {
  const problems = cloudCompositionProblems(readFileSync(join(process.cwd(), COMPOSITION_ROOT), "utf8"));
  if (problems.length > 0) {
    console.error(`Refusing the cloud build before migrating:\n- ${problems.join("\n- ")}`);
    process.exit(1);
  }
  console.log(`Cloud composition verified: ${REQUIRED_CLOUD_MODULES.join(", ")}, with billing wired in.`);
}
