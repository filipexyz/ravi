// Minimal LiveKit room administration for the room host: list and delete rooms over the server API (Twirp), signed
// with the host's LiveKit key. Used only to prove a run's media room is gone (uncertain runs, startup, shutdown).
import { createHmac } from "node:crypto";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function token(key: string, secret: string, now = Date.now()) {
  const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const head = b64({ alg: "HS256", typ: "JWT" });
  const body = b64({ iss: key, sub: "salas-room-host", nbf: Math.floor(now / 1000) - 5, exp: Math.floor(now / 1000) + 60,
    video: { roomList: true, roomCreate: true, roomAdmin: true } });
  const sig = createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}

export function livekitAdmin(options: { url: string; key: string; secret: string; fetch?: typeof fetch }) {
  const doFetch = options.fetch ?? fetch;
  async function twirp(method: string, body: object) {
    const response = await doFetch(new URL(`/twirp/livekit.RoomService/${method}`, options.url), {
      method: "POST", signal: AbortSignal.timeout(5000), redirect: "error",
      headers: { "content-type": "application/json", authorization: `Bearer ${token(options.key, options.secret)}` },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`livekit ${method} ${response.status}`);
    return (await response.json()) as { rooms?: Array<{ name?: string }> };
  }
  /** Names of the run rooms (UUID-named) that exist now. */
  async function runRooms(names?: string[]) {
    const result = await twirp("ListRooms", names ? { names } : {});
    return (result.rooms ?? []).map((room) => room.name ?? "").filter((name) => UUID.test(name));
  }
  /** Deletes the room and returns true only once LiveKit lists it no more. */
  async function remove(name: string) {
    if (!UUID.test(name)) throw new Error("not a run room");
    if ((await runRooms([name])).length) await twirp("DeleteRoom", { room: name });
    return (await runRooms([name])).length === 0;
  }
  return { runRooms, remove };
}
