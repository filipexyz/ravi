/**
 * Readers for the provider `rawPayload` that arrives with an inbound WhatsApp
 * message. They are transport-neutral: any transport that forwards the
 * provider payload can use them.
 */

export function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "-") return undefined;
  return trimmed;
}

export function rawPayloadString(rawPayload: Record<string, unknown> | undefined, key: string): string | undefined {
  return cleanString(rawPayload?.[key]);
}
