import { NextResponse } from "next/server";

import { ORDER_HEADER, consoleRoomHostConfig, verifyOrder } from "@/server/console/salas/remote/protocol";
import { reportRun } from "@/server/console/salas/remote/reservations";
import { REPORT_PATH } from "@/server/console/salas/remote/server";

const noStore = { "cache-control": "private, no-store" };
const STATUSES = new Set(["live", "ended", "failed", "uncertain"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// The room host (its own Ed25519 identity) reports a transition of a run the Console reserved for it.
export async function POST(request: Request) {
  const config = consoleRoomHostConfig();
  if (!config) return NextResponse.json({ ok: false }, { status: 503, headers: noStore });
  const body = await request.text();
  if (body.length > 1024 ||
      !verifyOrder(config.hostKey, "room-host", "console", REPORT_PATH, body, request.headers.get(ORDER_HEADER))) {
    return NextResponse.json({ ok: false }, { status: 401, headers: noStore });
  }
  let payload: { runId?: unknown; status?: unknown };
  try {
    payload = JSON.parse(body);
  } catch {
    return NextResponse.json({ ok: false }, { status: 400, headers: noStore });
  }
  if (typeof payload.runId !== "string" || !UUID.test(payload.runId) ||
      typeof payload.status !== "string" || !STATUSES.has(payload.status)) {
    return NextResponse.json({ ok: false }, { status: 400, headers: noStore });
  }
  const ok = await reportRun(config.host, payload.runId, payload.status as "live" | "ended" | "failed" | "uncertain");
  return NextResponse.json({ ok }, { status: ok ? 200 : 409, headers: noStore });
}
