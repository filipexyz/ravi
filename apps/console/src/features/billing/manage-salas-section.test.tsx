import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { previewSalas, type SalasPreview, type SalasScope } from "@/server/admin/entitlements-salas";
import { testRole } from "@/server/console/authorization/test-helpers";

import { ManageSalasSection } from "./manage-salas-section";

const id = "10000000-0000-4000-8000-000000000001";
const scope: SalasScope = {
  organization: { id, name: "Synthetic", slug: "synthetic", status: "active" },
  roles: [testRole("owner", "organization", id)],
  eligibleMembers: 1,
  entitlement: null,
};

// The screen is fed by the real policy, so what it says can never drift from what the server decides.
const preview = (candidate: SalasScope) => previewSalas(candidate, "operator");

function show(data: SalasPreview) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["manage", "salas", id], data);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}><ManageSalasSection organizationId={id} /></QueryClientProvider>,
  );
}

const isDisabled = (tag: string) => /\sdisabled(=""|\s|>)/.test(tag);
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const button = (html: string) => html.match(/<button[^>]*>/)?.[0] ?? "";

describe("Salas in Manage → Clients", () => {
  const owned = { id: "t", key: "console.salas", valueJson: { enabled: true }, source: "manage_salas", startsAt: null, endsAt: null, updatedAt: new Date(0) };

  test("an active client that is off shows Off and an enabled activation review", () => {
    const html = show(preview(scope));
    const plain = text(html);
    expect(plain).toContain("Organization Off");
    expect(plain).toContain("Review activation");
    expect(isDisabled(button(html))).toBe(false);
    expect(button(html)).not.toContain("aria-describedby");
    expect(plain).not.toMatch(/Held for|approved test client|publication check/i);
  });

  test("the card stays minimal: state, privacy controls and a collapsed explanation of access", () => {
    const html = show(preview(scope));
    const plain = text(html);
    expect(plain).toContain("Privacy controls In this release");
    expect(plain).not.toContain("Privacy controls Met");
    expect(html).toMatch(/<details[^>]*>\s*<summary[^>]*>How access works<\/summary>/);
    expect(html).not.toMatch(/<details[^>]*open/);
    expect(plain).toContain("Create rooms: owner (1 active member holds it).");
    expect(plain).not.toContain("project access");
    expect(plain).toContain("Join: anyone signed in who can read the project.");
    expect(plain).toContain("Host or end: only the room owner.");
    // No disclaimer paragraphs on the card.
    expect(plain).not.toMatch(/doesn’t prove|does not show|is projected|isn’t a live check/i);
  });

  test("an enabled client with this page's record can be revoked", () => {
    const html = show(preview({ ...scope, entitlement: owned }));
    expect(text(html)).toContain("Organization Enabled");
    expect(text(html)).toContain("Review revocation");
    expect(isDisabled(button(html))).toBe(false);
  });

  test("holds keep their own explanation and a disabled control that points at it", () => {
    for (const [candidate, sentence, label] of [
      [{ ...scope, entitlement: { ...owned, source: "manual" } }, "Managed by another source or a schedule, so it can’t be changed here.", "Review revocation"],
      [{ ...scope, entitlement: { ...owned, endsAt: new Date(8.64e15) } }, "Managed by another source or a schedule, so it can’t be changed here.", "Review revocation"],
      [{ ...scope, organization: { ...scope.organization, status: "suspended" } }, "Salas can only be enabled for an active client.", "Review activation"],
    ] as const) {
      const html = show(preview(candidate));
      const tag = button(html);
      expect(text(html)).toContain(label);
      expect(isDisabled(tag)).toBe(true);
      const target = tag.match(/aria-describedby="([^"]+)"/)?.[1];
      expect(html.match(new RegExp(`id="${target}"[^>]*>([^<]*)<`))?.[1]).toBe(sentence);
    }
  });
});
