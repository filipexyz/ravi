import { describe, expect, test } from "bun:test";
import { createHmac, randomUUID } from "node:crypto";
import { livekitAdmin } from "./livekit-admin";

describe("livekitAdmin", () => {
  test("lists only run rooms, deletes, and confirms the room is gone, with a signed admin token", async () => {
    const run = randomUUID();
    const rooms = new Set([run, "resenha"]);
    const calls: string[] = [];
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = new URL(String(input)).pathname.split("/").pop()!;
      const auth = new Headers(init?.headers).get("authorization")!.slice(7);
      const [head, body, sig] = auth.split(".");
      expect(createHmac("sha256", "secret").update(`${head}.${body}`).digest("base64url")).toBe(sig!);
      expect(JSON.parse(Buffer.from(body!, "base64url").toString()).video).toEqual({ roomList: true, roomCreate: true, roomAdmin: true });
      calls.push(method);
      const payload = JSON.parse(String(init?.body));
      if (method === "DeleteRoom") rooms.delete(payload.room);
      const names: string[] | undefined = payload.names;
      return Response.json({ rooms: [...rooms].filter((n) => !names || names.includes(n)).map((name) => ({ name })) });
    }) as typeof globalThis.fetch;
    const admin = livekitAdmin({ url: "http://127.0.0.1:7880", key: "key", secret: "secret", fetch });
    expect(await admin.runRooms()).toEqual([run]);
    expect(await admin.remove(run)).toBe(true);
    expect(calls).toEqual(["ListRooms", "ListRooms", "DeleteRoom", "ListRooms"]);
    await expect(admin.remove("resenha")).rejects.toThrow("not a run room");
  });

  test("a failing server API is an error, never a confirmed removal", async () => {
    const admin = livekitAdmin({ url: "http://127.0.0.1:7880", key: "k", secret: "s",
      fetch: (async () => new Response("no", { status: 500 })) as unknown as typeof globalThis.fetch });
    await expect(admin.remove(randomUUID())).rejects.toThrow();
  });
});
