# Daemon Profile / WHY

## Rationale

On 04/12 the daemon's event loop stalled for seconds all day and the lag warning named no cause. Attributing it took
hours: slow-query logs aggregated by hand and a native `sample` of the process, whose JavaScript frames are invisible
(stripped binary, minified bundle). A profile that reads the loop lag, the database time by statement and caller, and
JavaScript samples resolved to source files answers the same question in one command.

It runs inside the daemon because it samples the process it runs in; the operator's CLI is another process.

## Tradeoffs

- Bun has no stop for the JavaScriptCore sampler: once a profile ran, sampling stays on until restart (about 7% of the
  main thread, measured on Bun 1.3.3). That is why the command is `mutate` and never starts sampling by itself.
- A frame of the minified bundle names its file only when that is certain; a short minified name repeats across files,
  so some frames stay unresolved with their candidate files instead of a confident wrong answer.
- The first profile indexes the bundle and loads its source map on the main thread (about 185 ms, once).
- One profile at a time: reading the sampler clears it, so concurrent runs would split the samples.
