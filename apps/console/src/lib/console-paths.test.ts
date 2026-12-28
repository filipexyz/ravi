import { describe, expect, test } from "bun:test";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import {
  CONSOLE_TOP_LEVEL_SEGMENTS,
  isReservedOrgSegment,
  organizationBehindReservedSegment,
  resolveFormerOrganization,
  isOrgScopedAppPath,
  orgFromPath,
  orgPath,
  orgSegment,
  parseOrgPath,
} from "./console-paths";

describe("console paths", () => {
  test("app paths become URLs of the organization", () => {
    expect(orgPath("acme", "/projects")).toBe("/acme");
    expect(orgPath("acme", "/projects?githubSetup=invalid_state")).toBe("/acme?githubSetup=invalid_state");
    expect(orgPath("acme", "/projects/new")).toBe("/acme/projects/new");
    expect(orgPath("acme", "/org/members")).toBe("/acme/members");
    expect(orgPath("acme", "/org/library/org/rounds/proposals/1?kind=agent")).toBe(
      "/acme/library/org/rounds/proposals/1?kind=agent",
    );
    expect(orgPath("acme", "/p/123/pages?page=r1#top")).toBe("/acme/p/123/pages?page=r1#top");
    expect(orgPath("acme", "/p/123/meetings/m1?t=83.4")).toBe("/acme/p/123/meetings/m1?t=83.4");
  });

  test("paths outside an organization stay as they are", () => {
    for (const path of ["/org", "/org?select=denied", "/bugs/1", "/connectors", "/link", "/logout", "https://docs.plataforma.example.test"]) {
      expect(orgPath("acme", path)).toBe(path);
    }
  });

  test("organization URLs are not prefixed twice", () => {
    for (const url of ["/acme", "/acme/members", "/acme/p/123/pages", "/other/p/1"]) {
      expect(orgPath("acme", url)).toBe(url);
    }
  });

  test("URLs read back into the organization and the app path", () => {
    expect(parseOrgPath("/acme")).toEqual({ org: "acme", path: "/projects" });
    expect(parseOrgPath("/acme?x=1")).toEqual({ org: "acme", path: "/projects?x=1" });
    expect(parseOrgPath("/acme/projects/new")).toEqual({ org: "acme", path: "/projects/new" });
    expect(parseOrgPath("/acme/members")).toEqual({ org: "acme", path: "/org/members" });
    expect(parseOrgPath("/acme/p/1/settings/activity")).toEqual({ org: "acme", path: "/p/1/settings/activity" });
    expect(parseOrgPath("/p/1/pages")).toEqual({ org: null, path: "/p/1/pages" });
    expect(parseOrgPath("/bugs/1")).toEqual({ org: null, path: "/bugs/1" });
    expect(parseOrgPath("/")).toEqual({ org: null, path: "/" });
    expect(orgFromPath("/acme/library")).toBe("acme");
  });

  test("every app path survives the round trip", () => {
    for (const path of ["/projects", "/projects/new", "/org/settings", "/org/library/directory", "/p/1", "/p/1/bases/tasks/schema"]) {
      expect(parseOrgPath(orgPath("acme", path))).toEqual({ org: "acme", path });
      expect(isOrgScopedAppPath(path)).toBe(true);
    }
    expect(isOrgScopedAppPath("/org")).toBe(false);
    expect(isOrgScopedAppPath("/bugs")).toBe(false);
  });

  test("an organization whose slug is a Console path is addressed by id", () => {
    expect(orgSegment({ id: "0b5c", slug: "acme" })).toBe("acme");
    expect(orgSegment({ id: "0b5c", slug: "connectors" })).toBe("0b5c");
    expect(orgSegment({ id: "0b5c", slug: "bugs" })).toBe("0b5c");
    // The one-time credential page lives at /credential/<token>.
    expect(orgSegment({ id: "0b5c", slug: "credential" })).toBe("0b5c");
    expect(parseOrgPath("/credential/abc123")).toEqual({ org: null, path: "/credential/abc123" });
    expect(orgSegment({ id: "0b5c" })).toBe("0b5c");
  });

  test("every first segment the app serves is reserved from organizations", () => {
    const appDir = join(import.meta.dir, "..", "app");
    const served = new Set<string>();
    const collect = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        if (!statSync(join(dir, entry)).isDirectory()) continue;
        if (entry.startsWith("(") && entry.endsWith(")")) collect(join(dir, entry));
        else if (!entry.startsWith("[") && !entry.startsWith("_")) served.add(entry);
      }
    };
    collect(appDir);
    expect([...served].filter((segment) => !CONSOLE_TOP_LEVEL_SEGMENTS.has(segment))).toEqual([]);
  });

  test("a link from before a slug was reserved resolves to the reader's own organization by id", () => {
    // Two synthetic organizations of one reader: A was slugged `credential` before the reservation.
    const a = { id: "org-a-id", slug: "credential" };
    const b = { id: "org-b-id", slug: "acme" };
    expect(isReservedOrgSegment("credential")).toBe(true);
    expect(isReservedOrgSegment("acme")).toBe(false);
    // The saved /credential/projects/new and a new link both land on A's id, never on B or on the slug.
    expect(organizationBehindReservedSegment("credential", [b, a])).toBe(a);
    expect(orgSegment(a)).toBe("org-a-id");
    expect(orgPath(orgSegment(a), "/projects/new")).toBe("/org-a-id/projects/new");
    // Someone else's organization is not the reader's: nothing resolves and the layout refuses.
    expect(organizationBehindReservedSegment("credential", [b])).toBeNull();
    // Only reserved segments are resolved this way; an ordinary slug is read as before.
    expect(organizationBehindReservedSegment("acme", [b])).toBeNull();
    // Ambiguity is refused, not guessed.
    expect(organizationBehindReservedSegment("credential", [a, { id: "org-c-id", slug: "credential" }])).toBeNull();
  });

  describe("a link under a reserved segment after the organization was renamed away from it", () => {
    const row = (id: string, slug: string) => ({ organization: { id, slug } });
    const b = row("org-b-id", "other");
    // Organization A was slugged `credential`, then renamed to `acme`; the audit history knows it.
    const renamedA = row("org-a-id", "acme");
    const history = async (memberships: { organization: { id: string; slug: string } }[], previous: string) =>
      previous === "credential" &&
      memberships.some((m) => m.organization.id === renamedA.organization.id) &&
      !memberships.some((m) => m.organization.slug === previous)
        ? renamedA.organization
        : null;

    test("still opens the organization that has the segment as its slug, by id", async () => {
      const a = row("org-a-id", "credential");
      expect(await resolveFormerOrganization("credential", [b, a], history)).toEqual(a.organization);
    });

    test("follows the rename history when no organization has the slug any more", async () => {
      expect(await resolveFormerOrganization("credential", [b, renamedA], history)).toEqual(renamedA.organization);
    });

    test("resolves nothing for a reader who has neither, and uses the history for an ordinary segment", async () => {
      expect(await resolveFormerOrganization("credential", [b], history)).toBeNull();
      const seen: string[] = [];
      const found = await resolveFormerOrganization("old-name", [b, renamedA], async (_memberships, previous) => {
        seen.push(previous);
        return renamedA.organization;
      });
      expect(found).toEqual(renamedA.organization);
      expect(seen).toEqual(["old-name"]);
    });
  });
});
