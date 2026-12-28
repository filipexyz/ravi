# Contributing to Ravi Console

Thanks for helping. The Console lives in `apps/console` of the [Ravi](https://github.com/filipexyz/ravi) repository, imported from a private repository without its history. The contribution flow can still change; this file says how it works today.

## Set up

You need [Bun](https://bun.sh) and Docker. For development, in this order:

1. Install dependencies: `bun install`.
2. Start the local Postgres: `bun run db:up`. It runs in Docker, publishes port 55432, and is for development only. Wait until it is ready: `docker compose ps` shows the `postgres` service as healthy.
3. Run `bun run db:migrate` to create the schema, then `bun run db:check` to confirm database connectivity. Without a database URL in the environment, development uses the local database started in step 2.
4. Choose how you sign in. For local development, set `RAVI_AUTH_MODE=anonymous` and `RAVI_CONSOLE_ANONYMOUS_MODE=true` in the environment: this mode signs you in without a login, is for development only, and is refused when `NODE_ENV` is `production`. The other modes need an identity provider: `RAVI_AUTH_MODE=oidc` needs an HTTPS issuer and an HTTPS Console origin (`RAVI_OIDC_ISSUER`, `RAVI_OIDC_CLIENT_ID`, `RAVI_OIDC_CLIENT_SECRET`, `RAVI_AUTH_SECRET` of at least 32 characters, `RAVI_SINGLE_TENANT_ORGANIZATION_ID`, `RAVI_CONSOLE_ORIGIN`), which is how the standalone installer configures it; the WorkOS adapter of the hosted service needs a WorkOS account.
5. Start the app on loopback only: `bun run dev -- --hostname 127.0.0.1 --port 3100`, then open `http://127.0.0.1:3100/`. Keep anonymous mode on loopback: anyone who reaches the server is signed in.

## How the code is organized

Each feature is a module under `modules/<id>/module.json`. A module declares its distribution (`oss` for the open distribution, `cloud` for the six hosted-service modules), the tables it owns, the files it owns and what it requires from other modules. `bun run modules:generate` rebuilds the module registry and `bun run modules:check` verifies it. Keep new code inside the module that owns it.

## Tests and checks

Write tests next to the code you change and run them with `bun test <path>`. Before opening a pull request, run `bun run typecheck` and `bun run lint`. In continuous integration the Console has two jobs in `.github/workflows/ci.yml`. `console` ("Console app") is the open distribution: it installs the app, checks the committed module registry and open composition root before anything rewrites them (`modules:generate --distribution oss --check`), deletes the cloud modules' files (`modules:prune`), then typechecks, lints, runs the tests without a database (`bun run test:console` from the repository root), the three tests that read from the app root (`scripts/test-console-cwd.ts`) and every open database suite against a disposable Postgres (`scripts/test-console-db.ts`). `console-cloud` ("Console app (cloud distribution)") composes the cloud root on the full tree and typechecks, lints and runs every Console test and every database suite, open and cloud, except `operators.db.test.ts`, which asserts the open composition and runs only in `console`. The Quality Gate requires both on every code pull request. `standalone-e2e` builds the open image, packs the bundle and runs the standalone installer on a clean runner when a change touches what it depends on (`.github/workflows/standalone-e2e.yml`); the Quality Gate requires it then.

## Use fictitious data only

Fixtures, examples, tests and docs use clearly fictitious data and parameters (for example, a variable instead of an address in a command). Never paste real people, customers, hosts, phone numbers or credentials, not even in a test. This repository has no automated check for real data yet: reviewers look for it by hand, so keep every fixture fictitious (`example.com`, `.test` domains, `202-555-01NN` phone numbers).

## Secrets

No secret, token, private key or credential goes into the repository, a fixture or a log. Use environment variables and the example files.

## Pull requests

One change per pull request, with a description of the problem, the solution, how it was validated and what does not change. Keep commits focused and the checks green.

Pull requests target `dev`. When your branch falls behind, integrate `origin/dev` into it with a merge; never rebase a branch that is under review.
