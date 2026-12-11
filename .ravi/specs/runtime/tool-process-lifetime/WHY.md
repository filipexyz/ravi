# Why

On 05/12/2026 a `bun test` of four files, started inside a Bash tool call as `( ... ) > /dev/null 2>&1 &` by a Claude runtime (Opus, thread of #1369, 06:22:44Z), spun at 83% CPU for 5h45 until it was ended by hand at ~12:07Z. On 04/12 a `bun test` of the profiler study ran 81 min the same way. The machine was CPU-bound (load 13–15 on 8 cores) and this was a cause.

The jobs wrapper already ran every call in its own process group with a 30-minute watchdog (#1378), but the runner cancelled the watchdog as soon as the call's main command returned. A background `&` returns at once, so what it left in the group ran with no deadline and no owner. Nothing tied a call to the runtime that started it either: when the runtime ended (eviction, failed start, daemon restart), its running calls went on.

The fix is at the edge that already owns each call's processes: the watchdog keeps the deadline for leftovers, and a runtime tree mark tells it when the runtime is gone. Reading the environment of other processes to find Ravi's was rejected: on macOS `ps -E` hides the environment of platform binaries (`/bin/sh`, `/bin/zsh`, `/bin/sleep`, `perl` measured), which is exactly the shape of the leaked root.
