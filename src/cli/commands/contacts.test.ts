import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { setInteractiveTerminalProbeForTests } from "../../permissions/break-glass.js";

afterAll(() => mock.restore());
const actualCliContextModule = await import("../context.js");
const actualContactsModule = await import("../../contacts.js");
const actualRouterDbModule = await import("../../router/router-db.js");
const actualRouterSessionsModule = await import("../../router/sessions.js");

let contactRecord: Record<string, unknown> | null = null;
let sessionRecord: Record<string, unknown> | null = null;
let routeRecords: Array<{ pattern: string; agent: string }> = [];
let allContacts: Array<Record<string, unknown>> = [];
let pendingContacts: Array<Record<string, unknown>> = [];
let accountPendingEntries: Array<Record<string, unknown>> = [];
let messageRecords: Array<Record<string, unknown>> = [];
let activityRecords: Array<Record<string, unknown>> = [];
let sessionSummaryRecords: Array<Record<string, unknown>> = [];
let timelineRecords: Array<Record<string, unknown>> = [];
let metadataRecords: Array<Record<string, unknown>> = [];
let crmProfileRecord: Record<string, unknown> | null = null;
let mergeCall: { targetId: string; sourceId: string } | null = null;
const deleteContactCalls: string[] = [];
const blockContactCalls: string[] = [];
const upsertContactCalls: Array<{ phone: string; name?: string | null }> = [];
const platformIdentityAdds: Array<Record<string, unknown>> = [];
const agentIdentityLinks: Array<Record<string, unknown>> = [];
const platformIdentitiesById = new Map<string, Record<string, unknown>>();
const agentIdentityUnlinks: Array<{ id: string; reason: string | null | undefined; actor?: unknown }> = [];
let unlinkContactIdentityError: Error | null = null;

function pageRecords<T>(
  records: T[],
  options: { limit?: string | number | null; offset?: string | number | null } = {},
) {
  const limit = Number(options.limit ?? 50);
  const offset = Number(options.offset ?? 0);
  return {
    total: records.length,
    limit,
    offset,
    items: records.slice(offset, offset + limit),
  };
}

function findContactRecord(ref: string): Record<string, unknown> | null {
  return (
    contactRecord ??
    allContacts.find(
      (contact) =>
        contact.id === ref ||
        contact.phone === ref ||
        ((contact.identities as Array<{ value?: string }> | undefined) ?? []).some(
          (identity) => identity.value === ref,
        ),
    ) ??
    null
  );
}

mock.module("../context.js", () => ({
  ...actualCliContextModule,
  getContext: () => undefined,
  // Real hasContext checks RAVI_* envs; the contract helpers use it to throw
  // ContractError instead of process.exit, which is what tests need.
  hasContext: () => true,
  fail: (message: string) => {
    throw new Error(message);
  },
}));

mock.module("../../nats.js", () => ({
  connectNats: mock(async () => {}),
  closeNats: mock(async () => {}),
  ensureConnected: mock(async () => ({})),
  getNats: mock(() => ({})),
  isExplicitConnect: () => false,
  publish: mock(async () => {}),
  subscribe: mock(() => (async function* () {})()),
  nats: {
    emit: mock(async () => {}),
    subscribe: mock(() => (async function* () {})()),
    close: mock(async () => {}),
  },
}));

mock.module("../../contacts.js", () => ({
  ...actualContactsModule,
  getAllContacts: () => allContacts,
  getContact: (ref: string) => findContactRecord(ref),
  getContactDetails: (ref: string) => {
    const contact = findContactRecord(ref);
    if (!contact) return null;
    return {
      contact: {
        id: contact.id,
        kind: "person",
        displayName: contact.name ?? null,
        primaryPhone: contact.phone ?? null,
        primaryEmail: contact.email ?? null,
        avatarUrl: null,
        metadata: { source: "contacts", identityModel: "canonical" },
        createdAt: contact.created_at,
        updatedAt: contact.updated_at,
      },
      platformIdentities: [
        {
          id: "pi-phone",
          ownerType: "contact",
          ownerId: contact.id,
          channel: "phone",
          instanceId: "",
          platformUserId: contact.phone,
          normalizedPlatformUserId: contact.phone,
          platformDisplayName: contact.name ?? null,
          avatarUrl: null,
          profileData: null,
          isPrimary: true,
          confidence: 1,
          linkedBy: "initial",
          linkReason: "manual",
          firstSeenAt: contact.created_at,
          lastSeenAt: contact.updated_at,
          createdAt: contact.created_at,
          updatedAt: contact.updated_at,
        },
      ],
      policy: {
        contactId: contact.id,
        status: contact.status,
        replyMode: contact.reply_mode,
        allowedAgents: contact.allowedAgents,
        optOut: contact.opt_out,
        tags: contact.tags,
        notes: contact.notes,
        source: contact.source,
        lastInboundAt: contact.last_inbound_at,
        lastOutboundAt: contact.last_outbound_at,
        interactionCount: contact.interaction_count,
        createdAt: contact.created_at,
        updatedAt: contact.updated_at,
      },
      duplicateCandidates: [],
    };
  },
  getPendingContacts: () => pendingContacts,
  upsertContact: (phone: string, name?: string | null) => {
    upsertContactCalls.push({ phone, name });
  },
  upsertContactFromPlatformIdentity: (input: Record<string, unknown>) => {
    platformIdentityAdds.push(input);
    const contact = {
      id: "contact-slack",
      phone: String(input.platformUserId),
      name: input.name ?? null,
      status: input.status ?? "allowed",
      identities: [{ platform: input.channel, value: input.platformUserId, isPrimary: true }],
    };
    contactRecord = contact;
    return contact;
  },
  deleteContact: (ref: string) => {
    deleteContactCalls.push(ref);
    return true;
  },
  allowContact: () => {},
  blockContact: (phone: string) => {
    blockContactCalls.push(phone);
  },
  normalizePhone: (value: string) => value,
  formatPhone: (value: string) => value,
  setContactReplyMode: () => {},
  updateContact: () => {},
  findContactsByTag: () => [],
  searchContacts: (query: string) =>
    allContacts.filter(
      (contact) =>
        String(contact.id).includes(query) ||
        String(contact.name ?? "")
          .toLowerCase()
          .includes(query.toLowerCase()),
    ),
  addContactTag: () => {},
  removeContactTag: () => {},
  setOptOut: () => {},
  linkContactIdentity: () => {},
  unlinkContactIdentity: () => {
    if (unlinkContactIdentityError) throw unlinkContactIdentityError;
    return null;
  },
  getPlatformIdentityById: (id: string) => platformIdentitiesById.get(id) ?? null,
  unlinkAgentPlatformIdentity: (id: string, reason?: string | null, actor?: unknown) => {
    const identity = platformIdentitiesById.get(id);
    if (!identity) return { status: "not_found" };
    if (identity.ownerType !== "agent") return { status: "not_agent", identity };
    agentIdentityUnlinks.push({ id, reason, actor });
    platformIdentitiesById.delete(id);
    return { status: "unlinked", identity };
  },
  mergeContacts: (targetId: string, sourceId: string) => {
    mergeCall = { targetId, sourceId };
    return { merged: 2 };
  },
  setContactKind: () => {},
  listDuplicateContacts: () => [],
  listContactEvents: (contactId: string, options?: { limit?: string; offset?: string }) => ({
    contactId,
    ...pageRecords(
      timelineRecords.filter((record) => record.contactId === contactId),
      options,
    ),
  }),
  listContactMetadata: (contactId: string) => metadataRecords.filter((record) => record.contactId === contactId),
  addContactNote: () => ({}),
  setContactMetadata: () => ({}),
  removeContactMetadata: () => ({ removed: false, previous: null, event: null }),
  getCrmContactProfile: (contactId: string) =>
    crmProfileRecord
      ? {
          contact: { id: contactId, displayName: "Alice" },
          policy: null,
          profile: crmProfileRecord,
          card: null,
          accountMemberships: [],
          opportunities: [],
          tasks: [],
          nextActions: [],
        }
      : null,
  listAccountPending: (account?: string) =>
    accountPendingEntries
      .filter((entry) => !account || entry.accountId === account)
      .map((entry) => ({
        ...entry,
        pendingKind: entry.isGroup ? "chat" : "contact",
        chatType: entry.isGroup ? "group" : "dm",
      })),
  listAccountPendingContacts: (account?: string) =>
    accountPendingEntries
      .filter((entry) => (!account || entry.accountId === account) && !entry.isGroup)
      .map((entry) => ({
        ...entry,
        pendingKind: "contact",
        chatType: "dm",
      })),
  listAccountPendingChats: (account?: string) =>
    accountPendingEntries
      .filter((entry) => (!account || entry.accountId === account) && entry.isGroup)
      .map((entry) => ({
        ...entry,
        pendingKind: "chat",
        chatType: "group",
      })),
  upsertAgentPlatformIdentity: (input: {
    agentId: string;
    channel: string;
    instanceId?: string | null;
    platformUserId: string;
    platformDisplayName?: string | null;
  }) => {
    agentIdentityLinks.push(input);
    return {
      id: "pi-agent",
      ownerType: "agent",
      ownerId: input.agentId,
      channel: input.channel,
      instanceId: input.instanceId ?? "",
      platformUserId: input.platformUserId,
      normalizedPlatformUserId: input.platformUserId,
      platformDisplayName: input.platformDisplayName ?? null,
      avatarUrl: null,
      profileData: null,
      isPrimary: false,
      confidence: 1,
      linkedBy: "cli",
      linkReason: "cli_link_agent",
      firstSeenAt: null,
      lastSeenAt: null,
      createdAt: "",
      updatedAt: "",
    };
  },
}));

mock.module("../../router/router-db.js", () => ({
  ...actualRouterDbModule,
  dbListRoutes: () => routeRecords,
  dbListMessageMetaByContactId: (contactId: string, options?: { limit?: string; offset?: string }) => ({
    contactId,
    ...pageRecords(
      messageRecords.filter((record) => record.contactId === contactId),
      options,
    ),
  }),
}));

mock.module("../../router/sessions.js", () => ({
  ...actualRouterSessionsModule,
  findSessionByChatId: () => sessionRecord,
}));

mock.module("../../session-trace/session-trace-db.js", () => ({
  listSessionEventsByContactId: (contactId: string, options?: { limit?: string; offset?: string }) => ({
    contactId,
    ...pageRecords(
      activityRecords.filter((record) => record.contactId === contactId),
      options,
    ),
  }),
  listContactSessionSummaries: (contactId: string, options?: { limit?: string; offset?: string }) => ({
    contactId,
    ...pageRecords(
      sessionSummaryRecords.filter((record) => record.contactId === contactId),
      options,
    ),
  }),
}));

let scopeAgentForTests: string | undefined;
mock.module("../../permissions/scope.js", () => ({
  // No agent and no turn is the local operator, who is the owner (a block is the owner's alone).
  getScopeContext: () => (scopeAgentForTests ? { agentId: scopeAgentForTests } : {}),
  isScopeEnforced: () => false,
  canAccessSession: () => true,
  canModifySession: () => true,
  canAccessContact: () => true,
  canAccessResource: () => true,
  canViewAgent: () => true,
  canWriteContacts: () => true,
  filterAccessibleSessions: <T>(_: unknown, sessions: T[]) => sessions,
  filterVisibleAgents: <T>(_: unknown, agents: T[]) => agents,
}));

const { ContactsCommands } = await import("./contacts.js");
const { ContractError } = await import("../agent-contract.js");

function captureLogs(run: () => void): string {
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  };

  try {
    run();
  } finally {
    console.log = originalLog;
  }

  return lines.join("\n");
}

function captureJson(run: () => void): Record<string, unknown> {
  return JSON.parse(captureLogs(run)) as Record<string, unknown>;
}

describe("ContactsCommands info", () => {
  beforeEach(() => {
    contactRecord = {
      id: "contact-1",
      phone: "5511999999999",
      name: "Alice",
      email: "alice@example.com",
      status: "allowed",
      allowedAgents: ["main"],
      reply_mode: "mention",
      tags: ["vip"],
      notes: { company: "Acme" },
      opt_out: false,
      source: "manual",
      interaction_count: 3,
      last_inbound_at: "2026-04-11 12:00:00",
      last_outbound_at: "2026-04-11 12:05:00",
      created_at: "2026-04-10 10:00:00",
      updated_at: "2026-04-11 12:05:00",
      identities: [{ platform: "phone", value: "5511999999999", isPrimary: true }],
    };
    allContacts = [contactRecord];
    pendingContacts = [];
    accountPendingEntries = [];
    messageRecords = [];
    activityRecords = [];
    sessionSummaryRecords = [];
    timelineRecords = [];
    metadataRecords = [];
    crmProfileRecord = null;
    mergeCall = null;
    sessionRecord = { name: "wa-support" };
    routeRecords = [{ pattern: "5511999999999", agent: "sales" }];
    upsertContactCalls.length = 0;
    platformIdentityAdds.length = 0;
  });

  it("labels persisted contact fields plus resolver and session lookups", () => {
    const output = captureLogs(() => {
      new ContactsCommands().info("contact-1");
    });

    expect(output).toContain("source=contact-db freshness=persisted");
    expect(output).toContain("source=resolver freshness=derived-now via=route-lookup");
    expect(output).toContain("source=session-db freshness=derived-now via=identity-lookup");
    expect(output).toContain("Identities (1):[source=contact-db freshness=persisted]");
  });

  it("prints typed contact details in --json mode", () => {
    const payload = captureJson(() => {
      new ContactsCommands().info("contact-1", true);
    });

    expect(payload.found).toBe(true);
    expect(payload.target).toBe("contact-1");
    expect((payload.contact as Record<string, unknown>).id).toBe("contact-1");
    expect(payload.routeAgent).toBe("sales");
    expect(payload.sessionName).toBe("wa-support");
    expect(payload.platformIdentities).toHaveLength(1);
  });

  it("prints contact lists with counts and enriched entities in --json mode", () => {
    const payload = captureJson(() => {
      new ContactsCommands().list(undefined, true);
    });

    expect((payload.counts as Record<string, unknown>).total).toBe(1);
    const contacts = payload.contacts as Array<Record<string, unknown>>;
    expect(contacts).toHaveLength(1);
    expect(contacts[0].routeAgent).toBe("sales");
  });

  it("prints contact profile cards with evidence sections in --json mode", () => {
    metadataRecords = [
      {
        contactId: "contact-1",
        scopeType: "global",
        scopeId: null,
        key: "profile.summary",
        value: "Primary Ravi operator",
        source: "agent",
        confidence: 0.9,
        updatedByType: "agent",
        updatedById: "contact-profiler",
        createdAt: "2026-04-11 12:00:00",
        updatedAt: "2026-04-11 12:00:00",
      },
    ];
    messageRecords = [
      {
        messageId: "msg-1",
        chatId: "chat-1",
        contactId: "contact-1",
        actorType: "contact",
        transcription: "vamos melhorar contatos",
        createdAt: 1_778_000_000_000,
      },
    ];
    activityRecords = [
      {
        id: 1,
        sessionKey: "agent:dev:main",
        sessionName: "dev",
        contactId: "contact-1",
        eventType: "channel.message.received",
        eventGroup: "channel",
        timestamp: 1_778_000_000_000,
        seq: 1,
      },
    ];
    sessionSummaryRecords = [
      {
        contactId: "contact-1",
        sessionKey: "agent:dev:main",
        sessionName: "dev",
        agentId: "dev",
        eventCount: 1,
        messageCount: 1,
        firstSeenAt: 1_778_000_000_000,
        lastSeenAt: 1_778_000_000_000,
        latestEventType: "channel.message.received",
        latestPreview: "vamos melhorar contatos",
        latestMessageId: "msg-1",
      },
    ];

    const payload = captureJson(() => {
      new ContactsCommands().profile("contact-1", true);
    });

    expect(payload.contactId).toBe("contact-1");
    expect(((payload.card as Record<string, unknown>).header as Record<string, unknown>).displayName).toBe("Alice");
    expect((payload.card as Record<string, unknown>).summary).toBe("Primary Ravi operator");
    expect((payload.messages as Record<string, unknown>).total).toBe(1);
    expect((payload.messages as Record<string, unknown>).limit).toBe(10);
    expect((payload.sessions as Record<string, unknown>).total).toBe(1);
    expect((payload.activity as Record<string, unknown>).total).toBe(1);
  });

  it("includes CRM profile data when requested", () => {
    crmProfileRecord = {
      contactId: "contact-1",
      lifecycle: "lead",
      relationshipHealth: "good",
      priority: "high",
      nextActionSummary: "Follow up tomorrow",
    };

    const payload = captureJson(() => {
      new ContactsCommands().profile("contact-1", true, undefined, true);
    });

    const card = payload.card as Record<string, unknown>;
    const crm = card.crm as Record<string, unknown>;
    expect((crm.profile as Record<string, unknown>).lifecycle).toBe("lead");
    expect(payload.crm as Record<string, unknown>).not.toBeNull();
  });

  it("prints contact activity, messages, and sessions in --json mode", () => {
    messageRecords = [{ messageId: "msg-1", chatId: "chat-1", contactId: "contact-1", createdAt: 1 }];
    activityRecords = [
      {
        id: 1,
        sessionKey: "agent:dev:main",
        sessionName: "dev",
        contactId: "contact-1",
        eventType: "channel.message.received",
        eventGroup: "channel",
        timestamp: 1,
        seq: 1,
      },
    ];
    sessionSummaryRecords = [
      {
        contactId: "contact-1",
        sessionKey: "agent:dev:main",
        sessionName: "dev",
        agentId: "dev",
        eventCount: 1,
        messageCount: 1,
        firstSeenAt: 1,
        lastSeenAt: 1,
        latestEventType: "channel.message.received",
        latestPreview: null,
        latestMessageId: "msg-1",
      },
    ];

    const messages = captureJson(() => new ContactsCommands().messages("contact-1", undefined, undefined, true));
    const activity = captureJson(() =>
      new ContactsCommands().activity("contact-1", undefined, undefined, undefined, true),
    );
    const sessions = captureJson(() => new ContactsCommands().sessions("contact-1", undefined, undefined, true));

    expect(messages.total).toBe(1);
    expect(activity.total).toBe(1);
    expect(sessions.total).toBe(1);
  });

  it("splits pending contacts from pending chats in --json mode", () => {
    pendingContacts = [{ ...contactRecord!, status: "pending" }];
    accountPendingEntries = [
      {
        accountId: "main",
        phone: "5511888888888",
        name: "Bob",
        chatId: "5511888888888@s.whatsapp.net",
        isGroup: false,
        createdAt: 1,
        updatedAt: 2,
      },
      {
        accountId: "main",
        phone: "group:123",
        name: "Launch Group",
        chatId: "123@g.us",
        isGroup: true,
        createdAt: 3,
        updatedAt: 4,
      },
    ];
    contactRecord = null;

    const payload = captureJson(() => {
      new ContactsCommands().pending("main", true);
    });

    expect(payload.total).toBe(2);
    expect(payload.totalContacts).toBe(2);
    expect(payload.totalChats).toBe(1);
    expect(payload.pendingContacts).toHaveLength(1);
    expect(payload.accountPendingContacts).toHaveLength(1);
    const pendingChats = payload.pendingChats as Array<Record<string, unknown>>;
    expect(pendingChats[0].pendingKind).toBe("chat");
    expect(pendingChats[0].type).toBe("group");
  });

  it("adds a Slack platform identity without a prior DM", () => {
    const restoreTerminal = setInteractiveTerminalProbeForTests(() => true);
    let payload: ReturnType<typeof captureJson>;
    try {
      payload = captureJson(() =>
        new ContactsCommands().add("U0BAA2B1LTS", "Luis", undefined, undefined, "slack", "slack-main", true),
      );
    } finally {
      restoreTerminal();
    }
    expect(platformIdentityAdds).toEqual([
      {
        channel: "slack",
        platformUserId: "U0BAA2B1LTS",
        instanceId: "slack-main",
        name: "Luis",
        status: "allowed",
        source: "manual",
        // No runtime turn behind the call: the operator at the terminal.
        actor: { actorType: "user", actorId: null, evidence: { via: "terminal" } },
      },
    ]);
    expect(upsertContactCalls).toHaveLength(0);
    expect(payload.status).toBe("added");
    expect(payload.channel).toBe("slack");
    expect(payload.normalized).toBe("U0BAA2B1LTS");
  });

  it("keeps phone add on the existing DM path", () => {
    captureJson(() =>
      new ContactsCommands().add("5511999999999", "Alice", undefined, undefined, undefined, undefined, true),
    );
    expect(upsertContactCalls).toEqual([{ phone: "5511999999999", name: "Alice" }]);
    expect(platformIdentityAdds).toHaveLength(0);
  });

  it("rejects a Slack user id without --channel so it cannot become a phone shadow", () => {
    expect(() => new ContactsCommands().add("U0BAA2B1LTS", "Luis")).toThrow(/Slack ids are not phone identities/);
    expect(upsertContactCalls).toHaveLength(0);
    expect(platformIdentityAdds).toHaveLength(0);
  });

  it("requires --instance when adding a Slack platform identity", () => {
    expect(() => new ContactsCommands().add("U123", "Luis", undefined, undefined, "slack")).toThrow(
      /instance is required/,
    );
    expect(platformIdentityAdds).toHaveLength(0);
  });

  it("rejects group identities on contact approval", () => {
    contactRecord = null;

    expect(() => {
      new ContactsCommands().approve("group:123");
    }).toThrow("Groups/chats are not contacts");
  });

  it("merges contacts using source then target argument order", () => {
    contactRecord = null;
    allContacts = [
      {
        id: "source-contact",
        phone: "5511111111111",
        name: "Source",
        status: "allowed",
        identities: [{ platform: "phone", value: "5511111111111", isPrimary: true }],
      },
      {
        id: "target-contact",
        phone: "5522222222222",
        name: "Target",
        status: "allowed",
        identities: [{ platform: "phone", value: "5522222222222", isPrimary: true }],
      },
    ];

    const payload = captureJson(() => {
      // --execute is required since the agent-first write brake landed on merge.
      new ContactsCommands().merge("source-contact", "target-contact", true, true);
    });

    expect(mergeCall).toEqual({ targetId: "target-contact", sourceId: "source-contact" });
    expect(payload.source).toBe("source-contact");
    expect(payload.target).toBe("target-contact");
  });
});

describe("contacts agent-first contract", () => {
  beforeEach(() => {
    contactRecord = null;
    allContacts = [
      {
        id: "contact-1",
        phone: "5511999999999",
        name: "Alice",
        status: "allowed",
        tags: [],
        notes: {},
        identities: [{ platform: "phone", value: "5511999999999", isPrimary: true }],
      },
      {
        id: "source-contact",
        phone: "5511111111111",
        name: "Source",
        status: "allowed",
        tags: [],
        notes: {},
        identities: [{ platform: "phone", value: "5511111111111", isPrimary: true }],
      },
      {
        id: "target-contact",
        phone: "5522222222222",
        name: "Target",
        status: "allowed",
        tags: [],
        notes: {},
        identities: [{ platform: "phone", value: "5522222222222", isPrimary: true }],
      },
    ];
    pendingContacts = [];
    accountPendingEntries = [];
    deleteContactCalls.length = 0;
    blockContactCalls.length = 0;
    mergeCall = null;
    sessionRecord = null;
    routeRecords = [];
    upsertContactCalls.length = 0;
    platformIdentityAdds.length = 0;
    agentIdentityLinks.length = 0;
    platformIdentitiesById.clear();
    agentIdentityUnlinks.length = 0;
    unlinkContactIdentityError = null;
    scopeAgentForTests = undefined;
  });

  it("links a platform identity to an agent so bot senders resolve to an agent actor", () => {
    const payload = new ContactsCommands().linkAgent(
      "main",
      "slack",
      "U0C847U9BNZ",
      "hana",
      "ravi-main",
      "bench",
      true,
    );

    expect(agentIdentityLinks[0]).toMatchObject({
      agentId: "main",
      channel: "slack",
      instanceId: "hana",
      platformUserId: "U0C847U9BNZ",
    });
    expect(payload).toMatchObject({
      status: "linked",
      agent: "main",
      identity: { channel: "slack", instanceId: "hana", platformUserId: "U0C847U9BNZ", ownerType: "agent" },
    });
  });

  it("refuses to link an identity to an agent that does not exist", () => {
    const error = expectContractError(() =>
      new ContactsCommands().linkAgent("ghost-agent", "slack", "U0C847U9BNZ", undefined, undefined, undefined, true),
    );

    expect(error.code).toBe("AGENT_NOT_FOUND");
    expect(agentIdentityLinks).toHaveLength(0);
  });

  function agentIdentity(id: string, ownerType: string, ownerId: string): Record<string, unknown> {
    return {
      id,
      ownerType,
      ownerId,
      channel: "whatsapp",
      instanceId: "omni-deleted-uuid",
      platformUserId: "5511900000001",
      linkReason: "omni_instance_connected",
    };
  }

  it("unlinks an agent-owned identity by id and records the reason", () => {
    platformIdentitiesById.set("pi_agent1", agentIdentity("pi_agent1", "agent", "main"));
    const payload = new ContactsCommands().unlinkAgent("pi_agent1", "stale omni instance", true);
    expect(agentIdentityUnlinks).toMatchObject([{ id: "pi_agent1", reason: "stale omni instance" }]);
    // The timeline names who unlinked it (the verified actor of the call), not a bare "system".
    expect(agentIdentityUnlinks[0]!.actor).toMatchObject({ actorType: expect.any(String) });
    expect(payload).toMatchObject({
      status: "unlinked",
      agent: "main",
      reason: "stale omni instance",
      identity: { id: "pi_agent1", ownerType: "agent", linkReason: "omni_instance_connected" },
      changedCount: 1,
    });
  });

  it("refuses an agent turn, for another agent's identity and for its own", () => {
    platformIdentitiesById.set("pi_agent1", agentIdentity("pi_agent1", "agent", "main"));
    platformIdentitiesById.set("pi_self", agentIdentity("pi_self", "agent", "worker"));
    scopeAgentForTests = "worker";
    for (const id of ["pi_agent1", "pi_self"]) {
      const error = expectContractError(() => new ContactsCommands().unlinkAgent(id, undefined, true));
      expect(error.code).toBe("OPERATOR_TERMINAL_REQUIRED");
      expect(error.exitCode).toBe(3);
      expect(error.details.suggestedAction).toContain(`ravi contacts unlink-agent ${id}`);
    }
    expect(agentIdentityUnlinks).toHaveLength(0);
    expect(platformIdentitiesById.has("pi_agent1")).toBe(true);
    expect(platformIdentitiesById.has("pi_self")).toBe(true);
  });

  it("refuses a value instead of a pi_ id", () => {
    const error = expectContractError(() => new ContactsCommands().unlinkAgent("5511900000001", undefined, true));
    expect(error.code).toBe("USAGE_ERROR");
    expect(agentIdentityUnlinks).toHaveLength(0);
  });

  it("refuses a contact-owned identity and points to contacts unlink", () => {
    platformIdentitiesById.set("pi_person", agentIdentity("pi_person", "contact", "c_person"));
    const error = expectContractError(() => new ContactsCommands().unlinkAgent("pi_person", undefined, true));
    expect(error.code).toBe("IDENTITY_NOT_AGENT_OWNED");
    expect(error.details.suggestedAction).toContain("ravi contacts unlink pi_person");
    expect(agentIdentityUnlinks).toHaveLength(0);
    expect(platformIdentitiesById.has("pi_person")).toBe(true);
  });

  it("answers not found for an unknown id", () => {
    const error = expectContractError(() => new ContactsCommands().unlinkAgent("pi_missing", undefined, true));
    expect(error.code).toBe("IDENTITY_NOT_FOUND");
  });

  it("contacts unlink on an agent-owned identity is a typed refusal, not a crash", () => {
    unlinkContactIdentityError = new Error("Platform identity pi_agent1 is owned by agent, not a contact");
    const error = expectContractError(() =>
      new ContactsCommands().unlink("pi_agent1", undefined, undefined, undefined, true),
    );
    expect(error.code).toBe("IDENTITY_NOT_CONTACT_OWNED");
    expect(error.details.suggestedAction).toContain("ravi contacts unlink-agent pi_agent1");
  });

  function expectContractError(run: () => unknown): InstanceType<typeof ContractError> {
    const originalLog = console.log;
    console.log = () => {};
    let thrown: unknown;
    try {
      run();
    } catch (error) {
      thrown = error;
    } finally {
      console.log = originalLog;
    }
    expect(thrown).toBeInstanceOf(ContractError);
    return thrown as InstanceType<typeof ContractError>;
  }

  it("blocks contacts remove without --execute (dry-run, exit 3, no delete)", () => {
    allContacts[0]!.name = "PRIVATE_MESSAGE_8K2R";
    allContacts[0]!.phone = "SENTINEL_SECRET_7M4Q";
    const contractError = expectContractError(() => new ContactsCommands().remove("contact-1", true));
    expect(contractError.exitCode).toBe(3);
    const envelope = contractError.envelope();
    expect(envelope.op).toBe("contacts remove");
    expect(envelope.error.code).toBe("WRITE_REQUIRES_EXECUTE");
    expect(envelope.error.dryRun).toBe(true);
    expect(envelope.error.plan).toEqual({
      contact: "contact-1",
      namePresent: true,
      phonePresent: true,
      status: "allowed",
    });
    expect(JSON.stringify(envelope.error.plan)).not.toContain("PRIVATE_MESSAGE_8K2R");
    expect(JSON.stringify(envelope.error.plan)).not.toContain("SENTINEL_SECRET_7M4Q");
    expect(deleteContactCalls).toHaveLength(0);
  });

  it("blocks contacts immediately without --execute", () => {
    const payload = captureJson(() => new ContactsCommands().block("contact-1", true));
    expect(payload.status).toBe("blocked");
    expect(blockContactCalls).toEqual(["5511999999999"]);
  });

  it("blocks contacts merge without --execute (dry-run, exit 3, no merge)", () => {
    allContacts[1]!.name = "PRIVATE_MESSAGE_8K2R";
    allContacts[2]!.name = "SENTINEL_SECRET_7M4Q";
    const contractError = expectContractError(() =>
      new ContactsCommands().merge("source-contact", "target-contact", true),
    );
    expect(contractError.exitCode).toBe(3);
    const envelope = contractError.envelope();
    expect(envelope.op).toBe("contacts merge");
    expect(envelope.error.code).toBe("WRITE_REQUIRES_EXECUTE");
    expect(envelope.error.plan).toEqual({
      source: "source-contact",
      sourceNamePresent: true,
      target: "target-contact",
      targetNamePresent: true,
      identitiesToMove: 1,
    });
    expect(JSON.stringify(envelope.error.plan)).not.toContain("PRIVATE_MESSAGE_8K2R");
    expect(JSON.stringify(envelope.error.plan)).not.toContain("SENTINEL_SECRET_7M4Q");
    expect(mergeCall).toBeNull();
  });

  it("performs contacts remove with --execute", () => {
    const payload = captureJson(() => new ContactsCommands().remove("contact-1", true, true));
    expect(payload.status).toBe("removed");
    expect(deleteContactCalls).toEqual(["contact-1"]);
  });

  it("emits CONTACT_NOT_FOUND envelope with scoped suggestions on mutations (exit 1)", () => {
    const contractError = expectContractError(() => new ContactsCommands().block("contact-nope", true));
    expect(contractError.exitCode).toBe(1);
    const envelope = contractError.envelope();
    expect(envelope.success).toBe(false);
    expect(envelope.op).toBe("contacts block");
    expect(envelope.error.code).toBe("CONTACT_NOT_FOUND");
    expect(envelope.error.suggestions).toContain("contact-1");
    expect((envelope.error.suggestions as string[]).length).toBeLessThanOrEqual(3);
    expect(blockContactCalls).toHaveLength(0);
  });

  it("emits CONTACT_NOT_FOUND envelope on contacts get (exit 1)", () => {
    const contractError = expectContractError(() => new ContactsCommands().get("contact-nope", true));
    expect(contractError.exitCode).toBe(1);
    const envelope = contractError.envelope();
    expect(envelope.op).toBe("contacts get");
    expect(envelope.error.code).toBe("CONTACT_NOT_FOUND");
  });

  it("supports --fields compact mode on contacts list", () => {
    const payload = captureJson(() => new ContactsCommands().list(undefined, true, undefined, undefined, "id,name"));
    const items = payload.items as Array<Record<string, unknown>>;
    const contacts = payload.contacts as Array<Record<string, unknown>>;
    expect(items).toHaveLength(3);
    expect(Object.keys(items[0]).sort()).toEqual(["id", "name"]);
    expect(Object.keys(contacts[0]).sort()).toEqual(["id", "name"]);
  });

  it("supports --fields compact mode on contacts find", () => {
    const payload = captureJson(() => new ContactsCommands().find("Ali", undefined, true, "id,status"));
    const contacts = payload.contacts as Array<Record<string, unknown>>;
    expect(contacts).toHaveLength(1);
    expect(Object.keys(contacts[0]).sort()).toEqual(["id", "status"]);
  });
});
