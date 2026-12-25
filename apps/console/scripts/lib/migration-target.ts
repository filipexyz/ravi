/**
 * Decides whether this build may migrate the database.
 *
 * A Vercel build migrates only for the production environment. Preview and
 * development builds share the project's environment variables, and the
 * Preview database URL has pointed at the production database: on 28/11 the
 * Preview build of an unmerged pull request (#177) ran migration 0074 against
 * production and dropped `organization_memberships.role` while production
 * still read it. So any Vercel build that is not production, or that does not
 * say which environment it is, builds without touching the database.
 *
 * Builds outside Vercel (local, CI, the standalone image installer) keep
 * migrating as before.
 */
export type MigrationDecision =
  | { run: true; reason: "not-vercel" | "vercel-production" }
  | { run: false; reason: "vercel-non-production"; environment: string };

export function migrationDecision(env: Record<string, string | undefined>): MigrationDecision {
  if (env.VERCEL !== "1") return { run: true, reason: "not-vercel" };
  const environment = env.VERCEL_ENV?.trim() ?? "";
  if (environment === "production") return { run: true, reason: "vercel-production" };
  return { run: false, reason: "vercel-non-production", environment: environment || "(unset)" };
}
