import { describe, expect, test } from "bun:test";

import { testProjectActions, testRole } from "@/server/console/authorization/test-helpers";

import {
  canManageBases,
  computeViewAdmission,
  effectiveProjectActions,
  holdsMinRole,
  principalAdmits,
  type BasesCallerAccess,
  type StoredViewAccess,
} from "./access";

type ProjectKey = "viewer" | "developer" | "project_admin";
const orgRole = (key: string) => testRole(key, "organization");
const projectRole = (key: ProjectKey) => testRole(key, "project");
/** The project actions as the old effective role: `access({ projectRole: "developer" })`. */
const effective = (org: string, project: ProjectKey | null) => effectiveProjectActions(orgRole(org), project ? projectRole(project) : null);

const USER = "8e0e034f-6cce-4f10-82da-3ebf2c8b49f4";
const OTHER = "1b4e28ba-2fa1-41d2-883f-0016d3cca427";
const SITE = "c9bf9e57-1685-4c89-bafb-ff5af830be8a";
const P_NAME = "6e0b0000-0000-4000-8000-000000000001";
const P_STATUS = "6e0b0000-0000-4000-8000-000000000002";
const P_OWNER = "6e0b0000-0000-4000-8000-000000000003";

function access(overrides: Partial<BasesCallerAccess> & { projectRole?: ProjectKey | null } = {}): BasesCallerAccess {
  const { projectRole: key = "viewer", ...rest } = overrides;
  const base = {
    projectActions: testProjectActions(key),
    userId: USER,
    activeOrgMember: true,
    pageSiteId: null,
    pageSurface: false,
    ...rest,
  };
  return { ...base, manage: overrides.manage ?? canManageBases(base) };
}

function stored(overrides: Partial<StoredViewAccess["write"]> = {}, read: StoredViewAccess["read"] = []) {
  return {
    columns: [P_NAME, P_STATUS, "created_time", "body"],
    access: {
      read,
      write: { principals: [], columns: [], create: false, archive: false, set: {}, allowEscape: false, ...overrides },
    },
  };
}

describe("effective project actions", () => {
  test("org owner and admin hold what project_admin holds, developer what developer holds", () => {
    expect([...effective("owner", null)].sort()).toEqual([...testProjectActions("project_admin")].sort());
    expect([...effective("admin", "viewer")].sort()).toEqual([...testProjectActions("project_admin")].sort());
    expect([...effective("developer", "viewer")].sort()).toEqual([...testProjectActions("developer")].sort());
  });

  test("viewer and billing fall back to the project membership", () => {
    expect([...effective("viewer", "developer")].sort()).toEqual([...testProjectActions("developer")].sort());
    expect(effective("viewer", null).size).toBe(0);
    expect([...effective("billing", "viewer")].sort()).toEqual([...testProjectActions("viewer")].sort());
  });

  test("an organization developer who is project admin by membership is project admin here, as in project access", () => {
    // Before, Bases took the organization role alone (developer) and ignored the membership; project access already
    // added both. Bases now follows project access.
    const actions = effective("developer", "project_admin");
    expect(holdsMinRole(actions, "project_admin")).toBe(true);
    expect([...actions].sort()).toEqual([...testProjectActions("project_admin")].sort());
  });

  test("minRole keeps the order viewer < developer < project_admin with the default roles", () => {
    expect(holdsMinRole(testProjectActions("viewer"), "viewer")).toBe(true);
    expect(holdsMinRole(testProjectActions("viewer"), "developer")).toBe(false);
    expect(holdsMinRole(testProjectActions("project_admin"), "developer")).toBe(true);
    expect(holdsMinRole(testProjectActions(null), "viewer")).toBe(false);
  });

  test("managers hold base.manage (project_admin, developer), never on the Pages surface", () => {
    expect(canManageBases({ projectActions: testProjectActions("developer"), pageSurface: false })).toBe(true);
    expect(canManageBases({ projectActions: testProjectActions("project_admin"), pageSurface: false })).toBe(true);
    expect(canManageBases({ projectActions: testProjectActions("viewer"), pageSurface: false })).toBe(false);
    expect(canManageBases({ projectActions: testProjectActions("project_admin"), pageSurface: true })).toBe(false);
  });
});

describe("principals", () => {
  test("project_role uses the effective role and never admits Pages sessions", () => {
    expect(principalAdmits({ kind: "project_role", minRole: "viewer" }, access())).toBe(true);
    expect(principalAdmits({ kind: "project_role", minRole: "developer" }, access())).toBe(false);
    expect(principalAdmits({ kind: "project_role", minRole: "viewer" }, access({ pageSurface: true, pageSiteId: SITE }))).toBe(false);
  });

  test("user principals need the same user and an active org membership", () => {
    expect(principalAdmits({ kind: "user", userId: USER.toUpperCase() }, access())).toBe(true);
    expect(principalAdmits({ kind: "user", userId: OTHER }, access())).toBe(false);
    expect(principalAdmits({ kind: "user", userId: USER }, access({ activeOrgMember: false }))).toBe(false);
  });

  test("page_viewer admits only a Pages session for that site", () => {
    expect(principalAdmits({ kind: "page_viewer", siteId: SITE }, access({ pageSurface: true, pageSiteId: SITE }))).toBe(true);
    expect(principalAdmits({ kind: "page_viewer", siteId: SITE }, access({ pageSurface: true, pageSiteId: OTHER }))).toBe(false);
    expect(principalAdmits({ kind: "page_viewer", siteId: SITE }, access({ pageSiteId: SITE }))).toBe(false);
  });
});

describe("view admission", () => {
  test("managers read and write every projected non-system column", () => {
    const admission = computeViewAdmission(stored(), access({ projectRole: "developer" }));
    expect(admission).toMatchObject({ admitted: true, read: true, write: true, create: true, archive: true, allowEscape: true, manage: true });
    expect(admission.writeColumns).toEqual([P_NAME, P_STATUS, "body"]);
  });

  test("callers not admitted get nothing", () => {
    const admission = computeViewAdmission(stored(), access());
    expect(admission.admitted).toBe(false);
    expect(admission.read).toBe(false);
    expect(admission.writeColumns).toEqual([]);
  });

  test("aggregate mode admits chart data only", () => {
    const admission = computeViewAdmission(stored({}, [{ kind: "project_role", minRole: "viewer", mode: "aggregate" }]), access());
    expect(admission).toMatchObject({ admitted: true, read: false, aggregateOnly: true, write: false });
  });

  test("a rows-mode principal wins over an aggregate-mode one", () => {
    const admission = computeViewAdmission(
      stored({}, [
        { kind: "project_role", minRole: "viewer", mode: "aggregate" },
        { kind: "user", userId: USER },
      ]),
      access(),
    );
    expect(admission.read).toBe(true);
    expect(admission.aggregateOnly).toBe(false);
  });

  test("read admission does not imply write", () => {
    const admission = computeViewAdmission(stored({ columns: [P_STATUS] }, [{ kind: "project_role", minRole: "viewer" }]), access());
    expect(admission.read).toBe(true);
    expect(admission.write).toBe(false);
    expect(admission.writeColumns).toEqual([]);
  });

  test("writers get write.columns within the projection, minus system columns and preset keys", () => {
    const admission = computeViewAdmission(
      stored({
        principals: [{ kind: "project_role", minRole: "viewer" }],
        columns: [P_STATUS, P_NAME, P_OWNER, "created_time", "body"],
        set: { [P_NAME]: "x" },
        create: true,
      }),
      access(),
    );
    expect(admission.write).toBe(true);
    expect(admission.writeColumns).toEqual([P_STATUS, "body"]);
    expect(admission.create).toBe(true);
    expect(admission.archive).toBe(false);
    expect(admission.maySupplySetKeys).toBe(false);
  });
});
