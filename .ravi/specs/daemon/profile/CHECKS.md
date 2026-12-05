# Daemon Profile / CHECKS

## Checks

- `bun test src/daemon-profile/ src/cli/commands/daemon-profile.test.ts` MUST pass.

## Regression Scenarios

- Two files whose inner functions minify to the same name, only one of them sampled: the frame MUST be
  `resolved: false` with both files as candidates, never the first file.
- A second profile while one runs MUST fail with `PROFILE_BUSY`; a profile after it MUST run. Two first starts MUST
  load the sampler once and arm one drain timer. The hold on the sampler MUST be released, also when the run fails.
- A run that crosses a whole minute MUST keep the statements on both sides and report `windowMs` equal to the run.
- 500 distinct raw frames MUST resolve at most 30, with the rest summed last.
- `startDaemon` MUST call `markDaemonProcess()` once; the command MUST be `mutate` and its gateway wait MUST exceed the
  longest window; `--for 0.2` MUST report `requestedSeconds: 0.2`.

## Mutants killed (round after `3ba2442d`)

First declaration trusted; no busy guard; start not single-flight; no release; `markDaemonProcess()` removed;
`remoteTimeoutMs` 1 s; `kind: read`; `windowMs` from the clock minute; every distinct frame resolved.

## Mutants killed (round after `4de2b2dc`)

Position resolution taking any matching file (method vs same-named function: more than 90% of the samples must land
in the file that ran); `node_modules/x/src` taken as the package; the end-of-window lag not read (a 730 ms stall with
real timers must read at least 657 ms); counted twice when the probe fires first; frames past the top dropped (samples
must add up for 15, 30 and 45 locations); `lateTicks` threshold off by one; CPU share without system time; the drain
timer not unref'd; a failed sampler start never retried; each native-frame marker alone; `--for abc` defaulting to 15 s.
