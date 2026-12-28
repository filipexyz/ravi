import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { eq, inArray, sql } from "drizzle-orm";
import postgres from "postgres";

import { db, schema } from "@/server/db";

import {
  createOAuthClient,
  findClientByClientId,
  findClientById,
  findMetadataClient,
  upsertMetadataClient,
  type BridgeRecord,
  type McpDb,
} from "../../../workers/mcp/src/db";

import { mcpRedirectUriAllowed, verifiedBridgeIssuer } from "./oauth-clients";
import { createBridge, rotateBridgeUrl } from "./write";

// Client metadata document clients against a migrated Console database (0074): the Worker's statements store one row per
// bridge and URL, refresh it in place, never overwrite a dynamic registration, and the lookup for dynamic registration
// never returns a metadata document client. The Console's issuer check reads the bridge's real token hashes, through a
// rotation. Runs only with CORE_TEST_DATABASE_URL (and DATABASE_URL) pointing at that database; creates its own
// organization, user, project and bridges, and deletes them afterwards.
// See `.ravi/specs/console/mcp-bridges/CHECKS.md` (Client metadata documents and issuer).
const url = process.env.CORE_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const orgId = randomUUID();
const projectId = randomUUID();
const userId = randomUUID();
const CLIENT_ID = `https://app-${suffix}.example.com/oauth/client.json`;
const BASE = "https://mcp.test.invalid";

let workerDb: McpDb;
const bridges: { record: BridgeRecord; token: string }[] = [];

async function newBridge() {
  const created = await createBridge({
    organizationId: orgId,
    projectId,
    createdByUserId: userId,
    name: `CIMD ${randomUUID().slice(0, 6)}`,
    baseUrl: BASE,
  });
  const record: BridgeRecord = {
    id: created.bridge.id,
    organizationId: orgId,
    projectId,
    name: created.bridge.name,
    status: "active",
    allowedCapabilityClassesJson: ["read"],
    rateLimitOverridesJson: null,
    cachedToolsJson: null,
    expiresAt: null,
  };
  bridges.push({ record, token: created.bridgeToken });
  return { record, token: created.bridgeToken };
}

const metadata = (clientName: string, redirectUris = ["http://127.0.0.1/callback"]) => ({
  clientId: CLIENT_ID,
  clientName,
  softwareId: null,
  softwareVersion: null,
  redirectUris,
});

describeDb("MCP OAuth client metadata documents (database)", () => {
  beforeAll(async () => {
    workerDb = { sql: postgres(url!, { max: 2, onnotice: () => {} }), close: async () => {} };
    await db.insert(schema.users).values({ id: userId, primaryEmail: `cimd-${suffix}@example.test`, displayName: "cimd" });
    await db.insert(schema.organizations).values({ id: orgId, slug: `cimd-${suffix}`, name: "CIMD test" });
    await db.insert(schema.projects).values({ id: projectId, organizationId: orgId, slug: `cimd-p-${suffix}`, name: "CIMD project" });
  });

  afterAll(async () => {
    await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}::uuid`);
    await db.delete(schema.users).where(inArray(schema.users.id, [userId]));
    await workerDb.sql.end({ timeout: 5 });
  });

  test("one URL on two bridges gives two rows; a later read refreshes the same row", async () => {
    const first = await newBridge();
    const second = await newBridge();

    const a = await upsertMetadataClient({ db: workerDb, bridge: first.record, ...metadata("Example App") });
    const b = await upsertMetadataClient({ db: workerDb, bridge: second.record, ...metadata("Example App") });
    expect(a).toMatchObject({ bridgeId: first.record.id, clientId: CLIENT_ID, registrationKind: "cimd", tokenEndpointAuthMethod: "none" });
    expect(b).toMatchObject({ bridgeId: second.record.id, clientId: CLIENT_ID, registrationKind: "cimd" });
    expect(a!.id).not.toBe(b!.id);
    expect(a!.metadataFetchedAt).toBeInstanceOf(Date);
    expect(a!.clientSecretHash).toBeNull();

    const refreshed = await upsertMetadataClient({
      db: workerDb,
      bridge: first.record,
      ...metadata("Example App 2", ["http://127.0.0.1/callback", "http://localhost/callback"]),
    });
    expect(refreshed!.id).toBe(a!.id);
    expect(refreshed!.clientName).toBe("Example App 2");
    expect(refreshed!.redirectUrisJson).toEqual(["http://127.0.0.1/callback", "http://localhost/callback"]);
    expect(refreshed!.metadataFetchedAt!.getTime()).toBeGreaterThanOrEqual(a!.metadataFetchedAt!.getTime());

    const rows = await db.select().from(schema.mcpOAuthClients).where(eq(schema.mcpOAuthClients.clientId, CLIENT_ID));
    expect(rows).toHaveLength(2);

    expect((await findMetadataClient(workerDb, first.record.id, CLIENT_ID))?.id).toBe(a!.id);
    expect((await findMetadataClient(workerDb, second.record.id, CLIENT_ID))?.id).toBe(b!.id);
    expect((await findClientById(workerDb, b!.id))?.registrationKind).toBe("cimd");
    // The dynamic registration lookup never returns a metadata document client.
    expect(await findClientByClientId(workerDb, CLIENT_ID)).toBeNull();

    // The Console's redirect rule reads the stored row as the consent page and approve route do.
    const [stored] = await db.select().from(schema.mcpOAuthClients).where(eq(schema.mcpOAuthClients.id, a!.id));
    expect(mcpRedirectUriAllowed(stored!, "http://localhost:43123/callback")).toBe(true);
    expect(mcpRedirectUriAllowed(stored!, "http://localhost:43123/elsewhere")).toBe(false);
  });

  test("a dynamically registered row keeps its kind and is never overwritten by a document", async () => {
    const bridge = await newBridge();
    const dcrId = `mcp_client_${suffix}`;
    await createOAuthClient({
      db: workerDb,
      bridge: bridge.record,
      clientId: dcrId,
      clientSecretHash: null,
      clientName: "Registered",
      redirectUris: ["http://127.0.0.1/callback"],
      grantTypes: ["authorization_code", "refresh_token"],
      tokenEndpointAuthMethod: "none",
    });
    const found = await findClientByClientId(workerDb, dcrId);
    expect(found).toMatchObject({ clientId: dcrId, registrationKind: "dcr", metadataFetchedAt: null });
    expect(mcpRedirectUriAllowed(found!, "http://127.0.0.1:5000/callback")).toBe(false);

    // A row of the same bridge and id from dynamic registration (Ravi never mints such an id; the guard holds anyway).
    await createOAuthClient({
      db: workerDb,
      bridge: bridge.record,
      clientId: CLIENT_ID,
      clientSecretHash: null,
      clientName: "Registered with a URL id",
      redirectUris: ["https://app.example.com/callback"],
      grantTypes: ["authorization_code", "refresh_token"],
      tokenEndpointAuthMethod: "none",
    });
    expect(await upsertMetadataClient({ db: workerDb, bridge: bridge.record, ...metadata("Takeover") })).toBeNull();
    const [kept] = await db
      .select()
      .from(schema.mcpOAuthClients)
      .where(sql`${schema.mcpOAuthClients.bridgeId} = ${bridge.record.id} AND ${schema.mcpOAuthClients.clientId} = ${CLIENT_ID}`);
    expect(kept).toMatchObject({ registrationKind: "dcr", clientName: "Registered with a URL id" });
    expect(await findMetadataClient(workerDb, bridge.record.id, CLIENT_ID)).toBeNull();
  });

  test("the issuer check follows the bridge's real token hashes through a rotation", async () => {
    const bridge = await newBridge();
    const read = async () => {
      const [row] = await db.select().from(schema.mcpBridges).where(eq(schema.mcpBridges.id, bridge.record.id));
      return row!;
    };
    expect(verifiedBridgeIssuer({ iss: `${BASE}/${bridge.token}`, bridge: await read(), baseUrl: BASE })).toBe(`${BASE}/${bridge.token}`);

    const overlapped = await rotateBridgeUrl({ organizationId: orgId, bridgeId: bridge.record.id, overlapPrevious: true, baseUrl: BASE });
    const afterOverlap = await read();
    expect(verifiedBridgeIssuer({ iss: `${BASE}/${overlapped!.bridgeToken}`, bridge: afterOverlap, baseUrl: BASE })).not.toBeNull();
    expect(verifiedBridgeIssuer({ iss: `${BASE}/${bridge.token}`, bridge: afterOverlap, baseUrl: BASE })).not.toBeNull();

    const replaced = await rotateBridgeUrl({ organizationId: orgId, bridgeId: bridge.record.id, overlapPrevious: false, baseUrl: BASE });
    const afterReplace = await read();
    expect(verifiedBridgeIssuer({ iss: `${BASE}/${replaced!.bridgeToken}`, bridge: afterReplace, baseUrl: BASE })).not.toBeNull();
    expect(verifiedBridgeIssuer({ iss: `${BASE}/${bridge.token}`, bridge: afterReplace, baseUrl: BASE })).toBeNull();
    expect(verifiedBridgeIssuer({ iss: `${BASE}/${overlapped!.bridgeToken}`, bridge: afterReplace, baseUrl: BASE })).toBeNull();
    // Another bridge's token is not this bridge's issuer.
    const other = await newBridge();
    expect(verifiedBridgeIssuer({ iss: `${BASE}/${other.token}`, bridge: afterReplace, baseUrl: BASE })).toBeNull();
  });
});
