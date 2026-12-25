// Ravi Salas room host: the long-running process that owns the #202 room registry and the Resenha workers.
// It has no database access and never sees a Pages cookie: the Console runs every check and signs every order.
// Listens on loopback only; the TLS edge forwards `/rooms/*` here. Never logs bodies, tickets or keys.
import { randomUUID } from "node:crypto";
import { RoomEntryError } from "@/server/console/salas/room-entry";
import { processReserve } from "@/server/console/salas/hosted/process-reserve";
import { ORDER_HEADER, privateKeyFrom, publicKeyFrom } from "@/server/console/salas/remote/protocol";
import { livekitAdmin } from "@/server/console/salas/remote/livekit-admin";
import { roomHost } from "@/server/console/salas/remote/server";

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`salas room host: missing ${name}`);
  return value;
}

const orderPublicKey = publicKeyFrom(process.env.RAVI_SALAS_ORDER_PUBLIC_KEY);
const identityKey = privateKeyFrom(process.env.RAVI_SALAS_HOST_PRIVATE_KEY);
if (!orderPublicKey || !identityKey) throw new Error("salas room host: Ed25519 keys missing or invalid");
const port = Number(process.env.RAVI_SALAS_ROOM_HOST_PORT ?? "7890");
const workerEnv: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: required("RAVI_SALAS_WORKER_HOME"),
  RESENHA_DIR: required("RESENHA_DIR"),
  LIVEKIT_HTTP_URL: required("LIVEKIT_HTTP_URL"),
  LIVEKIT_PUBLIC_URL: required("LIVEKIT_PUBLIC_URL"),
  LIVEKIT_API_KEY: required("LIVEKIT_API_KEY"),
  LIVEKIT_API_SECRET: required("LIVEKIT_API_SECRET"),
  PYTHONUNBUFFERED: "1",
  LOGURU_LEVEL: "WARNING",
};
for (const name of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"]) {
  const value = process.env[name]?.trim();
  if (value) workerEnv[name] = value;
}

const host = roomHost({
  orderPublicKey,
  identityKey,
  consoleUrl: required("RAVI_CONSOLE_API_URL"),
  media: livekitAdmin({ url: workerEnv.LIVEKIT_HTTP_URL!, key: workerEnv.LIVEKIT_API_KEY!, secret: workerEnv.LIVEKIT_API_SECRET! }),
  reserve: (roomIdFor) => processReserve({
    worker: [required("RAVI_SALAS_WORKER_PYTHON"), "-B", "-m", "voice.main"],
    cwd: required("RAVI_SALAS_WORKER_DIR"),
    env: workerEnv,
    maxRooms: Number(process.env.RAVI_SALAS_MAX_ROOMS ?? "3"),
    roomIdFor,
  }),
});

// Prove no run room survived a previous process and let the Console close those runs before serving anything.
await host.start();

const PATHS = new Set(["/v1/enter", "/v1/issue", "/v1/end", "/v1/seat"]);
const headers = { "cache-control": "private, no-store" };

async function handle(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/healthz" && request.method === "GET") return Response.json({ ok: true }, { headers });
  if (request.method !== "POST" || !PATHS.has(url.pathname)) return Response.json({ ok: false }, { status: 404, headers });
  const body = await request.text();
  if (body.length > 16_384 || !host.accept(url.pathname, body, request.headers.get(ORDER_HEADER))) {
    return Response.json({ ok: false, error: "unauthorized" }, { status: 401, headers });
  }
  const id = randomUUID();
  try {
    const payload = JSON.parse(body) as Record<string, unknown>;
    if (!payload || typeof payload !== "object") throw new Error("body");
    return Response.json({ ok: true, output: await host.handle(url.pathname, payload) }, { headers });
  } catch (error) {
    const name = error instanceof Error ? error.message : "";
    const known = error instanceof RoomEntryError &&
      ["not_found", "idempotency_conflict", "limit_exceeded", "close_unconfirmed"].includes(name);
    if (!known) console.error("salas room host call failed", { path: url.pathname, id, kind: error instanceof Error ? error.name : "unknown" });
    return Response.json({ ok: false, error: known ? name : "unavailable" }, { status: known ? 409 : 503, headers });
  }
}

const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: handle });
console.log(`salas room host listening on 127.0.0.1:${server.port}`);

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  server.stop();
  try {
    await host.shutdown();
    process.exit(0);
  } catch {
    process.exit(1);
  }
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
