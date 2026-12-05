# Daemon Profile / WHY

## Rationale

On 04/12 the daemon's event loop stalled for seconds all day and the lag warning named no cause. Attributing it took
hours: slow-query logs aggregated by hand and a native `sample` of the process, whose JavaScript frames are invisible
(stripped binary, minified bundle). A profile that reads the loop lag, the database time by statement and caller, and
JavaScript samples (the native call on top, and the frame as sampled) answers most of that question in one command;
naming the source file of a JavaScript frame is left to a later version (see Tradeoffs).

It runs inside the daemon because it samples the process it runs in; the operator's CLI is another process.

## Tradeoffs

- Bun has no stop for the JavaScriptCore sampler: once a profile ran, sampling stays on until restart (about 7% of the
  main thread, measured on Bun 1.3.3). That is why the command is `mutate` and never starts sampling by itself.
- Frames are reported as sampled, not attributed to source files: four review rounds found a confident wrong file each
  time (a repeated minified name, a method, a map whose coordinates were read in the wrong system). A wrong answer
  stated with certainty is worse than none; attribution is a separate work item with its proof scenarios.
- One profile at a time: reading the sampler clears it, so concurrent runs would split the samples.
