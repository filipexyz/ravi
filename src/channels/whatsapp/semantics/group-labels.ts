/**
 * Display names for groups, group members and mentions, taken from the
 * provider payload and the contact book. Transport-neutral.
 *
 * Moved verbatim from `src/omni/consumer.ts` (slice 0). Behavior is pinned by
 * `identity.golden.json`.
 */

import { getContactName } from "../../../contacts.js";
import { stripJid } from "./identity.js";
import { cleanString, rawPayloadString } from "./raw-payload.js";

export interface ContactNameLookup {
  getContactName: (id: string) => string | null | undefined;
}

// Resolved at call time, like a direct import: tests replace this module export.
const defaultNameLookup: ContactNameLookup = { getContactName: (id) => getContactName(id) };

export function resolveMentionDisplayName(
  id: string,
  names: ContactNameLookup = defaultNameLookup,
): string | null | undefined {
  const stripped = stripJid(id);
  return names.getContactName(id) ?? names.getContactName(stripped) ?? undefined;
}

export function resolveGroupName(
  rawPayload: Record<string, unknown> | undefined,
  chatJid: string,
  names: ContactNameLookup = defaultNameLookup,
): string | undefined {
  return (
    rawPayloadString(rawPayload, "chatName") ??
    names.getContactName(chatJid) ??
    names.getContactName(`group:${stripJid(chatJid)}`) ??
    undefined
  );
}

export function formatGroupMember(entry: unknown, names: ContactNameLookup = defaultNameLookup): string | undefined {
  if (typeof entry === "string") {
    const id = stripJid(entry);
    return names.getContactName(id) ?? names.getContactName(entry) ?? id;
  }

  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return undefined;

  const record = entry as Record<string, unknown>;
  const name = cleanString(record.name) ?? cleanString(record.pushName) ?? cleanString(record.notify);
  if (name) return name;

  const id = cleanString(record.id) ?? cleanString(record.jid) ?? cleanString(record.phone);
  if (!id) return undefined;

  const stripped = stripJid(id);
  return names.getContactName(stripped) ?? names.getContactName(id) ?? stripped;
}

export function resolveGroupMembers(
  rawPayload: Record<string, unknown> | undefined,
  names: ContactNameLookup = defaultNameLookup,
): string[] | undefined {
  const candidates = [rawPayload?.participants, rawPayload?.groupParticipants, rawPayload?.members];

  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue;

    const members = candidate
      .map((entry) => formatGroupMember(entry, names))
      .filter((entry): entry is string => Boolean(entry));

    if (members.length > 0) return Array.from(new Set(members));
  }

  return undefined;
}
