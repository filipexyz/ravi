# Inspect an inbox receipt

Use `ravi inbox list --status snoozed --json` to find paused items. Inspect the receipt with `ravi inbox read <item> --json`. Check the source, last event, current status and wake time. An open item can become seen. A paused or closed item keeps its disposition.

For a runtime start, compare the receipt with `ravi sessions retained list --json` and the session trace. A claimed delivery may already have reached the provider. Check the source before any further action. Follow the runtime start admission runbook for a dependency or an uncertain delivery.

If a read changed the pause, retain the event timestamps and investigate the writer. Do not requeue the underlying message to test it. Archiving the receipt is an explicit disposition and cannot recall work that has started.
