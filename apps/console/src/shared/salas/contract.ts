// The Salas contract: limits, inputs and outputs of the five operations of the first module cut. One contract for
// every surface; today the only surface is the Pages connector (`ravi.salas.*`). See `.ravi/specs/console/salas/SPEC.md`.
//
// An agent profile is a description a member keeps (name, voice, private persona). It is not a provisioned or
// connected agent. A room request is a record with the single status `requested`.

import { z } from "zod";

export const SALAS_LIMITS = {
  /** Lengths are counted the way JavaScript strings are (UTF-16 code units). */
  agentNameMaxChars: 24,
  agentVoiceMaxChars: 40,
  agentPersonaMaxChars: 900,
  roomTitleMaxChars: 80,
  /** Profiles one member may own in one project. */
  agentProfilesPerOwner: 20,
  /** Room requests one member may have in one project. A request never leaves `requested` in this cut. */
  roomRequestsPerMember: 10,
} as const;

export const SALAS_ROOM_REQUEST_STATUS = "requested";

/** 8-128 characters of letters, digits, `.`, `_`, `:` and `-` (the rule of Bases keys). */
export const SALAS_IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
// Both cases are spelled out and there is no flag: the catalog publishes `.source`, and a flag would not travel with it.
export const SALAS_UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** A one-line label: no control character (C0, DEL, C1) and no line or paragraph separator. */
function isSingleLine(value: string) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) return false;
  }
  return true;
}

/** Free text: tabs and line breaks are fine; every other control character is not (Postgres cannot store U+0000). */
function isFreeText(value: string) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return false;
  }
  return true;
}

const salasUuidSchema = z.string().regex(SALAS_UUID_PATTERN);
const salasIdempotencyKeySchema = z.string().regex(SALAS_IDEMPOTENCY_KEY_PATTERN);
const agentNameSchema = z.string().trim().min(1).max(SALAS_LIMITS.agentNameMaxChars).refine(isSingleLine);
const agentVoiceSchema = z.string().trim().min(1).max(SALAS_LIMITS.agentVoiceMaxChars).refine(isSingleLine);
const agentPersonaSchema = z.string().max(SALAS_LIMITS.agentPersonaMaxChars).refine(isFreeText);
const roomTitleSchema = z.string().trim().min(1).max(SALAS_LIMITS.roomTitleMaxChars).refine(isSingleLine);

export const salasAgentsListInputSchema = z.object({}).strict();

/** No owner, organization or project: the server takes them from the verified caller. Unknown keys are refused. */
export const salasAgentsCreateInputSchema = z
  .object({
    name: agentNameSchema,
    voice: agentVoiceSchema,
    persona: agentPersonaSchema.optional().default(""),
    idempotencyKey: salasIdempotencyKeySchema,
  })
  .strict();

export const salasAgentsUpdateInputSchema = z
  .object({
    agentId: salasUuidSchema,
    /** The version the caller read. */
    expectedVersion: z.number().int().min(1),
    name: agentNameSchema.optional(),
    voice: agentVoiceSchema.optional(),
    persona: agentPersonaSchema.optional(),
    idempotencyKey: salasIdempotencyKeySchema,
  })
  .strict()
  .refine((input) => input.name !== undefined || input.voice !== undefined || input.persona !== undefined, {
    message: "Name at least one of name, voice or persona.",
  });

export const salasRoomsRequestInputSchema = z
  .object({
    title: roomTitleSchema,
    idempotencyKey: salasIdempotencyKeySchema,
  })
  .strict();

export const salasRoomRequestsGetInputSchema = z.object({ requestId: salasUuidSchema }).strict();

const epochMsSchema = z.number().int().min(0);

/** The only profile fields a Page can read, including from write responses. */
export const salasAgentWriteOutputSchema = z.object({
  agentId: salasUuidSchema,
  version: z.number().int().min(1),
});

export const salasAgentsListOutputSchema = z.object({
  items: z.array(salasAgentWriteOutputSchema).max(SALAS_LIMITS.agentProfilesPerOwner),
});

export const SALAS_ROOM_LINK_PATTERN = /^https:\/\/[a-z0-9.-]+\/salas\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/;

export const salasRoomsRequestOutputSchema = z.object({
  requestId: salasUuidSchema,
  link: z.string().max(2048).regex(SALAS_ROOM_LINK_PATTERN),
  status: z.literal(SALAS_ROOM_REQUEST_STATUS),
}).refine(({ requestId, link }) => link.endsWith(`/salas/${requestId}`));

export const salasRoomRequestOutputSchema = z.object({
  requestId: salasUuidSchema,
  title: z.string().min(1).max(SALAS_LIMITS.roomTitleMaxChars),
  status: z.literal(SALAS_ROOM_REQUEST_STATUS),
  createdAt: epochMsSchema,
});

export type SalasAgentsCreateInput = z.infer<typeof salasAgentsCreateInputSchema>;
export type SalasAgentsUpdateInput = z.infer<typeof salasAgentsUpdateInputSchema>;
export type SalasRoomsRequestInput = z.infer<typeof salasRoomsRequestInputSchema>;
export type SalasRoomRequestsGetInput = z.infer<typeof salasRoomRequestsGetInputSchema>;
export type SalasAgentsListOutput = z.infer<typeof salasAgentsListOutputSchema>;
export type SalasAgentWriteOutput = z.infer<typeof salasAgentWriteOutputSchema>;
export type SalasRoomsRequestOutput = z.infer<typeof salasRoomsRequestOutputSchema>;
export type SalasRoomRequest = z.infer<typeof salasRoomRequestOutputSchema>;

// A link carries a canonical request UUID. The server supplies identity and role.
const roomUuid = z.uuid().regex(/^[a-f0-9-]+$/);
export const roomEnter = z.strictObject({ requestId: roomUuid });
export const roomRun = roomEnter.extend({ runId: roomUuid });
const admissionId = z.uuidv4().regex(/^[a-f0-9-]+$/);
export const roomPickup = roomRun.extend({ admissionId });
export const roomConduct = roomRun.extend({
  commandId: roomUuid,
  command: z.enum(["free", "directed", "next"]),
});
export const roomAdmission = z.strictObject({
  runId: roomUuid,
  participantId: roomUuid,
  admissionId,
  role: z.enum(["host", "member"]),
  expiresAt: epochMsSchema,
});
export const roomAccepted = z.strictObject({ runId: roomUuid, accepted: z.literal(true) });
export const roomClosed = z.strictObject({ runId: roomUuid, closed: z.literal(true) });
