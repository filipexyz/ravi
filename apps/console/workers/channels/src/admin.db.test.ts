import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import postgres from "postgres";

import { memberManagesChannels, type ChannelsDb } from "./db";

// Channel administration is decided by the member's role row (`organization.channels.manage` or the owner role),
// never by the role's name. Runs only with CHANNELS_TEST_DATABASE_URL on a migrated Console database; creates and
// deletes its own fixtures.
const url = process.env.CHANNELS_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const orgId = randomUUID();
const people = { owner: randomUUID(), admin: randomUUID(), developer: randomUUID(), custom: randomUUID(), removed: randomUUID() };
let sql: postgres.Sql;
let db: ChannelsDb;

const roleId = async (key: string) =>
  (await sql<{ id: string }[]>`select id from organization_roles where organization_id = ${orgId} and scope = 'organization' and key = ${key}`)[0]!.id;
const manages = (userId: string) => memberManagesChannels(db, { organizationId: orgId, userId });

describeDb("channels Worker: who administers channels (DB)", () => {
  beforeAll(async () => {
    sql = postgres(url!, { max: 1, onnotice: () => {} });
    db = { sql, close: async () => {} };
    await sql`insert into organizations (id, slug, name) values (${orgId}, ${`channels-admin-${orgId.slice(0, 8)}`}, 'Channels admin')`;
    for (const [label, id] of Object.entries(people)) {
      await sql`insert into users (id, primary_email) values (${id}, ${`channels-${label}-${orgId.slice(0, 8)}@example.test`})`;
    }
    const [custom] = await sql<{ id: string }[]>`
      insert into organization_roles (organization_id, scope, key, label, actions)
      values (${orgId}, 'organization', 'channel-ops', 'Channel ops', ${["organization.channels.manage"]})
      returning id
    `;
    await sql`
      insert into organization_memberships (organization_id, user_id, role_id, status) values
        (${orgId}, ${people.owner}, ${await roleId("owner")}, 'active'),
        (${orgId}, ${people.admin}, ${await roleId("admin")}, 'active'),
        (${orgId}, ${people.developer}, ${await roleId("developer")}, 'active'),
        (${orgId}, ${people.custom}, ${custom!.id}, 'active'),
        (${orgId}, ${people.removed}, ${await roleId("admin")}, 'removed')
    `;
  });

  afterAll(async () => {
    await sql`delete from organizations where id = ${orgId}`;
    await sql`delete from users where id in ${sql(Object.values(people))}`;
    await sql.end();
  });

  test("the default owner and admin roles administer; developer does not; a removed member does not", async () => {
    expect(await manages(people.owner)).toBe(true);
    expect(await manages(people.admin)).toBe(true);
    expect(await manages(people.developer)).toBe(false);
    expect(await manages(people.removed)).toBe(false);
  });

  test("a custom role holding organization.channels.manage administers", async () => {
    expect(await manages(people.custom)).toBe(true);
  });

  test("the admin role edited without the action no longer administers; the owner role always does", async () => {
    const adminRole = await roleId("admin");
    const ownerRole = await roleId("owner");
    await sql`update organization_roles set actions = array_remove(actions, 'organization.channels.manage') where id = ${adminRole}`;
    await sql`update organization_roles set actions = '{}' where id = ${ownerRole}`;
    expect(await manages(people.admin)).toBe(false);
    expect(await manages(people.owner)).toBe(true);
  });
});
