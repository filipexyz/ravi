/**
 * What the Ravi core reads from the mentions of an inbound WhatsApp message,
 * independent of the transport that delivered it: who was mentioned, and the
 * message text with the numeric placeholders replaced by display names. The
 * small helpers it shares with the outbound mention preparation
 * (`src/omni/mentions.ts`) live here too.
 *
 * Moved verbatim from `src/omni/mentions.ts` (slice 0 of the native WhatsApp
 * channel). Behavior is pinned by the pipeline golden of the consumer
 * (`src/omni/consumer-golden.test.ts`) and by `src/omni/mentions.test.ts`.
 */

export interface InboundMentionReplacement {
  placeholder: string;
  replacement: string;
  id: string;
  displayName: string;
}

export interface InboundMentionTarget {
  id: string;
  displayName?: string;
}

export const MIN_WHATSAPP_MENTION_ID_DIGITS = 10;
export const MAX_WHATSAPP_MENTION_ID_DIGITS = 15;

export function cleanMentionRef(value: string): string {
  return value.trim().replace(/^@+/, "");
}

export function baseIdentity(value: string): string {
  const trimmed = cleanMentionRef(value);
  return trimmed.includes("@") ? trimmed.slice(0, trimmed.indexOf("@")) : trimmed;
}

export function digitsOnly(value: string): string {
  return value.replace(/\D+/g, "");
}

export function isPlausibleWhatsAppMentionDigits(value: string): boolean {
  return value.length >= MIN_WHATSAPP_MENTION_ID_DIGITS && value.length <= MAX_WHATSAPP_MENTION_ID_DIGITS;
}

export function isRawChannelIdentifierLabel(value: string): boolean {
  const cleaned = cleanMentionRef(value)
    .trim()
    .replace(/\s+\([^)]*\)\s*$/, "");
  if (!cleaned) return false;
  if (/^(?:lid|group):\d+$/i.test(cleaned)) return true;
  if (/^\d+@(?:s\.whatsapp\.net|lid|g\.us)$/i.test(cleaned)) return true;
  const base = baseIdentity(cleaned);
  const digits = digitsOnly(base);
  return digits === base && isPlausibleWhatsAppMentionDigits(digits);
}

export function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function safeDisplayName(value: string | undefined): string | undefined {
  const trimmed = value?.trim().replace(/^@+/, "");
  if (!trimmed || trimmed === "-") return undefined;
  if (isRawChannelIdentifierLabel(trimmed)) return undefined;
  return trimmed;
}

function collectMentionedJids(rawPayload: Record<string, unknown> | undefined): string[] {
  const out: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim()) out.push(value.trim());
  };
  const addArray = (value: unknown) => {
    if (!Array.isArray(value)) return;
    for (const item of value) add(item);
  };

  addArray(rawPayload?.mentionedJids);
  const message = asRecord(rawPayload?.message);
  const extendedTextMessage = asRecord(message?.extendedTextMessage);
  const contextInfo = asRecord(extendedTextMessage?.contextInfo);
  addArray(contextInfo?.mentionedJid);

  return Array.from(new Set(out));
}

function collectMentionedContacts(
  rawPayload: Record<string, unknown> | undefined,
): Array<{ id: string; name?: string }> {
  const contacts: Array<{ id: string; name?: string }> = [];
  const rawContacts = rawPayload?.mentionedContacts;
  if (!Array.isArray(rawContacts)) return contacts;

  for (const item of rawContacts) {
    const record = asRecord(item);
    if (!record) continue;
    const id = firstString(record.jid, record.id, record.platformUserId, record.userId, record.phone);
    if (!id) continue;
    contacts.push({
      id,
      name: safeDisplayName(firstString(record.name, record.displayName, record.pushName, record.notify)),
    });
  }

  return contacts;
}

export function extractInboundMentionTargets(rawPayload: Record<string, unknown> | undefined): InboundMentionTarget[] {
  const byId = new Map<string, InboundMentionTarget>();
  const add = (id: string | null | undefined, displayName?: string | null) => {
    const cleanId = id?.trim();
    if (!cleanId) return;
    const existing = byId.get(cleanId);
    const safeName = safeDisplayName(displayName ?? undefined);
    byId.set(cleanId, {
      id: cleanId,
      displayName: existing?.displayName ?? safeName,
    });
  };

  for (const contact of collectMentionedContacts(rawPayload)) {
    add(contact.id, contact.name);
  }
  for (const jid of collectMentionedJids(rawPayload)) {
    add(jid);
  }

  return Array.from(byId.values());
}

function mentionLookupKeys(id: string): string[] {
  const base = baseIdentity(id);
  const digits = digitsOnly(base);
  return Array.from(new Set([base, digits].filter(Boolean)));
}

function buildInboundMentionNameMap(input: {
  rawPayload?: Record<string, unknown>;
  resolveName?: (id: string) => string | null | undefined;
}): Map<string, { id: string; displayName: string }> {
  const byPlaceholder = new Map<string, { id: string; displayName: string }>();
  const add = (id: string, displayName: string | null | undefined) => {
    const safeName = safeDisplayName(displayName ?? undefined);
    if (!safeName) return;
    for (const key of mentionLookupKeys(id)) {
      byPlaceholder.set(key, { id, displayName: safeName });
    }
  };

  for (const contact of collectMentionedContacts(input.rawPayload)) {
    add(contact.id, contact.name ?? input.resolveName?.(contact.id));
  }
  for (const jid of collectMentionedJids(input.rawPayload)) {
    add(jid, input.resolveName?.(jid));
  }

  return byPlaceholder;
}

export function normalizeInboundMentionText(input: {
  text: string | null | undefined;
  rawPayload?: Record<string, unknown>;
  resolveName?: (id: string) => string | null | undefined;
}): { text: string | undefined; replacements: InboundMentionReplacement[] } {
  if (input.text === undefined || input.text === null) {
    return { text: undefined, replacements: [] };
  }

  const mentionNames = buildInboundMentionNameMap({
    rawPayload: input.rawPayload,
    resolveName: input.resolveName,
  });
  if (mentionNames.size === 0) return { text: input.text, replacements: [] };

  const replacements: InboundMentionReplacement[] = [];
  const text = input.text.replace(/(?<=^|\s)@(\d{6,})(?=\b|$|[,.!?;:])/gu, (placeholder, digits: string) => {
    const mention = mentionNames.get(digits);
    if (!mention) return placeholder;
    const replacement = `@${mention.displayName}`;
    replacements.push({
      placeholder,
      replacement,
      id: mention.id,
      displayName: mention.displayName,
    });
    return replacement;
  });

  return { text, replacements };
}
