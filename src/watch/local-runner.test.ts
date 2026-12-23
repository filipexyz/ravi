import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { perlWatchMarker, readReadyPid } from "../test/watch-child.js";
import type { LocalCommentObservation, LocalWatchSnapshot } from "./local-events.js";
import { GhDeadlineError } from "./local-gh.js";
import { createGhLocalWatchSource, LocalWatchRunner, type LocalWatchSource } from "./local-runner.js";
import { openLocalWatchState } from "./local-state.js";
import type { WatchNatsPayload, WatchRecord } from "./types.js";

const NOW = Date.parse("2026-12-01T01:00:00Z");
const HOUR = 60 * 60 * 1000;

function makeWatch(overrides: Partial<WatchRecord> = {}): WatchRecord {
  return {
    id: "watch_1",
    name: "repo watch",
    provider: "github",
    resourceRef: "o/r",
    eventTypes: ["pull_request.opened", "pull_request.merged", "workflow_run.failed"],
    placement: "local",
    status: "active",
    filters: {},
    eventSubjects: [],
    providerInstallationId: null,
    providerResourceId: null,
    delivery: null,
    lastEventAt: undefined,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  } as WatchRecord;
}

function snapshot(
  pullRequests: Array<{ number: number; draft?: boolean }>,
  workflowRuns: Array<{ id: number; conclusion?: string }> = [],
): LocalWatchSnapshot {
  return {
    version: 1,
    pullRequests: Object.fromEntries(
      pullRequests.map((pr) => [
        String(pr.number),
        { number: pr.number, title: `PR ${pr.number}`, url: `https://x/${pr.number}`, draft: pr.draft === true },
      ]),
    ),
    workflowRuns: Object.fromEntries(
      workflowRuns.map((run) => [
        String(run.id),
        { id: run.id, name: `run-${run.id}`, status: "completed", conclusion: run.conclusion ?? "success" },
      ]),
    ),
  };
}

function harness(options: {
  watches: WatchRecord[];
  snapshots: LocalWatchSnapshot[];
  departed?: (numbers: number[]) => Record<string, { state: string; title: string; url: string }>;
  comments?: (numbers: number[]) => LocalCommentObservation[] | null;
  publish?: (subject: string, payload: WatchNatsPayload) => Promise<void>;
  lastConsoleDeliveryAt?: (watchId: string) => number | null;
  now?: number;
}) {
  const dir = mkdtempSync(join(tmpdir(), "ravi-local-watch-"));
  const published: Array<{ subject: string; payload: WatchNatsPayload }> = [];
  const departedCalls: number[][] = [];
  const commentCalls: number[][] = [];
  const deliveredMarks: string[] = [];
  let index = 0;
  const source: LocalWatchSource = {
    async readSnapshot() {
      const current = options.snapshots[Math.min(index, options.snapshots.length - 1)]!;
      index += 1;
      return current;
    },
    async readDeparted(_repo, numbers) {
      departedCalls.push(numbers);
      return options.departed?.(numbers) ?? {};
    },
    async readComments(_repo, numbers) {
      commentCalls.push(numbers);
      return options.comments?.(numbers) ?? [];
    },
  };
  const runner = new LocalWatchRunner({
    intervalMs: 60_000,
    stateDir: dir,
    source,
    listLocalWatches: () => options.watches,
    // Fake explícito: sem ele o teste escreveria `lastEventAt` no banco real.
    markEventDelivered: (watchId) => deliveredMarks.push(watchId),
    // Fake explícito: o padrão leria o inbox do Console no banco real.
    lastConsoleDeliveryAt: options.lastConsoleDeliveryAt ?? (() => null),
    now: () => options.now ?? NOW,
    publish: async (subject, payload) => {
      published.push({ subject, payload });
      await options.publish?.(subject, payload);
    },
  });
  return {
    runner,
    published,
    departedCalls,
    commentCalls,
    deliveredMarks,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("local watch runner", () => {
  it("distinguishes merged from closed by asking for the final state", async () => {
    const h = harness({
      watches: [makeWatch({ eventTypes: ["pull_request.merged", "pull_request.closed"] })],
      snapshots: [snapshot([{ number: 1 }, { number: 2 }]), snapshot([])],
      departed: () => ({
        "1": { state: "MERGED", title: "PR 1", url: "https://x/1" },
        "2": { state: "CLOSED", title: "PR 2", url: "https://x/2" },
      }),
    });
    try {
      expect(h.runner.isRunning()).toBe(false);
      await h.runner.start();
      expect(h.runner.isRunning()).toBe(true);
      await h.runner.tick(); // baseline
      await h.runner.tick();

      // Sem o estado final, as duas PRs virariam "closed" — foi o bug real que
      // a revisão achou: `departed` era sempre vazio.
      expect(h.departedCalls).toEqual([[1, 2]]);
      const subjects = h.published.map((item) => item.payload.subject).sort();
      expect(subjects).toEqual(["ravi.watch.github.pull_request.closed", "ravi.watch.github.pull_request.merged"]);
    } finally {
      await h.runner.stop();
      expect(h.runner.isRunning()).toBe(false);
      h.cleanup();
    }
  });

  it("does not ask for the final state when nothing left the open list", async () => {
    const h = harness({
      watches: [makeWatch()],
      snapshots: [snapshot([{ number: 1 }]), snapshot([{ number: 1 }])],
    });
    try {
      await h.runner.start();
      await h.runner.tick();
      await h.runner.tick();

      expect(h.departedCalls).toEqual([]);
    } finally {
      await h.runner.stop();
      h.cleanup();
    }
  });

  it("publishes nothing on the baseline tick", async () => {
    const h = harness({ watches: [makeWatch()], snapshots: [snapshot([{ number: 1 }])] });
    try {
      await h.runner.start();
      const result = await h.runner.tick();

      expect(result).toMatchObject({ watchesScanned: 1, eventsPublished: 0, errors: 0 });
      expect(h.published).toEqual([]);
    } finally {
      await h.runner.stop();
      h.cleanup();
    }
  });

  it("publishes the derived event with the watch contract on change", async () => {
    const h = harness({
      watches: [makeWatch()],
      snapshots: [snapshot([{ number: 1 }]), snapshot([{ number: 1 }, { number: 2 }])],
    });
    try {
      await h.runner.start();
      await h.runner.tick(); // baseline
      const result = await h.runner.tick();

      expect(result.eventsPublished).toBe(1);
      const [published] = h.published;
      expect(published!.subject).toBe("ravi.watch.github.pull_request.opened");
      expect(published!.payload).toMatchObject({
        version: 1,
        connector: "github",
        placement: "local",
        watchId: "watch_1",
        eventType: "pull_request.opened",
        subject: "ravi.watch.github.pull_request.opened",
      });
      expect(published!.payload.payload).toMatchObject({ repository: "o/r", number: 2 });
      // O watch registra que produziu: `lastEventAt` não pode ficar mentindo.
      expect(h.deliveredMarks).toEqual(["watch_1"]);
    } finally {
      await h.runner.stop();
      h.cleanup();
    }
  });

  it("drops event types the watch did not subscribe to", async () => {
    const h = harness({
      watches: [makeWatch({ eventTypes: ["pull_request.opened"] })],
      snapshots: [snapshot([]), snapshot([], [{ id: 9, conclusion: "failure" }])],
    });
    try {
      await h.runner.start();
      await h.runner.tick();
      const result = await h.runner.tick();

      // O run falhou, mas o watch só pediu pull_request.opened: nada é publicado.
      expect(result.eventsPublished).toBe(0);
      expect(h.published).toEqual([]);
      // E nada é marcado como entregue.
      expect(h.deliveredMarks).toEqual([]);
    } finally {
      await h.runner.stop();
      h.cleanup();
    }
  });

  it("does not republish what the console watch already delivers", async () => {
    const local = makeWatch({ eventTypes: ["pull_request.opened", "workflow_run.failed"] });
    const console = makeWatch({
      id: "watch_console",
      placement: "console",
      eventTypes: ["watch.github.pull_request.opened"],
    });
    const h = harness({
      watches: [local, console],
      snapshots: [snapshot([], []), snapshot([{ number: 3 }], [{ id: 11, conclusion: "failure" }])],
      // O Console entregou algo deste watch há uma hora: ele está vivo.
      lastConsoleDeliveryAt: (id) => (id === "watch_console" ? NOW - HOUR : null),
    });
    try {
      await h.runner.start();
      await h.runner.tick();
      await h.runner.tick();

      // A PR aberta seria entrega dupla (webhook + poll); o CI só o local tem.
      // `workflow_run.completed` não está assinado por este watch, então não sai.
      expect(h.published.map((item) => item.payload.eventType)).toEqual(["workflow_run.failed"]);
    } finally {
      await h.runner.stop();
      h.cleanup();
    }
  });

  it("publishes what a silent console watch declares but never delivers", async () => {
    // Caso real (01/12): watches do Console de filipexyz/ravi declaravam merged/closed,
    // não entregavam nada desde 19/10, e o local calava esses eventos.
    const local = makeWatch({ eventTypes: ["pull_request.opened", "pull_request.merged"] });
    const console = makeWatch({
      id: "watch_console",
      placement: "console",
      eventTypes: ["watch.github.pull_request.opened", "watch.github.pull_request.merged"],
      lastEventAt: null,
    });
    const h = harness({
      watches: [local, console],
      snapshots: [snapshot([{ number: 3 }]), snapshot([{ number: 4 }])],
      departed: () => ({ "3": { state: "MERGED", title: "PR 3", url: "https://x/3" } }),
      lastConsoleDeliveryAt: () => null,
    });
    try {
      await h.runner.start();
      await h.runner.tick();
      await h.runner.tick();

      expect(h.published.map((item) => item.payload.eventType).sort()).toEqual([
        "pull_request.merged",
        "pull_request.opened",
      ]);
    } finally {
      await h.runner.stop();
      h.cleanup();
    }
  });

  it("stops trusting a console watch whose last delivery is older than the proof window", async () => {
    const local = makeWatch({ eventTypes: ["pull_request.opened"] });
    const console = makeWatch({
      id: "watch_console",
      placement: "console",
      eventTypes: ["watch.github.pull_request.opened"],
    });
    const h = harness({
      watches: [local, console],
      snapshots: [snapshot([]), snapshot([{ number: 5 }])],
      lastConsoleDeliveryAt: () => NOW - 25 * HOUR,
    });
    try {
      await h.runner.start();
      await h.runner.tick();
      await h.runner.tick();

      expect(h.published.map((item) => item.payload.eventType)).toEqual(["pull_request.opened"]);
    } finally {
      await h.runner.stop();
      h.cleanup();
    }
  });

  it("accepts the console record's own lastEventAt as proof of delivery", async () => {
    const local = makeWatch({ eventTypes: ["pull_request.opened"] });
    const console = makeWatch({
      id: "watch_console",
      placement: "console",
      eventTypes: ["watch.github.pull_request.opened"],
      lastEventAt: new Date(NOW - 2 * HOUR).toISOString(),
    });
    const h = harness({
      watches: [local, console],
      snapshots: [snapshot([]), snapshot([{ number: 5 }])],
      lastConsoleDeliveryAt: () => null,
    });
    try {
      await h.runner.start();
      await h.runner.tick();
      await h.runner.tick();

      expect(h.published).toEqual([]);
    } finally {
      await h.runner.stop();
      h.cleanup();
    }
  });

  it("does not let a disabled console watch silence the local one", async () => {
    const local = makeWatch({ eventTypes: ["pull_request.opened"] });
    const console = makeWatch({
      id: "watch_console",
      placement: "console",
      status: "disabled",
      eventTypes: ["watch.github.pull_request.opened"],
    });
    const h = harness({
      watches: [local, console],
      snapshots: [snapshot([]), snapshot([{ number: 5 }])],
      lastConsoleDeliveryAt: () => NOW - HOUR,
    });
    try {
      await h.runner.start();
      await h.runner.tick();
      await h.runner.tick();

      expect(h.published.map((item) => item.payload.eventType)).toEqual(["pull_request.opened"]);
    } finally {
      await h.runner.stop();
      h.cleanup();
    }
  });

  it("skips watches that are not local github", async () => {
    const h = harness({
      watches: [makeWatch({ id: "watch_console", placement: "console" })],
      snapshots: [snapshot([{ number: 1 }])],
    });
    try {
      await h.runner.start();
      const result = await h.runner.tick();

      expect(result.watchesScanned).toBe(0);
    } finally {
      await h.runner.stop();
      h.cleanup();
    }
  });

  it("does not pay for comment reads when the watch does not subscribe to them", async () => {
    const h = harness({
      watches: [makeWatch({ eventTypes: ["workflow_run.failed"] })],
      snapshots: [snapshot([{ number: 1 }]), snapshot([{ number: 1 }])],
      comments: () => [
        {
          key: "issue:9",
          id: 9,
          number: 1,
          url: "https://x/9",
          body: "oi",
          author: "luis",
          updatedAt: "2026-10-22T19:00:00Z",
        },
      ],
    });
    try {
      await h.runner.start();
      await h.runner.tick();
      await h.runner.tick();

      // Duas chamadas `gh api` por tick só para quem assina o evento.
      expect(h.commentCalls).toEqual([]);
      expect(h.published).toEqual([]);
    } finally {
      await h.runner.stop();
      h.cleanup();
    }
  });

  it("publishes a new comment only for the watch that subscribes to it", async () => {
    let reads = 0;
    const h = harness({
      watches: [makeWatch({ eventTypes: ["pull_request_comment.created"] })],
      snapshots: [snapshot([{ number: 1 }]), snapshot([{ number: 1 }])],
      comments: () => {
        reads += 1;
        // Baseline sem comentário; o comentário nasce no tick seguinte.
        if (reads === 1) return [];
        return [
          {
            key: "issue:9",
            id: 9,
            number: 1,
            url: "https://x/9",
            body: "oi",
            author: "luis",
            updatedAt: "2026-10-22T19:00:00Z",
          },
        ];
      },
    });
    try {
      await h.runner.start();
      await h.runner.tick(); // baseline: nem comentário nem PR
      await h.runner.tick();

      expect(h.commentCalls[0]).toEqual([1]);
      expect(h.published.map((item) => item.payload.eventType)).toEqual(["pull_request_comment.created"]);
      expect(h.published[0]!.payload.subject).toBe("ravi.watch.github.pull_request_comment.created");
    } finally {
      await h.runner.stop();
      h.cleanup();
    }
  });
});

describe("local watch polling while the daemon is busy", () => {
  it("runs a timer while a real child waits and rejects overlapping ticks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "watch-gh-"));
    const ghExecutable = join(dir, "gh");
    const watch = makeWatch();
    const runner = new LocalWatchRunner({ stateDir: dir, ghExecutable, listLocalWatches: () => [watch] });
    // Use an absolute path. A synchronous call cannot see the
    // timer's reply and the finite loop makes that regression fail closed.
    writeFileSync(
      ghExecutable,
      `#!/bin/sh
cd "\${0%/*}" || exit 1
if [ "$1" = pr ]; then
  : > waiting
  for i in 1 2 3 4 5 6 7 8 9 10; do
    [ -f reply ] && break
    /bin/sleep 0.05
  done
  [ -f reply ] || exit 1
fi
echo '[]'
`,
      { mode: 0o700 },
    );
    try {
      await runner.start();
      const poll = runner.tick();
      await delay(5);
      for (let i = 0; i < 100 && !existsSync(join(dir, "waiting")); i++) await delay(5);
      expect(existsSync(join(dir, "waiting"))).toBe(true);
      expect((await runner.tick()).watchesScanned).toBe(0);
      writeFileSync(join(dir, "reply"), "");
      expect(await poll).toEqual({ watchesScanned: 1, eventsPublished: 0, errors: 0 });
      expect(openLocalWatchState(watch, dir).previous).not.toBeNull();
    } finally {
      await runner.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const change of ["stop", "remove", "replace"] as const) {
    it(`discards stale results after ${change} during a read`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "watch-stale-"));
      const watch = makeWatch();
      let watches = [watch];
      let resolve!: (value: LocalWatchSnapshot) => void;
      const pending = new Promise<LocalWatchSnapshot>((done) => {
        resolve = done;
      });
      const runner = new LocalWatchRunner({
        stateDir: dir,
        listLocalWatches: () => watches,
        source: { readSnapshot: () => pending, readDeparted: async () => ({}) },
      });
      try {
        await runner.start();
        const poll = runner.tick();
        if (change === "stop") await runner.stop();
        else watches = change === "remove" ? [] : [{ ...watch, updatedAt: watch.updatedAt + 1 }];
        resolve(snapshot([{ number: 1 }]));
        expect(await poll).toEqual({ watchesScanned: 1, eventsPublished: 0, errors: 0 });
        expect(openLocalWatchState(watch, dir).previous).toBeNull();
      } finally {
        await runner.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("local watch ownership", () => {
  it("rejects empty or invalid readiness markers before probing a PID", () => {
    const dir = mkdtempSync(join(tmpdir(), "watch-pid-"));
    try {
      for (const raw of ["", "0", "-1", "1.5", "4294967296", "12x"]) {
        writeFileSync(join(dir, "ready"), raw);
        expect(() => readReadyPid(dir)).toThrow("Invalid watch child PID");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // One finite direct process, no grandchildren and no GitHub or PATH lookup.
  // The readiness marker proves stdin reached EOF before we attempt stop.
  for (const mode of ["stop", "timeout", "late-success"] as const) {
    it(`waits for a real child that handles SIGTERM: ${mode}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "watch-child-"));
      const ghExecutable = join(dir, "gh");
      const watch = makeWatch();
      const runner = new LocalWatchRunner({
        stateDir: dir,
        ghExecutable,
        ghTimeoutMs: mode === "stop" ? 10_000 : 700,
        listLocalWatches: () => [watch],
      });
      writeFileSync(
        ghExecutable,
        `#!/usr/bin/perl
use strict;
use FindBin;
chdir $FindBin::Bin or die;
${perlWatchMarker}
if ($ARGV[0] eq "pr" && !-e "ready") {
  $SIG{TERM} = sub { mark("term"); ${mode === "late-success" ? 'mark("late"); print "[]"; exit 0;' : ""} };
  alarm 4;
  die if defined(<STDIN>);
  mark("ready");
  while (1) { select(undef, undef, undef, 0.1); }
}
mark("next");
print "[]";
`,
        { mode: 0o700 },
      );
      try {
        await runner.start();
        const tick = runner.tick();
        for (let i = 0; i < 120 && !existsSync(join(dir, "ready")); i++) await delay(5);
        const pid = readReadyPid(dir);
        const start = performance.now();
        if (mode === "stop") {
          const stopping = runner.stop();
          await runner.start();
          expect((await runner.tick()).watchesScanned).toBe(0);
          await stopping;
          expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
        }
        expect(await tick).toEqual({ watchesScanned: 1, eventsPublished: 0, errors: mode === "stop" ? 0 : 1 });
        expect(performance.now() - start).toBeLessThan(2000);
        expect(existsSync(join(dir, "term"))).toBe(true);
        expect(existsSync(join(dir, "late"))).toBe(mode === "late-success");
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
        expect(existsSync(join(dir, "next"))).toBe(false);
        expect(openLocalWatchState(watch, dir).previous).toBeNull();
        await runner.start();
        expect(await runner.tick()).toEqual({ watchesScanned: 1, eventsPublished: 0, errors: 0 });
        expect(existsSync(join(dir, "next"))).toBe(true);
      } finally {
        await runner.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it("does not convert an expired optional read into a fallback or keep reading", async () => {
    let calls = 0;
    const source = createGhLocalWatchSource(async () => {
      calls++;
      throw new GhDeadlineError("expired");
    });
    await expect(source.readDeparted("o/r", [1, 2])).rejects.toBeInstanceOf(GhDeadlineError);
    expect(calls).toBe(1);
    await expect(source.readComments!("o/r", [1])).rejects.toBeInstanceOf(GhDeadlineError);
    expect(calls).toBe(2);
  });

  it("skips remaining subprocesses after removal and still polls the next watch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "watch-remove-"));
    const ghExecutable = join(dir, "gh");
    const removed = makeWatch({ eventTypes: ["pull_request_comment.created"] });
    const other = makeWatch({ id: "other", resourceRef: "other/repo" });
    const runner = new LocalWatchRunner({
      stateDir: dir,
      ghExecutable,
      listLocalWatches: () => (existsSync(join(dir, "removed")) ? [other] : [removed, other]),
    });
    writeFileSync(
      ghExecutable,
      `#!/bin/sh
cd "\${0%/*}" || exit 1
echo "$1 $4" >> calls
: > removed
echo '[]'
`,
      { mode: 0o700 },
    );
    try {
      await runner.start();
      expect(await runner.tick()).toEqual({ watchesScanned: 2, eventsPublished: 0, errors: 0 });
      expect(readFileSync(join(dir, "calls"), "utf8").trim().split("\n")).toEqual([
        "pr o/r",
        "pr other/repo",
        "run other/repo",
      ]);
      expect(openLocalWatchState(removed, dir).previous).toBeNull();
      expect(openLocalWatchState(other, dir).previous).not.toBeNull();
    } finally {
      await runner.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const change of ["stop", "remove", "disable", "replace"] as const) {
    it(`ends a batch on ${change} without marking it or replaying its prefix`, async () => {
      const watch = makeWatch();
      const watches = [watch];
      const h = harness({
        watches,
        snapshots: [snapshot([]), snapshot([{ number: 1 }, { number: 2 }])],
        publish: async () => {
          if (change === "stop") await h.runner.stop();
          if (change === "remove") watches.length = 0;
          if (change === "disable") watches[0] = { ...watch, status: "disabled" };
          if (change === "replace") watches[0] = { ...watch, createdAt: watch.createdAt + 1 };
        },
      });
      try {
        await h.runner.start();
        await h.runner.tick();
        expect((await h.runner.tick()).eventsPublished).toBe(1);
        expect(h.deliveredMarks).toEqual([]);
        watches[0] = watch;
        await h.runner.start();
        await h.runner.tick();
        expect(h.published.map((p) => p.payload.payload.number)).toEqual([1]);
      } finally {
        await h.runner.stop();
        h.cleanup();
      }
    });
  }
});

it("does not start a batch if the watch disappears just after cursor advancement", async () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-before-send-"));
  const watch = makeWatch();
  openLocalWatchState(watch, dir).advance(snapshot([]));
  const delivered: string[] = [];
  const runner = new LocalWatchRunner({
    stateDir: dir,
    listLocalWatches: () => (openLocalWatchState(watch, dir).previous?.pullRequests["1"] ? [] : [watch]),
    source: { readSnapshot: async () => snapshot([{ number: 1 }]), readDeparted: async () => ({}) },
    publish: async (subject) => {
      delivered.push(subject);
    },
    markEventDelivered: (id) => delivered.push(id),
  });
  try {
    await runner.start();
    expect(await runner.tick()).toEqual({ watchesScanned: 1, eventsPublished: 0, errors: 0 });
    expect(openLocalWatchState(watch, dir).previous?.pullRequests["1"]).toBeDefined();
    expect(delivered).toEqual([]);
  } finally {
    await runner.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps the previous cursor when stopped during the final coverage check", async () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-stop-advance-"));
  const watch = makeWatch();
  const remote = makeWatch({ id: "remote", placement: "console" });
  const runner = new LocalWatchRunner({
    stateDir: dir,
    listLocalWatches: () => [watch, remote],
    source: { readSnapshot: async () => snapshot([]), readDeparted: async () => ({}) },
    lastConsoleDeliveryAt: () => {
      void runner.stop();
      return null;
    },
  });
  try {
    await runner.start();
    expect(await runner.tick()).toEqual({ watchesScanned: 1, eventsPublished: 0, errors: 0 });
    expect(runner.isRunning()).toBe(false);
    expect(openLocalWatchState(watch, dir).previous).toBeNull();
  } finally {
    await runner.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
