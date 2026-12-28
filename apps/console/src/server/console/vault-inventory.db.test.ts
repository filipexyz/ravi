import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { inArray } from "drizzle-orm";

import { CliApiError } from "@/server/cli/errors";
import { db, schema } from "@/server/db";

import { uploadCloudSyncEvents, type DataPlaneWorkspace } from "./data-plane";
import {
  VAULT_INVENTORY_DOMAIN,
  VAULT_INVENTORY_EVENT_TYPE,
  VAULT_INVENTORY_ROWS_PER_INSTALLATION,
  VAULT_INVENTORY_SCHEMA,
  listVaultInventories,
} from "./vault-inventory";
import { testRole } from "@/server/console/authorization/test-helpers";

// Runs only with VAULT_TEST_DATABASE_URL (and DATABASE_URL) pointing at a
// migrated Console database; creates and deletes its own fixtures.
const url = process.env.VAULT_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const orgA = randomUUID();
const orgB = randomUUID();
const installA = randomUUID();
const installA2 = randomUUID();
const installB = randomUUID();

function inventoryPage(snapshotId: string, connection: string) {
  return {
    schema: VAULT_INVENTORY_SCHEMA,
    snapshotId,
    page: 1,
    pages: 1,
    generatedAt: 1_800_000_000_000,
    degraded: false,
    degradedReasons: [],
    total: 1,
    items: [
      {
        id: `slack:${connection}`,
        provider: "slack",
        connection,
        label: null,
        backend: "vault",
        secretRefAlias: `vault:slack:${connection}`,
        status: "active",
        scopes: [],
        owner: null,
        purpose: null,
        createdAt: 1,
        updatedAt: 2,
        rotatedAt: null,
        expiresAt: null,
        disabledAt: null,
        lastUsedAt: null,
        storage: null,
      },
    ],
    audit: [],
  };
}

let counter = 0;
async function insertEvent(input: {
  organizationId: string;
  installationId: string;
  payload: Record<string, unknown>;
  domain?: string;
  eventType?: string;
}) {
  counter += 1;
  await db.insert(schema.cloudSyncEvents).values({
    organizationId: input.organizationId,
    originInstallationId: input.installationId,
    sourceId: input.installationId,
    sourceEventId: `vault-test-${suffix}-${counter}`,
    domain: input.domain ?? VAULT_INVENTORY_DOMAIN,
    eventType: input.eventType ?? VAULT_INVENTORY_EVENT_TYPE,
    entityType: "credential_inventory",
    entityId: "installation",
    idempotencyKey: `vault-test-${suffix}-${counter}`,
    requestHash: `hash-${counter}`,
    payloadJson: input.payload,
    occurredAt: new Date(1_800_000_000_000 + counter),
  });
}

const names = (inventories: Awaited<ReturnType<typeof listVaultInventories>>) =>
  inventories.map((inventory) => [inventory.installationName, inventory.items.map((item) => item.connection)]);

describeDb("vault inventory read model against the database", () => {
  beforeAll(async () => {
    await db.insert(schema.organizations).values([
      { id: orgA, name: "Vault A", slug: `vault-a-${suffix}` },
      { id: orgB, name: "Vault B", slug: `vault-b-${suffix}` },
    ]);
    await db.insert(schema.localInstallations).values([
      { id: installA, organizationId: orgA, name: "A laptop" },
      { id: installA2, organizationId: orgA, name: "A server" },
      { id: installB, organizationId: orgB, name: "B laptop" },
    ]);
  });

  afterAll(async () => {
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, [orgA, orgB]));
  });

  test("each organization sees only its own installations' inventories, with its own names", async () => {
    await insertEvent({ organizationId: orgA, installationId: installA, payload: inventoryPage("a1", "a-conn") });
    await insertEvent({ organizationId: orgB, installationId: installB, payload: inventoryPage("b1", "b-conn") });

    expect(names(await listVaultInventories(orgA))).toEqual([["A laptop", ["a-conn"]]]);
    expect(names(await listVaultInventories(orgB))).toEqual([["B laptop", ["b-conn"]]]);
  });

  test("rows of another domain or event type never show", async () => {
    await insertEvent({ organizationId: orgB, installationId: installB, payload: inventoryPage("b2", "other-domain"), domain: "crm" });
    await insertEvent({
      organizationId: orgB,
      installationId: installB,
      payload: inventoryPage("b3", "other-type"),
      eventType: "credentials.other",
    });
    expect(names(await listVaultInventories(orgB))).toEqual([["B laptop", ["b-conn"]]]);
  });

  test("a row whose installation belongs to another organization never shows, in either organization", async () => {
    // The foreign key of origin_installation_id does not bind the organization.
    await insertEvent({ organizationId: orgA, installationId: installB, payload: inventoryPage("cross1", "cross-a") });
    await insertEvent({ organizationId: orgB, installationId: installA, payload: inventoryPage("cross2", "cross-b") });
    expect(names(await listVaultInventories(orgA))).toEqual([["A laptop", ["a-conn"]]]);
    expect(names(await listVaultInventories(orgB))).toEqual([["B laptop", ["b-conn"]]]);
  });

  test("junk rows and a busy installation never push another installation's snapshot out of view", async () => {
    await insertEvent({ organizationId: orgA, installationId: installA2, payload: inventoryPage("s1", "server-conn") });
    // More rows than the window, newer than every real snapshot: junk payloads from installation A.
    for (let i = 0; i <= VAULT_INVENTORY_ROWS_PER_INSTALLATION; i += 1) {
      await insertEvent({ organizationId: orgA, installationId: installA, payload: { junk: i } });
    }
    expect(names(await listVaultInventories(orgA))).toEqual([
      ["A server", ["server-conn"]],
      ["A laptop", ["a-conn"]],
    ]);
  });

  test("the sync upload of the credentials domain: owner and admin are accepted, a viewer is refused", async () => {
    const workspace = (role: string) =>
      ({
        user: { id: randomUUID() },
        organization: { id: orgA },
        membership: { role: testRole(role) },
        localInstallation: { id: installA, name: "A laptop", capabilitiesJson: [] },
      }) as unknown as DataPlaneWorkspace;
    const body = (eventId: string) => ({
      events: [
        {
          eventId,
          domain: VAULT_INVENTORY_DOMAIN,
          eventType: VAULT_INVENTORY_EVENT_TYPE,
          entityType: "credential_inventory",
          entityId: "installation",
          idempotencyKey: eventId,
          payload: inventoryPage(eventId, "uploaded"),
          occurredAt: "2026-11-24T13:00:00.000Z",
        },
      ],
    });
    for (const role of ["owner", "admin"]) {
      const result = await uploadCloudSyncEvents({ body: body(`up-${role}-${suffix}`), requestId: "r", workspace: workspace(role) });
      expect({ role, accepted: result.accepted }).toEqual({ role, accepted: 1 });
    }
    const error = await uploadCloudSyncEvents({ body: body(`up-viewer-${suffix}`), requestId: "r", workspace: workspace("viewer") }).catch(
      (caught: unknown) => caught,
    );
    expect(error instanceof CliApiError ? error.status : error).toBe(403);

    // A viewer's mixed batch: the other domain is stored, the inventory is refused and never stored.
    const crm = { ...body(`up-crm-${suffix}`).events[0]!, domain: "crm", eventType: "crm.note", payload: { note: "kept" } };
    const credentials = body(`up-viewer-mixed-${suffix}`).events[0]!;
    const mixed = await uploadCloudSyncEvents({ body: { events: [crm, credentials] }, requestId: "r", workspace: workspace("viewer") });
    expect(mixed.events.map((entry) => [entry.eventId, entry.accepted, entry.error ?? null])).toEqual([
      [crm.eventId, true, null],
      [credentials.eventId, false, "sync_domain_forbidden"],
    ]);
    const stored = await db
      .select({ id: schema.cloudSyncEvents.sourceEventId })
      .from(schema.cloudSyncEvents)
      .where(inArray(schema.cloudSyncEvents.sourceEventId, [crm.eventId, credentials.eventId]));
    expect(stored.map((entry) => entry.id)).toEqual([crm.eventId]);
  });
});
