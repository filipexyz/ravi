---
id: daemon/profile
title: Daemon Profile
kind: capability
domain: daemon
capabilities:
  - profile
tags:
  - runtime
  - diagnostics
applies_to:
  - src/cli/commands/daemon.ts
  - src/daemon-profile/run.ts
  - src/daemon-profile/sampler.ts
  - src/daemon-profile/frames.ts
  - src/daemon-profile/process-role.ts
  - src/daemon.ts
owners:
  - dev
status: active
normative: true
---

# Daemon Profile

## Intent

When the daemon's event loop is late, `ravi daemon profile --for <s>` says in one answer what its main thread did
during the window: how late the loop ran, which database statements took the time and who called them, and which
native call and JavaScript function were running. It answers in seconds what took hours of log reading on 04/12.

## Invariants

- The command MUST run only inside the daemon process: `startDaemon` marks the process before anything else, and any
  other process (the operator's installed CLI runs commands in its own process) MUST refuse with `NOT_IN_DAEMON`.
- It is a `mutate` command: its first run turns JavaScript sampling on (`bun:jsc`), which stays on until the daemon
  restarts; while no profile reads it, an idle drain drops the samples so the buffer cannot grow. Starting is
  single-flight: two first profiles start sampling once.
- One profile runs at a time: reading the sampler clears it, so a second run while one is in progress MUST fail with
  `PROFILE_BUSY`, retryable, instead of both reporting part of the samples.
- `--for` is cut to 1..60 s; when cut, the report says the requested value (`requestedSeconds`). The gateway waits
  longer than the longest window.
- The database view covers the run only: its window never rotates during the run and `sql.windowMs` is the run's length.
  When the router does not time statements, `sql.recording` is false.
- A JavaScript frame from the bundle MUST name its source file only when every declaration of its minified name that
  could hold the sampled line is in one file. Otherwise it MUST stay `resolved: false`, listing the files it could be in
  (`candidates`). A name declared more than 64 times stays unresolved. Only the 30 most sampled raw frames are
  resolved; the rest are summed in one last entry, so the shares still add up.
- The report carries no value, payload or secret: statements are normalized (`db/query-time-window.ts`), frames are
  code locations.

## Validation

- `bun test src/daemon-profile/ src/cli/commands/daemon-profile.test.ts`

## Known Failure Modes

- A frame named with the wrong file and `resolved: true` (the first declaration of a short minified name).
- Two profiles splitting one sample buffer and each reporting part of it, silently.
- The daemon not marking its process, so every profile answers `NOT_IN_DAEMON` while tests stay green.
- A report whose database window is the clock minute, not the run.
