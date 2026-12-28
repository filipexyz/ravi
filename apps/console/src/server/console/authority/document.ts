// The authority document of one installation (spec console/authority).
//
// Who may make this installation act, and with which Ravi actions: every person whose channel identity is linked to
// this installation (`ravi link`, `ravi_actor_bindings`), who is an active member of the installation's organization,
// with the `ravi.*` actions of their organization role. A person linked here with no Ravi action is still listed (they
// are known, they act with nothing); a person who is not linked is absent.
//
// The document is rebuilt from the database on every read, so it always reflects what is committed: a role change, a
// removed member, a revoked link or a revoked installation shows in the next read. `version` moves only when the content
// changes. The Console signs it with its own key (`keys.ts`); the daemon verifies it locally and decides from it.
//
// When the database cannot be read, the process may hand out, for the installation credential only, the signed copy it
// last served for that installation, as it was signed and for at most 10 minutes after its last read from the database.

import { createHash } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import { SignJWT } from "jose";

import { memberRole } from "@/server/console/authorization";
import { isRaviAction, RAVI_ACTIONS, type RaviAction } from "@/server/console/authorization/catalog";
import { db, schema } from "@/server/db";

import { loadAuthorityKeys, type AuthorityKeys, type AuthoritySigningKey } from "./keys";

export const AUTHORITY_DOCUMENT_TYPE = "ravi.authority";
export const AUTHORITY_DOCUMENT_FORMAT = 1;
export const AUTHORITY_JWS_TYPE = "ravi-authority+jws";
export const AUTHORITY_ISSUER = "ravi-console";
/** A signed document is valid for one hour. */
export const AUTHORITY_DOCUMENT_TTL_MS = 60 * 60 * 1000;
/** A signed copy is reused while it has more than this left; below it, the next read signs a fresh copy. */
export const AUTHORITY_RESIGN_BELOW_MS = 45 * 60 * 1000;

export type AuthorityPerson = {
  contactId: string;
  consoleUserId: string;
  platformIdentities: Record<string, unknown>;
  actions: RaviAction[];
};

export type AuthorityContent = {
  typ: typeof AUTHORITY_DOCUMENT_TYPE;
  v: typeof AUTHORITY_DOCUMENT_FORMAT;
  installationId: string;
  organizationId: string;
  /**
   * Set when the document was issued to one Console user's `ravi login` session: `people` then holds only that user's
   * own entries. A daemon must not decide anyone else's turn from such a document.
   */
  subject?: string;
  people: AuthorityPerson[];
  /** Agent roles (the agent's ceiling). Filled by the agent-role screens; empty until then. */
  agents: Array<{ agentId: string; actions: RaviAction[] }>;
  /** Surface modes and attendance operations. Filled by the surface screens; empty until then. */
  surfaces: Array<Record<string, unknown>>;
};

export type AuthorityFacts = {
  installationId: string;
  organizationId: string;
  people: Array<{
    contactId: string;
    consoleUserId: string;
    platformIdentities: Record<string, unknown> | null;
    actions: Iterable<string>;
  }>;
};

export type IssuedAuthorityDocument = {
  jws: string;
  etag: string;
  version: number;
  epoch: number;
  kid: string;
  expiresAt: Date;
  /** True when the document came from this process's copy because the database could not be read. */
  fromMemory: boolean;
};

export class AuthorityNotConfiguredError extends Error {
  constructor() {
    super("The Console has no authority signing key (RAVI_AUTHORITY_SIGNING_KEY).");
    this.name = "AuthorityNotConfiguredError";
  }
}

/**
 * The content of the document, from facts read in one place. Pure and deterministic: the same facts give the same
 * content (people sorted by contact, actions in catalog order, unknown actions dropped).
 */
export function buildAuthorityContent(facts: AuthorityFacts): AuthorityContent {
  const byContact = new Map<string, AuthorityPerson>();
  for (const person of facts.people) {
    const held = new Set(Array.from(person.actions).filter(isRaviAction));
    const entry: AuthorityPerson = {
      contactId: person.contactId,
      consoleUserId: person.consoleUserId,
      platformIdentities: person.platformIdentities ?? {},
      actions: RAVI_ACTIONS.filter((action) => held.has(action)),
    };
    // One active binding per installation and contact (unique index); a duplicate here would be a bug upstream, and
    // keeping the first keeps the output deterministic.
    if (!byContact.has(entry.contactId)) byContact.set(entry.contactId, entry);
  }
  const people = [...byContact.values()].sort((a, b) => compare(a.contactId, b.contactId));
  return {
    typ: AUTHORITY_DOCUMENT_TYPE,
    v: AUTHORITY_DOCUMENT_FORMAT,
    installationId: facts.installationId,
    organizationId: facts.organizationId,
    people,
    agents: [],
    surfaces: [],
  };
}

/** JSON with object keys sorted at every level: the bytes the content hash is taken over. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

export function authorityContentHash(content: AuthorityContent): string {
  return createHash("sha256").update(canonicalJson(content)).digest("hex");
}

type Executor = Pick<typeof db, "select" | "insert" | "update" | "execute">;

/** Reads the facts of one installation: linked, active members of its organization, with their role. */
export async function loadAuthorityFacts(
  installation: { id: string; organizationId: string },
  executor: Executor = db,
): Promise<AuthorityFacts> {
  const bindings = schema.raviActorBindings;
  const memberships = schema.organizationMemberships;
  const rows = await executor
    .select({
      contactId: bindings.contactId,
      consoleUserId: bindings.consoleUserId,
      platformIdentities: bindings.platformIdentitiesJson,
      role: schema.organizationRoles,
    })
    .from(bindings)
    .innerJoin(
      memberships,
      and(
        eq(memberships.userId, bindings.consoleUserId),
        eq(memberships.organizationId, bindings.organizationId),
        eq(memberships.status, "active"),
      ),
    )
    .innerJoin(schema.users, and(eq(schema.users.id, bindings.consoleUserId), eq(schema.users.status, "active")))
    .innerJoin(schema.organizationRoles, eq(schema.organizationRoles.id, memberships.roleId))
    .where(
      and(
        eq(bindings.installationId, installation.id),
        eq(bindings.organizationId, installation.organizationId),
        eq(bindings.status, "active"),
      ),
    );
  return {
    installationId: installation.id,
    organizationId: installation.organizationId,
    people: rows.map((row) => ({
      contactId: row.contactId,
      consoleUserId: row.consoleUserId,
      platformIdentities: row.platformIdentities,
      actions: memberRole(row.role).actions,
    })),
  };
}

/**
 * How long after its last read from the database this process may still hand out an installation's signed copy when
 * the database cannot be read. The copy is served as it was signed (its own expiry), never signed again: a copy older
 * than this, or already expired, is not served at all.
 */
export const AUTHORITY_MEMORY_MAX_AGE_MS = 10 * 60 * 1000;

type SignedCopy = { jws: string; kid: string; expiresAt: Date };

export type MemoryEntry = {
  version: number;
  epoch: number;
  signed: SignedCopy;
  /** When this process last built the document from the database. */
  verifiedAt: Date;
};

const memory = new Map<string, MemoryEntry>();

/** Test seam: runs between reading the facts and writing the document, inside the installation's lock. */
export type AuthorityIssueHooks = { afterFacts?: () => Promise<void> };

/**
 * The current signed document of an installation: rebuilt from the database, its version moved if the content
 * changed, and a signed copy reused while it has more than 45 minutes left.
 *
 * Reading the facts and writing the document run in one transaction holding the installation's lock, so documents
 * are versioned in the order their facts were read: a reader holding facts from before a revocation can never store
 * them over a newer document (no "old content, higher version").
 *
 * With `subject`, the caller is that Console user (a `ravi login` session) and gets a document holding only their own
 * entry, signed for this response; the installation's full document is for the installation credential.
 */
export async function issueAuthorityDocument(input: {
  installation: { id: string; organizationId: string };
  subject?: { consoleUserId: string };
  now?: Date;
  keys?: AuthorityKeys;
  hooks?: AuthorityIssueHooks;
}): Promise<IssuedAuthorityDocument> {
  const now = input.now ?? new Date();
  const keys = input.keys ?? loadAuthorityKeys();
  const key = keys.active;
  if (!key) throw new AuthorityNotConfiguredError();

  const { content, row } = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`authority-document:${input.installation.id}`}, 0))`);
    const content = buildAuthorityContent(await loadAuthorityFacts(input.installation, tx));
    await input.hooks?.afterFacts?.();
    const row = await storeContent(tx, input.installation, content, authorityContentHash(content));
    return { content, row };
  });

  if (input.subject) {
    const own = {
      ...content,
      subject: input.subject.consoleUserId,
      people: content.people.filter((person) => person.consoleUserId === input.subject!.consoleUserId),
    };
    const signed = await signAuthorityDocument({ content: own, version: row.version, epoch: row.epoch, key, now });
    return issued(signed, row.version, row.epoch, false);
  }

  const reusable =
    row.signedJws &&
    row.signedVersion === row.version &&
    row.signedKid === key.kid &&
    row.signedExpiresAt &&
    row.signedExpiresAt.getTime() - now.getTime() > AUTHORITY_RESIGN_BELOW_MS;

  let signed: SignedCopy;
  if (reusable) {
    signed = { jws: row.signedJws!, kid: row.signedKid!, expiresAt: row.signedExpiresAt! };
  } else {
    signed = await signAuthorityDocument({ content, version: row.version, epoch: row.epoch, key, now });
    await db
      .update(schema.authorityDocuments)
      .set({
        signedJws: signed.jws,
        signedVersion: row.version,
        signedKid: signed.kid,
        signedExpiresAt: signed.expiresAt,
        updatedAt: now,
      })
      // Only the version that was signed: a newer version written meanwhile keeps its own copy.
      .where(and(eq(schema.authorityDocuments.installationId, input.installation.id), eq(schema.authorityDocuments.version, row.version)));
  }

  rememberServedDocument(input.installation.id, { version: row.version, epoch: row.epoch, signed, verifiedAt: now });
  return issued(signed, row.version, row.epoch, false);
}

/**
 * Keeps the copy of the newest document this process served for the installation. Two reads of the same installation
 * can finish out of order (the older one doing more work after its commit); the older one must not replace the newer
 * one. Newer means a higher epoch, or the same epoch and a version at least as high.
 */
export function rememberServedDocument(installationId: string, entry: MemoryEntry): void {
  const current = memory.get(installationId);
  if (current && (current.epoch > entry.epoch || (current.epoch === entry.epoch && current.version > entry.version))) return;
  memory.set(installationId, entry);
}

/**
 * The signed copy this process last served for the installation, exactly as it was signed. Only for when the database
 * cannot be read, and only within `AUTHORITY_MEMORY_MAX_AGE_MS` of the last read from the database and before the
 * copy's own expiry; null otherwise, and the caller fails closed.
 */
export function issueAuthorityDocumentFromMemory(input: { installationId: string; now?: Date }): IssuedAuthorityDocument | null {
  const entry = memory.get(input.installationId);
  if (!entry) return null;
  const now = (input.now ?? new Date()).getTime();
  if (now - entry.verifiedAt.getTime() > AUTHORITY_MEMORY_MAX_AGE_MS) return null;
  if (entry.signed.expiresAt.getTime() <= now) return null;
  return issued(entry.signed, entry.version, entry.epoch, true);
}

/** Test seam: forget the documents this process built. */
export function resetAuthorityMemoryForTests(): void {
  memory.clear();
}

export async function signAuthorityDocument(input: {
  content: AuthorityContent;
  version: number;
  epoch: number;
  key: AuthoritySigningKey;
  now: Date;
}): Promise<{ jws: string; kid: string; expiresAt: Date }> {
  const issuedAt = Math.floor(input.now.getTime() / 1000);
  const expiresAt = new Date((issuedAt * 1000) + AUTHORITY_DOCUMENT_TTL_MS);
  const jws = await new SignJWT({ ver: input.version, epoch: input.epoch, doc: sortKeys(input.content) as Record<string, unknown> })
    .setProtectedHeader({ alg: "EdDSA", kid: input.key.kid, typ: AUTHORITY_JWS_TYPE })
    .setIssuer(AUTHORITY_ISSUER)
    .setAudience(input.content.installationId)
    .setIssuedAt(issuedAt)
    .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
    .sign(input.key.privateKey);
  return { jws, kid: input.key.kid, expiresAt };
}

/** Strong validator for the signed copy: the version and the bytes daemons received. */
export function authorityEtag(version: number, jws: string): string {
  return `"${version}.${createHash("sha256").update(jws).digest("base64url").slice(0, 16)}"`;
}

type StoredRow = typeof schema.authorityDocuments.$inferSelect;

async function storeContent(
  executor: Executor,
  installation: { id: string; organizationId: string },
  content: AuthorityContent,
  hash: string,
): Promise<StoredRow> {
  // Runs inside the installation's lock (`issueAuthorityDocument`): no other reader writes this row meanwhile.
  const table = schema.authorityDocuments;
  let [row] = await executor.select().from(table).where(eq(table.installationId, installation.id)).limit(1);
  if (!row) {
    [row] = await executor
      .insert(table)
      .values({
        installationId: installation.id,
        organizationId: installation.organizationId,
        version: sql`nextval('authority_document_version_seq')`,
        content: content as unknown as Record<string, unknown>,
        contentHash: hash,
      })
      .returning();
  } else if (row.contentHash !== hash) {
    [row] = await executor
      .update(table)
      .set({
        organizationId: installation.organizationId,
        content: content as unknown as Record<string, unknown>,
        contentHash: hash,
        version: sql`nextval('authority_document_version_seq')`,
        updatedAt: new Date(),
      })
      .where(eq(table.installationId, installation.id))
      .returning();
  }
  if (!row) throw new Error("authority document row missing after write");
  return row;
}

function issued(
  signed: { jws: string; kid: string; expiresAt: Date },
  version: number,
  epoch: number,
  fromMemory: boolean,
): IssuedAuthorityDocument {
  return {
    jws: signed.jws,
    etag: authorityEtag(version, signed.jws),
    version,
    epoch,
    kid: signed.kid,
    expiresAt: signed.expiresAt,
    fromMemory,
  };
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object" && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort(compare)) {
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
