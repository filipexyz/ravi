import { describe, expect, test } from "bun:test";

import { CLI_ACTOR_CONTACT_HEADER, resolveCliActor, type CliActorDeps } from "@/server/cli/actor";
import type { CliApiError } from "@/server/cli/errors";
import type { CliAuthRecords } from "@/server/cli/state";

import { CLOUD_AGENTS_CLI_ACTOR_OPTIONS } from "./cli";
import { testRole } from "@/server/console/authorization/test-helpers";

// The person of the turn on `/api/cli/cloud-agents/...`: an unlinked contact
// never reads (or writes) as the operator; the route passes these options to
// `authenticateCliRequest`.
describe("delegated contacts on the cloud agents CLI route", () => {
  const NOW = new Date("2026-10-20T12:00:00.000Z");
  const records = {
    user: { id: "user-owner", primaryEmail: "owner@ravi.test", displayName: "Owner", avatarUrl: null, status: "active" },
    organization: { id: "org-1", slug: "ravi", name: "Ravi", status: "active" },
    membership: { id: "membership-owner", role: testRole("owner"), status: "active" },
    localInstallation: { id: "installation-1", name: "Mac", hostname: null, platform: null, raviVersion: null, status: "active", lastSeenAt: NOW },
    cliSession: { id: "session-1", status: "active", expiresAt: NOW, lastUsedAt: null },
    scopes: ["console.projects.read", "console.projects.link"],
  } as unknown as CliAuthRecords;

  const denied: string[] = [];
  const unlinked: CliActorDeps = {
    findBinding: async () => null,
    findMember: async () => null,
    audit: async (values) => {
      denied.push(String(values.action));
    },
  };
  const linked: CliActorDeps = {
    findBinding: async () => ({ id: "binding-ana", consoleUserId: "user-ana", linkedBy: "user-ana" }),
    findMember: async () => ({
      user: { id: "user-ana", primaryEmail: "ana@ravi.test", displayName: "Ana", avatarUrl: null, status: "active" },
      membership: { id: "membership-ana", role: testRole("developer"), status: "active" },
    }),
    audit: async () => {},
  };
  const unapproved: CliActorDeps = { ...linked, findBinding: async () => ({ id: "binding-x", consoleUserId: "user-ana", linkedBy: "user-owner" }) };

  async function resolve(method: string, path: string, contact: string | null = "c_bob", deps = unlinked) {
    const headers: Record<string, string> = contact ? { [CLI_ACTOR_CONTACT_HEADER]: contact } : {};
    const request = new Request(`https://console.ravi.bot/api/cli/cloud-agents/${path}`, { method, headers });
    try {
      const actor = await resolveCliActor(records, request, "req-1", deps, CLOUD_AGENTS_CLI_ACTOR_OPTIONS);
      return { ok: true as const, userId: actor.user.id, role: actor.membership.role.key };
    } catch (error) {
      return { ok: false as const, code: (error as CliApiError).code };
    }
  }

  test("an unlinked contact's reads and writes are refused with ACTOR_NOT_LINKED, and the denial is audited", async () => {
    denied.length = 0;
    for (const [method, path] of [
      ["GET", "runs?project=p"],
      ["GET", "runs/r-1"],
      ["GET", "runs/r-1/events"],
      ["GET", "runs/r-1/outputs/o-1"],
      ["GET", "agents?project=p"],
      ["GET", "credential/webhook"],
      ["POST", "runs"],
      ["POST", "runs/r-1/approvals/a-1"],
    ] as const) {
      expect(await resolve(method, path)).toEqual({ ok: false, code: "ACTOR_NOT_LINKED" });
    }
    expect(denied).toHaveLength(8);
    expect(new Set(denied)).toEqual(new Set(["cli.actor.denied"]));
    // A binding the person did not approve is refused the same way.
    expect(await resolve("GET", "runs/r-1", "c_ana", unapproved)).toEqual({ ok: false, code: "ACTOR_NOT_LINKED" });
  });

  test("a linked member reads as themselves at the lesser role; the operator's own turn reads as the operator", async () => {
    expect(await resolve("GET", "runs/r-1", "c_ana", linked)).toEqual({ ok: true, userId: "user-ana", role: "developer" });
    expect(await resolve("POST", "runs", "c_ana", linked)).toEqual({ ok: true, userId: "user-ana", role: "developer" });
    expect(await resolve("GET", "runs?project=p", null)).toEqual({ ok: true, userId: "user-owner", role: "owner" });
  });
});
