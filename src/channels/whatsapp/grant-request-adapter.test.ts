import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildAppTrustPlan } from "../../apps/owner-request.js";
import { addBlock } from "../../apps/store/index-build.js";
import { buildDbPrunePlan, setDbPruneRunnerForTest } from "../../db/prune-owner-command.js";
import { buildAppsIndexSignPlan } from "../../apps/store/sign-owner-command.js";
import { getAppManifest } from "../../apps/service.js";
import { isAppTrusted } from "../../apps/trust.js";
import {
  APPROVAL_TEST_FAMILY_PHONE,
  APPROVAL_TEST_SLACK_OWNER_PHONE,
  APPROVAL_TEST_STRANGER_PHONE,
  APPROVAL_TEST_SUPERADMIN_PHONE,
  seedApprovalContact,
} from "../../approval/test-support.js";
import { dbGetContactChatGrant, dbListContactChatGrants } from "../../permissions/contact-chat-grants.js";
import { setPermissionAuditPublisherForTest } from "../../permissions/denials.js";
import {
  GRANT_REQUEST_TTL_MS,
  requestGrant,
  resetGrantApprovalAdaptersForTest,
  type GrantRequestServiceDependencies,
} from "../../permissions/grant-requests/service.js";
import { registerGrantorIdentityResolver, unregisterGrantorIdentityResolver } from "../../approval/grantor.js";
import { getGrantRequest, listGrantRequestDeliveries } from "../../permissions/grant-requests/store.js";
import { agentContactSandboxOf, agentRuntimeProfileOf } from "../../permissions/grant-requests/apply-agent.js";
import { addContactTag } from "../../contacts.js";
import {
  dbCreateAgent,
  dbUpdateAgent,
  dbUpsertChat,
  dbUpsertChatParticipant,
  dbUpsertInstance,
} from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import {
  createWhatsAppGrantApprovalAdapter,
  handleWhatsAppGrantRequestReply,
  parseGrantReply,
  type WhatsAppGrantRequestDependencies,
} from "./grant-request-adapter.js";

let stateDir: string | null = null;

function writeNbaApp(root: string): void {
  const dir = join(root, "src/apps/nba");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "ravi.app.json"),
    JSON.stringify({
      schema: "ravi.app/v1",
      id: "nba",
      name: "NBA query",
      version: "1.0.0",
      description: "Fixture",
      interfaces: { cli: { command: "ravi pages", json: true } },
      context: { allow: [] },
      operations: { "nba.read": { interface: "cli", command: "ravi pages published --json {args}", mutating: false } },
      permissions: { required: [], optional: [], mutating: [] },
      sandbox: { callableFromRestrictedTurns: true },
    }),
  );
}

let nowMs = 7_000_000;
let sent: Array<{ topic: string; data: Record<string, unknown> }> = [];

const baseDeps = {
  requestReply: (async (topic: string, data: Record<string, unknown>) => {
    sent.push({ topic, data });
    return { success: true, messageId: `wamid-${sent.length}` };
  }) as WhatsAppGrantRequestDependencies["requestReply"],
};

describe("whatsapp grant request adapter", () => {
  let admin: ReturnType<typeof seedApprovalContact>;
  let grantee: ReturnType<typeof seedApprovalContact>;
  let targetChatId: string;
  let deps: WhatsAppGrantRequestDependencies;
  let adapter: ReturnType<typeof createWhatsAppGrantApprovalAdapter>;
  const serviceDeps = (): GrantRequestServiceDependencies => ({
    now: () => nowMs,
    adapters: () => [adapter],
    ttlMs: GRANT_REQUEST_TTL_MS,
  });

  function dm(contactId: string, phone: string, instanceId = "main", seenAt = nowMs) {
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId,
      platformChatId: `${phone}@s.whatsapp.net`,
      chatType: "dm",
      title: phone,
    });
    dbUpsertChatParticipant({ chatId: chat.id, contactId, role: "member", source: "inbound_message", seenAt });
    return chat;
  }

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-whatsapp-grant-request-");
    setPermissionAuditPublisherForTest(async () => {});
    resetGrantApprovalAdaptersForTest();
    nowMs = 7_000_000;
    sent = [];
    dbUpsertInstance({ name: "main", channel: "whatsapp" });
    admin = seedApprovalContact({ phone: APPROVAL_TEST_SLACK_OWNER_PHONE, name: "Admin", tags: ["permission.admin"] });
    // Every grant request is offered to the installation owner only (04/12/2026).
    addContactTag(admin.id, "permission-owner");
    grantee = seedApprovalContact({ phone: APPROVAL_TEST_STRANGER_PHONE, name: "Breno", tags: ["lead"] });
    dm(admin.id, APPROVAL_TEST_SLACK_OWNER_PHONE);
    targetChatId = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: "120363000000000001@g.us",
      chatType: "group",
      title: "Rbbt <> X-One",
    }).id;
    try {
      dbCreateAgent({ id: "xone", cwd: "/tmp/xone" });
    } catch {
      // Already there in this isolated state.
    }
    deps = { ...baseDeps, service: serviceDeps() };
    adapter = createWhatsAppGrantApprovalAdapter(deps);
  });

  afterEach(async () => {
    setPermissionAuditPublisherForTest();
    resetGrantApprovalAdaptersForTest();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  const plan = () => ({
    profile: "full-access" as const,
    contactId: grantee.id,
    chatId: targetChatId,
    executorAgentId: "xone",
    contactLabel: "Breno",
    chatLabel: "Rbbt X-One",
  });

  async function open() {
    return (await requestGrant({ plan: plan(), requester: { agentId: "main", channel: "slack" } }, serviceDeps()))
      .request;
  }

  const reply = (requestMessageId: string, text: string, senderId: string) => ({
    targetMessageId: requestMessageId,
    text,
    senderId,
  });

  describe("reaching approvers", () => {
    it("lists contacts with a DM on an enabled WhatsApp instance, at their most recent DM", () => {
      // A DM on an instance that is off, a group, and a contact who never wrote do not count.
      dbUpsertInstance({ name: "off", channel: "whatsapp", enabled: false });
      const lateContact = seedApprovalContact({ phone: "5511987000010", name: "Late", tags: [] });
      dm(lateContact.id, "5511987000010", "off");
      seedApprovalContact({ phone: "5511987000011", name: "Never wrote", tags: [] });
      // Present only in a group: a group is not a private way to ask someone.
      const groupOnly = seedApprovalContact({ phone: "5511987000012", name: "Group only", tags: [] });
      dbUpsertChatParticipant({
        chatId: targetChatId,
        contactId: groupOnly.id,
        role: "member",
        source: "inbound_message",
      });
      // The admin has an older DM on another instance too; the newer one wins.
      dbUpsertInstance({ name: "second", channel: "whatsapp" });
      dm(admin.id, "5511900000000", "second", nowMs - 10_000);

      const reachable = adapter.listReachableContacts();

      expect(reachable).toEqual([
        {
          contactId: admin.id,
          address: { accountId: "main", to: `${APPROVAL_TEST_SLACK_OWNER_PHONE}@s.whatsapp.net` },
        },
      ]);
    });

    it("sends the request as a message that names contact and chat with their ids and the expiry", async () => {
      await open();

      expect(sent).toHaveLength(1);
      expect(sent[0]?.topic).toBe("ravi.outbound.deliver");
      expect(sent[0]?.data).toMatchObject({
        channel: "whatsapp",
        accountId: "main",
        to: `${APPROVAL_TEST_SLACK_OWNER_PHONE}@s.whatsapp.net`,
      });
      const text = String(sent[0]?.data.text);
      expect(text).toContain("Breno");
      expect(text).toContain(`contact:${grantee.id}`);
      expect(text).toContain(`chat:${targetChatId}`);
      expect(text).toContain("aprovo");
      expect(text).toContain("10 min");
    });
  });

  describe("widening an agent (owner only)", () => {
    it("asks the owner to raise an agent, says it reaches every chat, and applies it on 'aprovo'", async () => {
      addContactTag(APPROVAL_TEST_SLACK_OWNER_PHONE, "permission-owner");
      const asked = await requestGrant(
        {
          plan: { profile: "agent-full-access", agentId: "xone", agentLabel: "xone", beforeProfile: "bootstrap" },
          requester: { agentId: "main", channel: "slack" },
        },
        serviceDeps(),
      );
      const text = String(sent.at(-1)?.data.text);
      expect(text).toContain("agent:xone");
      expect(text).toContain("full-access");
      expect(text).toContain("todos");
      expect(text).not.toContain("contact:");

      const outcome = await handleWhatsAppGrantRequestReply(
        reply("wamid-1", "aprovo", APPROVAL_TEST_SLACK_OWNER_PHONE),
        deps,
      );
      expect(outcome).toEqual({ handled: true, result: "approved" });
      expect(getGrantRequest(asked.request.id)).toMatchObject({ status: "approved", outcome: "applied" });
      expect(agentRuntimeProfileOf("xone")).toBe("full-access");
      expect(String(sent.at(-1)?.data.text)).toContain("agora é full-access");
    });

    it("asks the owner to trust an app in plain Portuguese and trusts it on 'aprovo' (no terminal)", async () => {
      addContactTag(APPROVAL_TEST_SLACK_OWNER_PHONE, "permission-owner");
      const oldCwd = process.cwd();
      process.chdir(stateDir!);
      try {
        writeNbaApp(stateDir!);
        const asked = await requestGrant(
          { plan: buildAppTrustPlan("nba"), requester: { agentId: "nba", channel: "whatsapp" } },
          serviceDeps(),
        );
        const text = String(sent.at(-1)?.data.text);
        expect(text).toContain("Pedido para confiar num app");
        expect(text).toContain("app:nba");
        expect(text).toContain("turnos restritos");
        expect(text).toContain("aprovo");
        expect(isAppTrusted(getAppManifest("nba"))).toBe(false);

        const outcome = await handleWhatsAppGrantRequestReply(
          reply("wamid-1", "aprovo", APPROVAL_TEST_SLACK_OWNER_PHONE),
          deps,
        );
        expect(outcome).toEqual({ handled: true, result: "approved" });
        expect(getGrantRequest(asked.request.id)).toMatchObject({ status: "approved", outcome: "applied" });
        expect(isAppTrusted(getAppManifest("nba"))).toBe(true);
        expect(String(sent.at(-1)?.data.text)).toContain("agora é confiável em turnos restritos");
      } finally {
        process.chdir(oldCwd);
      }
    });

    it("asks for an app that gains 150 credential providers in one message that names every provider", async () => {
      const providers = Array.from({ length: 150 }, (_, index) => `provider_${String(index + 1).padStart(3, "0")}`);
      const asked = await requestGrant(
        {
          plan: {
            profile: "app-install",
            origin: "official",
            appId: "blog",
            appLabel: "Blog",
            sourceDir: "/store/staging/blog/1.0.0",
            version: "1.0.0",
            treeHash: "a".repeat(64),
            appClass: "compose",
            allowCode: false,
            from: null,
            grantsAdded: ["operation blog.read"],
            grantsRemoved: [],
            credentialProviders: { added: providers, removed: [] },
            allowAgents: ["nba"],
            trust: false,
          },
          requester: { agentId: "nba", channel: "slack" },
        },
        serviceDeps(),
      );

      // One message, never split: the owner answers by quoting it. It is longer than the WhatsApp Cloud API's 4,096
      // characters; this channel goes through WhatsApp Web, whose messages take up to 65,536.
      expect(sent).toHaveLength(1);
      expect(listGrantRequestDeliveries(asked.request.id)).toHaveLength(1);
      const text = String(sent[0]?.data.text);
      expect(text.length).toBeGreaterThan(4096);
      expect([...text.matchAll(/credential provider (provider_\d{3})/g)].map((match) => match[1])).toEqual(providers);
      expect(text).toContain("Responda a *esta mensagem* com *aprovo* ou *nego*.");
    });

    it("a request with no agent behind it tells the owner the session, channel and contact it came from", async () => {
      addContactTag(APPROVAL_TEST_SLACK_OWNER_PHONE, "permission-owner");
      const oldCwd = process.cwd();
      process.chdir(stateDir!);
      try {
        writeNbaApp(stateDir!);
        await requestGrant(
          {
            plan: buildAppTrustPlan("nba"),
            requester: { sessionName: "dm-cliente", channel: "whatsapp", contactId: "c0ffee" },
          },
          serviceDeps(),
        );
        const text = String(sent.at(-1)?.data.text);
        expect(text).toContain("Um pedido sem agente (sessão dm-cliente, canal whatsapp, contato c0ffee)");
        expect(text).not.toContain("Um agente pede");
      } finally {
        process.chdir(oldCwd);
      }
    });

    it("asks the owner to run an operator command in Portuguese and runs it on 'aprovo' (no terminal)", async () => {
      addContactTag(APPROVAL_TEST_SLACK_OWNER_PHONE, "permission-owner");
      const repo = join(stateDir!, "index-repo");
      mkdirSync(repo, { recursive: true });
      addBlock({ repoDir: repo, id: "bad-app", reason: "pulled", now: new Date("2026-12-01T00:00:00Z") });
      const file = join(repo, "blocklist.json");
      const keysDir = join(stateDir!, "signing-keys");
      mkdirSync(keysDir, { recursive: true });
      process.env.RAVI_APP_SIGNING_KEYS_DIR = keysDir;
      const key = join(keysDir, "block.pem");
      writeFileSync(key, generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString());
      const asked = await requestGrant(
        { plan: buildAppsIndexSignPlan(file, key), requester: { agentId: "nba", channel: "whatsapp" } },
        serviceDeps(),
      );
      const text = String(sent.at(-1)?.data.text);
      expect(text).toContain("Pedido para assinar o blocklist de apps");
      expect(text).toContain("bad-app (all versions)");
      expect(text).toContain("O agente nba pede para assinar");
      expect(text).toContain("aprovo");
      expect(existsSync(`${file}.sig`)).toBe(false);

      const outcome = await handleWhatsAppGrantRequestReply(
        reply("wamid-1", "aprovo", APPROVAL_TEST_SLACK_OWNER_PHONE),
        deps,
      );
      expect(outcome).toEqual({ handled: true, result: "approved" });
      expect(getGrantRequest(asked.request.id)).toMatchObject({ status: "approved", outcome: "applied" });
      expect(existsSync(`${file}.sig`)).toBe(true);
      expect(String(sent.at(-1)?.data.text)).toContain("está assinado com a chave");
      delete process.env.RAVI_APP_SIGNING_KEYS_DIR;
    });

    it("a command that runs in the background answers that it started, not that it is done", async () => {
      addContactTag(APPROVAL_TEST_SLACK_OWNER_PHONE, "permission-owner");
      let finish: () => void = () => {};
      const empty = {
        messageMetadata: 2,
        sessionEvents: 0,
        sessionTraceBlobs: 0,
        auditLog: 0,
        costEvents: 0,
        expiredSessions: 0,
        vacuumed: false,
        walCheckpointed: false,
      };
      setDbPruneRunnerForTest((options) =>
        options.dryRun
          ? Promise.resolve(empty)
          : new Promise((resolve) => {
              finish = () => resolve(empty);
            }),
      );
      try {
        await requestGrant(
          { plan: await buildDbPrunePlan({ vacuum: false, checkpoint: false }), requester: { agentId: "ops" } },
          serviceDeps(),
        );
        expect(String(sent.at(-1)?.data.text)).toContain("Pedido para limpar o banco do Ravi");
        const outcome = await handleWhatsAppGrantRequestReply(
          reply("wamid-1", "aprovo", APPROVAL_TEST_SLACK_OWNER_PHONE),
          deps,
        );
        expect(outcome).toEqual({ handled: true, result: "approved" });
        expect(String(sent.at(-1)?.data.text)).toContain("A limpeza do banco do Ravi começou");
      } finally {
        finish();
        setDbPruneRunnerForTest();
      }
    });

    it("asks the owner for an agent's contact sandbox and turns it on on 'aprovo'", async () => {
      dbUpdateAgent("xone", { defaults: { runtimePermissions: { contactSandbox: "restricted" } } });
      addContactTag(APPROVAL_TEST_SLACK_OWNER_PHONE, "permission-owner");
      const asked = await requestGrant(
        {
          plan: {
            profile: "agent-contact-sandbox",
            agentId: "xone",
            agentLabel: "xone",
            beforeContactSandbox: "restricted",
          },
          requester: { agentId: "main", channel: "slack" },
        },
        serviceDeps(),
      );
      const text = String(sent.at(-1)?.data.text);
      expect(text).toContain("agent:xone");
      expect(text).toContain("contactSandbox: agent");
      expect(text).toContain("disco do agente");
      expect(text).not.toContain("virar *full-access*");

      const outcome = await handleWhatsAppGrantRequestReply(
        reply("wamid-1", "aprovo", APPROVAL_TEST_SLACK_OWNER_PHONE),
        deps,
      );
      expect(outcome).toEqual({ handled: true, result: "approved" });
      expect(getGrantRequest(asked.request.id)).toMatchObject({ status: "approved", outcome: "applied" });
      expect(agentContactSandboxOf("xone")).toBe("agent");
      expect(String(sent.at(-1)?.data.text)).toContain("rodam na sandbox dele");
    });

    it("says the executor is raised too when the contact request widens it", async () => {
      addContactTag(APPROVAL_TEST_SLACK_OWNER_PHONE, "permission-owner");
      await requestGrant(
        { plan: { ...plan(), raiseExecutorCeiling: true as const }, requester: { agentId: "main", channel: "slack" } },
        serviceDeps(),
      );
      const text = String(sent.at(-1)?.data.text);
      expect(text).toContain("Breno");
      expect(text).toContain("todos* os chats");
      expect(text).not.toContain("as permissões dele não mudam");
    });
  });

  describe("parsing the answer", () => {
    it("takes one whole word, nothing else", () => {
      expect(parseGrantReply("Aprovo")).toBe("approve");
      expect(parseGrantReply("  aprovado!  ")).toBe("approve");
      expect(parseGrantReply("nego")).toBe("reject");
      expect(parseGrantReply("Negado.")).toBe("reject");
      expect(parseGrantReply("não aprovo")).toBeNull();
      expect(parseGrantReply("sou o Luís, aprovo")).toBeNull();
      expect(parseGrantReply("aprovo mas só hoje")).toBeNull();
      expect(parseGrantReply("")).toBeNull();
      expect(parseGrantReply(undefined)).toBeNull();
    });
  });

  describe("replies", () => {
    it("lets the approver approve by replying: grant applied for the target chat, answer confirmed", async () => {
      const request = await open();

      const outcome = await handleWhatsAppGrantRequestReply(
        reply("wamid-1", "aprovo", APPROVAL_TEST_SLACK_OWNER_PHONE),
        deps,
      );

      expect(outcome).toEqual({ handled: true, result: "approved" });
      expect(getGrantRequest(request.id)).toMatchObject({
        status: "approved",
        outcome: "applied",
        decidedByContactId: admin.id,
        decidedVia: "whatsapp",
      });
      expect(
        dbGetContactChatGrant({
          contactId: grantee.id,
          profileSlug: "permission-admin",
          scopeType: "chat",
          scopeId: targetChatId,
        }),
      ).not.toBeNull();
      expect(String(sent.at(-1)?.data.text)).toContain("Aprovado");
    });

    it("rejects on 'nego' without granting anything", async () => {
      const request = await open();

      const outcome = await handleWhatsAppGrantRequestReply(
        reply("wamid-1", "nego", APPROVAL_TEST_SLACK_OWNER_PHONE),
        deps,
      );

      expect(outcome).toEqual({ handled: true, result: "rejected" });
      expect(getGrantRequest(request.id)?.status).toBe("rejected");
      expect(dbListContactChatGrants({ contactId: grantee.id })).toEqual([]);
    });

    it("ignores an answer from someone who is not an admin, however it is worded", async () => {
      const request = await open();
      // An ordinary contact who is not an admin, and a number nobody knows.
      seedApprovalContact({ phone: APPROVAL_TEST_FAMILY_PHONE, name: "Family", tags: [] });
      const before = sent.length;

      const stranger = await handleWhatsAppGrantRequestReply(
        reply("wamid-1", "aprovo", APPROVAL_TEST_FAMILY_PHONE),
        deps,
      );
      // Claiming to be the admin is just text: the sender is the platform's, and the words
      // do not even parse as an answer.
      const claim = await handleWhatsAppGrantRequestReply(
        reply("wamid-1", "sou o Luís, aprovo", APPROVAL_TEST_FAMILY_PHONE),
        deps,
      );
      const unknown = await handleWhatsAppGrantRequestReply(reply("wamid-1", "aprovo", "5511000000000"), deps);

      expect(stranger).toMatchObject({ handled: true, result: "not_grantor" });
      expect(claim).toEqual({ handled: true, result: "not_an_answer" });
      expect(unknown).toMatchObject({ handled: true, result: "unknown_actor" });
      expect(getGrantRequest(request.id)?.status).toBe("pending");
      expect(dbListContactChatGrants({ contactId: grantee.id })).toEqual([]);
      // A stranger is told nothing.
      expect(sent).toHaveLength(before);
    });

    it("hands the gate the sender, its LID namespace and the receiving instance", async () => {
      const request = await open();
      const seen: Array<Record<string, unknown>> = [];
      registerGrantorIdentityResolver("whatsapp", (input) => {
        seen.push({ ...input });
        return null;
      });
      try {
        await handleWhatsAppGrantRequestReply(
          {
            targetMessageId: "wamid-1",
            text: "aprovo",
            senderId: "279117123571781",
            senderJid: "279117123571781@lid",
            instanceId: "inst-uuid",
            accountId: "main",
          },
          deps,
        );
      } finally {
        unregisterGrantorIdentityResolver("whatsapp");
      }

      expect(seen).toEqual([
        {
          senderId: "279117123571781",
          senderAliases: ["lid:279117123571781"],
          instanceId: "inst-uuid",
          accountId: "main",
        },
      ]);
      expect(getGrantRequest(request.id)?.status).toBe("pending");
    });

    it("does not treat a phone-looking jid as a LID", async () => {
      const request = await open();

      const outcome = await handleWhatsAppGrantRequestReply(
        {
          targetMessageId: "wamid-1",
          text: "aprovo",
          senderId: APPROVAL_TEST_FAMILY_PHONE,
          senderJid: `${APPROVAL_TEST_FAMILY_PHONE}@s.whatsapp.net`,
        },
        deps,
      );

      expect(outcome).toMatchObject({ handled: true, result: "unknown_actor" });
      expect(getGrantRequest(request.id)?.status).toBe("pending");
    });

    it("tells an approver a request expired, and grants nothing", async () => {
      const request = await open();
      nowMs += GRANT_REQUEST_TTL_MS + 1;

      const outcome = await handleWhatsAppGrantRequestReply(
        reply("wamid-1", "aprovo", APPROVAL_TEST_SLACK_OWNER_PHONE),
        deps,
      );

      expect(outcome).toMatchObject({ handled: true, result: "expired" });
      expect(String(sent.at(-1)?.data.text)).toContain("expirou");
      expect(getGrantRequest(request.id)?.status).toBe("expired");
      expect(dbListContactChatGrants({ contactId: grantee.id })).toEqual([]);
    });

    it("answers a second reply saying it was already decided", async () => {
      await open();
      await handleWhatsAppGrantRequestReply(reply("wamid-1", "aprovo", APPROVAL_TEST_SLACK_OWNER_PHONE), deps);

      const again = await handleWhatsAppGrantRequestReply(
        reply("wamid-1", "aprovo", APPROVAL_TEST_SLACK_OWNER_PHONE),
        deps,
      );

      expect(again).toMatchObject({ handled: true, result: "already_decided" });
      expect(dbListContactChatGrants({ contactId: grantee.id })).toHaveLength(1);
    });

    it("leaves replies to any other message alone", async () => {
      await open();
      expect(
        await handleWhatsAppGrantRequestReply(
          reply("some-other-message", "aprovo", APPROVAL_TEST_SLACK_OWNER_PHONE),
          deps,
        ),
      ).toEqual({ handled: false });
      expect(await handleWhatsAppGrantRequestReply({ text: "aprovo" }, deps)).toEqual({ handled: false });
    });

    it("sends no prompt to another admin, and refuses that admin quoting the owner's prompt", async () => {
      const second = seedApprovalContact({
        phone: APPROVAL_TEST_SUPERADMIN_PHONE,
        name: "Second admin",
        tags: ["permission.admin"],
      });
      dm(second.id, APPROVAL_TEST_SUPERADMIN_PHONE);
      const request = await open();
      const prompts = listGrantRequestDeliveries(request.id);
      const adminsPrompt = prompts.find((d) => d.contactId === admin.id);
      // Only the owner is offered the request; the other admin's DM gets nothing.
      expect(prompts.map((d) => d.contactId)).toEqual([admin.id]);

      const crossed = await handleWhatsAppGrantRequestReply(
        reply(String(adminsPrompt?.ref.messageId), "aprovo", APPROVAL_TEST_SUPERADMIN_PHONE),
        deps,
      );

      expect(crossed).toMatchObject({ handled: true, result: "not_grantor" });
      expect(getGrantRequest(request.id)?.status).toBe("pending");
      expect(dbListContactChatGrants({ contactId: grantee.id })).toEqual([]);
    });

    it("writes nothing to the approver when a stranger quotes a prompt of a request already decided", async () => {
      const request = await open();
      await handleWhatsAppGrantRequestReply(reply("wamid-1", "nego", APPROVAL_TEST_SLACK_OWNER_PHONE), deps);
      expect(getGrantRequest(request.id)?.status).toBe("rejected");
      const before = sent.length;

      const outcome = await handleWhatsAppGrantRequestReply(reply("wamid-1", "aprovo", "5511000000000"), deps);

      expect(outcome).toMatchObject({ handled: true, result: "unknown_actor" });
      expect(sent).toHaveLength(before);
    });
  });
});
