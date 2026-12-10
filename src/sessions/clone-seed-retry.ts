/**
 * How long a clone keeps trying to deliver its seed. The prompt stream keeps a message id for its
 * age (60 s): every attempt inside this budget carries the same id, so a retry never queues twice.
 *
 * These live outside `src/cli/commands/sessions.ts` on purpose: every export of a command module is
 * registered as a command class (`src/cli/index.ts`), and a number there breaks the whole CLI.
 */
export const SESSION_CLONE_SEED_BUDGET_MS = 45_000;
/** Waits between seed attempts: a busy daemon needs seconds, not milliseconds. */
export const SESSION_CLONE_SEED_RETRY_DELAYS_MS = [1_000, 3_000, 6_000] as const;
