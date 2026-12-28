import { NextResponse } from "next/server";

import { ORDER_HEADER, consoleRoomHostConfig, verifyOrder } from "@/server/console/salas/remote/protocol";
import { reconcileHost } from "@/server/console/salas/remote/reservations";
import { RECONCILE_PATH } from "@/server/console/salas/remote/server";

const noStore = { "cache-control": "private, no-store" };

// The room host proved at startup that it holds no run room and no worker: every run it had is over.
export async function POST(request: Request) {
  const config = consoleRoomHostConfig();
  if (!config) return NextResponse.json({ ok: false }, { status: 503, headers: noStore });
  const body = await request.text();
  if (body.length > 64 ||
      !verifyOrder(config.hostKey, "room-host", "console", RECONCILE_PATH, body, request.headers.get(ORDER_HEADER))) {
    return NextResponse.json({ ok: false }, { status: 401, headers: noStore });
  }
  const ended = await reconcileHost(config.host);
  return NextResponse.json({ ok: true, ended }, { headers: noStore });
}
