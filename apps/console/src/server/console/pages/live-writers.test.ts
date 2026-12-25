import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// `console/pages/live-views` CHECKS: a writer that changes what a Page sees, or who may see it, does not appear without
// its live notice. The lists below are the SPEC's lists; a test failing here means a new writer (or a new statement in a
// listed one) needs the notice and a line in the SPEC, not that the count is wrong.

const SRC = join(import.meta.dir, "../../..");

function sources(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...sources(path));
    else if (/\.tsx?$/.test(entry.name) && !/\.(test|db\.test|generated)\.tsx?$/.test(entry.name)) found.push(path);
  }
  return found;
}

const files = sources(SRC).map((path) => ({ path: relative(SRC, path), text: readFileSync(path, "utf8") }));

// `server/admin/organizations.ts` belongs to the platform module, which the open distribution deletes: its entries are
// expected only where the file exists, and its own revocation is proved in `admin/organizations-live-revoke.db.test.ts`.
const PLATFORM_FILE = "server/admin/organizations.ts";
function expectedFor(expected: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(expected).filter(([path]) => path !== PLATFORM_FILE || existsSync(join(SRC, PLATFORM_FILE))));
}

/** Occurrences per file of `pattern` (a RegExp with the `g` flag), only files that have any. */
function count(pattern: RegExp): Record<string, number> {
  const result: Record<string, number> = {};
  for (const file of files) {
    const hits = file.text.match(pattern)?.length ?? 0;
    if (hits) result[file.path] = hits;
  }
  return result;
}

describe("live notices: every writer is listed", () => {
  test("only these files write base rows, with this many statements", () => {
    const writes = count(/UPDATE base_rows|insert\(schema\.baseRows\)|update\(schema\.baseRows\)|delete\(schema\.baseRows\)/g);
    expect(writes).toEqual({
      // create (one insert), update, agent fill/rerun (`writeAgentValue`), archive/restore (one update), purge (one delete)
      "server/console/bases/row-writes.ts": 5,
      // the migration of rows when a property changes type or `required` (the seventh row writer, raw SQL)
      "server/console/bases/properties.ts": 1,
    });
  });

  test("each of them posts a notice after its transaction: six row writers and four property writers", () => {
    expect(count(/publishBaseChanged\(/g)).toEqual({
      // `publishBaseChanged` import is not a call; the calls are create, update, fill, rerun, lifecycle, purge
      "server/console/bases/row-writes.ts": 6,
      // create, update (with the row migration), delete, restore
      "server/console/bases/properties.ts": 4,
      // the definition itself
      "server/console/pages/live-events.ts": 1,
    });
    // A view edit or archive tells the sockets of that view.
    expect(count(/publishViewChanged\(/g)).toEqual({
      "server/console/bases/views.ts": 2,
      "server/console/pages/live-events.ts": 1,
    });
  });

  test("only these files take access away from a person, and each revokes their Pages sessions with it", () => {
    const removals = count(/\.update\(schema\.(organizationMemberships|projectMemberships)\)/g);
    expect(removals).toEqual(expectedFor({
      "server/console/members.ts": 1,
      "server/admin/organizations.ts": 1,
      // removal, and the role change of `upsertProjectMember`, which writes only over the membership it read
      "server/console/project-members.ts": 2,
      // Moving a project to another organization only remaps role ids; the project's pages sessions stop at the site (the
      // move changes `organization_id`), and a socket opened before it ends at the session's fixed expiry. Not covered here.
      "server/admin/projects.ts": 1,
    }));
    // Removal and role change, in the three places the SPEC lists (organization and project members, platform admin).
    expect(count(/revokePagesSessionsForUser\(/g)).toEqual(expectedFor({
      "server/console/members.ts": 2,
      // member upsert, member removal and the owner ensure of `createAdminOrganization`
      "server/admin/organizations.ts": 3,
      "server/console/project-members.ts": 2,
      "server/console/pages/live-revoke.ts": 1,
    }));
    expect(count(/publishUserRevoked\(/g)).toEqual(expectedFor({
      "server/console/members.ts": 2,
      "server/admin/organizations.ts": 3,
      "server/console/project-members.ts": 2,
      "server/console/pages/live-events.ts": 1,
    }));
  });

  test("each function that takes access away or rewrites a role revokes and tells, by name", () => {
    const body = (file: string, name: string): string | null => {
      const text = files.find((entry) => entry.path === file)?.text;
      if (text === undefined) return null;
      const start = text.indexOf(`export async function ${name}(`);
      expect(start).toBeGreaterThanOrEqual(0);
      const next = text.indexOf("\nexport ", start + 1);
      return text.slice(start, next === -1 ? undefined : next);
    };
    const functions: Array<[string, string]> = [
      ["server/console/members.ts", "upsertConsoleOrganizationMember"],
      ["server/console/members.ts", "removeConsoleOrganizationMember"],
      ["server/console/project-members.ts", "upsertProjectMember"],
      ["server/console/project-members.ts", "removeProjectMember"],
      [PLATFORM_FILE, "upsertAdminOrganizationMembership"],
      [PLATFORM_FILE, "removeAdminOrganizationMembership"],
      // `createAdminOrganization` makes an active member of an existing organization its owner
      [PLATFORM_FILE, "createAdminOrganization"],
    ];
    for (const [file, name] of functions) {
      const text = body(file, name);
      if (text === null) continue;
      expect(text, `${name} revokes the person's Pages sessions`).toContain("revokePagesSessionsForUser(");
      expect(text, `${name} tells the Worker after the commit`).toContain("publishUserRevoked(");
    }
  });

  test("a role can be rewritten by an upsert in only these files; the ones outside the list do not change the role of an active member", () => {
    // `members` is how `server/console/teams.ts` names `schema.projectMemberships`.
    const upserts = count(/onConflictDoUpdate\(\{\s*target: \[(?:schema\.(?:organizationMemberships|projectMemberships)|members)\./g);
    expect(upserts).toEqual(expectedFor({
      "server/console/members.ts": 1,
      "server/admin/organizations.ts": 2,
      // `upsertProjectMember` changes a role with a conditional update (counted with the removals above), not an upsert.
      // Accepting an invite returns early for an active member (`alreadyMember`); a new or invited member has no live session.
      "server/console/access/invites.ts": 1,
      // The sign-in upsert never writes the role (`set: { status, updatedAt }`).
      "server/console/workspace.ts": 1,
      // A team link adds people; on a membership that exists it writes only when that membership is not active.
      "server/console/teams.ts": 1,
    }));
    const team = files.find((entry) => entry.path === "server/console/teams.ts")!.text;
    const batch = team.slice(team.indexOf("onConflictDoUpdate({"), team.indexOf("}).returning()", team.indexOf("onConflictDoUpdate({")));
    expect(batch, "the team link never rewrites the role of an active member").toContain('setWhere: ne(members.status, "active")');
  });
});
