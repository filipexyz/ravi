import { isUniqueViolation, postgresErrorConstraint } from "@/server/db/postgres-errors";

// The unique indexes of `page_sites`, by the name the database reports in a violation (they are declared in db/schema.ts).
// A violation says which rule was broken only through this name: the slug of the site (and the hostname derived from it)
// is "this slug is taken", the default site of the project is "the project already has its default site". Answering both
// as a taken slug tells a person their free slug is taken, and audits a rejection nobody caused.
const SLUG_CONSTRAINTS: readonly string[] = ["page_sites_slug_unique", "page_sites_default_hostname_unique"];
const DEFAULT_SITE_CONSTRAINT = "page_sites_project_default_unique";

/** A unique violation of the slug of a Pages site (or of the hostname derived from it). */
export function isPageSiteSlugConflict(error: unknown) {
  const constraint = postgresErrorConstraint(error);
  return isUniqueViolation(error) && constraint !== null && SLUG_CONSTRAINTS.includes(constraint);
}

/** A unique violation of the default site of a project: it already has one. */
export function isPageSiteDefaultConflict(error: unknown) {
  return isUniqueViolation(error) && postgresErrorConstraint(error) === DEFAULT_SITE_CONSTRAINT;
}
