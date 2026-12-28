# Runbook

## Start A Mail Task

1. Read `console/mail` and the closest child spec.
2. Name the server contract being implemented.
3. Name the test file that proves it.
4. Keep the write scope disjoint from other running tasks.
5. Implement the pure module or repository before API/UI/CLI wiring.
6. Run the focused test, then typecheck.

## Split Parallel Work

- Addressing and route policy can run without database changes.
- Encryption helpers can run without provider adapters.
- Storage schema can run without Worker changes.
- Provider adapter contracts can run without live Cloudflare resources.
- Worker skeleton can use faked Console and R2 bindings until real resources are
  configured.

## Block CLI Work

If a task needs CLI behavior before server contracts exist:

1. Write the desired CLI behavior into `console/mail/cli`.
2. Add or update the server test that will support it.
3. Mark CLI implementation deferred.
4. Return to the server/API/SDK layer.
