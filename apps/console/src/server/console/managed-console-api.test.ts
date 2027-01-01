import { describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";

import type { ConsoleFeatureKey } from "@/features/console/types";
import { consoleFeatureForSegments } from "@/server/console/console-api-features";
import { runConsoleApiRead, runConsoleApiWrite, type AssertConsoleFeature } from "@/server/console/console-api/dispatch";
import { queryInteger, withIdempotencyHeader } from "@/server/console/console-api/request";
import { findConsoleApiRoute } from "@/server/console/console-api/routes";
import type { ConsoleApiRoute } from "@/server/console/console-api/types";
import type { ConsoleWorkspace } from "@/server/console/workspace";

import * as managedInstances from "./managed-instances";
import * as managedRuntimeCommands from "./managed-runtime-commands";
import { createManagedRuntimeConsoleApi, MANAGED_RUNTIME_CONSOLE_API, MANAGED_RUNTIME_SERVICES, type ManagedConsoleApiServices } from "./managed-console-api";
import * as raviControlChat from "./ravi-control-chat";
import * as raviControlWorkspace from "./ravi-control-workspace";

// The twelve endpoints of the managed runtime were branches of the root router; they are routes the module contributes to core/console-api.
// What these tests hold is that a request is the same function of its method, path, query, headers and body as it was:
//  1. the forms measured on the root of main (f2eff87): which of them a route claims, and which service it calls (GOLDEN_FORMS);
//  2. a frozen copy of those branches (`legacy`), compared with the routes over every path of a small alphabet that reaches each
//     condition, and a variant of each condition at every position: the same service, with the same arguments, behind the same one
//     feature check, and no route for what the root answered some other way;
//  3. the routes of the module claim disjoint paths;
//  4. the arguments the services receive, read off the forms that matter (a session called `current`, the query, the idempotency header).
// No module is mocked: the routes take their services as arguments.

type Call = { fn: string; input: Record<string, unknown> };

const workspace = { organization: { id: "org" } } as unknown as ConsoleWorkspace;

function fakeServices() {
  const calls: Call[] = [];
  const service = (fn: string) => async (input: Record<string, unknown>) => {
    calls.push({ fn, input });
    return { answered: fn };
  };
  const services = {
    createManagedInstance: service("createManagedInstance"),
    enqueueManagedInstanceOperation: service("enqueueManagedInstanceOperation"),
    getManagedInstance: service("getManagedInstance"),
    listManagedInstances: service("listManagedInstances"),
    enqueueManagedRaviCommand: service("enqueueManagedRaviCommand"),
    getManagedRaviSession: service("getManagedRaviSession"),
    listManagedRaviSessionEvents: service("listManagedRaviSessionEvents"),
    getRaviControlChat: service("getRaviControlChat"),
    interruptRaviControlTurn: service("interruptRaviControlTurn"),
    sendRaviControlMessage: service("sendRaviControlMessage"),
    syncRaviControlChat: service("syncRaviControlChat"),
    listRaviControlInstallations: service("listRaviControlInstallations"),
  } as unknown as ManagedConsoleApiServices;
  return { calls, services };
}

type Outcome = { managed: false } | { managed: true; calls: Call[]; features: string[]; status: number; payload: unknown };

/** What the router does with a request now: the lookup, then the dispatch the root hands the route to. */
async function viaRoutes(method: "GET" | "POST", segments: string[], request: NextRequest, routes: ConsoleApiRoute[], fake: ReturnType<typeof fakeServices>, body: unknown = { a: 1 }): Promise<Outcome> {
  fake.calls.length = 0;
  const features: string[] = [];
  const assertFeature: AssertConsoleFeature = async (given, feature) => {
    expect(given).toBe(workspace);
    features.push(feature);
  };
  if (method === "GET") {
    const route = findConsoleApiRoute("GET", segments, [routes]);
    if (!route) return { managed: false };
    const payload = await runConsoleApiRead(route, { request, segments, workspace }, assertFeature);
    return { managed: true, calls: [...fake.calls], features, status: 200, payload };
  }
  const route = findConsoleApiRoute("POST", segments, [routes]);
  if (!route) return { managed: false };
  const result = await runConsoleApiWrite(route, { request, segments, workspace, requestId: "req-1", body }, assertFeature);
  return { managed: true, calls: [...fake.calls], features, status: result.status, payload: result.payload };
}

/**
 * A frozen copy of the twelve branches the root router had at f2eff87, with the order of the branches in front of them (the ones that
 * answer `organizations/*`, `features` and `github` before the managed ones, the feature of the segments, the other children of
 * `projects`), calling the same fake services. It answers `{ managed: false }` for every request that reached none of the twelve.
 * Do not "improve" it: it is the reference the routes are compared with.
 */
async function legacy(method: "GET" | "POST", segments: string[], request: NextRequest, services: ManagedConsoleApiServices, fake: ReturnType<typeof fakeServices>): Promise<Outcome> {
  fake.calls.length = 0;
  const features: string[] = [];
  const assertConsoleFeatureAccess = async (_workspace: ConsoleWorkspace, feature: ConsoleFeatureKey) => void features.push(feature);
  const done = (payload: unknown, status: number): Outcome => ({ managed: true, calls: [...fake.calls], features, status, payload });
  const body = { a: 1 };
  const requestId = "req-1";

  if (method === "GET") {
    const [resource, id, child] = segments;
    if (!resource || resource === "organization") return { managed: false };
    if (resource === "organizations" && id && child === "control" && segments[3] === "installations") {
      await assertConsoleFeatureAccess(workspace, "console.managed_runtime");
      return done(await services.listRaviControlInstallations({ organizationRef: id, workspace }), 200);
    }
    if (resource === "organizations") return { managed: false };
    if (resource === "features") return { managed: false };
    if (resource === "github" && !id) return { managed: false };
    const requiredFeature = consoleFeatureForSegments(segments);
    if (requiredFeature) await assertConsoleFeatureAccess(workspace, requiredFeature);
    if (resource === "projects") {
      if (!id) return { managed: false };
      if (child === "managed-runtime" && segments[3] === "instances") {
        if (segments[4]) {
          if (segments[5] === "sessions") {
            const sessionRef = segments[6];
            if (segments[7] === "events" && sessionRef) {
              return done(
                await services.listManagedRaviSessionEvents({
                  afterSequence: queryInteger(request, "after", 0),
                  instanceId: segments[4],
                  limit: queryInteger(request, "limit", 100),
                  projectRef: id,
                  sessionId: sessionRef,
                  workspace,
                }),
                200,
              );
            }
            if (!segments[7]) {
              return done(
                await services.getManagedRaviSession({
                  instanceId: segments[4],
                  projectRef: id,
                  sessionId: !sessionRef || sessionRef === "current" ? undefined : sessionRef,
                  workspace,
                }),
                200,
              );
            }
          }
          return done(await services.getManagedInstance({ instanceId: segments[4], projectRef: id, workspace }), 200);
        }
        return done(await services.listManagedInstances({ projectRef: id, workspace }), 200);
      }
      if (child === "ravi-control" && segments[3] === "instances" && segments[4] && segments[5] === "chat" && !segments[6]) {
        return done(
          await services.getRaviControlChat({
            instanceId: segments[4],
            projectRef: id,
            targetAgentId: request.nextUrl.searchParams.get("agent") ?? undefined,
            workspace,
          }),
          200,
        );
      }
    }
    return { managed: false };
  }

  const [resource, id, child, fourth, fifth, sixth, seventh, eighth] = segments;
  const requiredFeature = consoleFeatureForSegments(segments);
  if (requiredFeature) await assertConsoleFeatureAccess(workspace, requiredFeature);
  if (resource === "projects" && id && child === "managed-runtime" && fourth === "instances" && !fifth) {
    return done(await services.createManagedInstance({ body: withIdempotencyHeader(body, request), projectRef: id, requestId, workspace }), 202);
  }
  if (resource === "projects" && id && child === "managed-runtime" && fourth === "instances" && fifth && sixth === "operations") {
    return done(await services.enqueueManagedInstanceOperation({ body: withIdempotencyHeader(body, request), instanceId: fifth, projectRef: id, requestId, workspace }), 202);
  }
  if (resource === "projects" && id && child === "ravi-control" && fourth === "instances" && fifth && sixth === "chat" && seventh === "messages" && !eighth) {
    return done(await services.sendRaviControlMessage({ body: withIdempotencyHeader(body, request), instanceId: fifth, projectRef: id, requestId, workspace }), 202);
  }
  if (resource === "projects" && id && child === "ravi-control" && fourth === "instances" && fifth && sixth === "chat" && seventh === "sync" && !eighth) {
    return done(await services.syncRaviControlChat({ body: withIdempotencyHeader(body, request), instanceId: fifth, projectRef: id, requestId, workspace }), 202);
  }
  if (resource === "projects" && id && child === "ravi-control" && fourth === "instances" && fifth && sixth === "chat" && seventh === "interrupt" && !eighth) {
    return done(await services.interruptRaviControlTurn({ body: withIdempotencyHeader(body, request), instanceId: fifth, projectRef: id, requestId, workspace }), 202);
  }
  if (resource === "projects" && id && child === "managed-runtime" && fourth === "instances" && fifth && sixth === "sessions" && seventh && eighth === "commands") {
    return done(
      await services.enqueueManagedRaviCommand({
        body: withIdempotencyHeader(body, request),
        instanceId: fifth,
        projectRef: id,
        requestId,
        sessionId: seventh === "current" ? undefined : seventh,
        workspace,
      }),
      202,
    );
  }
  return { managed: false };
}

const BASE = "http://localhost/api/console/";
const getRequest = (path = "") => new NextRequest(`${BASE}${path}`, { method: "GET" });
const postRequest = (path = "", headers: Record<string, string> = { "idempotency-key": "key-1" }) =>
  new NextRequest(`${BASE}${path}`, { method: "POST", headers, body: "{}" });

// The forms of the matrix measured on main (`forms-matrix.json`): method, path (with its query), and the managed service the root called, or null when it
// answered the form some other way (the line says how) and the routes must leave it alone. The DELETEs of the matrix are left out: no route is a delete.
const GOLDEN_FORMS: Array<["GET" | "POST", string, string | null]> = [
  ["GET", "projects/p1/managed-runtime", null],  // the root answered 200 through getProject
  ["GET", "projects/p1/managed-runtime/foo", null],  // the root answered 200 through getProject
  ["GET", "projects/p1/managed-runtime/instances", "listManagedInstances"],
  ["GET", "projects/p1/managed-runtime/instances/i1", "getManagedInstance"],
  ["GET", "projects/p1/managed-runtime/instances/i1/foo", "getManagedInstance"],
  ["GET", "projects/p1/managed-runtime/instances/i1/operations", "getManagedInstance"],
  ["GET", "projects/p1/managed-runtime/instances/i1/sessions", "getManagedRaviSession"],
  ["GET", "projects/p1/managed-runtime/instances/i1/sessions/current", "getManagedRaviSession"],
  ["GET", "projects/p1/managed-runtime/instances/i1/sessions/s1", "getManagedRaviSession"],
  ["GET", "projects/p1/managed-runtime/instances/i1/sessions/s1/events", "listManagedRaviSessionEvents"],
  ["GET", "projects/p1/managed-runtime/instances/i1/sessions/s1/events?after=5&limit=7", "listManagedRaviSessionEvents"],
  ["GET", "projects/p1/managed-runtime/instances/i1/sessions/s1/events/extra", "listManagedRaviSessionEvents"],
  ["GET", "projects/p1/managed-runtime/instances/i1/sessions/current/events", "listManagedRaviSessionEvents"],
  ["GET", "projects/p1/managed-runtime/instances/i1/sessions/s1/commands", "getManagedInstance"],
  ["GET", "projects/p1/managed-runtime/instances/i1/sessions/s1/foo", "getManagedInstance"],
  ["GET", "projects/p1/managed-runtime/instances/i1/sessions/s1/events/stream", "listManagedRaviSessionEvents"],
  ["GET", "projects/p1/ravi-control", null],  // the root answered 200 through getProject
  ["GET", "projects/p1/ravi-control/foo", null],  // the root answered 200 through getProject
  ["GET", "projects/p1/ravi-control/instances", null],  // the root answered 200 through getProject
  ["GET", "projects/p1/ravi-control/instances/i1", null],  // the root answered 200 through getProject
  ["GET", "projects/p1/ravi-control/instances/i1/chat", "getRaviControlChat"],
  ["GET", "projects/p1/ravi-control/instances/i1/chat?agent=a1", "getRaviControlChat"],
  ["GET", "projects/p1/ravi-control/instances/i1/chat/extra", null],  // the root answered 200 through getProject
  ["GET", "projects/p1/ravi-control/instances/i1/foo", null],  // the root answered 200 through getProject
  ["GET", "organizations/o1/control/installations", "listRaviControlInstallations"],
  ["GET", "organizations/o1/control/installations/extra", "listRaviControlInstallations"],
  ["GET", "organizations/o1/control", null],  // the root answered 200 through listOrganizations
  ["GET", "organizations/o1/control/foo", null],  // the root answered 200 through listOrganizations
  ["POST", "projects/p1/managed-runtime/instances", "createManagedInstance"],
  ["POST", "projects/p1/managed-runtime/instances/i1", null],  // the root answered 404
  ["POST", "projects/p1/managed-runtime/instances/i1/operations", "enqueueManagedInstanceOperation"],
  ["POST", "projects/p1/managed-runtime/instances/i1/operations/extra", "enqueueManagedInstanceOperation"],
  ["POST", "projects/p1/managed-runtime/instances/i1/sessions/s1/commands", "enqueueManagedRaviCommand"],
  ["POST", "projects/p1/managed-runtime/instances/i1/sessions/current/commands", "enqueueManagedRaviCommand"],
  ["POST", "projects/p1/managed-runtime/instances/i1/sessions/s1/commands/extra", "enqueueManagedRaviCommand"],
  ["POST", "projects/p1/managed-runtime/instances/i1/sessions/s1", null],  // the root answered 404
  ["POST", "projects/p1/managed-runtime", null],  // the root answered 404
  ["POST", "projects/p1/managed-runtime/foo", null],  // the root answered 404
  ["POST", "projects/p1/managed-runtime/instances/extra/x/y/z", null],  // the root answered 404
  ["POST", "projects/p1/ravi-control/instances/i1/chat/messages", "sendRaviControlMessage"],
  ["POST", "projects/p1/ravi-control/instances/i1/chat/messages/extra", null],  // the root answered 404
  ["POST", "projects/p1/ravi-control/instances/i1/chat/sync", "syncRaviControlChat"],
  ["POST", "projects/p1/ravi-control/instances/i1/chat/interrupt", "interruptRaviControlTurn"],
  ["POST", "projects/p1/ravi-control/instances/i1/chat", null],  // the root answered 404
  ["POST", "projects/p1/ravi-control", null],  // the root answered 404
  ["POST", "projects/p1/ravi-control/foo", null],  // the root answered 404
  ["POST", "organizations/o1/control/installations", null],  // the root answered 404
];

describe("the routes the managed runtime contributes (A3c)", () => {
  test("there are nine, named after nothing but what they serve, each GET or POST and each gated by console.managed_runtime", () => {
    const routes = createManagedRuntimeConsoleApi(fakeServices().services);
    expect(routes.map((route) => route.method)).toEqual(["GET", "GET", "GET", "POST", "POST", "POST", "POST", "POST", "POST"]);
    expect(routes.every((route) => route.feature === "console.managed_runtime")).toBe(true);
    // the contribution the cloud root installs is the same nine, with the real services
    expect(MANAGED_RUNTIME_CONSOLE_API).toHaveLength(9);
  });

  test("the real services are the functions of their names: no two of the same input type are crossed", () => {
    const modules: Record<string, unknown> = { ...managedInstances, ...managedRuntimeCommands, ...raviControlChat, ...raviControlWorkspace };
    const names = Object.keys(MANAGED_RUNTIME_SERVICES);
    expect(names).toHaveLength(12);
    for (const name of names) {
      expect({ name, same: (MANAGED_RUNTIME_SERVICES as Record<string, unknown>)[name] === modules[name] }).toEqual({ name, same: true });
    }
  });

  describe("the forms measured on the root of main", () => {
    for (const [method, path, expected] of GOLDEN_FORMS) {
      test(`${method} ${path} -> ${expected ?? "no route: the root answers it"}`, async () => {
        const fake = fakeServices();
        const routes = createManagedRuntimeConsoleApi(fake.services);
        const segments = path.split("?")[0]!.split("/");
        const request = method === "GET" ? getRequest(path) : postRequest(path);
        const outcome = await viaRoutes(method, segments, request, routes, fake);
        if (expected === null) {
          expect(outcome).toEqual({ managed: false });
          return;
        }
        expect(outcome.managed).toBe(true);
        if (!outcome.managed) return;
        expect(outcome.calls.map((call) => call.fn)).toEqual([expected]);
        expect(outcome.features).toEqual(["console.managed_runtime"]);
        expect(outcome.status).toBe(method === "GET" ? 200 : 202);
        expect(outcome.payload).toEqual({ answered: expected });
      });
    }
  });

  test("every request over an alphabet that reaches each condition is the function of the frozen branches: same service, same arguments, one feature check", async () => {
    // One alphabet per position: the literal each condition tests, a value that is none of them, and the empty string (a truthiness test is a different test from an equality one).
    const alphabet: string[][] = [
      ["projects", "organizations", "organization", "github", "x", ""],
      ["p", ""],
      ["managed-runtime", "ravi-control", "control", "x", ""],
      ["instances", "installations", "x", ""],
      ["i", ""],
      ["sessions", "operations", "chat", "x", ""],
      ["s", "current", "messages", "sync", "interrupt", "events", "x", ""],
      ["commands", "events", "x", ""],
    ];
    const paths: string[][] = [[]];
    let level: string[][] = [[]];
    for (const options of alphabet) {
      level = level.flatMap((prefix) => options.map((option) => [...prefix, option]));
      paths.push(...level);
    }
    expect(paths.length).toBeGreaterThan(90_000);
    const fake = fakeServices();
    const routes = createManagedRuntimeConsoleApi(fake.services);
    // the query and the header carry everything the branches read from them
    const get = getRequest("x?after=5&limit=7&agent=a1");
    const post = postRequest("x");
    let managed = 0;
    for (const method of ["GET", "POST"] as const) {
      const request = method === "GET" ? get : post;
      for (const segments of paths) {
        const frozen = await legacy(method, segments, request, fake.services, fake);
        const now = await viaRoutes(method, segments, request, routes, fake);
        if (JSON.stringify(now) !== JSON.stringify(frozen)) expect({ method, segments, now }).toEqual({ method, segments, now: frozen });
        if (frozen.managed) managed += 1;
      }
    }
    // the alphabet reaches every one of the twelve endpoints, not only the "no route" side
    expect(managed).toBeGreaterThan(1_000);
  });

  test("no request is claimed by two routes of the module", () => {
    const routes = createManagedRuntimeConsoleApi(fakeServices().services);
    const alphabet: string[][] = [
      ["projects", "organizations", "x"],
      ["p", ""],
      ["managed-runtime", "ravi-control", "control", "x"],
      ["instances", "installations", "x"],
      ["i", ""],
      ["sessions", "operations", "chat", "x"],
      ["s", "current", "messages", "sync", "interrupt", "events", "x"],
      ["commands", "events", "x"],
      ["extra"],
    ];
    let level: string[][] = [[]];
    let checked = 0;
    for (const options of alphabet) {
      level = level.flatMap((prefix) => options.map((option) => [...prefix, option]));
      for (const segments of level) {
        for (const method of ["GET", "POST"] as const) {
          const claiming = routes.filter((route) => route.method === method && route.match(segments));
          if (claiming.length > 1) expect({ method, segments, claiming: claiming.length }).toEqual({ method, segments, claiming: 1 });
          checked += 1;
        }
      }
    }
    expect(checked).toBeGreaterThan(40_000);
  });

  describe("the arguments of the services, on the forms that matter", () => {
    const run = async (method: "GET" | "POST", path: string, request?: NextRequest, body?: unknown) => {
      const fake = fakeServices();
      const routes = createManagedRuntimeConsoleApi(fake.services);
      const segments = path.split("?")[0]!.split("/");
      await viaRoutes(method, segments, request ?? (method === "GET" ? getRequest(path) : postRequest(path)), routes, fake, body);
      return fake.calls;
    };

    test("the events of a session read after and limit from the query, and fall back to 0 and 100 when they are not integers", async () => {
      const [call] = await run("GET", "projects/p1/managed-runtime/instances/i1/sessions/s1/events?after=5&limit=7");
      expect(call).toEqual({ fn: "listManagedRaviSessionEvents", input: { afterSequence: 5, instanceId: "i1", limit: 7, projectRef: "p1", sessionId: "s1", workspace } });
      const [fallback] = await run("GET", "projects/p1/managed-runtime/instances/i1/sessions/s1/events?after=x&limit=1.5");
      expect(fallback?.input).toMatchObject({ afterSequence: 0, limit: 100 });
      const [absent] = await run("GET", "projects/p1/managed-runtime/instances/i1/sessions/s1/events");
      expect(absent?.input).toMatchObject({ afterSequence: 0, limit: 100 });
    });

    test("`sessions` and `sessions/current` are the current session; `sessions/current/events` passes `current` as it is", async () => {
      const [bare] = await run("GET", "projects/p1/managed-runtime/instances/i1/sessions");
      const [current] = await run("GET", "projects/p1/managed-runtime/instances/i1/sessions/current");
      const [named] = await run("GET", "projects/p1/managed-runtime/instances/i1/sessions/s1");
      expect(bare).toEqual({ fn: "getManagedRaviSession", input: { instanceId: "i1", projectRef: "p1", sessionId: undefined, workspace } });
      expect(current).toEqual(bare);
      expect(named?.input).toMatchObject({ sessionId: "s1" });
      const [events] = await run("GET", "projects/p1/managed-runtime/instances/i1/sessions/current/events");
      expect(events?.input).toMatchObject({ sessionId: "current" });
    });

    test("an unknown tail under an instance is the instance, and the tail of events, operations and commands is ignored", async () => {
      expect((await run("GET", "projects/p1/managed-runtime/instances/i1/foo"))[0]?.fn).toBe("getManagedInstance");
      expect((await run("GET", "projects/p1/managed-runtime/instances/i1/sessions/s1/commands"))[0]?.fn).toBe("getManagedInstance");
      expect((await run("GET", "projects/p1/managed-runtime/instances/i1/sessions/s1/events/extra"))[0]?.fn).toBe("listManagedRaviSessionEvents");
      expect((await run("POST", "projects/p1/managed-runtime/instances/i1/operations/extra"))[0]?.fn).toBe("enqueueManagedInstanceOperation");
      expect((await run("POST", "projects/p1/managed-runtime/instances/i1/sessions/s1/commands/extra"))[0]?.fn).toBe("enqueueManagedRaviCommand");
      expect((await run("GET", "organizations/o1/control/installations/extra"))[0]).toEqual({ fn: "listRaviControlInstallations", input: { organizationRef: "o1", workspace } });
    });

    test("the chat reads the agent from the query; a chat write has no tail", async () => {
      const [withAgent] = await run("GET", "projects/p1/ravi-control/instances/i1/chat?agent=a1");
      expect(withAgent).toEqual({ fn: "getRaviControlChat", input: { instanceId: "i1", projectRef: "p1", targetAgentId: "a1", workspace } });
      const [noAgent] = await run("GET", "projects/p1/ravi-control/instances/i1/chat");
      expect(noAgent?.input).toMatchObject({ targetAgentId: undefined });
      expect(await run("GET", "projects/p1/ravi-control/instances/i1/chat/extra")).toEqual([]);
      expect(await run("POST", "projects/p1/ravi-control/instances/i1/chat/messages/extra")).toEqual([]);
    });

    test("a write is 202, with the request id, the project and the instance, and `current` is no session", async () => {
      const [create] = await run("POST", "projects/p1/managed-runtime/instances");
      expect(create).toEqual({ fn: "createManagedInstance", input: { body: { a: 1, idempotencyKey: "key-1" }, projectRef: "p1", requestId: "req-1", workspace } });
      const [command] = await run("POST", "projects/p1/managed-runtime/instances/i1/sessions/current/commands");
      expect(command?.input).toMatchObject({ instanceId: "i1", projectRef: "p1", requestId: "req-1", sessionId: undefined });
      const [named] = await run("POST", "projects/p1/managed-runtime/instances/i1/sessions/s1/commands");
      expect(named?.input).toMatchObject({ sessionId: "s1" });
    });

    test("the Idempotency-Key header goes into the body unless the body has its own key; with no header the body is the one the root read", async () => {
      const path = "projects/p1/ravi-control/instances/i1/chat/messages";
      const withoutHeader = await run("POST", path, postRequest(path, {}));
      expect(withoutHeader[0]?.input.body).toEqual({ a: 1 });
      const withHeader = await run("POST", path, postRequest(path, { "idempotency-key": "key-2" }));
      expect(withHeader[0]?.input.body).toEqual({ a: 1, idempotencyKey: "key-2" });
    });

    test("when the body and the header disagree on the idempotency key, the body's wins, on every write", async () => {
      for (const path of [
        "projects/p1/managed-runtime/instances",
        "projects/p1/managed-runtime/instances/i1/operations",
        "projects/p1/managed-runtime/instances/i1/sessions/s1/commands",
        "projects/p1/ravi-control/instances/i1/chat/messages",
        "projects/p1/ravi-control/instances/i1/chat/sync",
        "projects/p1/ravi-control/instances/i1/chat/interrupt",
      ]) {
        const calls = await run("POST", path, postRequest(path, { "idempotency-key": "from-header" }), { a: 1, idempotencyKey: "from-body" });
        expect({ path, body: calls[0]?.input.body }).toEqual({ path, body: { a: 1, idempotencyKey: "from-body" } });
      }
    });
  });
});
