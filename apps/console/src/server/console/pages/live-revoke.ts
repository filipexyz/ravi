// What taking access away from a person does to their Pages sessions, inside the same transaction as the change
// (member removed, role changed; org or project). A live socket is opened against a Pages session, and the Worker
// closes sockets only when the Console says so or the session expires. Without this, a person removed with a socket
// open would keep getting "this base changed" until the session's fixed expiry (1 to 12 hours), and nothing else
// revoked their Pages sessions at all (`pages/auth.ts` only reads `revokedAt`).
//
// The caller posts the `user.revoked` notice (`live-events.ts`) after the transaction commits.

import { and, eq } from "drizzle-orm";

import { db, schema } from "@/server/db";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Revokes the person's active Pages sessions in the organization (all of them), or in one project when `projectId`
 * is given. The next `exec` or `live/open` with such a session answers 401, whatever the Worker does with the socket.
 * Returns how many sessions were revoked.
 */
export async function revokePagesSessionsForUser(
  tx: Transaction,
  input: { organizationId: string; userId: string; projectId?: string; now?: Date },
): Promise<number> {
  const now = input.now ?? new Date();
  const sessions = schema.pagesSessions;
  const revoked = await tx
    .update(sessions)
    .set({ status: "revoked", revokedAt: now, updatedAt: now })
    .where(
      and(
        eq(sessions.organizationId, input.organizationId),
        eq(sessions.userId, input.userId),
        eq(sessions.status, "active"),
        ...(input.projectId ? [eq(sessions.projectId, input.projectId)] : []),
      ),
    )
    .returning({ id: sessions.id });
  return revoked.length;
}
