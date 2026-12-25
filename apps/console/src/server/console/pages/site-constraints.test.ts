import { describe, expect, test } from "bun:test";

import { isPageSiteDefaultConflict, isPageSiteSlugConflict } from "./site-constraints";

// The error of the runtime driver (`postgres-js`), as Drizzle wraps it: no code on the wrapper, the SQLSTATE and the
// constraint (`constraint_name`) on the cause.
const violation = (code: string, constraintName: string) =>
  Object.assign(new Error("Failed query"), { cause: Object.assign(new Error("driver"), { code, constraint_name: constraintName }) });

describe("which unique index of page_sites a violation met", () => {
  test("the slug and the hostname derived from it are a taken slug, not a default-site conflict", () => {
    for (const name of ["page_sites_slug_unique", "page_sites_default_hostname_unique"]) {
      expect(isPageSiteSlugConflict(violation("23505", name))).toBe(true);
      expect(isPageSiteDefaultConflict(violation("23505", name))).toBe(false);
    }
  });

  test("the default site of a project is a default-site conflict, not a taken slug", () => {
    expect(isPageSiteDefaultConflict(violation("23505", "page_sites_project_default_unique"))).toBe(true);
    expect(isPageSiteSlugConflict(violation("23505", "page_sites_project_default_unique"))).toBe(false);
  });

  test("any other unique index is neither: the caller rethrows the error it got", () => {
    const other = violation("23505", "projects_org_slug_unique");
    expect(isPageSiteSlugConflict(other)).toBe(false);
    expect(isPageSiteDefaultConflict(other)).toBe(false);
    // A violation that reports no constraint at all is not claimed either.
    expect(isPageSiteSlugConflict(Object.assign(new Error("x"), { cause: { code: "23505" } }))).toBe(false);
  });

  test("the name of the index is not enough without the unique violation, and values that are not errors are neither", () => {
    expect(isPageSiteSlugConflict(violation("23503", "page_sites_slug_unique"))).toBe(false);
    expect(isPageSiteDefaultConflict(violation("23503", "page_sites_project_default_unique"))).toBe(false);
    for (const value of [null, undefined, "page_sites_slug_unique", 23505, {}]) {
      expect(isPageSiteSlugConflict(value)).toBe(false);
      expect(isPageSiteDefaultConflict(value)).toBe(false);
    }
  });
});
