# Checks

Run `bun test src/server/cli src/server/console/github-owner/service.test.ts`, `bun run typecheck` and focused ESLint for `src/server/console/github-owner`, `src/server/cli/auth.ts` and `src/app/api/cli/github-owner/route.ts`.

The CLI actor tests must refuse unlinked or unapproved contacts, malformed contacts and nonmembers; linked contacts act with the lesser role, and writes record delegation. Keep the initial broker authentication and every reauthentication on this contact actor contract. The TypeScript check must cover both calls against the current `CliAuthOptions`, without casts or removed options.

For deploy regressions, run `bun run deploy:build` against an isolated test database, then validate the Git-triggered Vercel preview for the exact correction SHA. Record the preview URL and HTTP authentication denials; never run local migration validation against production.

The injected HTTP tests cover two installation IDs under the same policy/connection, current installation and grant revocation, org/project/repository/scope/role denials, linked-user selected repositories, App identity, real bot commit author matching, preserved executable mode, unavailable provider token revocation, symlink/path/size refusal, stale base, lost create responses, concurrent requests and exact-key retries. These are contract tests, not live GitHub acceptance.

Mid-proposal tests revoke the installation after commit creation and require no ref/PR, and revoke policy, project access or connection after ref creation and require no PR. Token cleanup must still occur. Fresh session rejection and actor changes must prevent token issuance. These prove checks between writes, not transactional cancellation or rollback of GitHub mutations already sent.

Live acceptance requires an operator-configured GitHub App and an existing central organization connection. Enroll two distinct clean Ravi installation homes with `ravi login` and the intended organization, and bind contacts with `ravi link` when running contact turns. Never copy another installation's credentials. Call status from each: bot identity and repository must match, installation IDs must differ. Propose a pertinent change with a fresh UUID and the returned base SHA; verify GitHub commit author and non-draft PR. Reuse the exact request and check the same SHA and PR. Revoke one installation (or add its ID to the policy's revokedInstallationIds); that installation must fail while the second remains authorized. No second GitHub connection flow is allowed in this acceptance test. Never merge the PR as part of this check.

If the App is missing, record registration, secret provisioning and installation as the blocked inputs; do not replace installation auth with a developer token or claim bot attribution was validated.

Official API references:

- [Installation token permissions and repository scoping](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)
- [Git commit API and default authenticated author](https://docs.github.com/en/rest/git/commits)
- [Git references: create rather than update](https://docs.github.com/en/rest/git/refs)
- [Pull request creation](https://docs.github.com/en/rest/pulls/pulls#create-a-pull-request)

A Vercel build migrates the database only when `VERCEL_ENV=production` (`scripts/lib/migration-target.ts`, CI step "Preview builds never migrate"). Preview and development builds share the project variables, and on 28/11 the Preview build of an unmerged PR (#177) ran migration 0074 against production. Never validate a migration through a Preview deploy; use an isolated database.
